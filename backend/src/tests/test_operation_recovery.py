"""R04: evaluate real lifecycle predicates on SQLite; no Databricks or Spark session."""

import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from migration import audit, cycles, lifecycle as lc, optimization as opt
from .test_cycles import event
from .test_lifecycle_claims import Store


NAME = "c.s.t"
START = datetime(2026, 1, 1, tzinfo=timezone.utc)
NOW = START + timedelta(days=1)
ROLLBACK = "rollback:1"
CONVERT = "convert:1"
BASE = dict(full_name=NAME, catalog="c", schema="s", table_name="t", state="VALIDATED",
            operation_id=None, state_revision=7, conversion_cycle_id="cycle", blockers=None,
            last_operation_id="validate:1")


class Control(Store):
    def __init__(self):
        super().__init__(BASE)
        for column in ("catalog", "schema", "table_name", "conversion_cycle_id"):
            self.db.execute(f"ALTER TABLE manifest ADD COLUMN {column}")
        self.set(**BASE)

    def set(self, **changes):
        self.db.execute("UPDATE manifest SET " + ", ".join(f"{k}=:{k}" for k in changes), changes)

    @property
    def row(self):
        return self.read([NAME])[0]

    def sql(self, sql, args=None):
        if sql == "DESCRIBE TABLE EXTENDED `c`.`s`.`t` AS JSON":
            return SimpleNamespace(collect=lambda: [(json.dumps({"type": self.live}),)])
        assert sql.startswith("SELECT ") and "control.m.audit_log" in sql and NAME in args
        result = []
        for e in self.events:
            if e["action"] == "LIFECYCLE_CLAIM":
                if e["operation_id"] not in args:
                    continue
            elif e["action"] not in sql:
                continue
            row = dict(e)
            for field in ("start", "end", "created"):
                ts = e["created_at" if field == "created" else f"{field}_time"]
                row[f"{field}_us"] = int(ts.timestamp() * 1_000_000) if ts else None
            result.append(AuditRow(row))
        return SimpleNamespace(collect=lambda: result)


class AuditRow(dict):
    def asDict(self):
        return dict(self)


@pytest.fixture
def control(monkeypatch):
    db = Control()
    monkeypatch.setattr(lc, "_read", lambda spark, fqn, names: spark.read(names))
    monkeypatch.setattr(lc, "_merge", lambda spark, source, sql, view: spark.merge(source, sql, view))
    monkeypatch.setattr(audit, "append_audit_rows", lambda spark, c, s, rows: spark.events.extend(rows))
    monkeypatch.setattr(audit, "_RUN_CONTEXT", dict(job_id="10", job_run_id="11"))
    return db


@pytest.mark.parametrize("field", ["conversion_cycle_id", "last_operation_id", "blockers", "table_name"])
def test_recovery_cas_protects_the_qualified_before_image(control, field):
    before = dict(BASE, state="BLOCKED", blockers="rollback_failed", last_operation_id="rollback:old")
    control.set(**before)
    control.before_merge = lambda: control.set(**{field: "other"})
    accepted = lc._write(control, "control.m.table_manifest", {NAME: before},
                         {NAME: {"state": "ROLLING_BACK"}}, ["state"], "rollback:new")
    assert not accepted
    assert control.row["operation_id"] is None
    assert not lc.matches_snapshot(control.row, before)


def test_claim_receipt_pins_actual_workspace_and_prior_revision(control):
    op = lc.claim(control, "control", "m", [BASE], stage="rollback", operator="original",
                  workspace=SimpleNamespace(get_workspace_id=lambda: 9))
    receipt, = control.events
    assert receipt["operation_id"] == op.operation_id
    assert receipt["job_id"] == "10" and receipt["job_run_id"] == "11"
    assert receipt["from_state"] == BASE["state"]
    assert receipt["conversion_cycle_id"] == BASE["conversion_cycle_id"]
    assert json.loads(receipt["detail"]) == dict(kind="claim_requested", workspace_id="9", expected_revision=7)
    control.set(conversion_cycle_id="another")
    with pytest.raises(lc.ClaimConflict):
        op.advance([dict(full_name=NAME, state="ROLLING_BACK")], ["state"])


