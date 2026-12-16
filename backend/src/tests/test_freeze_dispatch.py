"""W01–W03: execute 03c with SQLite control tables and recording workspace services."""

from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest
import yaml

import migration
from migration import actions as ax, audit, coverage as cov, executor as ex, gate_eval as ge
from migration import resource_claims as rc, scoping as sc, telemetry as tm, workload_recovery
from .test_workload_platform import _schema
from .test_workload_recovery import MAINT, OTHER, PO, WRITER, freeze, local, origins, restore, worker  # noqa: F401
from .test_workload_restore_edges import _pool


BACKEND = Path(__file__).resolve().parents[2]
NOTEBOOK = BACKEND / "notebooks" / "03c_freeze.py"
CONFIRMATION = "confirm_maintenance_workspace"


def _origins(spark, catalog, schema, ops, *, workspace_id, confirmation, execute, logger=print):
    return {k: dict(v, requires_confirmation=False) for k, v in origins(ops).items()}


class Edge:
    def __init__(self, control, ws):
        self.db, self.ws = control, ws
        self.params = dict(manifest_catalog="c", manifest_schema="s", plan_run_id="p", wave_id="w",
                           target_schema="", parallelism="1", operator="operator", job_id="11",
                           job_run_id="80", current_workspace_id="999", confirm_maintenance_workspace="")
        self.authorize = Mock(side_effect=_origins)
        self.telemetry = Mock()
        self.coverage = Mock(return_value=[])
        self.alters = []
        ws.get_workspace_id = Mock(return_value=7)
        ws.jobs.get = Mock(wraps=ws.jobs.get)
        ws.api_client.do = Mock(wraps=ws.api_client.do)
        ws.schemas = NS(get=Mock(return_value=_schema("INHERIT", "ENABLE")))
        db = control.db
        db.execute("CREATE TABLE table_manifest "
                   "(full_name, catalog, schema, table_name, state, operation_id, state_revision)")
        db.execute("CREATE TABLE wave_plan (plan_run_id, wave_id, full_name, catalog, schema)")
        for name in ("m", "n", "u"):
            db.execute("INSERT INTO table_manifest VALUES (?, 'c', 's', ?, 'DRY_RUN_OK', NULL, 3)",
                       ("c.s." + name, name))
            db.execute("INSERT INTO wave_plan VALUES ('p', ?, ?, 'c', 's')",
                       ("w" if name == "m" else "other", "c.s." + name))
        fields = "scope catalog schema table_name full_name target_kind target_id".split()
        for col in [*fields, "phase", "action_kind", "title", "plan_run_id", "wave_id"]:
            db.execute(f"ALTER TABLE migration_actions ADD COLUMN {col}")
        for op in (MAINT, OTHER, PO, WRITER):
            for post, key in enumerate((op["action_key"], ex.paired_action_key(op))):
                db.execute(f"UPDATE migration_actions SET {', '.join(k+'=?' for k in fields)}, "
                           "phase=?, action_kind=?, status=? WHERE action_key=?",
                           [*(op[k] for k in fields), "POST_CONVERT" if post else "PRE_CONVERT",
                            key.split("|")[0], "OBSOLETE" if op == PO else "OPEN", key])
        original = control.sql

        def sql(statement, *args, **kwargs):
            if statement.startswith("ALTER SCHEMA"):
                self.alters.append(statement)
                ws.schemas.get.return_value = _schema("DISABLE", "DISABLE")
                return
            return original(statement.replace("c.s.table_manifest", "table_manifest")
                            .replace("c.s.wave_plan", "wave_plan"), *args, **kwargs)

        control.sql = sql
        control.table = lambda name: sql(f"SELECT * FROM {name}")

    def status(self, op, status):
        self.db.db.execute("UPDATE migration_actions SET status=? WHERE action_key IN (?,?)",
                           (status, op["action_key"], ex.paired_action_key(op)))

    def run(self, execute=True):
        self.params["confirm_execute"] = str(execute).lower()
        widgets = NS(get=self.params.get, text=Mock(), dropdown=Mock())
        ns = dict(dbutils=NS(widgets=widgets), spark=self.db, display=Mock(), F=Mock(), ThreadPoolExecutor=_pool)
        src = NOTEBOOK.read_text(encoding="utf-8")
        # Skip only workspace bootstrap and use the thread-local recording pool.
        code = src[:src.index("import os\n")] + src[src.index("import json\n"):]
        code = code.replace("from concurrent.futures import ThreadPoolExecutor", "")
        code = code.replace("from pyspark.sql import functions as F", "")
        exec(compile(code, str(NOTEBOOK), "exec"), ns)
        return ns


