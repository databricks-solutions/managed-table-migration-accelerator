"""H3.1/W03: execute the notebook restore cells with the real worker and recording edges."""

from concurrent.futures import Future, as_completed
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest

import migration.cycles  # load the real UTC decoder before installing the fixture's cycle reader
from migration import actions as ax, audit, executor as ex, lifecycle as lc
from migration import operation_receipts as receipts
from migration import producer_evidence as pe, restore_scope as rs
from migration import resource_claims, scoping as sc, telemetry as tm, workload_recovery
from .test_operational_outcomes import Spark as ReceiptStore
from .test_workload_platform import MS, REF, _schema
from .test_workload_recovery import MAINT, OTHER, PIPE, PO, STREAM, WRITER, freeze, local, worker  # noqa: F401


NOTEBOOKS = Path(__file__).resolve().parents[2] / "notebooks"
CONVERTED = REF + timedelta(seconds=2)
NOW = REF + timedelta(seconds=5)
DETAILS = {"compaction": "compaction_sources", "stream": "streaming_plan", "writer": "writer_sources"}


def _pool(max_workers):
    """Keep the notebook's worker on the SQLite connection's thread."""
    def submit(fn, *args):
        f = Future()
        f.set_result(fn(*args))
        return f

    return nullcontext(NS(submit=submit))


def _cells(name, start, end=None):
    path = NOTEBOOKS / f"{name}.py"
    src = path.read_text(encoding="utf-8")
    first = src.index(start)
    imports = "\n".join(line for line in src.splitlines() if line.startswith("from migration import "))
    return compile(imports + "\n" + src[first:src.index(end, first) if end else None], str(path), "exec")


