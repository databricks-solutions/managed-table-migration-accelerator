"""One-table pilot: compare the HTTP and MCP wire shapes, not their prose."""
from copy import deepcopy
import json

import pytest

from .test_operational_outcomes import TABLE, Spark, checks, item, ledger, restore_item, single, with_ledger
from migration import operation_receipts, reviewed_scope
from migration.e2e_pilot import require_finish, require_receipt, require_review


PIN = dict(plan_run_id="p", wave_id="w", bucket="pilot")
ROW = dict(PIN, full_name=TABLE, eligibility="ELIGIBLE", state="DRY_RUN_OK",
           state_revision="9007199254740993", operation_id=None)
SNAP = reviewed_scope.wave_snapshot("p", "w", [ROW])


def preflights(snapshot=SNAP, verdict="READY_TO_CONVERT"):
    doc = deepcopy(snapshot)
    doc["actionable_members"] = deepcopy(doc["members"]) if doc.pop("actionable") else []
    writer = dict(full_name=TABLE, job_id="22", writer_class="SCHEDULED_JOB")
    doc["writers"] = dict(jobs=[writer], will_be_paused=[writer.copy()], stop_coverage="VERIFIED")
    doc.update(target="wave:w", resolved_as="wave", verdict=verdict, blockers=[], then=[], next_step=None)
    if verdict == "READY_TO_CONVERT":
        tool = "mtm_convert"
        args = dict(wave_ids="w", expected_plan_run_id="p", expected_scope_digest=snapshot["scope_digest"])
        doc["then"] = ["mtm_validate", "mtm_unfreeze", "mtm_enable_optimization"]
    elif verdict == "NEEDS_FINISH":
        tool = "mtm_enable_optimization"
        args = dict(wave_id="w", plan_run_id="p", confirm_execute=True, enable_po_on_convert=True,
                    auto_liquid_policy="enable_eligible")
    else:
        return doc, deepcopy(doc)
    doc["next_step"] = dict(tool=tool, args=args, reversible=True, mutating=True)
    app = deepcopy(doc)
    app["next_step"]["args"]["confirm"] = True
    if tool == "mtm_convert":
        app["next_step"]["args"]["confirm_compaction_paused"] = True
    return app, doc


def test_review_matches_exact_bigint_and_distinct_confirmation_templates():
    app, mcp = preflights()
    require_review(SNAP, app, mcp, writer_id="22")
    with pytest.raises(ValueError):
        require_review(SNAP, mcp, app, writer_id="22")
    mcp.update(target=TABLE, resolved_as="table", blast_radius=dict(wave_atomic=True, also_converts=[]))
    require_review(SNAP, app, mcp, writer_id="22")
    mcp["blast_radius"]["also_converts"].append("cat.sch.u")
    with pytest.raises(ValueError):
        require_review(SNAP, app, mcp, writer_id="22")


@pytest.mark.parametrize("change", ["absent", "unknown", "empty", "extra", "writer", "table", "class",
                                    "pause_target", "missing_then", "no_restore", "reordered"])
def test_pilot_requires_the_actual_stopped_writer_and_remaining_path(change):
    for i in range(2):
        docs = preflights()
        doc = docs[i]
        writers = doc["writers"]
        job = writers["jobs"][0]
        if change == "absent":
            del doc["writers"]
        elif change == "unknown":
            writers["stop_coverage"] = None
        elif change == "empty":
            writers["jobs"] = []
        elif change == "extra":
            writers["jobs"].append(dict(job, job_id="23"))
        elif change == "writer":
            job["job_id"] = "23"
            writers["will_be_paused"][0]["job_id"] = "23"
        elif change == "table":
            job["full_name"] = "cat.sch.other"
        elif change == "class":
            job["writer_class"] = "USER"
        elif change == "pause_target":
            writers["will_be_paused"] = []
        elif change == "missing_then":
            del doc["then"]
        elif change == "no_restore":
            doc["then"].remove("mtm_unfreeze")
        elif change == "reordered":
            doc["then"].reverse()
        with pytest.raises(ValueError):
            require_review(SNAP, *docs, writer_id="22")


@pytest.mark.parametrize("change", [
    {"verdict": "BLOCKED"}, {"wave_id": "other"}, {"plan_run_id": "old"}, {"bucket": "normal"},
    {"scope_digest": "0" * 64}, {"members": []}, {"actionable_members": []}, {"next_step": None},
    {"target": "cat.sch"}, {"blast_radius": {"wave_atomic": True, "also_converts": ["cat.sch.u"]}},
    {"blockers": [{"full_name": TABLE}]},
])
def test_neither_surface_can_contradict_the_review(change):
    for i in range(2):
        docs = preflights()
        docs[i].update(change)
        with pytest.raises(ValueError):
            require_review(SNAP, *docs, writer_id="22")