@pytest.fixture
def edge(local, monkeypatch):
    edge = Edge(*local)
    monkeypatch.setattr(migration, "actor_origin", NS(freeze_origins=edge.authorize), raising=False)
    monkeypatch.setattr(audit, "_RUN_CONTEXT", {})
    monkeypatch.setattr(ex, "workspace_client", lambda: edge.ws)
    monkeypatch.setattr(ex, "ensure_freeze_ledger_table", lambda *args: "c.s.freeze_ledger")
    monkeypatch.setattr(ax, "ensure_actions_table", lambda *args: "c.s.migration_actions")
    monkeypatch.setattr(audit, "ensure_audit_table", lambda *args: "c.s.audit_log")
    monkeypatch.setattr(rc, "ensure_resource_claims_table", Mock())
    monkeypatch.setattr(sc, "read_wave_members", lambda *args: (
        [r["full_name"] for r in edge.db.sql("SELECT * FROM wave_plan WHERE wave_id='w'").collect()],
        [("c", "s")]))
    monkeypatch.setattr(sc, "read_detail_by_full_name", lambda *args: {})
    monkeypatch.setattr(tm, "start", lambda *args: edge.telemetry)
    monkeypatch.setattr(ge, "ensure_gate_eval_table", Mock())
    monkeypatch.setattr(ge, "try_append_gate_eval_rows", Mock(return_value=True))
    monkeypatch.setattr(cov, "evaluate_wave_coverage", edge.coverage)
    init = workload_recovery.Workloads.__init__

    def configure(self, *args, **kwargs):
        init(self, *args, **dict(kwargs, attempts=1))

    monkeypatch.setattr(workload_recovery.Workloads, "__init__", configure)
    return edge


@pytest.mark.parametrize("job", ["job_03c_freeze", "job_11b_bulk_freeze"])
def test_human_confirmation_is_blank_by_default_and_explicitly_forwarded(job):
    spec = yaml.safe_load((BACKEND / "resources" / f"{job}.yml").read_text())["resources"]["jobs"][job]
    assert [p["default"] for p in spec["parameters"] if p["name"] == CONFIRMATION] == [""]
    task = spec["tasks"][0] if job == "job_03c_freeze" else spec["tasks"][1]["for_each_task"]["task"]
    assert task["notebook_task"]["base_parameters"][CONFIRMATION] == "{{job.parameters." + CONFIRMATION + "}}"


def test_wave_scopes_jobs_exactly_and_po_by_schema(edge):
    edge.status(PO, "OPEN")
    edge.params[CONFIRMATION] = "human-token"
    edge.run()
    assert {row["ledger_key"] for row in edge.db.read()} == {MAINT["ledger_key"], PO["ledger_key"]}
    assert all(ex.verified_freeze(row, 7) and row["plan_run_id"] == "p" and row["wave_id"] == "w"
               for row in edge.db.read())
    assert edge.db.action(OTHER) == "OPEN"
    assert len(edge.ws.jobs.effects) == len(edge.alters) == 1
    assert edge.authorize.call_args_list[0].kwargs["workspace_id"] == 7
    assert edge.authorize.call_args_list[0].kwargs["confirmation"] == "human-token"
    assert edge.coverage.call_args.kwargs["workspace_id"] == 7
    assert edge.telemetry.finish.call_args.kwargs["counts"]["verified"] == 2


def test_schema_groups_roles_and_warns_before_the_job_lookup(edge, capsys):
    edge.params.update(plan_run_id="", wave_id="", target_schema="c.s")
    get = edge.ws.jobs.get

    def check_banner(**kwargs):
        assert "WILL BE PAUSED" in capsys.readouterr().out
        return get(**kwargs)

    edge.ws.jobs.get = check_banner
    edge.run()
    assert get.call_count == len(edge.ws.jobs.effects) == 1
    assert len(edge.db.read()) == 3 and len({r["operation_id"] for r in edge.db.read()}) == 1
    assert all(r["plan_run_id"] is None and r["wave_id"] is None for r in edge.db.read())