class Edge:
    def __init__(self, db, ws):
        self.db, self.ws = db, ws
        self.retired, self.legacy, self.alters = [], [], []
        self.params = dict(job_id="12", job_run_id="81", current_workspace_id="wrong",
                           receipt_workspace_id="7", receipt_task_key="unfreeze_verify", receipt_task_run_id="91",
                           receipt_execution_count="1", receipt_repair_count="0", receipt_stage="unfreeze")
        self.receipts = ReceiptStore()
        self.converted_at = CONVERTED
        self.proofs = {}
        self.live = Mock()
        self.members = ["c.s.m"]
        self.po = {"c.s.m": True, "c.s.n": True}
        self.telemetry = Mock()
        self.ns = dict(
            spark=db, dbutils=NS(widgets=NS(get=self.params.get)), display=Mock(),
            MANIFEST_CATALOG="c", MANIFEST_SCHEMA="s", PLAN_RUN_ID="new", WAVE_ID="w",
            TARGET_SCHEMA="", OPERATOR="operator", PARALLELISM=1, WORKSPACE_ID="wrong",
            POLICY=ex.POLICY_PREFER_PO, RESTORE_PRIOR_STATE=True, REASON="incident",
            _now=lambda: NOW, _q=lambda x: x, TM=self.telemetry,
            ThreadPoolExecutor=_pool, as_completed=as_completed,
        )
        db.db.execute("CREATE TABLE table_manifest "
                      "(full_name, catalog, schema, table_name, state, operation_id, state_revision)")
        for name in ("m", "n", "t", "u"):
            db.db.execute("INSERT INTO table_manifest VALUES (?, 'c', 's', ?, 'CONVERTED', NULL, 3)",
                          ("c.s." + name, name))
            db.insert("audit_log", [dict(full_name="c.s." + name, action="CONVERT", phase="SUCCESS",
                                         end_time=CONVERTED, plan_run_id="old", wave_id="wave")])
            self.proofs["c.s." + name] = dict(
                full_name="c.s." + name, conversion_cycle_id=f"cycle-{name}", uc_table_id=f"id-{name}",
                operation_id="convert:attempt", plan_run_id="old", wave_id="wave",
                start_time=REF + timedelta(seconds=1), end_time=CONVERTED, pre_convert_version=7,
                pre_convert_num_files=2, pre_convert_size_bytes=10)
        for column in (*pe.COLUMNS, "conversion_cycle_id", "last_operation_id"):
            db.db.execute(f"ALTER TABLE table_manifest ADD COLUMN {column}")
        db.db.execute("UPDATE table_manifest SET conversion_cycle_id='cycle-' || table_name")
        for column in ("action_kind", "target_kind", "target_id", "full_name", "scope"):
            db.db.execute(f"ALTER TABLE migration_actions ADD COLUMN {column}")
        for kind, table in DETAILS.items():
            db.db.execute(f"CREATE TABLE {table} ({','.join(pe.DETAIL_KEYS[kind])})")
        # The receipt adapter emulates only its own insert-only MERGE. Verification
        # SELECTs must hit the worker's real ledger, including the stored evidence.
        original, create, drop = db.sql, db.createDataFrame, db.dropTempView

        def create_frame(data, schema):
            if "receipt_id" in data[0]:
                return self.receipts.createDataFrame(data, schema)
            return create(data, schema)

        def drop_view(view):
            if view.startswith("_receipts_"):
                return self.receipts.catalog.dropTempView(view)
            return drop(view)

        db.createDataFrame, db.dropTempView = create_frame, drop_view

        def sql(statement, *args, **kwargs):
            if "operation_receipts" in statement:
                return self.receipts.sql(statement, *args, **kwargs)
            statement = statement.replace("`c`.`s`.`freeze_ledger`", "ledger")
            if statement.startswith("ALTER SCHEMA"):
                self.alters.append(statement)
                ws.schemas.get.return_value = (_schema("DISABLE", "DISABLE") if "DISABLE" in statement
                                                else _schema("INHERIT", "ENABLE"))
                return
            for table in ("table_manifest", *DETAILS.values()):
                statement = statement.replace("c.s." + table, table)
            result = original(statement, *args, **kwargs)
            if "FROM c.s.audit_log" in statement and "end_time" in statement:
                for row in result.collect():
                    for field in ("end_time", "converted_at"):
                        if row.get(field):
                            row[field] = datetime.fromisoformat(row[field])
            return result

        db.sql = sql
        ws.schemas = NS(get=Mock(return_value=_schema("INHERIT", "ENABLE")))
        ws.tables = NS(get=lambda full_name: NS(full_name=full_name, table_type="EXTERNAL",
                                               table_id="id-" + full_name.split(".")[-1]))
        ws.get_workspace_id = Mock(return_value=7)
        ws.jobs.run.start_time = MS + 5001

    def seal_details(self):
        for name, in self.db.db.execute("SELECT full_name FROM table_manifest"):
            details = {kind: [dict(r) for r in self.db.db.execute(
                f"SELECT * FROM {table} WHERE full_name=?", (name,))] for kind, table in DETAILS.items()}
            for kind in pe.KINDS:
                proof = pe.receipt("a" * 32, True, kind=kind, details=details.get(kind),
                                   actors=details["compaction"] if kind == "writer" else None)
                assert proof.startswith("OK:")
                self.db.db.execute(f"UPDATE table_manifest SET producer_{kind}=? WHERE full_name=?", (proof, name))

    def job_action(self, op):
        for key in (op["action_key"], ex.paired_action_key(op)):
            self.db.db.execute("UPDATE migration_actions SET action_kind=?, target_kind=?, target_id=?, "
                               "full_name=?, scope=? WHERE action_key=?",
                               (key.split("|")[0], op["target_kind"], op["target_id"],
                                op["full_name"], op["scope"], key))

    def freeze(self, *ops):
        audit.set_run_context(job_id="11", job_run_id="80")
        for op in ops:
            self.job_action(op)
            if op["op_kind"] == ex.OP_PAUSE_JOB:
                self.db.insert("compaction_sources", [dict(full_name=op["full_name"], actor_kind="JOB",
                                                           actor_id=op["target_id"], catalog="c", schema="s")])
        self.seal_details()
        rows = [dict(op, plan_run_id="old", wave_id="wave") for op in ops]
        result = freeze(worker((self.db, self.ws)), *rows)
        self.ws.jobs.effects.clear()
        self.alters.clear()
        return result

    def state(self, name, state, owner=None):
        self.db.db.execute("UPDATE table_manifest SET state=?, operation_id=? WHERE full_name=?",
                           (state, owner, name))

    def not_started(self, name, state):
        self.state(name, state)
        self.proofs.pop(name)
        self.db.db.execute("UPDATE table_manifest SET conversion_cycle_id=NULL WHERE full_name=?", (name,))
        self.db.db.execute("UPDATE audit_log SET phase='SKIPPED', end_time=NULL "
                           "WHERE action='CONVERT' AND full_name=?", (name,))

    def quiescent(self, *names):
        rs.require_quiescent(self.db, "c", "s", self.ws,
                             {n: ("c", "s") for n in names}, {n: self.converted_at for n in names})

    def forward(self, execute=True):
        audit.set_run_context(job_id=self.params["job_id"], job_run_id=self.params["job_run_id"])
        self.ns.update(CONFIRM_EXECUTE=execute)
        exec(_cells("05b_unfreeze_verify", "# MAGIC ## Select "), self.ns)

    def execution(self):
        return receipts.execution(self.ns["dbutils"])

    def outcome(self):
        worker = self.execution()
        checker = dict(worker, task_key="check_outcome", task_run_id="99",
                       worker_task="unfreeze_batch" if worker["task_key"] == "unfreeze_one_wave"
                       else "unfreeze_verify") if worker else None
        return receipts.read_outcome(self.db, "c", "s", checker, "unfreeze")

    def records(self, kind):
        return [r for r in self.receipts.rows()
                if r["job_run_id"] == self.params["job_run_id"] and r["receipt_kind"] == kind]

    def rollback(self, *names):
        audit.set_run_context(job_id=self.params["job_id"], job_run_id=self.params["job_run_id"])
        self.claim = Mock(operation_id="rollback:ours")
        self.permits = {}
        for name in names:
            self.state(name, "ROLLING_BACK", self.claim.operation_id)

        def verify(targets):
            for name in targets:
                row = self.db.db.execute("SELECT operation_id FROM table_manifest WHERE full_name=?",
                                         (name,)).fetchone()
                if not row or row[0] != "rollback:ours" or name not in names:
                    raise lc.ClaimConflict("lost rollback claim")

        def consume(targets, key):
            verify(targets)
            if key in self.permits:
                raise lc.ClaimConflict("effect already dispatched")
            self.permits[key] = set(targets)

        self.claim.verify_targets.side_effect = verify
        self.claim.consume_effect.side_effect = consume
        self.ns.update(
            _rollback_operation=self.claim.operation_id, claim=self.claim,
            _successful={n: ("c", "s") for n in names}, _restore_plan={},
            _ok_rows=[dict(full_name=n, catalog="c", schema="s") for n in names],
            end_by_table={n: self.converted_at for n in names},
        )
        self.rollback_cell()

    def rollback_cell(self):
        exec(_cells("06_rollback", "def _verify_rollback_scope(", "# MAGIC ## Reconcile finalize"), self.ns)


@pytest.fixture
def edge(local, monkeypatch):
    e = Edge(*local)
    monkeypatch.setattr(migration, "cycles", NS(
        read_cycles=lambda spark, c, s, names: {n: dict(e.proofs[n]) for n in names if n in e.proofs},
        require_live=e.live), raising=False)
    monkeypatch.setattr(audit, "_RUN_CONTEXT", {})
    monkeypatch.setattr(ex, "workspace_client", lambda: e.ws)
    monkeypatch.setattr(sc, "read_wave_members", lambda *args: (e.members, [("c", "s")]))
    monkeypatch.setattr(sc, "read_detail_by_full_name", lambda *args: {
        "c.s.m": [dict(actor_kind="JOB", actor_id="42", operation_class="VACUUM")]})
    monkeypatch.setattr(ex, "read_effective_po_for_table", lambda w, name: e.po.get(name))
    monkeypatch.setattr(ex, "read_po_enabled_for_table", lambda spark, name, **kw: e.po.get(name))
    monkeypatch.setattr(ax, "merge_action_rows", lambda spark, c, s, rows: e.retired.extend(rows))
    for name in ("mark_unfrozen", "mark_rolled_back", "set_job_pause_status", "set_writer_job_paused",
                 "start_job", "enable_po"):
        monkeypatch.setattr(ex, name, Mock(side_effect=lambda *a, _name=name, **kw: e.legacy.append(_name)))
    original = workload_recovery.Workloads.__init__

    def configure(self, *args, **kwargs):
        kwargs.setdefault("now", lambda: NOW)
        original(self, *args, **dict(kwargs, attempts=1))

    monkeypatch.setattr(workload_recovery.Workloads, "__init__", configure)
    yield e
    e.receipts.db.close()
    assert not e.legacy