def rollback(phase, **changes):
    began = phase == "STARTED"
    at = START + timedelta(hours=3 if began else 4)
    row = dict(full_name=NAME, operation_id=ROLLBACK, conversion_cycle_id="cycle", uc_table_id="uc:1",
               operator="original", job_id="12", job_run_id="13", action="ROLLBACK", phase=phase,
               from_state="VALIDATED" if began else "ROLLING_BACK",
               to_state="ROLLED_BACK" if phase == "SUCCESS" else "ROLLING_BACK",
               runtime_version="serverless", sql_command="ALTER TABLE `c`.`s`.`t` UNSET MANAGED;",
               detail="reason='rollback request'", plan_run_id="p", wave_id="w",
               created_at=at, start_time=at, end_time=None if began else at)
    return audit.build_audit_row(**(row | changes))


@pytest.fixture
def interrupted(control, monkeypatch):
    from migration import operation_recovery as recovery

    monkeypatch.setattr(recovery, "_now", lambda: NOW)

    def build(*, owner=ROLLBACK, live="MANAGED", outcome=None, state=None):
        converting = owner == CONVERT
        state = state or ("CONVERTING" if converting else "ROLLING_BACK")
        blocked = state == "BLOCKED"
        revision = 10 if blocked else 8 if state in ("CONVERTED", "VALIDATED") else 9
        marker = "VERIFICATION_FAILED" if converting else "rollback_failed"
        control.set(state=state, state_revision=revision, operation_id=None if blocked else owner,
                    last_operation_id=owner if blocked else None, blockers=marker if blocked else None)
        control.live = live
        begin = START - timedelta(hours=1) if converting else START + timedelta(hours=2)
        receipt = audit.build_audit_row(
            full_name=NAME, action="LIFECYCLE_CLAIM", phase="STARTED", operation_id=owner,
            from_state="DRY_RUN_OK" if converting else "VALIDATED", operator="original",
            created_at=begin, start_time=begin, conversion_cycle_id=None if converting else "cycle",
            detail=json.dumps(dict(kind="claim_requested", workspace_id="9", expected_revision=7)),
            job_id="12" if not converting else "14", job_run_id="13" if not converting else "15")
        conversion = [event(phase, conversion_cycle_id="cycle", job_id="14", job_run_id="15",
                            operator="original", created_at=START if phase == "STARTED" else START + timedelta(hours=1))
                      for phase in ("STARTED", "SUCCESS")]
        control.events = [receipt, *conversion]
        proof = cycles.proven_cycle(NAME, "cycle", conversion)
        if not converting:
            control.events.append(rollback("STARTED"))
        if outcome:
            control.events.append(rollback(outcome, **({"to_state": "BLOCKED"} if blocked else {})))
        run = SimpleNamespace(job_id=int(receipt["job_id"]), run_id=int(receipt["job_run_id"]),
                              start_time=int(begin.timestamp() * 1000), repair_history=[],
                              end_time=int((START + timedelta(hours=5)).timestamp() * 1000),
                              state=SimpleNamespace(life_cycle_state="TERMINATED"))
        table = SimpleNamespace(full_name=NAME, table_type=live, table_id="uc:1")
        workspace = SimpleNamespace(get_workspace_id=lambda: 9, tables=SimpleNamespace(get=lambda full_name: table),
                                    jobs=SimpleNamespace(get_run=Mock(return_value=run)))
        kwargs = dict(row=control.row, proof=proof, operation_id=owner, operator="reviewer")
        api = (control, "control", "m")

        def prepare(now=NOW, **overrides):
            return recovery.prepare(*api, workspace, now=now, **(kwargs | overrides))

        def acquire(mode, **overrides):
            return recovery.acquire(*api, mode=mode, **(kwargs | overrides))

        return SimpleNamespace(db=control, arguments=kwargs, prepare=prepare, acquire=acquire, table=table,
                               run=run, workspace=workspace, receipt=receipt)
    return build