def test_any_stale_or_foreign_actor_prevents_every_probe_and_dispatch(edge):
    edge.params.update(plan_run_id="", wave_id="", target_schema="c.s")

    def stale(*args, **kwargs):
        assert {o["ledger_key"] for o in args[3]} == {o["ledger_key"] for o in (MAINT, OTHER, WRITER)}
        raise RuntimeError("foreign actor")

    edge.authorize.side_effect = stale
    with pytest.raises(RuntimeError, match="foreign actor"):
        edge.run()
    edge.ws.jobs.get.assert_not_called()
    edge.ws.api_client.do.assert_not_called()
    assert not edge.db.read() and not edge.db.log()


def test_origin_must_still_be_current_when_writer_banner_finishes(edge, monkeypatch):
    edge.params.update(plan_run_id="", wave_id="", target_schema="c.s")

    def enrich_banner(*args):
        edge.authorize.side_effect = RuntimeError("stale producer")
        return {}

    monkeypatch.setattr(sc, "read_detail_by_full_name", enrich_banner)
    with pytest.raises(RuntimeError):
        edge.run()
    edge.ws.jobs.get.assert_not_called()
    edge.ws.api_client.do.assert_not_called()


def test_ambiguous_preview_shows_confirmation_but_never_snapshots_the_job(edge, capsys):
    def ambiguous(*args, **kwargs):
        kwargs.get("logger", print)("confirm_maintenance_workspace=exact-token")
        return {MAINT["ledger_key"]: dict(workspace_decision="pending", origin_digest="digest",
                                          requires_confirmation=True)}

    edge.authorize.side_effect = ambiguous
    edge.run(execute=False)
    output = capsys.readouterr().out.lower()
    assert "exact-token" in output and "pending" in output
    edge.ws.jobs.get.assert_not_called()
    edge.ws.api_client.do.assert_not_called()
    assert not edge.db.read() and edge.db.action(MAINT) == "OPEN"


def test_known_preview_persists_only_planned_and_audit(edge):
    edge.run(execute=False)
    edge.ws.jobs.get.assert_not_called()
    assert [r["status"] for r in edge.db.read()] == ["PLANNED"]
    assert [r["phase"] for r in edge.db.log()] == ["SKIPPED"]
    assert not edge.ws.jobs.effects and not edge.db.claim() and edge.db.action(MAINT) == "OPEN"


@pytest.mark.parametrize("field", ["job_id", "job_run_id", "workspace_id", "wave_id", "plan_run_id"])
def test_invalid_provenance_and_partial_pins_fail_before_lookups(edge, field):
    if field == "workspace_id":
        edge.ws.get_workspace_id.return_value = None
    else:
        edge.params.update({field: "", "target_schema": "c.s"})
    with pytest.raises((ValueError, RuntimeError)):
        edge.run()
    edge.ws.jobs.get.assert_not_called()
    assert not edge.ws.jobs.effects


@pytest.mark.parametrize("change", [
    "UPDATE table_manifest SET operation_id='another' WHERE table_name='m'",
    "UPDATE table_manifest SET state_revision=5 WHERE table_name='m'",
    "UPDATE wave_plan SET wave_id='w' WHERE full_name='c.s.n'",
    "UPDATE migration_actions SET status='OBSOLETE' WHERE full_name='c.s.m'",
])
def test_late_scope_drift_before_effect_is_refused(edge, change):
    edge.db.after_merge = lambda: edge.db.db.execute(change)
    with pytest.raises(RuntimeError):
        edge.run()
    assert not edge.ws.jobs.effects


def test_po_rechecks_sibling_table_operation_after_intent(edge):
    edge.status(MAINT, "OBSOLETE")
    edge.status(PO, "OPEN")
    edge.db.after_merge = lambda: edge.db.db.execute(
        "UPDATE table_manifest SET operation_id='another' WHERE table_name='n'")
    with pytest.raises(RuntimeError):
        edge.run()
    assert not edge.alters
    assert edge.db.read()[0]["status"] == "FREEZE_PENDING"


def test_malformed_action_scope_is_rejected_before_lookup(edge):
    edge.db.db.execute("UPDATE migration_actions SET schema='other' WHERE full_name='c.s.m'")
    with pytest.raises(RuntimeError):
        edge.run()
    edge.ws.jobs.get.assert_not_called()
    edge.ws.api_client.do.assert_not_called()