def test_preview_is_audited_without_changing_the_ledger_actions_or_platform(edge):
    edge.freeze(MAINT)
    before = edge.db.read(), edge.db.claim(), edge.db.action(MAINT, True)
    edge.forward(execute=False)
    assert before == (edge.db.read(), edge.db.claim(), edge.db.action(MAINT, True))
    assert not edge.retired and not edge.ws.jobs.effects
    event = edge.db.log()[-1]
    assert event["phase"] == "SKIPPED" and event["operation_id"] is None
    assert event["job_run_id"] == "81" and "resource_key" in event["detail"]
    assert edge.telemetry.finish.call_args.kwargs["counts"]["verified"] == 0
    item, = edge.records("RESULT")
    assert edge.outcome() == item["outcome"] == "NO_OP" and item["reason"] == "dry_run"
    assert item["operation_id"] is item["conversion_cycle_id"] is None and not edge.records("VERIFICATION")


@pytest.mark.parametrize("other_state,other_po,retire", [
    ("CONVERTED", True, True), ("VALIDATED", True, True), ("BLOCKED", True, False),
    ("DRY_RUN_OK", True, False), ("CONVERTED", None, False), ("CONVERTED", False, False),
])
def test_replan_keeps_all_original_job_obligations_and_retires_only_if_safe(
        edge, other_state, other_po, retire):
    edge.freeze(MAINT, OTHER)
    if other_state in ("BLOCKED", "DRY_RUN_OK"):
        edge.not_started("c.s.n", other_state)
    else:
        edge.state("c.s.n", other_state)
    edge.po["c.s.n"] = other_po
    edge.forward()
    edge.ws.get_workspace_id.assert_called_once()
    assert {row["status"] for row in edge.db.read()} == {"UNFROZEN"}
    assert edge.db.claim()["status"] == "UNFROZEN"
    assert edge.db.action(MAINT, True) == edge.db.action(OTHER, True) == "DONE"
    assert len(edge.ws.jobs.effects) == (0 if retire else 1)
    assert {r["full_name"] for r in edge.retired} == ({"c.s.m", "c.s.n"} if retire else set())
    if retire:
        assert "VACUUM" in next(r for r in edge.retired if r["full_name"] == "c.s.m")["title"]
    assert edge.db.log()[-1]["job_id"] == "12" and edge.db.log()[-1]["job_run_id"] == "81"
    edge.params.update(job_run_id="82", receipt_task_run_id="92")
    edge.forward()
    assert edge.telemetry.finish.call_args.args[0] == tm.OUTCOME_NOOP
    assert edge.outcome() == "NO_OP" and not edge.records("RESULT")


def test_same_schema_unrelated_actor_does_not_block_a_mixed_role_job(edge):
    edge.freeze(MAINT, WRITER)
    # The unrelated sibling and PO in another schema both carry unresolved legacy evidence.
    edge.db.insert("ledger", [dict(full_name="c.s.t", scope="TABLE", catalog="c", schema="s",
                                  target_id="other", op_kind="PAUSE_JOB", status="FROZEN", dry_run=False),
                              dict(scope="SCHEMA", catalog="c", schema="b", op_kind="DISABLE_PO",
                                   status="FROZEN", dry_run=False)])
    edge.state("c.s.t", "CONVERTING", "convert:other")
    edge.forward()
    assert len(edge.ws.jobs.effects) == 1 and not edge.retired
    assert edge.db.action(WRITER, True) == "DONE"


@pytest.mark.parametrize("source", ["compaction", "writer", "stream", "actions", "ledger"])
def test_other_wave_job_duty_resumes_without_extending_selection(edge, source):
    edge.freeze(MAINT)
    edge.state("c.s.n", "DRY_RUN_OK")
    if source == "compaction":
        edge.db.insert("compaction_sources", [dict(full_name="c.s.n", actor_kind="JOB", actor_id="42",
                                                   catalog="c", schema="s")])
    elif source == "writer":
        edge.db.insert("writer_sources", [dict(full_name="c.s.u", writer_class="SCHEDULED_JOB", entity_id="42",
                                               actor_workspace_id="7", entity_type="JOB")])
    elif source == "stream":
        edge.db.insert("streaming_plan", [dict(full_name="c.s.t", type="STRUCTURED_STREAMING", role="READ",
                                               job_or_pipeline_id="42", actor_workspace_id="7", entity_type="JOB")])
    elif source == "actions":
        edge.job_action(WRITER)
    else:
        edge.db.insert("ledger", [dict(OTHER, status="UNFROZEN", dry_run=False,
                                       resource_key=edge.db.read()[0]["resource_key"])])
    edge.seal_details()
    edge.forward()
    assert not edge.retired and [e[0] for e in edge.ws.jobs.effects] == ["update"]
    assert edge.db.action(MAINT, True) == "DONE" and edge.db.action(WRITER, True) == "OPEN"
    assert len(edge.ns["results"]) == 1 and edge.db.claim()["status"] == "UNFROZEN"


@pytest.mark.parametrize("defect", ["compaction", "stream", "writer", "receipt", "stale", "actions"])
def test_incomplete_evidence_resumes_instead_of_retiring(edge, defect):
    edge.freeze(MAINT)
    if defect in DETAILS:
        edge.db.db.execute(f"ALTER TABLE {DETAILS[defect]} RENAME TO unavailable")
    elif defect == "receipt":
        edge.db.db.execute("UPDATE table_manifest SET producer_writer=NULL WHERE full_name='c.s.m'")
    elif defect == "actions":
        edge.db.db.execute("UPDATE migration_actions SET target_id=NULL WHERE action_key=?", (MAINT["action_key"],))
    else:
        edge.db.db.execute("UPDATE compaction_sources SET actor_id='43'")
    edge.forward()
    assert not edge.retired and [e[0] for e in edge.ws.jobs.effects] == ["update"]
    assert edge.db.claim()["status"] == "UNFROZEN"


