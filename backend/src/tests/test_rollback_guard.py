"""R04: run the review and 06 cells against local control tables and recording edges."""
from concurrent.futures import as_completed
from contextlib import nullcontext
from datetime import timedelta
import json
from pathlib import Path
import sqlite3
from types import SimpleNamespace as NS
from unittest.mock import MagicMock, Mock

import pytest
import yaml

from migration import audit, authority, convert as cv, cycles, executor as ex, lifecycle as lc, manifest as mf
from migration import optimization as opt, recovery, restore_scope, rollback_guard as guard, rollback_impact, rollback_receipts
from migration.rollback_receipts import Receipts
from .test_operation_dispatch import driver  # noqa: F401
from .test_operation_recovery import CONVERT, ROLLBACK, control, interrupted, observation, reversed_po  # noqa: F401
from .test_rollback_impact import Control, NAME, NOW, START, TABLE, WAVE
from .test_workload_restore_edges import _pool


BACKEND = Path(__file__).parents[2]
SOURCE = (BACKEND / "notebooks/06_rollback.py").read_text()
CASES = {r["id"]: r for r in json.loads((Path(__file__).parent / "fixtures/hardening_cases.json").read_text())}


@pytest.mark.parametrize("case_id", ["R01", "R04"])
def test_interruption_contracts_do_not_repeat_commands(interrupted, case_id):
    spec = CASES[case_id]
    case = interrupted(**spec["inputs"])
    decision = case.prepare()
    assert decision == spec["decision"]
    permit = case.acquire(decision)
    with pytest.raises(lc.ClaimConflict):
        permit.consume_dispatch(NAME)


def test_recovery_boundary_and_historical_contracts():
    age = recovery.age_permissions(**CASES["R02"]["inputs"])
    assert not age["rollback"] and not age["cleanup"]
    assert age["disposition"] == CASES["R02"]["decision"] and age["reason"] == CASES["R02"]["reason"]
    case = CASES["R03"]
    with sqlite3.connect(":memory:") as conn:
        store = Control(conn)
        store.table(cycle=case["inputs"]["current_cycle"])
        store.pair()
        store.pair(cycle="b", start=START + timedelta(hours=1), end=START + timedelta(hours=2))
        member, = store.compare(dict(WAVE, plan_run_id=case["inputs"]["plan_run_id"],
                                     wave_id=case["inputs"]["wave_id"]))["members"]
        assert member["disposition"] == case["decision"] and member["reason"] == case["reason"]


def test_manual_job_wiring():
    job = yaml.safe_load((BACKEND / "resources/job_06_rollback.yml").read_text())["resources"]["jobs"]["job_06_rollback"]
    assert job["tags"]["mtm_recovery"] == "cycle-v1"
    assert not ({"schedule", "trigger", "continuous"} & job.keys())
    defaults = {p["name"]: p["default"] for p in job["parameters"]}
    task, refresh, leaf = job["tasks"]
    for key in ("expected_recovery_digest", "recover_operation_id"):
        assert defaults[key] == ""
        assert task["notebook_task"]["base_parameters"][key] == "{{job.parameters." + key + "}}"
    assert task["max_retries"] == 0 and task["disable_auto_optimization"] is True
    assert refresh["run_if"] == "ALL_DONE"
    assert leaf["task_key"] == "check_outcome" and leaf["run_if"] == "ALL_DONE"
    compile(SOURCE, "06_rollback", "exec")


@pytest.fixture
def store():
    db = Control(sqlite3.connect(":memory:"))
    db.table()
    db.pair()
    return db