def test_changed_origin_after_intent_does_not_dispatch(edge):
    def drift(*args, **kwargs):
        rows = _origins(*args, **kwargs)
        if edge.db.read():
            rows[MAINT["ledger_key"]]["origin_digest"] = "changed"
        return rows

    edge.authorize.side_effect = drift
    with pytest.raises(RuntimeError):
        edge.run()
    assert not edge.ws.jobs.effects
    assert edge.db.read()[0]["status"] == "FREEZE_PENDING"


@pytest.mark.parametrize("reply", ["missing", "unverified"])
def test_missing_or_unverified_worker_result_cannot_report_success(edge, monkeypatch, reply):
    def incomplete(self, group, **kwargs):
        return [] if reply == "missing" else [dict(op=group[0], status="FROZEN", verified=False)]

    monkeypatch.setattr(workload_recovery.Workloads, "freeze", incomplete)
    with pytest.raises(RuntimeError):
        edge.run()
    assert edge.telemetry.finish.call_args.args[0] == tm.OUTCOME_FAILED
    assert edge.db.action(MAINT) == "OPEN"


def test_mixed_schema_keeps_only_current_unmigrated_obligations(edge):
    edge.params.update(plan_run_id="", wave_id="", target_schema="c.s")
    edge.db.db.execute("UPDATE table_manifest SET state='VALIDATED' WHERE table_name='n'")
    edge.run()
    assert {r["ledger_key"] for r in edge.db.read()} == {MAINT["ledger_key"], WRITER["ledger_key"]}
    assert edge.db.action(OTHER) == "OPEN" and len(edge.ws.jobs.effects) == 1


def test_failed_verification_is_loud_and_done_reentry_never_replays(edge):
    edge.ws.jobs.ids = (11,)
    with pytest.raises(RuntimeError):
        edge.run()
    assert edge.db.read()[0]["status"] == "FREEZE_PENDING"
    assert edge.db.action(MAINT) == "IN_PROGRESS"
    assert edge.telemetry.finish.call_args.args[0] == tm.OUTCOME_FAILED
    edge.db.db.execute("UPDATE migration_actions SET status='DONE' WHERE action_key=?", (MAINT["action_key"],))
    edge.ws.jobs.ids = ()
    edge.ws.jobs.get_run = Mock(return_value=NS(job_id=11, run_id=80, status=NS(state="TERMINATED")))
    edge.params["job_run_id"] = "81"
    edge.run()
    assert ex.verified_freeze(edge.db.read()[0], 7)
    assert len(edge.ws.jobs.effects) == 1


def _thaw(edge, *ops):
    audit.set_run_context(job_id="11", job_run_id="79")
    agent = worker((edge.db, edge.ws), run="79")
    freeze(agent, *ops)
    restore(agent, edge.db.read())
    edge.db.events.clear()
    edge.ws.jobs.effects.clear()


def test_completed_verified_thaw_can_start_a_new_bracket_audit_first(edge):
    _thaw(edge, MAINT)
    prior = edge.db.read()[0]
    assert prior["status"] == "UNFROZEN" and edge.db.action(MAINT, True) == "DONE"
    ns = edge.run(execute=False)
    assert ns["scope"].prior[prior["ledger_key"]] == prior
    assert edge.db.read() == [prior] and edge.db.action(MAINT) == edge.db.action(MAINT, True) == "DONE"
    edge.db.events.clear()
    edge.run()
    assert edge.db.events.index("SUCCESS") < edge.db.events.index("IN_PROGRESS") < edge.db.events.index("FREEZE_PENDING")
    assert edge.db.action(MAINT) == "DONE" and edge.db.action(MAINT, True) == "IN_PROGRESS"
    assert len(edge.ws.jobs.effects) == 1
    assert edge.db.read()[0]["operation_id"] != prior["operation_id"]


def _rolled_back(edge):
    # 06_rollback after a verified exact restore: ledger ROLLED_BACK, paired actions OBSOLETE (RB-M4).
    _thaw(edge, MAINT)
    edge.db.db.execute("UPDATE ledger SET status='ROLLED_BACK'")
    edge.db.resources.db.execute("UPDATE claims SET status='ROLLED_BACK' WHERE status <> 'REGISTRAR'")
    edge.db.db.execute("UPDATE migration_actions SET status='OBSOLETE' WHERE action_key=?", (ex.paired_action_key(MAINT),))
    return edge.db.read()[0]