def publish(case, claim, phase):
    """Simulate 06's independent write; the claim cannot manufacture an outcome."""
    mode = claim.receipts.mode
    changes = dict(operation_id=claim.operation_id, operator="reviewer", job_id="10", job_run_id="11",
                   from_state="ROLLING_BACK", created_at=NOW, start_time=NOW,
                   end_time=NOW if phase == "SUCCESS" else None)
    if mode != "RETRY_ROLLBACK":
        converted = mode == "RECONCILE_CONVERT"
        changes.update(action="RECONCILE", start_time=None, sql_command=None,
                       from_state="CONVERTING" if converted else "ROLLING_BACK",
                       to_state="CONVERTED" if converted else "ROLLED_BACK",
                       detail=f"{mode}: observed {'MANAGED' if converted else 'EXTERNAL'}; "
                              f"prior operation={case.arguments['operation_id']}; reason='observe'")
    row = rollback(phase, **changes)
    claim.receipts.expect([row])
    case.db.events.append(row)
    return row


@pytest.mark.parametrize("options,expected", [
    (dict(owner=CONVERT), "RECONCILE_CONVERT"),
    (dict(owner=CONVERT, state="BLOCKED"), "RECONCILE_CONVERT"),
    (dict(live="EXTERNAL"), "FINISH_ROLLBACK"),
    (dict(live="EXTERNAL", outcome="SUCCESS"), "FINISH_ROLLBACK"),
    (dict(live="EXTERNAL", outcome="FAILED", state="BLOCKED"), "FINISH_ROLLBACK"),
    (dict(), "RETRY_ROLLBACK"),
    (dict(state="VALIDATED"), "RETRY_ROLLBACK"),
    (dict(outcome="FAILED"), "RETRY_ROLLBACK"),
    (dict(state="BLOCKED", outcome="FAILED"), "RETRY_ROLLBACK"),
])
def test_crash_boundaries_leave_only_the_necessary_permit(interrupted, options, expected):
    case = interrupted(**options)
    db, before = case.db, list(case.db.events)
    mode = case.prepare()
    assert mode == expected and isinstance(mode, str)
    assert db.events == before and not db.views
    db.before_merge = lambda: pytest.fail("intent missing") if len(db.events) == len(before) else None
    claim = case.acquire(mode)
    convert = expected == "RECONCILE_CONVERT"
    assert isinstance(claim, lc.Claim) and claim.stage == ("convert" if convert else "rollback")
    assert db.row["state"] == ("CONVERTING" if convert else "ROLLING_BACK")
    assert db.row["operation_id"] == claim.operation_id != case.arguments["operation_id"]
    assert db.row["state_revision"] == case.arguments["row"]["state_revision"] + 1
    assert db.row["conversion_cycle_id"] == "cycle" and not db.row["blockers"]
    receipt, = db.events[len(before):]
    assert receipt["phase"] == "STARTED" and receipt["operation_id"] == claim.operation_id
    assert receipt["conversion_cycle_id"] == "cycle" and receipt["uc_table_id"] == "uc:1"
    assert receipt["job_run_id"] == "11" and receipt["operator"] == "reviewer"
    detail = json.loads(receipt["detail"])
    assert detail["prior_operation_id"] == case.arguments["operation_id"] and detail["mode"] == expected
    assert case.workspace.jobs.get_run.call_count >= 2
    with pytest.raises(lc.ClaimConflict):
        claim.release()
    if mode == "RETRY_ROLLBACK":
        publish(case, claim, "STARTED")
        claim.consume_dispatch(NAME)
        db.live = case.table.table_type = "EXTERNAL"  # simulate 06, never call the platform
    with pytest.raises(lc.ClaimConflict):
        claim.consume_dispatch(NAME)
    target = "CONVERTED" if convert else "ROLLED_BACK"
    terminal = publish(case, claim, "SUCCESS")
    claim.finish([dict(full_name=NAME, state=target)], ["state"])
    assert db.row["state"] == target and db.row["operation_id"] is None
    assert db.row["last_operation_id"] == claim.operation_id
    assert [r for r in db.events[len(before):] if r["phase"] == "SUCCESS"] == [terminal]