@pytest.mark.parametrize("change", [
    {"wave_ids": "w,x"}, {"target_schema": "cat.sch"}, {"expected_plan_run_id": "old"},
    {"expected_scope_digest": "0" * 64}, {"confirm_vacuum_window": True}, {"allow_unreviewed": False},
])
def test_no_extra_or_changed_submission_arguments(change):
    for i in range(2):
        docs = preflights()
        docs[i]["next_step"]["args"].update(change)
        with pytest.raises(ValueError):
            require_review(SNAP, *docs, writer_id="22")


@pytest.mark.parametrize("snapshot", [
    dict(SNAP, scope_digest="b" * 64), dict(SNAP, actionable=[]),
    reviewed_scope.wave_snapshot("p", "w", [dict(ROW, state="CONVERTING")]),
    reviewed_scope.wave_snapshot("p", "w", [ROW, dict(ROW, full_name="cat.sch.u", state="VALIDATED")]),
])
def test_two_agreeing_preflights_cannot_certify_a_bad_snapshot(snapshot):
    with pytest.raises(ValueError):
        require_review(snapshot, *preflights(snapshot), writer_id="22")


def status_doc(alias, *, writer=True, restore_run="31"):
    """Produce real local receipt rows, then apply runReceipts.pure.ts's sample projection."""
    stage = "unfreeze" if alias == "unfreeze_verify" else alias
    if stage == "unfreeze":
        row = ledger(op_kind="PAUSE_WRITER_JOB", ledger_key=f"PAUSE_WRITER_JOB|{TABLE}|22",
                     restart_id=None) if writer else ledger()
        row["evidence"] = json.dumps(dict(json.loads(row["evidence"]), restore_job_run_id=restore_run))
        db, target = with_ledger(row), restore_item(row)
    else:
        db, target = Spark(), item(conversion_cycle_id="cycle")
        if stage == "validate":
            target["checks"] = checks()[::-1]  # unordered, including an advisory restart WARN
    single(db, stage, [target["key"]]).complete([target])
    rows = db.rows()
    run, = [r for r in rows if r["receipt_kind"] == "RUN"]
    op = dict(operation_receipts.complete_identity(run), stage=stage, outcome=run["outcome"],
              run_receipt_id=run["receipt_id"], receipt_count=len(rows), sample_limit_per_kind=50)
    for kind, key, count in (("COMPLETE", "children", "child"), ("RESULT", "results", "target"),
                             ("CHECK", "checks", "check"), ("VERIFICATION", "verifications", "verification")):
        op[key] = [{k: v for k, v in r.items() if k not in ("recorded_at", "keys_json", "evidence_digest")}
                   for r in rows if r["receipt_kind"] == kind]
        op[count + "_count"] = len(op[key])
    return dict(jobs=dict(alias=alias, run_id=31, state="TERMINATED", result_state="SUCCESS"), operation=op)


@pytest.mark.parametrize("alias", ["convert", "validate", "unfreeze_verify"])
def test_distinct_jobs_operation_and_exact_target_success(alias):
    doc = status_doc(alias)
    require_receipt(alias, 31, doc, TABLE, "cycle", "22")
    for name, cycle in (("cat.sch.u", "cycle"), (TABLE, "old")):
        with pytest.raises(ValueError):
            require_receipt(alias, 31, doc, name, cycle, "22")
    for key, change in [
        ("jobs", {"state": "RUNNING"}), ("jobs", {"result_state": "FAILED"}),
        ("jobs", {"run_id": "31"}), ("jobs", {"alias": "bulk_convert"}),
        ("operation", {"stage": "other"}), ("operation", {"job_run_id": "32"}),
        ("operation", {"outcome": "NO_OP"}), ("operation", {"outcome": "UNKNOWN"}),
        ("operation", {"target_count": 2}), ("operation", {"results": []}),
        ("operation", {"children": [None]}), ("operation", {"receipt_count": None}),
    ]:
        with pytest.raises(ValueError):
            require_receipt(alias, 31, {**doc, key: {**doc[key], **change}}, TABLE, "cycle", "22")
    for collection in ("children", "results"):
        bad = deepcopy(doc)
        bad["operation"][collection][0]["outcome"] = "NO_OP"
        with pytest.raises(ValueError):
            require_receipt(alias, 31, bad, TABLE, "cycle", "22")


@pytest.mark.parametrize("part", ["run", "children", "results", "checks"])
def test_reject_unrelated_receipt_identity(part):
    doc = status_doc("validate")
    op = doc["operation"]
    if part == "run":
        op["run_receipt_id"] = "0" * 64
    else:
        op[part][0]["receipt_id"] = op["run_receipt_id"]
    with pytest.raises(ValueError):
        require_receipt("validate", 31, doc, TABLE, "cycle", "22")


@pytest.mark.parametrize("change", [
    {"check_num": 1}, {"check_name": "type"}, {"status": "FAIL"}, {"status": "UNKNOWN"},
    {"status": "WARN"}, {"operation_id": "other"}, {"conversion_cycle_id": "old"},
    {"full_name": "cat.sch.u"}, {"task_run_id": "42"},
])
def test_all_eight_checks_bound_to_validation_attempt(change):
    doc = status_doc("validate")
    row, = [c for c in doc["operation"]["checks"] if c["check_num"] == 3]
    row.update(change)
    with pytest.raises(ValueError):
        require_receipt("validate", 31, doc, TABLE, "cycle", "22")