def test_retirement_isolation_matches_exact_local_group_before_and_after_restore(edge):
    edge.freeze(MAINT, OTHER)
    edge.db.insert("streaming_plan", [dict(full_name="c.s.t", type="DLT", role="WRITE",
                                           job_or_pipeline_id="42", actor_workspace_id="7", entity_type="PIPELINE")])
    edge.db.insert("writer_sources", [dict(full_name="c.s.u", writer_class="SCHEDULED_JOB", entity_id="42",
                                           actor_workspace_id="8", entity_type="JOB")])
    edge.seal_details()
    for completed in (False, True):
        if completed:
            edge.forward()
            assert len(edge.retired) == 2
        rows = edge.db.read()
        assert rs.retirement_isolated(edge.db, "c", "s", rows, 7)
        assert not rs.retirement_isolated(edge.db, "c", "s", rows[:1], 7)
        assert not rs.retirement_isolated(edge.db, "c", "s", rows, 8)


@pytest.mark.parametrize("defect", ["claim", "ledger", "action_id", "missing_duty"])
def test_completed_group_requires_current_matching_retirement_proof(edge, defect):
    edge.freeze(MAINT)
    edge.forward()
    rows = edge.db.read()
    assert rs.retirement_isolated(edge.db, "c", "s", rows, 7)
    if defect == "claim":
        edge.db.resources.db.execute("UPDATE claims SET restore_operation_id='other' WHERE status='UNFROZEN'")
    elif defect == "ledger":
        edge.db.db.execute("UPDATE ledger SET restore_verified_at=NULL")
    elif defect == "action_id":
        edge.db.db.execute("UPDATE migration_actions SET action_id='other' WHERE action_key=?", (MAINT["action_key"],))
    else:
        edge.db.db.execute("UPDATE compaction_sources SET actor_id='43'")
        edge.seal_details()
    assert not rs.retirement_isolated(edge.db, "c", "s", rows, 7)


@pytest.mark.parametrize("state,owner", [("CONVERTING", None), ("ROLLING_BACK", None),
                                         ("DRY_RUN_OK", "convert:other"), (None, None)])
@pytest.mark.parametrize("schema_wide", [True, False])
def test_inflight_or_ambiguous_sibling_blocks_only_a_dependent_group(edge, state, owner, schema_wide):
    edge.freeze(*([PO] if schema_wide else [MAINT, OTHER]))
    edge.state("c.s.n", state, owner)
    with pytest.raises(RuntimeError, match="inspect|active|ambiguous"):
        edge.forward()
    assert not edge.ws.jobs.effects and not edge.alters and not edge.retired
    assert {r["status"] for r in edge.db.read()} == {"FROZEN"}
    assert edge.db.log()[-1]["phase"] in ("SKIPPED", "FAILED")


@pytest.mark.parametrize("defect", ["workspace", "job", "run", "foreign", "legacy", "pin", "missing",
                                    "duplicate", "orphan", "failed"])
def test_unknown_or_claimed_work_is_not_a_clean_noop(edge, defect):
    edge.freeze(MAINT)
    if defect in ("workspace", "foreign"):
        edge.ws.get_workspace_id.return_value = None if defect == "workspace" else 8
    elif defect in ("job", "run"):
        edge.params["job_id" if defect == "job" else "job_run_id"] = ""
    elif defect == "legacy":
        edge.db.db.execute("UPDATE ledger SET resource_key=NULL, operation_id=NULL, verified_at=NULL")
    elif defect == "failed":
        edge.db.db.execute("UPDATE ledger SET status='FAILED'")
    elif defect == "missing":
        edge.db.db.execute("UPDATE table_manifest SET full_name='other' WHERE full_name='c.s.m'")
    elif defect == "duplicate":
        edge.db.db.execute("INSERT INTO table_manifest SELECT * FROM table_manifest WHERE full_name='c.s.m'")
    elif defect == "orphan":
        edge.db.resources.db.execute("UPDATE claims SET operation_id='other' WHERE status='FROZEN'")
    else:
        resource_claims.ResourceStore(edge.db, "c", "s").pin(edge.db.claim(), "conversion")
    before = edge.db.read()
    with pytest.raises(RuntimeError, match="inspect|claim|identity"):
        edge.forward()
    assert edge.db.read() == before and not edge.ws.jobs.effects and not edge.retired
    assert edge.telemetry.finish.call_args.args[0] == tm.OUTCOME_FAILED


def test_live_owner_appearing_after_intent_prevents_platform_write(edge):
    edge.freeze(WRITER)
    edge.members = ["c.s.u"]
    original = audit.append_audit_rows

    def interrupt(*args):
        original(*args)
        if args[3][0]["phase"] == "STARTED":
            edge.state("c.s.u", "CONVERTING", "convert:late")

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(audit, "append_audit_rows", interrupt)
        with pytest.raises(RuntimeError):
            edge.forward()
    assert not edge.ws.jobs.effects and edge.db.claim()["status"] == "RESTORE_PENDING"
    assert edge.db.action(WRITER, True) == "IN_PROGRESS"
    assert edge.telemetry.finish.call_args.kwargs["counts"]["pending"] == 1


@pytest.mark.parametrize("op", [WRITER, PO])
@pytest.mark.parametrize("drift", ["table", "claim", "ledger"])
def test_forward_rechecks_after_last_platform_get(edge, op, drift):
    edge.freeze(op)
    edge.members = ["c.s.u"]

    def interrupt():
        if drift == "table":
            edge.state("c.s.u", "CONVERTING", "convert:late")
        elif drift == "claim":
            edge.db.resources.db.execute("UPDATE claims SET restore_operation_id='lost' WHERE status='RESTORE_PENDING'")
        else:
            edge.db.db.execute("UPDATE ledger SET action_key='another'")

    if op == PO:
        get = edge.ws.schemas.get
        get.side_effect = lambda **kw: interrupt() or get.return_value
    else:
        read = edge.ws.jobs.raw_job
        edge.ws.jobs.raw_job = lambda **kw: interrupt() or read(**kw)
    with pytest.raises(RuntimeError):
        edge.forward()
    assert not edge.ws.jobs.effects and not edge.alters
    assert edge.db.read()[0]["status"] == "RESTORE_PENDING" and edge.db.action(op, True) == "IN_PROGRESS"