@pytest.mark.parametrize("change", [
    dict(job_id="22"), dict(job_run_id="20"), dict(operator="other"), dict(job_run_id=None),
    dict(phase="SUCCESS"), dict(conversion_cycle_id="old"), dict(uc_table_id="new"),
    dict(wave_id="other"), dict(plan_run_id=None), dict(operation_id="rollback:another"),
    dict(from_state="CONVERTED"), dict(to_state="BLOCKED"), dict(detail="reason=' '"),
    dict(start_time=START), dict(start_time=NOW + timedelta(hours=1)), dict(start_time=None),
    dict(created_at=START), dict(created_at=None), dict(created_at=NOW),
    dict(sql_command="ALTER TABLE `c`.`s`.`other` UNSET MANAGED;"),
])
def test_receipt_mismatch_never_authorizes_takeover(interrupted, change):
    case = interrupted()
    case.db.events[-1].update(change)
    with pytest.raises(lc.ClaimConflict):
        case.prepare()
    assert not case.db.views


@pytest.mark.parametrize("change", [
    dict(job_id=14), dict(run_id=12), dict(state=None), dict(state=SimpleNamespace(life_cycle_state="TERMINATING")),
    dict(status=SimpleNamespace(state="RUNNING")), dict(repair_history=[object()]),
    dict(start_time=None), dict(end_time=0), dict(end_time=int(START.timestamp() * 1000)),
])
def test_terminal_jobs_receipt_is_mandatory(interrupted, change):
    case = interrupted()
    vars(case.run).update(change)
    with pytest.raises(lc.ClaimConflict):
        case.prepare()


def test_jobs_original_only_history_and_terminal_tasks_are_not_a_repair(interrupted):
    case = interrupted()
    run = case.run
    run.repair_history = [SimpleNamespace(type=SimpleNamespace(value="ORIGINAL"),
                                          state=run.state, start_time=run.start_time, end_time=run.end_time)]
    run.tasks = [SimpleNamespace(status=SimpleNamespace(state="TERMINATED"))]
    assert case.prepare() == "RETRY_ROLLBACK"


@pytest.mark.parametrize("change", [dict(tasks=[SimpleNamespace(status=SimpleNamespace(state="RUNNING"))]),
                                    dict(next_page_token="unfinished"), dict(has_more=True)])
def test_partial_or_contradictory_job_evidence_refuses_recovery(interrupted, change):
    case = interrupted()
    vars(case.run).update(change)
    with pytest.raises(lc.ClaimConflict):
        case.prepare()


@pytest.mark.parametrize("problem", [
    "old_cycle", "recreated", "duplicate_intent", "no_receipt", "unknown_origin", "newer_rollback",
    "foreign_workspace", "stale_revision", "another_owner", "bad_proof", "worker_running",
    "live_disagreement", "current_run", "malformed_history", "other_block", "old_gap", "missing_conversion",
    "duplicate_manifest", "after_conversion", "same_job_different_worker", "current_run_missing",
])
def test_no_inferred_ownership(interrupted, problem):
    case = interrupted()
    events = case.db.events
    if problem == "old_cycle":
        case.db.set(conversion_cycle_id="other")
    elif problem == "recreated":
        case.table.table_id = "replacement"
    elif problem == "duplicate_intent":
        events.append(events[-1])
    elif problem == "no_receipt":
        events.remove(case.receipt)
    elif problem == "unknown_origin":
        case.receipt["detail"] = "claim_requested"
    elif problem == "newer_rollback":
        events.append(rollback("SUCCESS", operation_id="rollback:later"))
    elif problem == "foreign_workspace":
        case.workspace.get_workspace_id = lambda: 55
    elif problem == "stale_revision":
        case.db.set(state_revision=11)
    elif problem == "another_owner":
        case.arguments["operation_id"] = CONVERT
    elif problem == "bad_proof":
        case.arguments["proof"]["pre_convert_version"] += 1
    elif problem == "worker_running":
        case.workspace.jobs.get_run.side_effect = PermissionError()
    elif problem == "live_disagreement":
        case.db.live = "EXTERNAL"
    elif problem == "current_run":
        audit.set_run_context(job_id="12", job_run_id="13")
    elif problem == "malformed_history":
        events.append(rollback("SUCCESS", start_time=None))
    elif problem == "other_block":
        case = interrupted(state="BLOCKED", outcome="FAILED")
        case.db.set(blockers="rollback_failed,unrelated")
        case.arguments["row"] = case.db.row
    elif problem == "old_gap":
        case.db.set(state_revision=12)
        case.arguments["row"] = case.db.row
    elif problem == "missing_conversion":
        del events[2]
    elif problem == "duplicate_manifest":
        case.db.db.execute("INSERT INTO manifest SELECT * FROM manifest")
    elif problem == "after_conversion":
        events.append(rollback("STARTED", conversion_cycle_id="other", operation_id="rollback:other"))
    elif problem == "same_job_different_worker":
        events[2]["job_run_id"] = "16"
    elif problem == "current_run_missing":
        audit.set_run_context()
    with pytest.raises(lc.ClaimConflict):
        case.prepare()
    assert not case.db.views