def test_fresh_pilot_cannot_claim_an_earlier_runs_verified_restore():
    doc = status_doc("unfreeze_verify", restore_run="30")
    with pytest.raises(ValueError):
        require_receipt("unfreeze_verify", 31, doc, TABLE, "cycle", "22")


def test_writer_requires_its_own_verified_restore_not_a_stream_or_an_abort():
    with pytest.raises(ValueError):
        require_receipt("unfreeze_verify", 31, status_doc("unfreeze_verify", writer=False), TABLE, "cycle", "22")
    doc = status_doc("unfreeze_verify")
    with pytest.raises(ValueError):
        require_receipt("unfreeze_verify", 31, doc, TABLE, "cycle", "23")
    verification, = doc["operation"]["verifications"]
    proof = json.loads(verification["detail"])
    for change in ({"status": "FROZEN"}, {"target_id": "23"}, {"operation_id": "other"},
                   {"detail": "{"}, {"detail": "{}"}, {"detail": json.dumps(dict(proof, dry_run=1))},
                   {"detail": json.dumps(dict(proof, schema="other"))},
                   {"detail": json.dumps(dict(proof, conversion_cycles={}))}):
        bad = deepcopy(doc)
        bad["operation"]["verifications"][0].update(change)
        with pytest.raises(ValueError):
            require_receipt("unfreeze_verify", 31, bad, TABLE, "cycle", "22")


def finish(pending=True):
    member = dict(ROW, state="VALIDATED", state_revision="9007199254740999", wave_member_count="1",
                  catalog="cat", schema="sch", table_name="t", drift_kind=None)
    snapshot = reviewed_scope.wave_snapshot("p", "w", [member])
    status = dict(PIN, total_tables="1", validated=1, group_key="cat.sch", membership_complete=True,
                  fully_migrated="true", plan_stale="false", optimize_pending=pending,
                  wave_state="AWAITING_ACTIONS" if pending else "DONE", open_post_convert=1,
                  converting=0, rolling_back=0, claimed="0", remaining_tables=0, dropped=0, blocked=0,
                  dry_run_ok=0, rolled_back=0, converted=0, converted_external=0, cleaned=0, flags_outranking=0,
                  open_blocking="0", open_pre_convert=0, open_post_convert_holding=0, open_reshare=0, open_compat=0)
    row = dict(plan_run_id="p", next_step_kind="optimize" if pending else "done",
               next_wave_id="w" if pending else None, next_bucket="pilot" if pending else None,
               next_selector="cat.sch" if pending else None, next_job_alias="enable_optimization" if pending else None)
    return (*preflights(snapshot, "NEEDS_FINISH" if pending else "ALREADY_DONE"), status, member, row)


@pytest.mark.parametrize("pending", [True, False])
def test_finish_distinguishes_optimization_from_completion_and_allows_nonholding_work(pending):
    require_finish(SNAP, *finish(pending), writer_id="22")


@pytest.mark.parametrize("index,change", [
    (0, {"scope_digest": SNAP["scope_digest"]}), (1, {"actionable_members": SNAP["members"]}),
    (1, {"verdict": "ALREADY_DONE"}), (0, {"next_step": None}), (1, {"then": ["mtm_unfreeze"]}),
    (0, {"writers": None}), (1, {"writers": {"stop_coverage": "VERIFIED", "jobs": []}}),
    (2, {"membership_complete": False}), (2, {"claimed": 1}), (2, {"open_post_convert_holding": 1}),
    (2, {"open_reshare": 1}), (2, {"open_compat": None}), (2, {"plan_stale": True}),
    (2, {"total_tables": True}), (2, {"validated": 0}), (2, {"optimize_pending": "unknown"}),
    (2, {"wave_state": "DONE"}), (3, {"operation_id": "active"}), (3, {"state": "CONVERTED"}),
    (3, {"catalog": "other"}), (3, {"schema": "other"}), (3, {"drift_kind": "STALE"}),
    (3, {"wave_member_count": 2}), (3, {"full_name": "cat.sch.u"}), (3, {"wave_id": "w2"}),
    (4, {"plan_run_id": "old"}), (4, {"next_wave_id": "w2"}), (4, {"next_step_kind": "unfreeze"}),
    (4, {"next_job_alias": "reshare"}), (4, {"next_selector": "cat.other"}),
])
def test_finish_refuses_mixed_or_incomplete_evidence(index, change):
    docs = finish()
    docs[index].update(change)
    with pytest.raises(ValueError):
        require_finish(SNAP, *docs, writer_id="22")


def test_missing_documents_fail_closed():
    with pytest.raises(ValueError):
        require_review(None, {}, {}, writer_id="22")
    with pytest.raises(ValueError):
        require_receipt("convert", 31, {"recent": []}, TABLE, "cycle", "22")
    with pytest.raises(ValueError):
        require_finish(SNAP, *finish()[:-1], None, writer_id="22")