@pytest.mark.parametrize("rollback", [False, True])
@pytest.mark.parametrize("drift", ["none", "table", "receipt", "ledger", "stamp"])
def test_restart_checkpoint_is_durable_before_second_get_and_cannot_mask_drift(edge, rollback, drift):
    edge.freeze(STREAM)
    edge.members = ["c.s.t"]
    jobs = edge.ws.jobs
    read = jobs.raw_job
    seen = []

    def after_start(**kwargs):
        if jobs.effects == [("start", 42)]:
            seen.append(edge.db.read()[0]["restart_id"])
            jobs.ids = (31,)
            if drift == "table":
                edge.state("c.s.t", "CONVERTING", "convert:late")
            elif drift == "receipt":
                edge.db.db.execute("UPDATE ledger SET restart_id='32'")
            elif drift == "ledger":
                edge.db.db.execute("UPDATE ledger SET notes='changed'")
            elif drift == "stamp":
                edge.db.db.execute("UPDATE ledger SET updated_at=?", ((NOW + timedelta(minutes=1)).isoformat(),))
        return read(**kwargs)

    jobs.raw_job = after_start
    with (nullcontext() if drift == "none" else pytest.raises(RuntimeError)):
        if rollback:
            edge.rollback("c.s.t")
        else:
            edge.forward()
    assert seen == ["31"]
    if drift == "none":
        assert [e[0] for e in jobs.effects] == ["start", "update"]
        assert edge.db.read()[0]["status"] == ("ROLLED_BACK" if rollback else "UNFROZEN")
    else:
        assert jobs.effects == [("start", 42)]
        assert edge.db.read()[0]["status"] == "RESTORE_PENDING"


@pytest.mark.parametrize("reentry", [False, True])
@pytest.mark.parametrize("drift", ["table", "ledger"])
def test_forward_rechecks_before_success_on_fresh_and_reentry(edge, reentry, drift):
    edge.freeze(STREAM)
    edge.members = ["c.s.t"]
    jobs = edge.ws.jobs
    if reentry:
        with pytest.raises(RuntimeError):
            edge.forward()
        edge.params["job_run_id"] = "82"
        jobs.ids = (31,)
    else:
        start = jobs.run_now

        def start_live(**kwargs):
            jobs.ids = (31,)
            return start(**kwargs)

        jobs.run_now = start_live

    def run(run_id):
        if run_id == 81:
            return NS(run_id=81, job_id=12, status=NS(state="TERMINATED"))
        assert run_id == 31
        if drift == "table":
            edge.state("c.s.t", "ROLLING_BACK", "rollback:late")
        else:
            edge.db.db.execute("UPDATE ledger SET notes='changed'")
        return jobs.run

    jobs.get_run = run
    with pytest.raises(RuntimeError):
        edge.forward()
    assert [e[0] for e in jobs.effects] == ["start", "update"]
    assert edge.db.action(STREAM, True) == "IN_PROGRESS" and edge.db.claim()["status"] == "RESTORE_PENDING"
    assert edge.db.log()[-1]["phase"] == "FAILED"


def test_retirement_rechecks_other_duties_before_completion(edge):
    edge.freeze(MAINT)
    read = edge.ws.jobs.raw_job

    def new_duty(**kwargs):
        edge.job_action(WRITER)
        return read(**kwargs)

    edge.ws.jobs.raw_job = new_duty
    with pytest.raises(RuntimeError):
        edge.forward()
    assert not edge.retired and not edge.ws.jobs.effects
    assert edge.db.claim()["status"] == "RESTORE_PENDING" and edge.db.action(MAINT, True) == "IN_PROGRESS"


def test_rollback_owner_loss_at_verification_cannot_close_actions(edge):
    edge.freeze(WRITER)
    read = edge.ws.jobs.raw_job

    def during_verify(**kwargs):
        if edge.ws.jobs.effects:
            edge.state("c.s.u", "ROLLING_BACK", "rollback:other")
        return read(**kwargs)

    edge.ws.jobs.raw_job = during_verify
    with pytest.raises(lc.ClaimConflict):
        edge.rollback("c.s.u")
    assert edge.db.claim()["status"] == "RESTORE_PENDING" and edge.db.action(WRITER, True) == "IN_PROGRESS"


def test_pending_is_failed_after_persistence_and_rechecked_without_replay(edge):
    edge.freeze(STREAM)
    edge.members = ["c.s.t"]
    with pytest.raises(RuntimeError, match="pending|inspect"):
        edge.forward()
    assert edge.db.read()[0]["status"] == "RESTORE_PENDING"
    assert edge.db.log()[-1]["phase"] == "FAILED" and edge.db.action(STREAM, True) == "IN_PROGRESS"
    assert edge.telemetry.finish.call_args.kwargs["counts"]["pending"] == 1
    original, = edge.db.read()
    failed, = edge.records("RESULT")
    assert edge.outcome() == failed["outcome"] == "FAILED" and not edge.records("VERIFICATION")
    assert failed["operation_id"] == original["restore_operation_id"]
    assert failed["conversion_cycle_id"] == "cycle-t"
    edge.ws.jobs.ids = (31,)
    edge.params["job_run_id"] = "82"
    job = edge.ws.jobs.get_run
    edge.ws.jobs.get_run = lambda run_id: (NS(run_id=81, job_id=12, status=NS(state="TERMINATED"))
                                          if run_id == 81 else job(run_id=run_id))
    edge.forward()
    assert edge.db.action(STREAM, True) == "DONE" and edge.db.read()[0]["status"] == "UNFROZEN"
    assert [effect[0] for effect in edge.ws.jobs.effects] == ["start", "update"]
    proof, = edge.records("VERIFICATION")
    assert proof["operation_id"] == original["restore_operation_id"] and proof["job_run_id"] == "82"
    detail = json.loads(proof["detail"])
    assert detail["restore_job_run_id"] == "81" and detail["restart_id"] == "31"
    assert edge.outcome() == "SUCCEEDED"