def test_blank_digest_exits_before_bootstrap_writes_or_claim(store, capsys):
    class Exit(Exception):
        pass

    ns = dict(spark=store, MANIFEST_CATALOG="cat", MANIFEST_SCHEMA="sch", _now=lambda: NOW,
              FULL_NAME=NAME, PLAN_RUN_ID="", WAVE_ID="", RECOVER_OPERATION_ID="",
              EXPECTED_RECOVERY_DIGEST="", TM=Mock(), tm=Mock(), rg=guard,
              dbutils=NS(notebook=NS(exit=Mock(side_effect=Exit))))
    with pytest.raises(Exit):
        exec(SOURCE[SOURCE.index("# MAGIC ## Select targets"):], ns)
    output = capsys.readouterr().out
    assert NAME in output and "ELIGIBLE" in output and "rollback_deadline" in output
    assert "expected_recovery_digest=" + store.read(TABLE)["recovery_digest"] in output
    assert "mf.reconcile_manifest_columns" not in SOURCE[:SOURCE.index("dbutils.notebook.exit(")]


@pytest.mark.parametrize("scope", [{}, {"plan_run_id": "p"}, {"wave_id": "w"},
                                   dict(TABLE, wave_id="w"), dict(WAVE, recover_operation_id="rollback:x")])
def test_invalid_selectors_refused(scope):
    with pytest.raises(ValueError):
        guard.selector(**scope)


def test_preview_complete_or_no_proposal(store):
    store.table("c.s.u", cycle=None)
    store.pair("c.s.u")
    impact = store.read(WAVE)
    assert impact["complete"] and impact["recovery_digest"]
    text = guard.preview(impact, WAVE)
    assert "c.s.u" in text and "UNVERIFIABLE" in text and NAME in text
    assert "expected_recovery_digest=" not in text
    assert "expected_recovery_digest=" not in guard.preview(store.read(TABLE), TABLE, limit=10)
    with pytest.raises(RuntimeError):
        guard.require_review(impact, WAVE, impact["recovery_digest"])


def gates(monkeypatch, proof):
    facts = Mock(return_value={NAME: authority.AuthorityFacts(NAME, "runner", "runner", "runner", "runner")})
    idle = Mock(return_value=())
    monkeypatch.setattr(authority, "read_authority_facts", facts)
    monkeypatch.setattr(restore_scope, "require_quiescent", idle)
    monkeypatch.setattr(cycles, "read_cycles", Mock(return_value={NAME: proof}))
    monkeypatch.setattr(cv, "verify_managed", Mock(return_value=True))
    return facts, idle


@pytest.mark.parametrize("fault", ["digest", "sibling", "proof", "workspace", "actor", "run", "selection",
                                   "owner", "denied", "gaps", "id", "type", "spark", "quiescence", "deadline", None])
def test_recheck_complete_selection_and_live_gates(store, monkeypatch, fault):
    impact = store.read(WAVE)
    member, = impact["members"]
    proof = member["proof"]
    table = NS(full_name=NAME, table_id=proof["uc_table_id"], table_type="MANAGED")
    ws = NS(get_workspace_id=lambda: 9, tables=NS(get=lambda full_name: table))
    facts, idle = gates(monkeypatch, proof)
    row = dict(store.db.execute("SELECT * FROM table_manifest").fetchone())
    now = NOW
    with pytest.raises((RuntimeError, ValueError)) if fault else nullcontext():
        checked = guard.require_review(impact, WAVE, "wrong" if fault == "digest" else impact["recovery_digest"])
        g = guard.RollbackGuard(store, "cat", "sch", ws, selector=WAVE, impact=checked, now=lambda: now,
                                actor="" if fault == "actor" else "runner", operator="reviewer",
                                job_id="11", run_id="" if fault == "run" else "12",
                                workspace_id="8" if fault == "workspace" else "9")
        if fault == "sibling":
            store.table("c.s.u")
            store.pair("c.s.u")
        if fault == "selection":
            row["state_revision"] += 1
        if fault == "owner":
            row["operation_id"] = "another"
        g.before_claim([row])
        if fault == "proof":
            cycles.read_cycles.return_value[NAME] = dict(proof, pre_convert_version=22)
        if fault == "denied":
            facts.return_value[NAME] = authority.AuthorityFacts(NAME, "runner", "x", "y", "z")
        if fault == "gaps":
            monkeypatch.setattr(authority, "build_gate_row", Mock(return_value=({"passed": True, "verdict": "PASS"}, None)))
        if fault == "id":
            table.table_id = "replacement"
        if fault == "type":
            table.table_type = "EXTERNAL"
        if fault == "spark":
            cv.verify_managed.return_value = False
        if fault == "quiescence":
            idle.side_effect = RuntimeError("stream restarted")
        if fault == "deadline":
            idle.side_effect = lambda *a: setattr(store, "now", START + timedelta(days=14)) or ()
            g.now = lambda: store.now
        g.before_dispatch(NAME)
        assert idle.call_count == facts.call_count == 2
        idle.assert_called_with(store, "cat", "sch", ws, {NAME: ("c", "s")}, {NAME: proof["end_time"]})
        facts.assert_called_with(store, [NAME], expected_actor="runner", require_table_rows=True)