@pytest.mark.parametrize("options", [
    dict(owner=CONVERT, live="EXTERNAL"), dict(live="EXTERNAL", state="VALIDATED"),
    dict(outcome="SUCCESS"), dict(outcome="FAILED", state="VALIDATED"), dict(state="CLEANED"),
    dict(state="BLOCKED"),
])
def test_live_type_and_stage_must_agree(interrupted, options):
    case = interrupted(**options)
    with pytest.raises(lc.ClaimConflict):
        case.prepare()


def test_cleanup_or_later_operation_conflicts_but_earlier_skips_are_historical(interrupted):
    case = interrupted()
    case.db.events.insert(0, event("SKIPPED", conversion_cycle_id=None, operation_id=None, start_time=None,
                                   end_time=None, created_at=START - timedelta(hours=4)))
    assert case.prepare() == "RETRY_ROLLBACK"
    case.db.events.append(rollback("STARTED", action="CLEANUP", operation_id="cleanup:1"))
    with pytest.raises(lc.ClaimConflict):
        case.prepare()


def observation(**changes):
    at = START + timedelta(minutes=90)
    return rollback("SUCCESS", **(dict(
        action="RECONCILE", operation_id="convert:bookkeeping", from_state="CONVERTING",
        to_state="CONVERTED", start_time=None, created_at=at, end_time=at, sql_command=None,
        detail="RECONCILE_CONVERT: observed MANAGED; prior operation=convert:1; reason='repair'") | changes))


def reversed_po():
    enabled = dict(action="ENABLE_PREDICTIVE_OPTIMIZATION", operation_id="optimize:x",
                   from_state=opt.po_state_json("DISABLE", False), sql_command=opt.build_enable_po_sql(NAME))
    before = START + timedelta(minutes=80)
    after = START + timedelta(minutes=250)
    reverse = dict(sql_command=opt.build_disable_po_sql(NAME), from_state=None, to_state=None)
    return [
        rollback("STARTED", **enabled, start_time=before, created_at=before, to_state=None),
        rollback("SUCCESS", **enabled, start_time=before, end_time=before, created_at=before,
                 to_state=opt.po_state_json("ENABLE", True, verified=True)),
        rollback("STARTED", **reverse, start_time=after, created_at=after,
                 detail="finalize-reconcile REVERSE_PO reason='rollback request'"),
        rollback("SUCCESS", **reverse, start_time=None, end_time=after, created_at=after,
                 detail="finalize-reconcile REVERSE_PO verified=True :: {}"),
    ]