def test_recheck_will_not_close_a_restart_predating_a_later_conversion(edge):
    edge.freeze(STREAM)
    edge.members = ["c.s.t"]
    with pytest.raises(RuntimeError):
        edge.forward()
    edge.db.insert("audit_log", [dict(full_name="c.s.t", action="CONVERT", phase="SUCCESS",
                                      end_time=NOW + timedelta(hours=1))])
    edge.proofs["c.s.t"]["end_time"] = NOW + timedelta(hours=1)
    edge.ws.jobs.ids = (31,)
    edge.params["job_run_id"] = "82"
    edge.ws.jobs.get_run = Mock()
    with pytest.raises(RuntimeError):
        edge.forward()
    edge.ws.jobs.get_run.assert_not_called()
    assert edge.db.action(STREAM, True) == "IN_PROGRESS" and edge.db.claim()["status"] == "RESTORE_PENDING"


def test_pending_preview_describes_verification_not_a_second_start(edge, capsys):
    edge.freeze(STREAM)
    edge.members = ["c.s.t"]
    with pytest.raises(RuntimeError):
        edge.forward()
    before = edge.db.read(), list(edge.ws.jobs.effects)
    capsys.readouterr()
    edge.params.update(job_run_id="82", receipt_task_run_id="92")
    edge.forward(execute=False)
    assert "verification only" in capsys.readouterr().out
    assert edge.telemetry.finish.call_args.kwargs["counts"]["pending"] == 1
    assert (edge.db.read(), edge.ws.jobs.effects) == before
    assert edge.outcome() == "NO_OP" and not edge.records("VERIFICATION")


def test_legacy_unverified_success_does_not_mask_an_outstanding_restart(edge):
    edge.freeze(STREAM)
    edge.members = ["c.s.t"]
    edge.db.db.execute("UPDATE ledger SET status='UNFROZEN', resource_key=NULL, operation_id=NULL")
    with pytest.raises(RuntimeError):
        edge.forward()
    assert not edge.ws.jobs.effects


def test_schema_po_restore_is_verified_before_table_retirement(edge, monkeypatch):
    edge.freeze(MAINT, PO)
    observed = []

    def po(workspace, name):
        observed.append(edge.db.claim(PO)["status"])
        return True

    monkeypatch.setattr(ex, "read_effective_po_for_table", po)
    edge.forward()
    assert observed and set(observed) == {"UNFROZEN"}
    assert len(edge.alters) == 1 and "INHERIT" in edge.alters[0]
    assert len(edge.retired) == 1 and not edge.ws.jobs.effects


def test_prior_failed_freeze_can_restore_even_when_convert_never_started(edge):
    edge.ws.jobs.ids = (11,)
    assert not edge.freeze(WRITER)[0]["verified"]
    edge.members = ["c.s.u"]
    edge.not_started("c.s.u", "BLOCKED")
    edge.ws.jobs.ids = ()
    edge.ws.jobs.get_run = Mock(return_value=NS(run_id=80, job_id=11, status=NS(state="TERMINATED")))
    edge.forward()
    assert len(edge.ws.jobs.effects) == 1 and edge.db.claim()["status"] == "UNFROZEN"