@pytest.mark.parametrize("fault", ["review", "queued", "authority", "proof", "deadline", "id_after", None,
                                   "claim_duplicate", "claim_wrong_run", "prior_orphan", "prior_terminal",
                                   "intent_missing", "intent_changed", "intent_duplicate", "premature_outcome",
                                   "late_conflict", "late_mutation", "reused_id",
                                   "terminal_missing", "terminal_changed", "terminal_duplicate", "terminal_late"])
def test_review_to_normal_publication(driver, store, monkeypatch, fault):
    """Run the notebook from first impact read to terminal CAS, including a queued refusal."""
    db = driver("rollback", "t")
    # The shared Driver fixture can stub the earlier review cell. Exercise real readbacks here.
    monkeypatch.setattr(rollback_receipts, "Receipts", Receipts)
    impact = store.read(TABLE)
    proof = impact["members"][0]["proof"]
    row, = db.selected
    row.update(state_revision=7, conversion_cycle_id="a")
    db.current[NAME].update(row)
    table = NS(full_name=NAME, table_id=proof["uc_table_id"], table_type="MANAGED")
    ws = NS(get_workspace_id=lambda: 9, tables=NS(get=lambda full_name: table))
    monkeypatch.setattr(ex, "workspace_client", lambda: ws)
    monkeypatch.setattr(audit, "ensure_audit_table", lambda *args: "audit_log")
    monkeypatch.setattr(audit, "_RUN_CONTEXT", dict(job_id="11", job_run_id="12"))
    monkeypatch.setattr(lc, "datetime", NS(now=lambda tz: store.now))
    facts, idle = gates(monkeypatch, proof)
    original_sql = db.sql

    def sql(query, args=None):
        if not args:
            return original_sql(query)
        return store.sql(query.replace("cat.sch.audit_log", "audit_log"), args)

    def persist(rows):
        db.append(rows)
        for r in rows:
            step = ("claim" if r["action"] == "LIFECYCLE_CLAIM" else
                    "intent" if r["phase"] == "STARTED" else "terminal")
            if fault == f"{step}_missing":
                continue
            if fault == f"{step}_changed":
                r = dict(r, audit_id="replaced")
            if fault == "claim_wrong_run" and step == "claim":
                r = dict(r, job_run_id="999")
            store.insert("audit_log", **r)
            if fault == f"{step}_duplicate":
                store.insert("audit_log", **dict(r, audit_id="duplicate"))
            if step == "intent" and fault == "premature_outcome":
                store.insert("audit_log", **dict(r, audit_id="unexpected", phase="FAILED"))

    if fault in ("prior_orphan", "prior_terminal"):
        store.insert("audit_log", full_name=NAME, action="ROLLBACK", conversion_cycle_id="a", uc_table_id="uc:a",
                     operation_id="rollback:prior", phase="STARTED" if fault == "prior_orphan" else "FAILED",
                     sql_command="ALTER TABLE `c`.`s`.`t` UNSET MANAGED;", created_at=NOW)
    if fault == "terminal_late":
        external = guard.RollbackGuard.external

        def late_duplicate(self, name):
            external(self, name)
            if db.audit[-1]["phase"] == "SUCCESS":
                store.insert("audit_log", **dict(db.audit[-1], audit_id="late duplicate"))

        monkeypatch.setattr(guard.RollbackGuard, "external", late_duplicate)

    db.sql = sql
    monkeypatch.setattr(audit, "append_audit_rows", lambda spark, c, s, rows: persist(rows))
    db.table = MagicMock()
    db.table.return_value.where.return_value.collect.side_effect = [[row], []]
    if fault == "review":
        idle.side_effect = lambda *a: store.db.execute("UPDATE table_manifest SET state_revision=9")
    if fault == "queued":
        idle.side_effect = [(), RuntimeError("stream restarted")]
    if fault in ("late_conflict", "late_mutation", "reused_id"):
        def after_wait(*args):
            if idle.call_count != 2:
                return ()
            if fault == "late_conflict":
                store.insert("audit_log", **dict(db.audit[-1], phase="FAILED", audit_id="late"))
            if fault == "late_mutation":
                store.db.execute("UPDATE audit_log SET detail='other' WHERE action='ROLLBACK'")
            if fault == "reused_id":
                store.insert("audit_log", full_name="c.s.u", action="VALIDATE", audit_id=db.audit[-1]["audit_id"])
            return ()

        idle.side_effect = after_wait
    if fault == "authority":
        facts.side_effect = [facts.return_value, PermissionError("lost grants")]
    if fault == "proof":
        cycles.read_cycles.side_effect = [{NAME: proof}, {}]
    if fault == "deadline":
        consume = lc.Claim.consume_dispatch

        def expire(claim, name):
            consume(claim, name)
            store.now = START + timedelta(days=14)

        monkeypatch.setattr(lc.Claim, "consume_dispatch", expire)

    def complete(name):
        assert db.current[name]["state"] == "ROLLING_BACK"
        table.table_type = "EXTERNAL"
        if fault == "id_after":
            table.table_id = "different"

    db.after_dispatch = complete
    ns = dict(spark=db, MANIFEST_CATALOG="cat", MANIFEST_SCHEMA="sch", _now=lambda: store.now,
              FULL_NAME=NAME, PLAN_RUN_ID="", WAVE_ID="", RECOVER_OPERATION_ID="",
              EXPECTED_RECOVERY_DIGEST=impact["recovery_digest"], OPERATOR="reviewer", RUN_AS="runner",
              CURRENT_WORKSPACE_ID_PARAM="9", JOB_ID="11", JOB_RUN_ID="12", REQUIRE_OWNING_WORKSPACE=False,
              manifest_fqn="table_manifest", streaming_plan_fqn="streaming_plan", F=MagicMock(),
              RAW_VERSION="serverless", REASON="undo", PARALLELISM=1, ThreadPoolExecutor=_pool,
              as_completed=as_completed, rg=guard, ex=ex, audit=audit, lc=lc, cv=cv, mf=mf, opt=opt,
              RECONCILE_FINALIZE=False, RESTORE_PRIOR_STATE=False)
    stopped = fault and fault != "id_after"
    after = (fault or "").startswith("terminal_")
    with pytest.raises((RuntimeError, PermissionError)) if stopped else nullcontext():
        exec(SOURCE[SOURCE.index("# MAGIC ## Select targets"):SOURCE.index("# MAGIC ## Audit tail")], ns)
    if fault == "queued":
        assert idle.call_count == 2
        idle.side_effect = None
        with pytest.raises(lc.ClaimConflict):
            ns["_rollback_one"](ns["to_rollback"][0])
    assert db.dispatched == ([] if stopped and not after else [NAME])
    if fault in ("review", "prior_orphan", "prior_terminal"):
        assert not db.audit and not db.current[NAME]["operation_id"]
    elif fault:
        assert db.current[NAME]["operation_id"] and db.current[NAME]["state"] != "ROLLED_BACK"
        if not after:
            assert not any(e["phase"] == "SUCCESS" for e in db.audit)
    else:
        assert db.current[NAME]["state"] == "ROLLED_BACK"
        assert all(e["conversion_cycle_id"] == "a" for e in db.audit)
        assert all(e["uc_table_id"] == "uc:a" for e in db.audit if e["action"] == "ROLLBACK")
        assert idle.call_count == facts.call_count == 2


