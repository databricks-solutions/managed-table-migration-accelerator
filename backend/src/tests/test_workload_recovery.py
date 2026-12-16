"""W01–W03: run the control-plane writes against SQLite and the SDK against fakes."""

import hashlib
import json
import sys
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock, patch

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from migration import actions, audit, executor as ex, resource_claims as rc, workload_platform as wp
from .test_ledger_publication import Store
from .test_resource_claims import LocalSQL
from .test_workload_platform import CONT, MS, REF, SCHEDULE, _job, _pipeline, _schema


def op(kind="STOP_STREAM", name="t", target="JOB", tid="42", schema="s"):
    scope = "SCHEMA" if target == "NONE" else "TABLE"
    ref = f"c.{schema}" if scope == "SCHEMA" else f"c.{schema}.{name}"
    key = actions.action_key(kind, ref, tid)
    return ex.freeze_op_for_action(dict(
        action_kind=kind, action_key=key, action_id="id:" + key, target_kind=target, target_id=tid,
        plan_run_id="p", wave_id="w",
        scope=scope, catalog="c", schema=schema, table_name=name, full_name=ref if scope == "TABLE" else None,
    ))


STREAM, WRITER = op(), op("STOP_WRITER_JOB", "u")
MAINT, OTHER = op("FREEZE_COMPACTION", "m"), op("FREEZE_COMPACTION", "n")
PIPE = op(target="PIPELINE", tid="pipe")
PO = op("FREEZE_COMPACTION", None, "NONE", None)
FORWARD, EXACT = ex.POLICY_PREFER_PO, ex.POLICY_ROLLBACK_EXACT


def origins(ops):
    return {o["ledger_key"]: {"workspace_decision": "local", "workspace_id": "7", "requires_confirmation": False,
                              "origin_digest": hashlib.sha256(o["action_key"].encode()).hexdigest()}
            for o in ops}


class Control(Store):
    """Reuse the ledger MERGE and resource registrar adapters from their contract tests."""

    def __init__(self):
        super().__init__()
        self.resources = LocalSQL()
        self.db.execute(f"CREATE TABLE audit_log ({','.join(audit.AUDIT_COLUMN_NAMES)})")
        self.db.execute("""CREATE TABLE migration_actions (
            action_key, action_id, status, resolution, evidence, completed_at, completed_by, updated_at)""")
        self.events = []

    def seed(self, ops):
        for o in ops:
            for key in (o["action_key"], ex.paired_action_key(o)):
                self.db.execute("INSERT INTO migration_actions (action_key,action_id,status) VALUES (?,?,?)",
                                (key, "id:" + key, "OPEN"))

    def action(self, o, post=False):
        key = ex.paired_action_key(o) if post else o["action_key"]
        return self.db.execute("SELECT status FROM migration_actions WHERE action_key=?", (key,)).fetchone()[0]

    def log(self):
        return [dict(r) for r in self.db.execute("SELECT * FROM audit_log")]

    def claim(self, o=STREAM):
        return rc.ResourceStore(self, "c", "s").read(rc.resource_key(o, "7"))

    def read(self):
        rows = super().read()
        for r in rows:
            for k in ("dry_run", "prior_po_enabled"):
                if r[k] is not None:
                    r[k] = bool(r[k])
        return rows

    def createDataFrame(self, data, schema):
        if "audit_id" in data[0]:
            def append(table):
                assert table == "c.s.audit_log"
                self.events.append(data[0]["phase"])
                self.insert("audit_log", data)

            return NS(write=NS(mode=lambda mode: NS(saveAsTable=append)))
        self.events.append(data[0]["status"])
        return super().createDataFrame(data, schema)

    def sql(self, sql, args=()):
        if "migration_resource_claims" in sql:
            return self.resources.sql(sql, args)
        sql = sql.replace("`", "").replace("c.s.audit_log", "audit_log")
        sql = sql.replace("c.s.migration_actions", "migration_actions")
        if sql.strip().startswith("UPDATE migration_actions"):
            self.events.append(sql.split("SET status = '")[1].split("'")[0])
        result = super().sql(sql, args)
        if "FROM c.s.freeze_ledger" in sql:
            for row in result.collect():
                for col, dtype in ex.LEDGER_COLUMNS:
                    if row.get(col) is not None and dtype == "BOOLEAN":
                        row[col] = bool(row[col])
                    if row.get(col) is not None and dtype == "TIMESTAMP":
                        # A raw Spark collect can give us driver-local wall time. Only the
                        # epoch-microsecond projection survives this adapter unchanged.
                        row[col] = (datetime.fromisoformat(row[col]) - timedelta(hours=7)).replace(tzinfo=None)
        return result


@pytest.fixture
def local(monkeypatch):
    monkeypatch.setattr(audit, "_audit_struct_type", lambda: None)
    control = Control()
    control.seed([STREAM, WRITER, MAINT, OTHER, PIPE, PO])
    w = _job({"schedule": SCHEDULE})
    w.pipelines = _pipeline().pipelines
    yield control, w
    control.db.close()
    control.resources.db.close()


def worker(local, run="80", workspace="7", sleep=lambda _: None, attempts=2, now=lambda: REF):
    from migration.workload_recovery import Workloads

    db, w = local
    return Workloads(db, w, "c", "s", workspace_id=workspace, operator="operator",
                     job_run_id=run, attempts=attempts, now=now, sleep=sleep)


