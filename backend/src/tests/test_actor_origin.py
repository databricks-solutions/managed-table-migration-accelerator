"""W01/W03: a local Jobs result never identifies the workspace of a history actor."""

import json
from datetime import datetime
from types import SimpleNamespace

import pytest

from migration import actor_origin as origin, executor as ex, producer_evidence as pe


def op(name="c.s.t", kind="PAUSE_JOB", target="42", plan="p", wave="w"):
    return dict(full_name=name, op_kind=kind, target_id=target, catalog="c", schema="s",
                ledger_key=ex.ledger_key(kind, name, target), plan_run_id=plan, wave_id=wave)


class Row(dict):
    def asDict(self):
        return dict(self)


class Estate:
    def __init__(self):
        self.inventory = [Row(workspace_id="11", status="RUNNING")]
        self.observed = [Row(workspace_id="11")]
        self.actors = [Row(full_name="c.s.t", catalog="c", schema="s", actor_kind="JOB", actor_id="42")]
        self.writers, self.streams, self.audit = [], [], []
        self.queries = []
        self.publish()

    def publish(self, run="a"):
        self.manifest = []
        for name in ("c.s.t", "c.s.u"):
            actors = [a for a in self.actors if a["full_name"] == name]
            m = Row(full_name=name, operation_id=None, producer_access=pe.receipt(run*32, True),
                    producer_actions=pe.receipt(run*32, True))
            for kind, rows in (("compaction", actors), ("stream", self.streams), ("writer", self.writers)):
                m["producer_"+kind] = pe.receipt(run*32, True, kind=kind, details=[
                    r for r in rows if r["full_name"] == name], actors=actors if kind != "stream" else None)
            self.manifest.append(m)

    def sql(self, query, args=()):
        self.queries.append(query)
        assert query.lstrip().upper().startswith("SELECT")
        for key, rows in (("workspaces_latest", self.inventory), ("profiler_run_ledger", self.observed),
                          ("table_manifest", self.manifest), ("writer_sources", self.writers),
                          ("streaming_plan", self.streams), ("compaction_sources", self.actors),
                          ("audit_log", self.audit)):
            if key in query:
                if isinstance(rows, Exception):
                    raise rows
                return SimpleNamespace(collect=lambda: [
                    r for r in rows if not args or "full_name" not in r or r["full_name"] in args])
        raise AssertionError(query)

    def freeze(self, ops=None, confirmation="", execute=False):
        self.log = []
        return origin.freeze_origins(self, "c", "ctrl", ops if ops is not None else [op()],
                                     workspace_id=11, confirmation=confirmation, execute=execute,
                                     logger=self.log.append)

    def admit(self, ledger=(), wave="w"):
        return origin.local_maintenance(self, "c", "ctrl", self.actors, ledger,
                                        workspace_id="11", plan="p", wave=wave)


def writer(ws):
    return Row(full_name="c.s.t", writer_class="SCHEDULED_JOB", entity_id="42",
               entity_type="JOB", actor_workspace_id=ws)


def test_positive_singleton_no_extra_confirmation():
    estate = Estate()
    proof = estate.freeze(execute=True)[op()["ledger_key"]]
    assert proof["workspace_decision"] == "local" and proof["basis"] == "single_workspace"
    assert not proof["requires_confirmation"] and not estate.log
    assert estate.admit() == {"42"}


@pytest.mark.parametrize("inventory", [[], None, PermissionError(), [Row(status="RUNNING")],
    [Row(workspace_id="11", status="RUNNING"), Row(workspace_id="22", status="RUNNING")],
    [Row(workspace_id="11", status="PROVISIONING")], [Row(workspace_id="22", status="RUNNING")]])
def test_ambiguous_origin_requires_exact_preview_not_a_boolean(inventory):
    estate = Estate()
    estate.inventory = inventory
    required = estate.freeze()[op()["ledger_key"]]
    assert required["requires_confirmation"]
    digest = required["origin_digest"]
    assert any(f"confirm_maintenance_workspace={digest}" in line for line in estate.log)
    for consent in ("", "true", "false", "11", digest[:-1], "0"*64):
        with pytest.raises(RuntimeError, match="confirm_maintenance_workspace"):
            estate.freeze(confirmation=consent, execute=True)
    approved = estate.freeze(confirmation=digest, execute=True)[op()["ledger_key"]]
    assert approved["basis"] == "operator" and not approved["requires_confirmation"]
    assert approved["origin_digest"] == digest
    with pytest.raises(RuntimeError):
        estate.admit()
    with pytest.raises(RuntimeError):
        estate.freeze([op(wave="replacement")], confirmation=digest, execute=True)
    estate.publish("b")
    with pytest.raises(RuntimeError):
        estate.freeze(confirmation=digest, execute=True)