def test_verified_rollback_restore_can_start_a_new_bracket_for_a_second_conversion(edge):
    # Live fevm finding: after 06 the restore partner is OBSOLETE, so 03c refused forever and a
    # rolled-back table could never be re-converted through the tooling.
    prior = _rolled_back(edge)
    assert edge.db.action(MAINT) == "DONE" and edge.db.action(MAINT, True) == "OBSOLETE"
    edge.db.events.clear()
    edge.run()
    assert edge.db.events.index("SUCCESS") < edge.db.events.index("IN_PROGRESS") < edge.db.events.index("FREEZE_PENDING")
    assert edge.db.action(MAINT, True) == "IN_PROGRESS" and len(edge.ws.jobs.effects) == 1
    assert edge.db.read()[0]["operation_id"] != prior["operation_id"]


def test_obsolete_partner_after_an_ordinary_thaw_is_never_reopened(edge):
    # Only a verified rollback obsoletes a bracket on purpose; any other OBSOLETE stays retired.
    _thaw(edge, MAINT)
    edge.db.db.execute("UPDATE migration_actions SET status='OBSOLETE' WHERE action_key=?", (ex.paired_action_key(MAINT),))
    with pytest.raises(RuntimeError):
        edge.run()
    assert not edge.ws.jobs.effects and edge.db.action(MAINT, True) == "OBSOLETE"


@pytest.mark.parametrize("damage", ["UPDATE ledger SET restore_verified_at=NULL", "UPDATE ledger SET evidence='{}'"])
def test_unverified_rollback_ledger_never_reopens_an_obsolete_partner(edge, damage):
    _rolled_back(edge)
    edge.db.db.execute(damage)
    with pytest.raises(RuntimeError):
        edge.run()
    assert not edge.ws.jobs.effects and edge.db.action(MAINT, True) == "OBSOLETE"


@pytest.mark.parametrize("state", ["CONVERTED", "VALIDATED", "CLEANED", "CONVERTED_EXTERNAL"])
def test_prior_done_does_not_restart_a_migrated_table(edge, state):
    _thaw(edge, MAINT)
    edge.db.db.execute("UPDATE table_manifest SET state=?", (state,))
    edge.run()
    assert not edge.ws.jobs.effects and edge.db.action(MAINT, True) == "DONE"
    assert edge.db.read()[0]["status"] == "UNFROZEN"


def test_never_reopen_a_manual_done_without_a_verified_ledger(edge):
    edge.status(MAINT, "DONE")
    edge.run()
    assert not edge.ws.jobs.effects and not edge.db.read()
    assert edge.db.action(MAINT) == edge.db.action(MAINT, True) == "DONE"


@pytest.mark.parametrize("damage", [
    "UPDATE ledger SET restore_verified_at=NULL",
    "UPDATE ledger SET original_json='{}'",
    "UPDATE ledger SET evidence='{}'",
    "UPDATE ledger SET operation_id='unrelated'",
])
def test_ambiguous_terminal_ledger_never_reopens_done_bracket(edge, damage):
    _thaw(edge, MAINT)
    edge.db.db.execute(damage)
    with pytest.raises(RuntimeError):
        edge.run()
    assert not edge.ws.jobs.effects and edge.db.action(MAINT) == edge.db.action(MAINT, True) == "DONE"
    assert not edge.db.events


def test_repeated_grouped_bracket_keeps_the_previous_physical_group_intact(edge):
    _thaw(edge, MAINT, OTHER, WRITER)
    edge.params.update(plan_run_id="", wave_id="", target_schema="c.s")
    edge.run()
    assert len(edge.ws.jobs.effects) == 1 and len(edge.db.read()) == 3
    assert all(edge.db.action(op, True) == "IN_PROGRESS" for op in (MAINT, OTHER, WRITER))


def test_new_resource_claim_before_reactivation_leaves_previous_done_actions_alone(edge):
    _thaw(edge, MAINT)

    def competing_worker(**kwargs):
        store = rc.ResourceStore(edge.db, "c", "s")
        store.acquire(rc.resource_key(MAINT, 7), "other-worker", [OTHER["ledger_key"]])

    edge.ws.jobs.get.side_effect = competing_worker
    with pytest.raises(RuntimeError):
        edge.run()
    assert edge.db.action(MAINT) == edge.db.action(MAINT, True) == "DONE"
    assert not edge.ws.jobs.effects