def freeze(worker, *ops, execute=True, evidence=None):
    # Allow a distinct proven convert interval before the simulated restart at REF.
    with patch.object(worker, "now", return_value=REF - timedelta(seconds=3)):
        return worker.freeze(list(ops), freeze_run_id="invocation", origin_evidence=(
            origins(ops) if evidence is None else evidence), execute=execute)


def _proofs(rows):
    return {r["full_name"] or "c.s.t": (
        dict(full_name=r["full_name"], conversion_cycle_id="cycle", uc_table_id=r["full_name"],
             operation_id="convert:test", start_time=REF - timedelta(seconds=2), end_time=REF - timedelta(seconds=1),
             plan_run_id=r["plan_run_id"], wave_id=r["wave_id"])
        if r["full_name"] and r["verified_at"] and r["plan_run_id"] else None) for r in rows}


def restore(worker, rows, policy=FORWARD, po=lambda _: False, execute=True, before=None):
    return worker.restore(rows, policy=policy, effective_po=po, execute=execute, before_effect=before,
                          proofs=_proofs(rows))


def test_w01_mixed_roles_one_effect_per_resource_with_durable_intent_and_receipt(local):
    db, w = local
    ops = (STREAM, MAINT, WRITER)
    w.jobs.ids = (11, 12)
    w.jobs.blocks = {"continuous": CONT}
    w.jobs.auto_ids, w.jobs.run.trigger = (31,), "CONTINUOUS"
    update = w.jobs.update

    def dispatch(**kwargs):
        assert {r["status"] for r in db.read()} == {db.claim()["status"]}
        assert {r["phase"] for r in db.log()[-3:]} == {"STARTED"}
        assert all(db.action(o, post=bool(db.claim()["restore_operation_id"])) == "IN_PROGRESS" for o in ops)
        db.events.append("effect")
        update(**kwargs)

    w.jobs.update = dispatch
    agent = worker(local, sleep=lambda _: setattr(w.jobs, "ids", ()))
    frozen = freeze(agent, *ops)
    assert [r["op"] for r in frozen] == list(ops)
    assert all(r["status"] == "FROZEN" and r["verified"] and r["error"] is None for r in frozen)
    assert db.events.index("effect") < db.events.index("SUCCESS") < db.events.index("FROZEN")
    assert [effect[0] for effect in w.jobs.effects] == ["update", "cancel", "cancel"]
    assert db.claim()["ledger_keys"] == sorted(origins(ops))
    rows = db.read()
    assert len(rows) == 3 and len({r["original_json"] for r in rows}) == 1
    prior = json.loads(rows[0]["original_json"])
    assert prior["active_run_ids"] == ["11", "12"] and prior["trigger_type"] == "CONTINUOUS"
    assert all(ex.verified_freeze(r, "7") and r["operation_id"] == db.claim()["operation_id"] for r in rows)
    assert all(db.action(o) == "DONE" and db.action(o, True) == "OPEN" for o in ops)
    get_run = w.jobs.get_run

    def observe(**kwargs):
        if len(w.jobs.effects) == 4 and db.events.count("RESTORE_PENDING") > 1:
            assert {r["restart_id"] for r in db.read()} == {"31"}
        return get_run(**kwargs)

    w.jobs.get_run = observe
    restored = restore(agent, rows, po=lambda _: True)
    assert all(r["status"] == "RESTORED" and r["verified"] and not r["restore"]["retire_job"]
               and r["ledger_row"]["restart_id"] == "31" for r in restored)
    assert all(r["restore_verified_at"] and r["status"] == "UNFROZEN" and
               json.loads(r["original_json"]) == prior for r in db.read())
    assert db.claim()["status"] == "UNFROZEN" and len(w.jobs.effects) == 4
    assert all(db.action(o, True) == "DONE" for o in ops)
    assert len(db.log()) == 12
    for event in db.log() + db.read():
        evidence = json.loads(event.get("detail") or event["evidence"])
        assert evidence["origin"] == origins(ops)[evidence["ledger_key"]]


def test_previews_only_update_planned_and_audit_statements(local):
    db, w = local
    agent = worker(local)
    preview, = freeze(agent, WRITER, execute=False)
    assert not preview["verified"] and preview["status"] == db.read()[0]["status"] == "PLANNED"
    assert not db.resources.writes and not w.jobs.effects and db.action(WRITER) == "OPEN"
    assert json.loads(db.log()[0]["detail"])["statement"] == ex.statement_text(ex.op_statement(WRITER))
    freeze(agent, WRITER)
    before, writes, effects = db.read(), list(db.resources.writes), list(w.jobs.effects)
    freeze(agent, WRITER, execute=False)
    guard = Mock()
    dry, = restore(agent, before, execute=False, before=guard)
    assert dry["status"] == "DRY_RUN" and dry["verified"] is False
    assert db.log()[-1]["phase"] == "SKIPPED"
    assert json.loads(db.log()[-1]["detail"])["statement"] == ex.statement_text(ex.restore_statement(dry["restore"]))
    assert db.read() == before and db.resources.writes == writes and w.jobs.effects == effects
    guard.assert_not_called()


def test_no_original_no_claim_or_assumed_pause(local):
    db, w = local
    w.jobs.list_runs = Mock(side_effect=PermissionError())
    result, = freeze(worker(local), WRITER)
    assert result["status"] == "FAILED" and result["error"] and not result["verified"]
    assert not db.read() and not db.resources.writes and not w.jobs.effects
    assert db.log()[-1]["phase"] == "FAILED" and db.action(WRITER) == "OPEN"