@pytest.mark.parametrize("scenario", ["observation", "finalized", "both"])
def test_prior_verified_bookkeeping_is_not_another_unset(interrupted, scenario):
    case = interrupted(live="EXTERNAL", outcome="SUCCESS")
    if scenario != "finalized":
        case.db.events.append(observation())
    if scenario != "observation":
        case.db.events.extend(reversed_po())
    mode = case.prepare()
    assert mode == "FINISH_ROLLBACK"
    claim = case.acquire(mode)
    with pytest.raises(lc.ClaimConflict):
        claim.consume_dispatch(NAME)
    with pytest.raises(lc.ClaimConflict):
        case.prepare(row=case.db.row, operation_id=claim.operation_id)
    publish(case, claim, "SUCCESS")
    if scenario != "observation":
        with pytest.raises(lc.ClaimConflict):
            claim.consume_effect([NAME], ("reverse", opt.REVERSE_PO, NAME))
    claim.finish([dict(full_name=NAME, state="ROLLED_BACK")], ["state"])
    assert case.db.row["state"] == "ROLLED_BACK"


@pytest.mark.parametrize("mode", ["conversion", "external", "retry"])
@pytest.mark.parametrize("fault", ["missing", "duplicate", "identity", "unexpected_command", "other_table"])
def test_terminal_observation_or_retry_must_be_unique_and_exact(interrupted, mode, fault):
    case = interrupted(owner=CONVERT if mode == "conversion" else ROLLBACK,
                       live="EXTERNAL" if mode == "external" else "MANAGED")
    claim = case.acquire(case.prepare())
    if mode == "retry":
        publish(case, claim, "STARTED")
        claim.consume_dispatch(NAME)
        case.db.live = case.table.table_type = "EXTERNAL"
    row = publish(case, claim, "SUCCESS")
    if fault == "missing":
        case.db.events.pop()
    if fault == "duplicate":
        case.db.events.append(dict(row, audit_id="extra"))
    if fault == "identity":
        row["job_run_id"] = "100"
    if fault == "unexpected_command":
        case.db.events.append(rollback("STARTED", operation_id=claim.operation_id))
    if fault == "other_table":
        row["full_name"] = "c.s.u"
    with pytest.raises(lc.ClaimConflict):
        claim.finish([dict(full_name=NAME, state="CONVERTED" if mode == "conversion" else "ROLLED_BACK")], ["state"])
    assert case.db.row["operation_id"] == claim.operation_id
    with pytest.raises(lc.ClaimConflict):
        case.prepare(row=case.db.row, operation_id=claim.operation_id)


@pytest.mark.parametrize("fault", ["late", "failed", "wrong_prior", "duplicate", "sql", "unknown_owner"])
def test_ambiguous_reconcile_observation_is_not_ignored(interrupted, fault):
    case = interrupted(live="EXTERNAL", outcome="SUCCESS")
    event = observation()
    if fault == "late":
        event.update(created_at=NOW, end_time=NOW)
    if fault == "failed":
        event["error_class"] = "FAILED"
    if fault == "wrong_prior":
        event["detail"] = event["detail"].replace("convert:1", "convert:2")
    if fault == "duplicate":
        case.db.events.append(observation())
    if fault == "sql":
        event["sql_command"] = rollback("STARTED")["sql_command"]
    if fault == "unknown_owner":
        event["operation_id"] = None
    case.db.events.append(event)
    with pytest.raises(lc.ClaimConflict):
        case.prepare()


@pytest.mark.parametrize("fault", ["no_source", "orphan", "duplicate", "not_verified", "wrong_command",
                                   "wrong_worker", "before_unset", "missing_unset", "wrong_type"])
def test_reversal_receipts_never_stand_in_for_unset(interrupted, fault):
    case = interrupted(live="MANAGED" if fault == "wrong_type" else "EXTERNAL",
                       outcome=None if fault == "missing_unset" else "SUCCESS")
    events = reversed_po()
    if fault == "no_source":
        del events[:2]
    if fault == "orphan":
        events.pop()
    if fault == "duplicate":
        events.append(dict(events[-1], audit_id="copy"))
    if fault == "not_verified":
        events[-1]["detail"] = "finalize-reconcile REVERSE_PO verified=False"
    if fault == "wrong_command":
        events[-1]["sql_command"] = rollback("STARTED")["sql_command"]
    if fault == "wrong_worker":
        events[-1]["operator"] = "other"
    if fault == "before_unset":
        events[-2]["start_time"] = START
    case.db.events.extend(events)
    with pytest.raises(lc.ClaimConflict):
        case.prepare()


