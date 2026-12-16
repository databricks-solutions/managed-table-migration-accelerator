"""O02: execute 05/11c selection through sign-off with real claims and receipt readback."""

import json
from unittest.mock import MagicMock

import pytest

from migration import operation_receipts as receipts, telemetry as tm, validate as vd
from .test_check_publication import Row, TABLE, _stage, frame
from .test_operational_outcomes import BATCH, EXEC, TAIL, checks


@pytest.fixture
def run(monkeypatch):
    stage = _stage("05_validate", monkeypatch)
    stage.refresh = False
    stage.post_count = 9

    def query(sql, args=None):
        if sql.startswith("SELECT COUNT(*)"):
            return frame([Row(c=10 if "VERSION AS OF" in sql else stage.post_count)])
        return stage.query(sql, args)

    stage.spark.sql.side_effect = query
    return stage


def test_row_loss_fails_after_publication_then_warn_only_retry_preserves_history(run, capsys):
    observed = {}

    def before_claim(rows):
        if rows[0]["action"] == "LIFECYCLE_CLAIM":
            observed["claim"] = run.receipts.rows()

    def before_release():
        observed["release"] = run.receipts.rows()

    run.before_audit = before_claim
    run.before_finish = before_release
    with pytest.raises(RuntimeError, match="FAILED"):
        run.run(report=True)
    assert observed["claim"] == observed["release"]
    assert [r["receipt_kind"] for r in observed["claim"]] == ["EXPECTED", "STARTED"]
    start = observed["claim"][1]
    assert start["child_key"] == "single" and json.loads(start["keys_json"]) == [TABLE]
    assert run.current["state"] == "CONVERTED" and run.current["validation_failed"]
    assert run.current["operation_id"] is None
    owner = run.current["validation_operation_id"]
    assert owner != "prior" and owner != run.proof["operation_id"]
    assert all(r["job_run_id"] == EXEC["job_run_id"] and r["job_id"] == EXEC["job_id"] for r in run.audit)
    assert run.receipts.read("validate") == "FAILED"
    first = run.receipts.rows()
    written = [r for r in first if r["receipt_kind"] == "CHECK"]
    assert len(written) == 8
    assert all(r["operation_id"] == owner and r["conversion_cycle_id"] == "cycle" for r in written)
    assert [(r["check_num"], r["check_name"], r["status"], r["detail"]) for r in written] == [
        (r["check_num"], r["check_name"], r["status"], r["detail"]) for r in run.cache]
    assert [r["check_name"] for r in written if r["status"] == "FAIL"] == ["rowcount"]
    assert run.telemetry.finish.call_args.args == (tm.OUTCOME_FAILED,)
    assert "validated=0  failed=1  pending(CONVERTED)=1" in capsys.readouterr().out

    run.before_audit = run.before_finish = None
    run.selected = [Row(run.current)]
    run.params.update(job_run_id="32", receipt_task_run_id="42")
    run.post_count = 10
    run.run(report=True)
    assert run.current["state"] == "VALIDATED" and not run.current["validation_failed"]
    second = run.current["validation_operation_id"]
    assert second != owner
    assert run.receipts.read("validate", dict(TAIL, job_run_id="32", task_run_id="50")) == "SUCCEEDED"
    assert run.receipts.rows()[:len(first)] == first
    assert run.receipts.read("validate") == "FAILED"
    assert any(r["operation_id"] == second and r["check_name"] == "streaming_restart"
               and r["status"] == "WARN" for r in run.receipts.rows())
    assert run.telemetry.finish.call_args.args == (tm.OUTCOME_OK,)
    assert "validated=1  failed=0  pending(CONVERTED)=0" in capsys.readouterr().out
    assert run.events.count("select") == 2  # no estate-wide pending query
    assert not any(c.args[0].endswith("validation_results") for c in run.spark.table.call_args_list)
    assert run.spark.createDataFrame.call_args.args[0] == run.cache
    assert run.display.call_count == 2


def test_failed_and_successful_checks_bind_to_their_own_cycles():
    names = [TABLE, "c.s.u"]
    proofs = {n: {"conversion_cycle_id": f"cycle-{n}"} for n in names}
    rows = [dict(row, full_name=n) for n in names for row in checks(rowcount="FAIL" if n == TABLE else "PASS")]
    updates = [dict(full_name=TABLE, state="CONVERTED", validation_failed=True),
               dict(full_name="c.s.u", state="VALIDATED", validation_failed=False)]
    items = vd.receipt_items("validate:1", proofs, rows[::-1], updates)
    assert receipts.combine(i["outcome"] for i in items) == "PARTIAL"
    for item in items:
        name = item["key"]
        assert item["conversion_cycle_id"] == f"cycle-{name}"
        assert len(item["checks"]) == 8 and all(c["full_name"] == name for c in item["checks"])
    with pytest.raises(ValueError):
        vd.receipt_items("validate:1", proofs, rows[1:], updates)