@pytest.mark.parametrize("second,enabled,retired", [
    (OTHER, True, True), (OTHER, False, False), (OTHER, None, False), (OTHER, 1, False),
    (WRITER, True, False),
])
def test_only_exclusively_maintained_groups_retire_and_rollback_reverses_retirement(
        local, second, enabled, retired):
    db, w = local
    agent = worker(local)
    freeze(agent, MAINT, second)
    results = restore(agent, db.read(), po=lambda r: True if r["full_name"] == "c.s.m" else enabled)
    assert all(r["verified"] and r["restore"]["retire_job"] is retired for r in results)
    assert (w.jobs.blocks["schedule"]["pause_status"] == "PAUSED") is retired
    old = db.read()
    guard = Mock()
    exact = restore(agent, old, EXACT, before=guard)
    assert all(r["verified"] and not r["restore"]["retire_job"] for r in exact)
    assert db.claim()["status"] == "ROLLED_BACK" and w.jobs.blocks == {"schedule": SCHEDULE}
    assert len(w.jobs.effects) == 2  # already restored schedules aren't relaunched
    if retired:
        guard.assert_called_once_with(old)
    assert db.read()[0]["operation_id"] == old[0]["operation_id"]
    assert db.read()[0]["restore_operation_id"] != old[0]["restore_operation_id"]


@pytest.mark.parametrize("blocks", [{}, {"schedule": dict(SCHEDULE, pause_status="PAUSED")}])
def test_unscheduled_or_paused_job_is_not_retired_or_unpaused(local, blocks):
    db, w = local
    w.jobs.blocks = blocks
    agent = worker(local)
    freeze(agent, MAINT)
    result, = restore(agent, db.read(), po=lambda _: True)
    assert result["verified"] and not result["restore"]["retire_job"] and not w.jobs.effects


def test_rollback_guard_and_obsolete_after_verified_restore_only(local):
    db, w = local
    agent = worker(local)
    freeze(agent, WRITER)
    before = db.read()

    def guard(group):
        assert group == before and db.claim()["status"] == "RESTORE_PENDING"
        assert db.log()[-1]["phase"] == "STARTED" and db.action(WRITER, True) == "IN_PROGRESS"
        assert len(w.jobs.effects) == 1

    result, = restore(agent, before, EXACT, before=guard)
    assert result["verified"] and db.action(WRITER, True) == "OBSOLETE"
    assert db.read()[0]["status"] == "ROLLED_BACK" and len(w.jobs.effects) == 2


def test_w02_pending_freeze_worker_must_drain_before_verification_no_replay(local):
    db, w = local
    w.jobs.ids = (11, 12)
    wait = Mock()
    pending, = freeze(worker(local, sleep=wait, attempts=3), STREAM)
    assert not pending["verified"] and pending["status"] == "FAILED" and wait.call_count == 2
    assert db.action(STREAM) == "IN_PROGRESS" and db.claim()["status"] == "FREEZE_PENDING"
    assert db.log()[-1]["phase"] == "FAILED"
    old = db.read()[0]
    w.jobs.ids = ()
    w.jobs.get_run = Mock(return_value=NS(run_id=80, state=NS(life_cycle_state="RUNNING")))
    later = worker(local, "81", now=lambda: REF + timedelta(days=100))
    with pytest.raises(RuntimeError):
        freeze(later, STREAM)
    assert db.read()[0] == old
    w.jobs.get_run.return_value.state.life_cycle_state = "TERMINATED"
    done, = freeze(later, STREAM)
    assert done["verified"] and done["ledger_row"]["original_json"] == old["original_json"]
    w.jobs.get_run.assert_called_with(run_id=80)
    assert len(w.jobs.effects) == 3 and db.claim()["status"] == "FROZEN"


@pytest.mark.parametrize("bad", ["missing_run", "missing_start", "wrong_id", "unreadable", "contradictory",
                                  "wrong_origin", "wrong_workspace", "duplicate_start"])
def test_unknown_dispatch_ownership_never_closes_pending_work(local, bad):
    db, w = local
    w.jobs.ids = (11,)
    freeze(worker(local, run=None if bad == "missing_run" else "80"), STREAM)
    w.jobs.ids = ()
    if bad == "missing_start":
        db.db.execute("UPDATE audit_log SET phase='SKIPPED' WHERE phase='STARTED'")
    if bad == "duplicate_start":
        db.db.execute("INSERT INTO audit_log SELECT * FROM audit_log WHERE phase='STARTED'")
    if bad in ("wrong_origin", "wrong_workspace"):
        detail = json.loads(db.log()[0]["detail"])
        detail["origin" if bad == "wrong_origin" else "workspace_id"] = "changed"
        db.db.execute("UPDATE audit_log SET detail=?", (json.dumps(detail),))
    w.jobs.get_run = Mock(return_value=NS(
        run_id=81 if bad == "wrong_id" else 80, status=NS(state="TERMINATED"),
        state=NS(life_cycle_state="RUNNING" if bad == "contradictory" else "TERMINATED")))
    if bad == "unreadable":
        w.jobs.get_run.side_effect = PermissionError()
    with pytest.raises((RuntimeError, ValueError, PermissionError)):
        freeze(worker(local, "81"), STREAM)
    assert db.read()[0]["status"] == "FREEZE_PENDING" and len(w.jobs.effects) == 2