@pytest.mark.parametrize("fault", ["no_retry_intent", "duplicate_original", "duplicate_new", "changed_intent",
                                   "mutated_original", "early_outcome", "missing_terminal"])
def test_recovery_claim_rechecks_both_receipts_and_actual_retry(interrupted, fault):
    case = interrupted()
    claim = case.acquire(case.prepare())
    db = case.db
    retry = rollback("STARTED", operation_id=claim.operation_id, operator="reviewer", job_id="10", job_run_id="11",
                     from_state="ROLLING_BACK", created_at=NOW, start_time=NOW)
    if fault != "no_retry_intent":
        claim.receipts.expect([retry])
        db.events.append(retry)
    if fault == "duplicate_original":
        db.events.append(dict(case.receipt, audit_id="duplicate"))
    if fault == "duplicate_new":
        db.events.append(dict(db.events[-2], audit_id="duplicate"))
    if fault == "changed_intent":
        retry["detail"] = "reason='changed'"
    if fault == "mutated_original":
        db.events[3]["detail"] = "reason='changed'"
    if fault == "early_outcome":
        db.events.append(dict(retry, audit_id="unexpected", phase="FAILED"))
    if fault == "missing_terminal":
        claim.consume_dispatch(NAME)
        db.live = case.table.table_type = "EXTERNAL"
        with pytest.raises(lc.ClaimConflict):
            claim.consume_effect([NAME], ("restore", "resource"))
        with pytest.raises(lc.ClaimConflict):
            claim.finish([dict(full_name=NAME, state="ROLLED_BACK")], ["state"])
    else:
        with pytest.raises(lc.ClaimConflict):
            claim.consume_dispatch(NAME)
    assert db.row["operation_id"] == claim.operation_id


def test_deadline_applies_to_dispatch_not_bookkeeping(interrupted):
    cutoff = START + timedelta(days=14)
    case = interrupted()
    assert case.prepare(now=cutoff - timedelta(microseconds=1)) == "RETRY_ROLLBACK"
    with pytest.raises(lc.ClaimConflict):
        case.prepare(now=cutoff)
    assert interrupted(live="EXTERNAL").prepare(now=cutoff) == "FINISH_ROLLBACK"
    assert interrupted(owner=CONVERT).prepare(now=cutoff) == "RECONCILE_CONVERT"


@pytest.mark.parametrize("problem", ["string", "scope", "operator", "jobs", "uc", "history", "expired"])
def test_revalidate_before_takeover(interrupted, problem, monkeypatch):
    from migration import operation_recovery as recovery

    case = interrupted()
    mode = case.prepare()
    if problem == "string":
        mode = str(mode)
    elif problem == "scope":
        case.arguments["row"]["table_name"] = "other"
    elif problem == "operator":
        case.arguments["operator"] = "other"
    elif problem == "jobs":
        case.run.state.life_cycle_state = "RUNNING"
    elif problem == "uc":
        case.table.table_id = "replacement"
    elif problem == "history":
        case.db.events.append(rollback("FAILED"))
    elif problem == "expired":
        monkeypatch.setattr(recovery, "_now", lambda: START + timedelta(days=14))
    with pytest.raises(lc.ClaimConflict):
        case.acquire(mode)
    assert not case.db.views


def test_competing_workers_cannot_both_take_over(interrupted):
    case = interrupted()
    first, second = case.prepare(), case.prepare()
    winners = []
    case.db.before_merge = lambda: winners.append(case.acquire(second))
    with pytest.raises(lc.ClaimConflict):
        case.acquire(first)
    winner, = winners
    assert case.db.row["operation_id"] == winner.operation_id
    publish(case, winner, "STARTED")
    winner.consume_dispatch(NAME)
    with pytest.raises(lc.ClaimConflict):
        case.acquire(second)