def test_nonempty_bulk_worker_records_only_its_child_not_a_missing_sibling(run):
    run.params.update(plan_run_id="p", batch_id="b", receipt_task_key="validate_one_schema",
                      catalog_filter="c", schema_filter="s")
    child = receipts.schema("c", "s")
    receipts.expect(run.receipts, "c", "s", BATCH, "validate", [child, receipts.schema("c", "other")])
    run.post_count = 10
    run.run(report=True)
    complete, = [r for r in run.receipts.rows() if r["receipt_kind"] == "COMPLETE"]
    assert complete["child_key"] == child and complete["outcome"] == "SUCCEEDED"
    assert run.receipts.read("validate") == "UNKNOWN"


@pytest.mark.parametrize("bulk", [False, True])
def test_explicit_empty_selection_is_an_attempt_local_noop(run, bulk):
    run.selected = []
    child = "single"
    if bulk:
        run.params.update(plan_run_id="p", batch_id="b", receipt_task_key="validate_one_schema",
                          catalog_filter="c_%", schema_filter="sales_*")
        child = receipts.schema("c_%", "sales_*")
        receipts.expect(run.receipts, "c", "s", BATCH, "validate", [child])
        cols = {name: MagicMock() for name in ("catalog", "schema")}
        run.functions.col.side_effect = lambda name: cols.get(name, MagicMock())

    run.run(report=True)
    assert run.receipts.read("validate") == "NO_OP"
    start, = [r for r in run.receipts.rows() if r["receipt_kind"] == "STARTED"]
    assert start["child_key"] == child and json.loads(start["keys_json"]) == []
    assert not run.audit and not run.merges and run.current["validation_operation_id"] == "prior"
    assert run.telemetry.finish.call_args.args == (tm.OUTCOME_NOOP,)
    assert run.telemetry.finish.call_args.kwargs["counts"] == dict(targets=0, validated=0, failed=0, pending=0)
    if bulk:
        for name, col in cols.items():
            col.__eq__.assert_called_once_with(run.params[f"{name}_filter"])
            col.like.assert_not_called()


@pytest.mark.parametrize("missing", ["manual", "identity", "stage", "task", "selector", "plan", "batch"])
def test_missing_identity_or_unselected_schema_cannot_publish(run, missing):
    if missing == "manual":
        run.params.clear()
    elif missing == "identity":
        del run.params["receipt_task_run_id"]
    elif missing == "stage":
        del run.params["receipt_stage"]
    elif missing == "task":
        run.params["receipt_task_key"] = "validate_one_schema"
    else:
        run.params.update(receipt_task_key="validate_one_schema", plan_run_id="p", batch_id="b",
                          catalog_filter="c", schema_filter="s")
        if missing != "selector":
            receipts.expect(run.receipts, "c", "s", BATCH, "validate", [receipts.schema("c", "s")])
            del run.params["plan_run_id" if missing == "plan" else "batch_id"]
    with pytest.raises((RuntimeError, ValueError)):
        run.run(report=True)
    assert "claim" not in run.events and not run.audit and not run.merges
    assert not [r for r in run.receipts.rows() if r["receipt_kind"] != "EXPECTED"]
    assert run.current["validation_operation_id"] == "prior"


@pytest.mark.parametrize("missing", ["STARTED", "CHECK", "COMPLETE"])
def test_partial_receipt_fails_without_replaying_or_reversing_accepted_work(run, missing):
    run.post_count = 10
    run.receipts.lose = missing
    with pytest.raises(ValueError, match="readback"):
        run.run(report=True)
    assert run.receipts.read("validate") == "UNKNOWN"
    assert not any(r["receipt_kind"] == "COMPLETE" for r in run.receipts.rows())
    if missing == "STARTED":
        assert not run.audit and not run.merges and "claim" not in run.events
        assert run.current["validation_operation_id"] == "prior"
    else:
        assert run.current["state"] == "VALIDATED" and run.current["operation_id"] is None
        assert run.events.count("claim") == run.events.count("accept") == len(run.merges) == 1
        assert len([r for r in run.audit if r["action"] == "VALIDATE"
                    and r["operation_id"] == run.current["validation_operation_id"]
                    and json.loads(r["detail"])["kind"] == "check"]) == 8


def test_interrupted_cache_projection_never_publishes_a_complete_child(run):
    def interrupt():
        raise RuntimeError("interrupted projection")

    run.before_merge = interrupt
    with pytest.raises(RuntimeError, match="interrupted projection"):
        run.run(report=True)
    assert run.current["operation_id"] == run.current["validation_operation_id"] != "prior"
    assert run.cache == ["previously accepted check"]
    assert [r["receipt_kind"] for r in run.receipts.rows()] == ["EXPECTED", "STARTED"]
    assert run.receipts.read("validate") == "UNKNOWN"