def test_w02_delayed_restart_recovered_from_persisted_id_after_worker_exit(local):
    db, w = local
    agent = worker(local)
    freeze(agent, STREAM)
    verify = wp.verify_restored
    checks = []

    def verifying(*args, **kwargs):
        assert db.read()[0]["restart_id"] == kwargs["restart_id"] == "31"
        checks.append(kwargs["not_before"])
        return verify(*args, **kwargs)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(wp, "verify_restored", verifying)
        pending, = restore(agent, db.read())
        assert pending["error"] and not pending["verified"]
        assert db.claim()["status"] == "RESTORE_PENDING" and db.action(STREAM, True) == "IN_PROGRESS"
        w.jobs.ids = (31,)
        job = w.jobs.get_run
        w.jobs.get_run = lambda run_id: (NS(run_id=80, status=NS(state="TERMINATED"))
                                         if run_id == 80 else job(run_id=run_id))
        later = worker(local, "81", now=lambda: REF + timedelta(seconds=5))
        with pytest.raises((ValueError, RuntimeError)):
            restore(later, db.read(), EXACT)
        w.jobs.run.start_time = MS
        assert not restore(later, db.read())[0]["verified"]
        w.jobs.run.start_time = MS + 1
        done, = restore(later, db.read())
    assert checks and set(checks) == {REF} and done["verified"]
    assert db.read()[0]["status"] == "UNFROZEN" and db.action(STREAM, True) == "DONE"
    assert [x[0] for x in w.jobs.effects] == ["update", "start", "update"]


def test_interrupted_pending_freeze_can_be_verified_then_restored_without_conversion(local):
    db, w = local
    agent = worker(local, run=None)
    w.jobs.ids = (11,)
    freeze(agent, WRITER)
    w.jobs.ids = ()
    result, = restore(agent, db.read())
    assert result["verified"] and db.claim()["status"] == "UNFROZEN"
    assert [x[0] for x in w.jobs.effects] == ["update", "cancel", "update"]


def test_timeout_after_restart_cannot_borrow_latest_run_or_dispatch_twice(local):
    db, w = local
    w.jobs.blocks = {}
    agent = worker(local)
    freeze(agent, STREAM)
    w.jobs.run_now = Mock(side_effect=TimeoutError("ambiguous dispatch"))
    assert not restore(agent, db.read())[0]["verified"]
    w.jobs.ids = (31,)
    assert not restore(agent, db.read())[0]["verified"]
    w.jobs.run_now.assert_called_once()
    assert db.read()[0]["restart_id"] is None and db.claim()["status"] == "RESTORE_PENDING"


def _activate_on_start(w):
    start = w.jobs.run_now

    def activate(**kwargs):
        result = start(**kwargs)
        w.jobs.ids = (result.run_id,)
        return result

    w.jobs.run_now = activate


@pytest.mark.parametrize("failure", ["get", "unpause_ack", "drift"])
def test_restore_persists_receipt_even_if_next_call_fails(local, failure):
    db, w = local
    agent = worker(local)
    freeze(agent, STREAM, WRITER)
    _activate_on_start(w)
    read, update = w.jobs.raw_job, w.jobs.update

    def after_start(**kwargs):
        if w.jobs.ids:
            assert {r["restart_id"] for r in db.read()} == {"31"}
            if failure == "get":
                raise TimeoutError("job settings unavailable")
            if failure == "drift":
                w.jobs.blocks["schedule"]["timezone_id"] = "Europe/Paris"
        return read(**kwargs)

    def lost_ack(**kwargs):
        update(**kwargs)
        raise TimeoutError("lost acknowledgement")

    w.jobs.raw_job, w.jobs.update = after_start, lost_ack
    pending = restore(agent, db.read())
    assert all(r["status"] == "FAILED" and r["ledger_row"]["restart_id"] == "31" for r in pending)
    assert {r["restart_id"] for r in db.read()} == {"31"} and db.claim()["status"] == "RESTORE_PENDING"
    assert json.loads(db.log()[-1]["detail"])["restart_id"] == "31"
    w.jobs.raw_job = read
    before = list(w.jobs.effects)
    verified = failure == "unpause_ack"
    assert all(r["verified"] is verified for r in restore(agent, db.read()))
    assert db.claim()["status"] == ("UNFROZEN" if verified else "RESTORE_PENDING")
    assert w.jobs.effects == before and [e[0] for e in before].count("start") == 1


@pytest.mark.parametrize("drift", [None, "restart_id", "updated_at", "evidence"])
def test_rollback_pending_guard_accepts_only_the_workers_own_checkpoint(local, drift):
    from migration import restore_scope as rs

    db, w = local
    freeze(worker(local), STREAM)
    _activate_on_start(w)
    checkpoints = []

    def before_post():
        checkpoints.append(db.read()[0]["restart_id"])
        if len(checkpoints) == 2 and drift:
            replacement = {"restart_id": "32", "updated_at": (REF + timedelta(seconds=1)).isoformat(),
                           "evidence": json.dumps(dict(json.loads(db.read()[0]["evidence"]), drift=True))}
            db.db.execute(f"UPDATE ledger SET {drift} = ?", (replacement[drift],))
        fence()

    agent = worker((db, rs.RollbackWorkspace(w, before_post)))
    fence = None

    def guard(selected):
        nonlocal fence
        fence = rs.pending_guard(agent, selected)

    result, = restore(agent, db.read(), EXACT, before=guard)
    assert checkpoints == [None, "31"]
    assert result["verified"] is (drift is None)
    assert [e[0] for e in w.jobs.effects] == ["update", "start"] + ([] if drift else ["update"])
    with pytest.raises(RuntimeError):
        fence()  # a guard captured before receipt publication is stale after dispatch