@pytest.mark.parametrize("problem", ["lost_audit", "worker_reactivated", "uc_changed", "late_outcome"])
def test_takeover_requires_a_durable_receipt_and_drain_after_the_append(interrupted, monkeypatch, problem):
    case = interrupted()
    mode = case.prepare()

    def append(spark, catalog, schema, rows):
        if problem != "lost_audit":
            spark.events.extend(rows)
        if problem == "worker_reactivated":
            case.run.state.life_cycle_state = "RUNNING"
        elif problem == "uc_changed":
            case.table.table_id = "replacement"
        elif problem == "late_outcome":
            spark.events.append(rollback("SUCCESS"))
        return len(rows)

    monkeypatch.setattr(audit, "append_audit_rows", append)
    with pytest.raises(lc.ClaimConflict):
        case.acquire(mode)
    assert case.db.row["operation_id"] == ROLLBACK
    assert not case.db.views


def test_retry_cannot_finish_or_start_workloads_on_a_late_unrelated_external_change(interrupted):
    case = interrupted()
    claim = case.acquire(case.prepare())
    publish(case, claim, "STARTED")
    case.db.live = case.table.table_type = "EXTERNAL"
    with pytest.raises(lc.ClaimConflict):
        claim.consume_dispatch(NAME)
    with pytest.raises(lc.ClaimConflict):
        claim.consume_effect([NAME], ("restore", "job"))
    with pytest.raises(lc.ClaimConflict):
        claim.finish([dict(full_name=NAME, state="ROLLED_BACK")], ["state"])


def test_late_expiry_and_lost_restore_permits_do_not_replay(interrupted, monkeypatch):
    from migration import operation_recovery as recovery

    case = interrupted()
    claim = case.acquire(case.prepare())
    publish(case, claim, "STARTED")
    monkeypatch.setattr(recovery, "_now", lambda: START + timedelta(days=14))
    with pytest.raises(lc.ClaimConflict):
        claim.consume_dispatch(NAME)
    monkeypatch.setattr(recovery, "_now", lambda: NOW)
    with pytest.raises(lc.ClaimConflict):
        claim.consume_dispatch(NAME)
    case = interrupted(live="EXTERNAL")
    claim = case.acquire(case.prepare())
    publish(case, claim, "SUCCESS")
    claim.consume_effect([NAME], ("restore", "job"))
    with pytest.raises(lc.ClaimConflict):
        claim.consume_effect([NAME], ("restore", "job"))
    case.db.set(operation_id="another")
    with pytest.raises(lc.ClaimConflict):
        claim.consume_effect([NAME], ("restore", "pipeline"))


@pytest.mark.parametrize("when", ["audit", "merge", "readback", "dispatch", "finish"])
def test_interruption_or_drift_is_not_authority(interrupted, monkeypatch, when):
    case = interrupted()
    mode = case.prepare()
    if when == "audit":
        monkeypatch.setattr(audit, "append_audit_rows", Mock(side_effect=RuntimeError("audit unavailable")))
    elif when == "merge":
        case.db.before_merge = lambda: case.db.set(conversion_cycle_id="other")
    elif when == "readback":
        def lost_after_write(spark, source, sql, view):
            spark.merge(source, sql, view)
            spark.set(operation_id="other")
            return 1
        monkeypatch.setattr(lc, "_merge", lost_after_write)
    with pytest.raises(RuntimeError):
        claim = case.acquire(mode)
        publish(case, claim, "STARTED")
        if when == "dispatch":
            case.run.state.life_cycle_state = "RUNNING"
            claim.consume_dispatch(NAME)
        elif when == "finish":
            claim.consume_dispatch(NAME)
            case.table.table_type = case.db.live = "EXTERNAL"
            publish(case, claim, "SUCCESS")
            case.db.before_merge = lambda: case.db.set(conversion_cycle_id="other")
            claim.finish([dict(full_name=NAME, state="ROLLED_BACK")], ["state"])
    assert case.db.row["state"] == "ROLLING_BACK"
    if when in ("audit", "merge"):
        assert case.db.row["operation_id"] == ROLLBACK