def test_history_only_no_other_install_observed_is_not_single_workspace_proof():
    estate = Estate()
    estate.observed.append(Row(workspace_id="22"))
    assert estate.freeze()[op()["ledger_key"]]["requires_confirmation"]
    estate.observed = TimeoutError()
    assert estate.freeze()[op()["ledger_key"]]["requires_confirmation"]


def test_no_maintenance_no_inventory_dependency():
    estate = Estate()
    assert estate.freeze([]) == {} and not estate.queries
    estate.writers = [writer("11")]
    estate.publish()
    proof = estate.freeze([op(kind="PAUSE_WRITER_JOB")], execute=True)
    assert next(iter(proof.values()))["basis"] == "lineage"
    assert not any("workspaces_latest" in q for q in estate.queries)


@pytest.mark.parametrize("members", [None, (), ("c.s.t", "c.other.t")])
def test_schema_key_alone_or_cross_schema_members_cannot_authorize_po(members):
    estate = Estate()
    po = dict(op("c.s", ex.OP_DISABLE_PO, None), full_name=None, po_members=members)
    with pytest.raises(RuntimeError, match="schema PO"):
        estate.freeze([po], execute=True)
    assert not estate.queries


@pytest.mark.parametrize("ws", ["22", None, "bogus"])
@pytest.mark.parametrize("kind", ["PAUSE_JOB", "PAUSE_WRITER_JOB", "STOP_STREAM_JOB", "STOP_PIPELINE"])
def test_no_override_of_foreign_conflicting_or_malformed_actor(ws, kind):
    estate = Estate()
    estate.writers = [writer("11"), writer(ws)]
    estate.streams = [Row(full_name="c.s.t", type="DLT" if kind == "STOP_PIPELINE" else "STRUCTURED_STREAMING",
                          role="WRITE", job_or_pipeline_id="42", actor_workspace_id=ws,
                          entity_type="PIPELINE" if kind == "STOP_PIPELINE" else "JOB")]
    estate.publish()
    with pytest.raises(RuntimeError):
        estate.freeze([op(kind=kind)], confirmation="true", execute=True)
    with pytest.raises(RuntimeError):
        estate.admit()


@pytest.mark.parametrize("change", ["target", "receipt", "pending", "scope", "duplicate"])
def test_action_requires_current_matching_sources(change):
    estate = Estate()
    if change == "target":
        estate.actors[0]["actor_id"] = "43"
        estate.publish()
    elif change == "receipt":
        estate.manifest[0]["producer_compaction"] = None
    elif change == "pending":
        estate.manifest[0]["operation_id"] = "profile:x"
    elif change == "duplicate":
        estate.manifest.append(estate.manifest[0])
    else:
        estate.actors[0]["full_name"] = "c.s.u"
        estate.publish()
    with pytest.raises(RuntimeError):
        estate.freeze(execute=True)


def test_multiple_digest_bulk_and_audited_deletion_remain_scoped():
    estate = Estate()
    estate.inventory = []
    estate.actors.append(Row(estate.actors[0], full_name="c.s.u"))
    estate.publish()
    ops = [op(), op("c.s.u")]
    pending = estate.freeze(ops)
    tokens = [p["origin_digest"] for p in pending.values()]
    assert len(set(tokens)) == 2
    with pytest.raises(RuntimeError):
        estate.freeze(ops, tokens[0], True)
    proof = estate.freeze(ops, ";".join(reversed(tokens)), True)
    for o in ops:
        estate.audit.append(Row(full_name=o["full_name"], plan_run_id="p", wave_id="w",
                                detail=json.dumps(dict(ledger_key=o["ledger_key"], target_id="42",
                                                       origin=proof[o["ledger_key"]]))))
    assert estate.admit() == {"42"}
    estate.audit.pop()
    with pytest.raises(RuntimeError):
        estate.admit()


def test_verified_local_ledger_confirmation_cannot_survive_origin_drift():
    estate = Estate()
    estate.inventory = []
    key = op()["ledger_key"]
    digest = estate.freeze()[key]["origin_digest"]
    approved = estate.freeze(confirmation=digest, execute=True)[key]
    ledger = dict(op(), scope="TABLE", dry_run=False, status="FROZEN", verified_at=datetime(2026, 12, 13),
                  target_kind="JOB", operation_id="x", original_json="{}", resource_key='["11","JOB","42"]',
                  evidence=json.dumps(dict(ledger_key=key, workspace_id="11", origin=approved)))
    assert estate.admit([ledger]) == {"42"}
    for patch in (dict(status="FREEZE_PENDING"), dict(dry_run=True), dict(evidence=None),
                  dict(resource_key='["12","JOB","42"]'), dict(wave_id="other")):
        with pytest.raises(RuntimeError):
            estate.admit([dict(ledger, **patch)])
    estate.writers = [writer("22")]
    estate.publish()
    with pytest.raises(RuntimeError):
        estate.admit([ledger])