@pytest.mark.parametrize("op", [STREAM, PIPE])
def test_forward_restart_is_history_not_post_rollback_proof(local, op):
    db, w = local
    if op == PIPE:
        del w.api_client
        pipeline = w.pipelines.get.return_value
        pipeline.state, pipeline.latest_updates = "IDLE", []

        def start(**kwargs):
            pipeline.state, pipeline.latest_updates = "RUNNING", [NS(update_id="new", state="RUNNING")]
            return NS(update_id="new")

        w.pipelines.start_update.side_effect = start
    else:
        _activate_on_start(w)
    forward = worker(local)
    assert freeze(forward, op)[0]["verified"]
    assert restore(forward, db.read())[0]["verified"]
    prior, = db.read()
    rollback = worker(local, "81", now=lambda: REF + timedelta(hours=1))
    effect = Mock()
    result, = restore(rollback, [prior], EXACT, before=effect)
    assert not result["verified"] and db.claim(op)["status"] == "UNFROZEN"
    assert db.read() == [prior]
    effect.assert_not_called()
    if op == PIPE:
        w.pipelines.start_update.assert_called_once()
        pipeline.state, pipeline.latest_updates = "IDLE", []

        def restart(**kwargs):
            pipeline.state, pipeline.latest_updates = "RUNNING", [NS(update_id="later", state="RUNNING")]
            update = w.pipelines.get_update.return_value.update
            update.update_id, update.creation_time = "later", MS + 3600001
            return NS(update_id="later")

        w.pipelines.start_update.side_effect = restart
    else:
        assert [e[0] for e in w.jobs.effects] == ["update", "start", "update"]
        w.jobs.ids = ()
        w.jobs.blocks = {"schedule": dict(SCHEDULE, pause_status="PAUSED")}
        w.jobs.run_now = Mock(return_value=NS(run_id=32))
        w.jobs.run.run_id, w.jobs.run.start_time = 32, MS + 3600001
        w.jobs.get_run = Mock(return_value=w.jobs.run)
        _activate_on_start(w)
    result, = restore(rollback, [prior], EXACT, before=effect)
    assert result["verified"] and db.claim(op)["status"] == "ROLLED_BACK"
    effect.assert_called_once()
    closed, = db.read()
    assert closed["restore_operation_id"] != prior["restore_operation_id"]
    assert closed["restart_id"] == ("later" if op == PIPE else "32")
    receipt = json.loads(closed["evidence"])["forward_restart"]
    assert receipt["restart_id"] == prior["restart_id"] and receipt["restore_job_run_id"] == "80"
    assert receipt["restore_operation_id"] == prior["restore_operation_id"]
    assert receipt["restore_started_at"] == prior["restore_started_at"].isoformat()
    assert receipt["restore_verified_at"] == prior["restore_verified_at"].isoformat()
    assert json.loads(db.log()[-1]["detail"])["forward_restart"] == receipt
    if op == PIPE:
        assert w.pipelines.start_update.call_count == 2
    else:
        w.jobs.get_run.assert_called_with(run_id=32)


@pytest.mark.parametrize("change", ["running", "different", "old_start", "drift", "unknown"])
def test_unproven_forward_restart_is_inspection_only_on_exact_rollback(local, change):
    db, w = local
    agent = worker(local)
    _activate_on_start(w)
    freeze(agent, STREAM, WRITER)
    assert all(r["verified"] for r in restore(agent, db.read()))
    before = list(w.jobs.effects)
    if change == "different":
        w.jobs.ids = (32,)
    if change == "old_start":
        w.jobs.run.start_time = MS
    if change == "drift":
        w.jobs.blocks["schedule"]["timezone_id"] = "Europe/Paris"
    if change == "unknown":
        w.jobs.list_runs = Mock(side_effect=TimeoutError())
    rollback = worker(local, "81", now=lambda: REF + timedelta(hours=1))
    effect = Mock()
    assert not any(r["verified"] for r in restore(rollback, db.read(), EXACT, before=effect))
    effect.assert_not_called()
    assert db.claim()["status"] == "UNFROZEN"
    assert {r["restart_id"] for r in db.read()} == {"31"} and w.jobs.effects == before


def test_completion_guard_after_live_proof_before_success_on_fresh_and_recovery(local):
    db, w = local
    agent = worker(local)
    _activate_on_start(w)
    freeze(agent, STREAM)
    selected = db.read()
    effect, checks = Mock(), []
    get_run = w.jobs.get_run
    w.jobs.get_run = Mock(side_effect=get_run)

    def complete(group):
        checks.append(group)
        assert w.jobs.get_run.call_count == len(checks)
        assert db.log()[-1]["phase"] == "STARTED" and db.action(STREAM, True) == "IN_PROGRESS"
        assert db.read()[0]["restart_id"] == "31"
        return len(checks) > 1

    def run(rows):
        return agent.restore(rows, policy=FORWARD, effective_po=lambda _: False, execute=True,
                             before_effect=effect, before_complete=complete, proofs=_proofs(rows))

    with pytest.raises(RuntimeError):
        run(selected)
    pending = db.read()
    assert pending[0]["status"] == "RESTORE_PENDING" and not pending[0]["restore_verified_at"]
    assert run(pending)[0]["verified"] and db.action(STREAM, True) == "DONE"
    effect.assert_called_once_with(selected)
    assert checks == [selected, pending]
    assert [e[0] for e in w.jobs.effects] == ["update", "start", "update"]