def test_forward_does_not_abandon_a_terminal_ledger_before_claim_closeout(edge, monkeypatch):
    edge.freeze(WRITER)
    edge.members = ["c.s.u"]
    transition = resource_claims.ResourceStore.transition

    def interrupt(store, record, status, **kwargs):
        if status == "UNFROZEN":
            raise RuntimeError("interrupted")
        return transition(store, record, status, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(resource_claims.ResourceStore, "transition", interrupt)
        with pytest.raises(RuntimeError):
            edge.forward()
    assert edge.db.read()[0]["status"] == "UNFROZEN" and edge.db.claim()["status"] == "RESTORE_PENDING"
    edge.params["job_run_id"] = "82"
    edge.ws.jobs.get_run = Mock(return_value=NS(run_id=81, job_id=12, status=NS(state="TERMINATED")))
    edge.forward()
    assert len(edge.ws.jobs.effects) == 1 and edge.db.claim()["status"] == "UNFROZEN"


@pytest.mark.parametrize("after_forward", [False, True])
def test_exact_rollback_consumes_h1_permission_for_the_complete_group_once(edge, after_forward):
    edge.freeze(MAINT, OTHER)
    if after_forward:
        edge.forward()
        assert all(r["verified_at"].tzinfo is timezone.utc for r in edge.ns["_selected"])
        edge.params["job_run_id"] = "82"
    selected = {r["ledger_key"]: r for r in edge.db.read()}
    edge.rollback("c.s.m", "c.s.n")
    assert edge.ns["_restore_plan"] == selected
    assert len(edge.ws.jobs.effects) == 1 and edge.db.claim()["status"] == "ROLLED_BACK"
    assert {r["status"] for r in edge.db.read()} == {"ROLLED_BACK"}
    assert ("restore_intent",) in edge.permits
    assert any(key[0] == "restore" and names == {"c.s.m", "c.s.n"} for key, names in edge.permits.items())
    with pytest.raises(lc.ClaimConflict):
        edge.rollback_cell()  # The original rollback owner still holds the tables.
    edge.claim.operation_id = "other"
    with pytest.raises(lc.ClaimConflict):
        edge.rollback_cell()
    assert len(edge.ws.jobs.effects) == 1


def test_rollback_leaves_a_completed_earlier_cycle_alone(edge):
    edge.freeze(MAINT)
    edge.forward()
    edge.converted_at = NOW + timedelta(hours=2)
    edge.proofs["c.s.m"].update(start_time=NOW + timedelta(hours=1), end_time=edge.converted_at,
                                conversion_cycle_id="new")
    edge.rollback("c.s.m")
    assert not edge.ws.jobs.effects and not edge.permits
    assert edge.db.claim()["status"] == "UNFROZEN"


def test_pending_exact_receipt_cannot_verify_an_earlier_restart_after_reconversion(edge):
    edge.freeze(STREAM)
    with pytest.raises(RuntimeError, match="pending"):
        edge.rollback("c.s.t")
    edge.converted_at = NOW + timedelta(hours=2)
    edge.params["job_run_id"] = "82"
    edge.ws.jobs.ids = (31,)
    job = edge.ws.jobs.get_run
    edge.ws.jobs.get_run = lambda run_id: (NS(run_id=81, job_id=12, status=NS(state="TERMINATED"))
                                          if run_id == 81 else job(run_id=run_id))
    with pytest.raises(RuntimeError):
        edge.rollback("c.s.t")
    assert edge.db.action(STREAM, True) == "IN_PROGRESS" and edge.db.claim()["status"] == "RESTORE_PENDING"


@pytest.mark.parametrize("running", [True, False])
def test_rollback_checklist_only_credits_a_proven_restart(edge, running):
    edge.freeze(STREAM)
    start = edge.ws.jobs.run_now

    def run_now(**kwargs):
        result = start(**kwargs)
        if running:
            edge.ws.jobs.ids = (31,)
        return result

    edge.ws.jobs.run_now = run_now
    if running:
        edge.rollback("c.s.t")
        assert edge.ns["restored_targets_by_table"] == {"c.s.t": {'["7","JOB","42"]'}}
        assert edge.db.claim()["status"] == "ROLLED_BACK"
    else:
        with pytest.raises(RuntimeError, match="pending"):
            edge.rollback("c.s.t")
        assert not edge.ns["restored_targets_by_table"]
        assert edge.db.claim()["status"] == "RESTORE_PENDING"
        assert edge.db.action(STREAM, True) == "IN_PROGRESS" and edge.db.log()[-1]["phase"] == "FAILED"
        assert edge.telemetry.finish.call_args.args[0] == tm.OUTCOME_FAILED


@pytest.mark.parametrize("defect", ["partial", "failed_sibling", "owner", "identity", "pin"])
def test_exact_rollback_refuses_partial_or_ambiguous_groups(edge, defect):
    edge.freeze(*([PO] if defect == "failed_sibling" else [MAINT, OTHER]))
    names = ["c.s.m"] if defect in ("partial", "failed_sibling") else ["c.s.m", "c.s.n"]
    if defect == "failed_sibling":
        edge.state("c.s.n", "ROLLING_BACK", "rollback:ours")
    if defect == "owner":
        edge.db.db.execute("UPDATE ledger SET operation_id=NULL")
    if defect == "identity":
        edge.ws.get_workspace_id.return_value = None
    if defect == "pin":
        resource_claims.ResourceStore(edge.db, "c", "s").pin(edge.db.claim(), "convert")
    with pytest.raises(RuntimeError):
        edge.rollback(*names)
    assert not edge.ws.jobs.effects and not edge.alters
    assert {r["status"] for r in edge.db.read()} == {"FROZEN"}


def test_rollback_claim_loss_between_restart_and_schedule_resume_leaves_pending(edge):
    edge.freeze(STREAM)
    start = edge.ws.jobs.run_now

    def lose(**kwargs):
        result = start(**kwargs)
        edge.state("c.s.t", "ROLLING_BACK", "another")
        return result

    edge.ws.jobs.run_now = lose
    with pytest.raises(RuntimeError):
        edge.rollback("c.s.t")
    assert edge.ws.jobs.effects == [("start", 42)]
    assert edge.db.claim()["status"] == "RESTORE_PENDING"
    assert not edge.ns["restored_targets_by_table"]


@pytest.mark.parametrize("phase", [None, "SKIPPED", "STARTED", "FAILED", "SUCCESS"])
def test_only_an_unstarted_conversion_has_forward_abort_recovery(edge, phase):
    edge.freeze(WRITER)
    edge.members = ["c.s.u"]
    edge.not_started("c.s.u", "BLOCKED")
    if phase:
        edge.db.insert("audit_log", [dict(full_name="c.s.u", action="CONVERT", phase=phase,
                                          created_at=CONVERTED)])
    if phase in (None, "SKIPPED"):
        edge.forward()
        assert edge.db.claim()["status"] == "UNFROZEN"
        assert not edge.db.log()[-1].get("conversion_cycle_id")
    else:
        with pytest.raises(RuntimeError):
            edge.forward()
        assert not edge.ws.jobs.effects and edge.db.claim()["status"] == "FROZEN"


@pytest.mark.parametrize("fault", ["unproven", "plan", "wave", "late_freeze", "future_end", "replaced"])
def test_restoring_a_migrated_table_needs_its_actual_conversion(edge, fault):
    edge.freeze(STREAM)
    edge.members = ["c.s.t"]
    proof = edge.proofs["c.s.t"]
    if fault == "unproven":
        edge.proofs.clear()
    elif fault == "late_freeze":
        proof["start_time"] = REF - timedelta(minutes=1)
    elif fault == "future_end":
        proof["end_time"] = NOW + timedelta(seconds=1)
    elif fault == "replaced":
        edge.live.side_effect = RuntimeError("unknown table")
    else:
        proof[{"plan": "plan_run_id", "wave": "wave_id"}[fault]] = "other"
    with pytest.raises(RuntimeError):
        edge.forward()
    assert not edge.ws.jobs.effects and edge.db.claim()["status"] == "FROZEN"


@pytest.mark.parametrize("field", ["conversion_cycle_id", "uc_table_id", "operation_id"])
@pytest.mark.parametrize("pending", [False, True])
def test_same_timestamp_is_not_a_conversion_identity(edge, field, pending):
    if pending:
        edge.freeze(STREAM)
        name = "c.s.t"
        edge.members = [name]
        with pytest.raises(RuntimeError):
            edge.forward()
        edge.ws.jobs.ids = (31,)
        edge.ws.jobs.get_run = Mock()
    else:
        edge.freeze(MAINT)
        name = "c.s.m"
        edge.forward()
    prior = edge.db.read()
    before = list(edge.ws.jobs.effects)
    edge.proofs[name][field] = "new"
    edge.params["job_run_id"] = "82"
    with pytest.raises(RuntimeError):
        edge.forward() if pending else edge.rollback(name)
    assert edge.db.read() == prior and edge.ws.jobs.effects == before
    if pending:
        edge.ws.jobs.get_run.assert_not_called()


def test_forward_binds_each_logical_table_to_its_own_cycle(edge):
    edge.freeze(MAINT, OTHER)
    edge.forward()
    for row in edge.db.read():
        proof = edge.proofs[row["full_name"]]
        binding = json.loads(row["evidence"])["conversion_cycles"][row["full_name"]]
        for k in ("uc_table_id", "conversion_cycle_id", "operation_id"):
            assert binding[k] == proof[k]
        events = [e for e in edge.db.log() if e["operation_id"] == row["restore_operation_id"]
                  and e["full_name"] == row["full_name"]]
        assert [e["phase"] for e in events] == ["STARTED", "SUCCESS"]
        assert all(e["conversion_cycle_id"] == proof["conversion_cycle_id"]
                   and e["uc_table_id"] == proof["uc_table_id"] for e in events)


@pytest.mark.parametrize("rollback", [False, True])
def test_cycle_change_after_restore_intent_prevents_the_first_post(edge, rollback):
    edge.freeze(WRITER)
    edge.members = ["c.s.u"]
    read = edge.ws.jobs.raw_job

    def drift(**kwargs):
        edge.proofs["c.s.u"]["conversion_cycle_id"] = "other"
        return read(**kwargs)

    edge.ws.jobs.raw_job = drift
    with pytest.raises(RuntimeError):
        if rollback:
            edge.rollback("c.s.u")
        else:
            edge.forward()
    assert edge.db.claim()["status"] == "RESTORE_PENDING"
    assert not edge.ws.jobs.effects


@pytest.mark.parametrize("fault", ["active", "not_paused", "unknown", "pinned", "partial", "writer_only",
                                   "incomplete", "wrong_cycle", "wrong_workspace", None])
def test_pre_rollback_requires_idle_complete_stream_groups_without_stopping_them(edge, fault):
    edge.freeze(STREAM, WRITER)
    jobs = edge.ws.jobs
    if fault == "active":
        jobs.ids = (101,)
    if fault == "not_paused":
        jobs.blocks["schedule"]["pause_status"] = "UNPAUSED"
    if fault == "unknown":
        jobs.list_runs = Mock(side_effect=TimeoutError())
    if fault == "pinned":
        resource_claims.ResourceStore(edge.db, "c", "s").pin(edge.db.claim(), "convert")
    if fault == "incomplete":
        edge.db.db.execute("UPDATE ledger SET operation_id='other' WHERE full_name='c.s.u'")
    if fault == "wrong_cycle":
        edge.proofs["c.s.t"]["wave_id"] = "other"
    if fault == "wrong_workspace":
        edge.ws.get_workspace_id.return_value = 8
    before = edge.db.read(), edge.db.claim(), edge.db.log()
    names = {"partial": ["c.s.t"], "writer_only": ["c.s.u"]}.get(fault, ["c.s.t", "c.s.u"])
    with pytest.raises(RuntimeError) if fault else nullcontext():
        edge.quiescent(*names)
    assert before == (edge.db.read(), edge.db.claim(), edge.db.log())
    assert not jobs.effects


def test_manually_paused_and_idle_required_even_after_verified_forward_restart(edge):
    edge.freeze(STREAM)
    edge.members = ["c.s.t"]
    jobs = edge.ws.jobs
    start = jobs.run_now
    jobs.run_now = lambda **kw: setattr(jobs, "ids", (31,)) or start(**kw)
    edge.forward()
    jobs.effects.clear()
    with pytest.raises(RuntimeError, match="stop|quiesc"):
        edge.quiescent("c.s.t")
    jobs.ids = ()
    with pytest.raises(RuntimeError):
        edge.quiescent("c.s.t")
    jobs.blocks["schedule"]["pause_status"] = "PAUSED"
    edge.quiescent("c.s.t")
    assert not jobs.effects
    edge.db.db.execute("UPDATE audit_log SET phase='FAILED' WHERE action='RESTART_STREAM' AND phase='SUCCESS'")
    with pytest.raises(RuntimeError):
        edge.quiescent("c.s.t")


def test_pre_rollback_requires_pipeline_idle_without_stopping_it(edge):
    del edge.ws.api_client
    pipeline = edge.ws.pipelines.get.return_value
    pipeline.state, pipeline.latest_updates = "IDLE", []
    assert edge.freeze(PIPE)[0]["verified"]
    edge.quiescent("c.s.t")
    pipeline.state = "RUNNING"
    with pytest.raises(RuntimeError):
        edge.quiescent("c.s.t")
    edge.ws.pipelines.stop.assert_not_called()


def test_schema_po_uses_only_the_conversions_bracketed_by_its_freeze(edge):
    edge.freeze(PO)
    edge.proofs["c.s.n"].update(plan_run_id="historical", start_time=REF - timedelta(days=2),
                                end_time=REF - timedelta(days=1))
    for name in ("c.s.t", "c.s.u"):
        edge.not_started(name, "DRY_RUN_OK")
    edge.forward()
    assert edge.db.claim(PO)["status"] == "UNFROZEN"
    evidence = json.loads(edge.db.read()[0]["evidence"])
    assert list(evidence["conversion_cycles"]) == ["c.s.m"]
    edge.rollback("c.s.m")
    assert edge.db.claim(PO)["status"] == "ROLLED_BACK"


def test_stream_on_a_superseded_cycle_is_not_a_quiescence_receipt(edge):
    edge.freeze(STREAM)
    edge.members = ["c.s.t"]
    jobs = edge.ws.jobs
    start = jobs.run_now
    jobs.run_now = lambda **kw: setattr(jobs, "ids", (31,)) or start(**kw)
    edge.forward()
    jobs.effects.clear()
    edge.converted_at = NOW + timedelta(hours=2)
    edge.proofs["c.s.t"].update(start_time=NOW + timedelta(hours=1), end_time=edge.converted_at,
                                conversion_cycle_id="new")
    with pytest.raises(RuntimeError):
        edge.quiescent("c.s.t")
    assert not jobs.effects


def test_pre_rollback_rechecks_cycle_after_the_last_workload_read(edge):
    edge.freeze(STREAM)
    read = edge.ws.jobs.raw_job

    def drift(**kwargs):
        edge.proofs["c.s.t"]["conversion_cycle_id"] = "different"
        return read(**kwargs)

    edge.ws.jobs.raw_job = drift
    with pytest.raises(RuntimeError):
        edge.quiescent("c.s.t")
    assert edge.db.claim()["status"] == "FROZEN" and not edge.ws.jobs.effects


def test_maintenance_only_rollback_checks_group_without_stopping_the_job(edge):
    edge.freeze(MAINT)
    edge.quiescent("c.s.m")
    edge.ws.jobs.ids = (101,)
    with pytest.raises(RuntimeError):
        edge.quiescent("c.s.m")
    assert not edge.ws.jobs.effects