@pytest.mark.parametrize("opts,state,dispatch", [
    (dict(owner=CONVERT), "CONVERTED", False),
    (dict(live="EXTERNAL"), "ROLLED_BACK", False),
    (dict(live="EXTERNAL", outcome="SUCCESS"), "ROLLED_BACK", False),
    (dict(live="EXTERNAL", outcome="SUCCESS", ancillary=True), "ROLLED_BACK", False),
    (dict(state="VALIDATED"), "ROLLED_BACK", True),
    (dict(state="BLOCKED", outcome="FAILED"), "ROLLED_BACK", True),
    (dict(outcome="FAILED"), "ROLLED_BACK", True),
    (dict(), "ROLLED_BACK", True),
])
def test_recovery_runs_actual_dispatch_cell(interrupted, monkeypatch, opts, state, dispatch):
    case = interrupted(**{k: v for k, v in opts.items() if k != "ancillary"})
    db = case.db
    if opts.get("ancillary"):
        db.events.extend([observation(), *reversed_po()])
    for key in ("optimize_run_at", "optimize_po_declined"):
        db.db.execute(f"ALTER TABLE manifest ADD COLUMN {key}")
    row = db.row
    op = opts.get("owner", ROLLBACK)
    scope = dict(TABLE, recover_operation_id=op)
    proof = case.arguments["proof"]
    store = Control(sqlite3.connect(":memory:"))
    store.table(state=row["state"], cycle="cycle", owner=row["operation_id"], last=row["last_operation_id"],
                rev=row["state_revision"], blockers=row["blockers"])
    for e in db.events:
        store.insert("audit_log", **{k: v for k, v in e.items() if v is not None})
    now = proof["start_time"] + timedelta(days=1)
    impact = store.read(scope)
    checked = guard.require_review(impact, scope, impact["recovery_digest"])
    monkeypatch.setattr(rollback_impact, "read_impact", Mock(return_value=impact))
    facts, idle = gates(monkeypatch, proof)
    g = guard.RollbackGuard(db, "control", "m", case.workspace, selector=scope, impact=checked,
                            now=lambda: now, actor="runner", operator="reviewer", job_id="10",
                            run_id="11", workspace_id="9")

    def reverse(*_):
        assert db.row["state"] == "ROLLING_BACK" and db.row["operation_id"] != op
        db.live = case.table.table_type = "EXTERNAL"

    monkeypatch.setattr(cv, "execute_unset_managed", Mock(side_effect=reverse))
    ns = dict(spark=db, MANIFEST_CATALOG="control", MANIFEST_SCHEMA="m", targets=[row],
              _rollback_guard=g, to_rollback=[(row, {})], refused=[], _now=lambda: now, OPERATOR="reviewer",
              RAW_VERSION="serverless", REASON="inspect", PARALLELISM=1, ThreadPoolExecutor=_pool,
              as_completed=as_completed, audit=audit, lc=lc, cv=cv, mf=mf, opt=opt,
              RECONCILE_FINALIZE=False, RESTORE_PRIOR_STATE=False, plan_by_table={}, PLAN_RUN_ID="", WAVE_ID="")
    before = len(db.events)
    exec(SOURCE[SOURCE.index("# MAGIC ## Roll back ("):SOURCE.index("# MAGIC ## Audit tail")], ns)
    assert db.row["state"] == state and db.row["operation_id"] is None
    assert cv.execute_unset_managed.call_count == int(dispatch)
    new = db.events[before:]
    assert all(e["uc_table_id"] == "uc:1" and e["conversion_cycle_id"] == "cycle" for e in new)
    assert not any(e["action"] == "CONVERT" for e in new)
    if dispatch:
        assert facts.call_count == idle.call_count == 2
        assert [e["phase"] for e in new if e["action"] == "ROLLBACK"] == ["STARTED", "SUCCESS"]
    else:
        assert not idle.called and not any(e["action"] == "ROLLBACK" for e in new)
        assert new[-1]["action"] == "RECONCILE" and not new[-1]["sql_command"]