def test_no_completion_guard_for_preview_or_failed_verification(local):
    db, _ = local
    agent = worker(local)
    freeze(agent, STREAM)
    complete = Mock()
    for execute in (False, True):
        result, = agent.restore(db.read(), policy=FORWARD, effective_po=lambda _: False,
                                execute=execute, before_complete=complete, proofs=_proofs(db.read()))
        assert not result["verified"]
    complete.assert_not_called()


@pytest.mark.parametrize("failure", ["audit", "lost_audit", "progress", "action_disappears", "lost_owner",
                                     "ledger_drift", "rollback_guard", "drift", "after_guard"])
def test_infrastructure_or_live_change_before_dispatch_never_mutates(local, monkeypatch, failure):
    db, w = local
    agent = worker(local)
    freeze(agent, WRITER)
    before = db.read()
    if failure == "audit":
        monkeypatch.setattr(audit, "append_audit_rows", Mock(side_effect=RuntimeError("audit offline")))
    if failure == "lost_audit":
        monkeypatch.setattr(audit, "append_audit_rows", Mock(return_value=1))
    if failure == "progress":
        monkeypatch.setattr(actions, "set_action_progress", Mock(side_effect=RuntimeError("actions offline")))
    if failure == "action_disappears":
        db.db.execute("UPDATE migration_actions SET status='OBSOLETE' WHERE action_key=?",
                      (ex.paired_action_key(WRITER),))
    if failure in ("lost_owner", "ledger_drift"):
        progress = actions.set_action_progress

        def lose(*args, **kwargs):
            progress(*args, **kwargs)
            if failure == "lost_owner":
                db.resources.db.execute("UPDATE claims SET revision=revision+1")
            else:
                db.db.execute("UPDATE ledger SET operation_id='replaced'")

        monkeypatch.setattr(actions, "set_action_progress", lose)

    def guard(_):
        if failure == "rollback_guard":
            raise RuntimeError("lost H1")
        if failure == "after_guard":
            db.resources.db.execute("UPDATE claims SET revision=revision+1")
        if failure == "drift":
            w.jobs.blocks["schedule"]["timezone_id"] = "Europe/Paris"

    if failure == "drift":
        assert not restore(agent, before, EXACT, before=guard)[0]["verified"]
    else:
        with pytest.raises(RuntimeError):
            restore(agent, before, EXACT, before=guard)
    assert db.claim()["status"] == "RESTORE_PENDING" and len(w.jobs.effects) == 1
    assert db.read()[0]["original_json"] == before[0]["original_json"]
    assert db.action(WRITER, True) != "DONE"


def test_a_stale_action_id_cannot_even_reopen_another_operators_action(local):
    db, w = local
    db.db.execute("UPDATE migration_actions SET action_id='replacement', status='DONE'")
    with pytest.raises(RuntimeError):
        freeze(worker(local), WRITER)
    assert not w.jobs.effects and db.action(WRITER) == "DONE"


def test_replayed_completed_freeze_cannot_replace_a_restorable_original(local):
    db, w = local
    agent = worker(local)
    freeze(agent, MAINT)
    restore(agent, db.read(), po=lambda _: True)
    old_rows, old_claim = db.read(), db.claim()
    with pytest.raises(RuntimeError):
        freeze(agent, MAINT)
    assert db.read() == old_rows and db.claim() == old_claim and len(w.jobs.effects) == 1
    assert restore(agent, old_rows, EXACT)[0]["verified"] and w.jobs.blocks == {"schedule": SCHEDULE}


def test_a_fresh_cycle_gets_new_claim_and_snapshot_after_actions_reopen(local):
    db, w = local
    agent = worker(local)
    freeze(agent, WRITER)
    restore(agent, db.read(), EXACT)
    old = db.read()[0]
    db.db.execute("UPDATE migration_actions SET status='OPEN'")
    w.jobs.blocks = {}
    fresh, = freeze(agent, WRITER)
    new = fresh["ledger_row"]
    assert fresh["verified"] and new["original_json"] != old["original_json"]
    assert new["operation_id"] != old["operation_id"] and new["restore_operation_id"] is None
    assert new["trigger_type"] == "UNSCHEDULED"


def test_wrong_action_key_is_rejected_before_acquiring_a_claim(local):
    db, w = local
    wrong = dict(WRITER, action_key="STOP_WRITER_JOB|c.s.other|42")
    with pytest.raises((RuntimeError, ValueError)):
        freeze(worker(local), wrong)
    assert not db.resources.writes and not w.jobs.effects


def test_restart_receipt_write_failure_is_not_repaired_from_latest_run(local, monkeypatch):
    db, w = local
    agent = worker(local)
    freeze(agent, STREAM)
    publish = ex.publish_ledger_rows

    def write(spark, catalog, schema, rows, **kwargs):
        if rows[0]["restart_id"]:
            raise RuntimeError("receipt not durable")
        publish(spark, catalog, schema, rows, **kwargs)

    monkeypatch.setattr(ex, "publish_ledger_rows", write)
    with pytest.raises(RuntimeError, match="receipt not durable"):
        restore(agent, db.read())
    w.jobs.ids = (31,)
    assert not restore(agent, db.read())[0]["verified"]
    assert db.read()[0]["restart_id"] is None and db.claim()["status"] == "RESTORE_PENDING"
    assert [x[0] for x in w.jobs.effects].count("start") == 1


def test_lost_retirement_prerequisite_cannot_change_pending_intent(local, monkeypatch):
    db, w = local
    agent = worker(local)
    freeze(agent, MAINT, OTHER)
    with monkeypatch.context() as patch:
        patch.setattr(wp, "verify_restored", lambda *a, **kw: False)
        assert not restore(agent, db.read(), po=lambda _: True)[0]["verified"]
    before = db.read()
    with pytest.raises(RuntimeError):
        restore(agent, before, po=lambda r: r["full_name"] == "c.s.m")
    assert db.read() == before and len(w.jobs.effects) == 1
    assert all(r["verified"] for r in restore(agent, before, po=lambda _: True))


def test_each_independent_resource_has_its_own_owner_and_result_in_input_order(local):
    db, w = local
    w.schemas = NS(get=Mock(return_value=_schema("DISABLE", "DISABLE")))
    agent = worker(local)
    results = freeze(agent, WRITER, PO, MAINT)
    assert [r["op"] for r in results] == [WRITER, PO, MAINT]
    assert all(r["verified"] for r in results)
    assert db.claim(WRITER)["operation_id"] != db.claim(PO)["operation_id"]
    assert len(w.jobs.effects) == 1


@pytest.mark.parametrize("restoring", [False, True])
@pytest.mark.parametrize("crash", ["success_audit", "ledger_publication", "action_done", "claim_transition"])
def test_interruption_after_effect_closes_by_verification_only(local, monkeypatch, restoring, crash):
    db, w = local
    first = worker(local)
    if restoring:
        freeze(first, WRITER)
    terminal = "UNFROZEN" if restoring else "FROZEN"

    def interrupt(fn, predicate, after=False):
        def wrapped(*args, **kwargs):
            if predicate(*args, **kwargs):
                if after:
                    fn(*args, **kwargs)
                raise RuntimeError("interrupted")
            return fn(*args, **kwargs)
        return wrapped

    with monkeypatch.context() as patch:
        if crash == "success_audit":
            patch.setattr(audit, "append_audit_rows", interrupt(
                audit.append_audit_rows, lambda *a: a[3][0]["phase"] == "SUCCESS"))
        elif crash == "ledger_publication":
            patch.setattr(ex, "publish_ledger_rows", interrupt(
                ex.publish_ledger_rows, lambda *a, **kw: a[3][0]["status"] == terminal, after=True))
        elif crash == "action_done":
            patch.setattr(actions, "set_action_progress", interrupt(
                actions.set_action_progress, lambda *a, **kw: kw["status"] == "DONE"))
        else:
            patch.setattr(rc.ResourceStore, "transition", interrupt(
                rc.ResourceStore.transition, lambda *a, **kw: a[2] == terminal))
        with pytest.raises(RuntimeError, match="interrupted"):
            restore(first, db.read()) if restoring else freeze(first, WRITER)
    assert db.claim()["status"].endswith("PENDING")
    original = db.read()[0]["original_json"]
    if crash == "success_audit":
        assert db.read()[0]["status"].endswith("PENDING")
    w.jobs.get_run = Mock(return_value=NS(run_id=80, status=NS(state="TERMINATED")))
    later = worker(local, "81")
    result, = restore(later, db.read()) if restoring else freeze(later, WRITER)
    assert result["verified"] and db.action(WRITER, restoring) == "DONE"
    assert db.claim()["status"] == db.read()[0]["status"] == terminal
    assert len(w.jobs.effects) == 1 + restoring and db.read()[0]["original_json"] == original


def test_claim_without_intent_remains_detectable_and_never_becomes_proof(local, monkeypatch):
    db, w = local
    with monkeypatch.context() as patch:
        patch.setattr(ex, "publish_ledger_rows", Mock(side_effect=RuntimeError("ledger offline")))
        with pytest.raises(RuntimeError, match="ledger offline"):
            freeze(worker(local), WRITER)
    orphan = db.claim()
    with pytest.raises(RuntimeError):
        freeze(worker(local, "81"), WRITER)
    assert orphan["status"] == "FREEZE_PENDING" and db.claim() == orphan
    assert not db.read() and not db.log() and not w.jobs.effects


@pytest.mark.parametrize("case", ["partial", "duplicate", "workspace", "pinned", "old_claim",
                                  "stale_selection", "missing_sibling", "prior", "origin", "policy"])
def test_w03_incomplete_mixed_stale_and_unowned_restores_are_refused(local, case):
    db, w = local
    agent = worker(local)
    freeze(agent, WRITER, MAINT)
    rows = db.read()
    if case == "partial":
        rows.pop()
    elif case == "duplicate":
        rows.append(rows[0])
    elif case == "workspace":
        agent = worker(local, workspace="8")
    elif case == "pinned":
        rc.ResourceStore(db, "c", "s").pin(db.claim(), "conversion")
    elif case == "old_claim":
        db.resources.db.execute("UPDATE claims SET operation_id='new' WHERE status='FROZEN'")
    elif case == "stale_selection":
        rows[0]["operation_id"] = "old"
    elif case == "missing_sibling":
        db.db.execute("UPDATE ledger SET status='FAILED' WHERE ledger_key=?", (rows[0]["ledger_key"],))
    elif case == "prior":
        db.db.execute("UPDATE ledger SET prior_pause_status='PAUSED'")
        rows = db.read()
    elif case == "origin":
        db.db.execute("UPDATE ledger SET evidence='{}'")
        rows = db.read()
    before = db.claim()
    with pytest.raises((RuntimeError, ValueError)):
        restore(agent, rows, policy=ex.POLICY_EXACT_RESTORE if case == "policy" else FORWARD)
    assert db.claim() == before and len(w.jobs.effects) == 1


def test_legacy_obligation_on_sibling_prevents_fresh_freeze_or_unproven_restore(local):
    db, w = local
    old = ex.build_ledger_row(MAINT, status="FROZEN", dry_run=False)
    ex.merge_ledger_rows(db, "c", "s", [old])
    agent = worker(local)
    with pytest.raises((RuntimeError, ValueError)):
        freeze(agent, WRITER)
    with pytest.raises((RuntimeError, ValueError)):
        restore(agent, db.read())
    assert db.read() == [old] and not db.claim() and not w.jobs.effects


def test_same_job_other_role_or_changed_origin_cannot_reuse_frozen_claim(local):
    db, w = local
    agent = worker(local)
    freeze(agent, MAINT)
    before = db.read()
    with pytest.raises(RuntimeError):
        freeze(agent, WRITER)
    evidence = origins([MAINT])
    evidence[MAINT["ledger_key"]]["origin_digest"] = "b" * 64
    with pytest.raises((RuntimeError, ValueError)):
        freeze(agent, MAINT, evidence=evidence)
    assert db.read() == before and len(w.jobs.effects) == 1


@pytest.mark.parametrize("invalid", [
    {"workspace_decision": "pending"}, {"workspace_decision": "foreign"}, {"workspace_id": "8"},
    {"requires_confirmation": True}, {"origin_digest": ["unknown"]},
])
def test_unresolved_origin_is_never_an_execution_permit(local, invalid):
    db, w = local
    evidence = origins([MAINT])
    evidence[MAINT["ledger_key"]].update(invalid)
    with pytest.raises(RuntimeError, match="workspace"):
        freeze(worker(local), MAINT, evidence=evidence)
    assert not db.claim() and not db.read() and not w.jobs.effects


def test_competing_worker_during_dispatch_cannot_close_or_replay(local):
    db, w = local
    update = w.jobs.update
    w.jobs.get_run = Mock(return_value=NS(run_id=80, status=NS(state="RUNNING")))

    def dispatch(**kwargs):
        update(**kwargs)
        with pytest.raises(RuntimeError):
            freeze(worker(local, "81"), WRITER)
        assert db.claim()["status"] == "FREEZE_PENDING"

    w.jobs.update = dispatch
    assert freeze(worker(local), WRITER)[0]["verified"]
    assert len(w.jobs.effects) == 1


def test_pipeline_must_settle_then_restart_incrementally(local):
    db, w = local
    del w.api_client  # the raw Jobs transport does not implement pipeline endpoints
    state = w.pipelines.get.return_value
    agent = worker(local)
    assert not freeze(agent, PIPE)[0]["verified"]
    w.pipelines.stop.assert_called_once_with(pipeline_id="pipe")
    state.state, state.latest_updates[0].state = "IDLE", "CANCELED"
    assert freeze(agent, PIPE)[0]["verified"]
    assert not restore(agent, db.read())[0]["verified"]
    assert db.read()[0]["restart_id"] == "new"
    state.state, state.latest_updates = "RUNNING", [NS(update_id="new", state="RUNNING")]
    assert restore(agent, db.read())[0]["verified"]
    w.pipelines.stop.assert_called_once_with(pipeline_id="pipe")
    w.pipelines.start_update.assert_called_once_with(pipeline_id="pipe", full_refresh=False)


def test_schema_po_physical_key_and_inheritance(local):
    db, w = local
    w.schemas = NS(get=Mock(return_value=_schema("INHERIT", "ENABLE")))
    statements = []
    sql = db.sql

    def alter(statement, *args, **kwargs):
        if not statement.startswith("ALTER SCHEMA"):
            return sql(statement, *args, **kwargs)
        statements.append(statement)
        w.schemas.get.return_value = (_schema("DISABLE", "DISABLE") if "DISABLE" in statement
                                     else _schema("INHERIT", "ENABLE"))

    db.sql = alter
    agent = worker(local)
    assert freeze(agent, PO)[0]["verified"] and db.claim(PO)["resource_key"] == '["PO","c","s"]'
    assert restore(agent, db.read())[0]["verified"]
    assert len(statements) == 2 and "INHERIT" in statements[-1]


def test_restart_on_reentry_cannot_be_relabelled_for_a_new_cycle(local):
    db, w = local
    agent = worker(local, now=lambda: REF + timedelta(seconds=4))
    freeze(worker(local), dict(STREAM, plan_run_id="p", wave_id="w"))
    proof = dict(full_name="c.s.t", conversion_cycle_id="cycle-a", uc_table_id="table",
                 operation_id="convert:one", start_time=REF + timedelta(seconds=1),
                 end_time=REF + timedelta(seconds=2), plan_run_id="p", wave_id="w")

    def execute(proof):
        return agent.restore(db.read(), policy=FORWARD, effective_po=lambda _: False, execute=True,
                             proofs={"c.s.t": proof})

    assert not execute(proof)[0]["verified"]
    before = db.read(), list(w.jobs.effects), db.claim()
    w.jobs.ids = (31,)
    w.jobs.run.start_time = MS + 5000
    for changed in (dict(proof, conversion_cycle_id="cycle-b"), dict(proof, uc_table_id="other"), None):
        with pytest.raises(RuntimeError):
            execute(changed)
        assert (db.read(), w.jobs.effects, db.claim()) == before
    assert execute(proof)[0]["verified"]
    assert w.jobs.effects == before[1]
