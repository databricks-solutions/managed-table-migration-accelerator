"""Execute the 05b cells with the 05b/11d task identities and the H3/H6 SQL adapters."""

import json
from types import SimpleNamespace as NS

import pytest

from migration import operation_receipts as receipts, workload_recovery as wr
from .test_workload_platform import MS
from .test_workload_recovery import MAINT, OTHER, PIPE, PO, STREAM, WRITER, local  # noqa: F401
from .test_workload_restore_edges import edge  # noqa: F401


@pytest.mark.parametrize("bulk", [False, True])
def test_records_complete_physical_group_before_restore_and_each_real_binding(edge, bulk, monkeypatch):
    edge.freeze(MAINT, OTHER)
    child = "single"
    if bulk:
        edge.params["receipt_task_key"] = "unfreeze_one_wave"
        child = receipts.wave("new", "w")
        selector = dict(edge.execution(), task_key="select_batch", task_run_id="90")
        receipts.expect(edge.db, "c", "s", selector, "unfreeze", [child])
    restore = wr.Workloads.restore

    def before_restore(worker, rows, **kwargs):
        start, = edge.records("STARTED")
        assert start["child_key"] == child and start["task_key"] == edge.params["receipt_task_key"]
        assert json.loads(start["keys_json"]) == sorted([MAINT["ledger_key"], OTHER["ledger_key"]])
        assert edge.outcome() == "UNKNOWN"
        return restore(worker, rows, **kwargs)

    monkeypatch.setattr(wr.Workloads, "restore", before_restore)
    edge.forward()
    assert edge.outcome() == "SUCCEEDED"
    assert len(edge.records("VERIFICATION")) == len(edge.records("RESULT")) == 2
    ledger = {r["ledger_key"]: r for r in edge.db.read()}
    for row in edge.records("VERIFICATION"):
        lr = ledger[row["target_key"]]
        assert row["operation_id"] == lr["restore_operation_id"] != lr["operation_id"]
        assert row["conversion_cycle_id"] == edge.proofs[lr["full_name"]]["conversion_cycle_id"]
        assert row["target_id"] == lr["target_id"] and row["full_name"] == lr["full_name"]
        assert json.loads(row["detail"])["conversion_cycles"] == json.loads(lr["evidence"])["conversion_cycles"]


@pytest.mark.parametrize("op", [PO, WRITER])
def test_schema_and_abort_have_no_invented_single_cycle(edge, op):
    edge.freeze(op)
    if op == WRITER:
        edge.members = ["c.s.u"]
        edge.not_started("c.s.u", "DRY_RUN_OK")
    else:
        edge.ns.update(PLAN_RUN_ID="", WAVE_ID="", TARGET_SCHEMA="c.s")
    edge.forward()
    assert edge.outcome() == "SUCCEEDED"
    result, = edge.records("RESULT")
    proof, = edge.records("VERIFICATION")
    assert proof["conversion_cycle_id"] is result["conversion_cycle_id"] is None
    assert result["target_id"] == op["target_id"]
    bindings = json.loads(proof["detail"])["conversion_cycles"]
    assert set(bindings) == (set(edge.proofs) if op == PO else set())


def test_pipeline_records_the_verified_incremental_update(edge):
    pipeline = edge.ws.pipelines.get.return_value
    pipeline.state, pipeline.latest_updates = "IDLE", []
    edge.freeze(PIPE)
    edge.members = ["c.s.t"]
    edge.ws.pipelines.get_update.return_value.update.creation_time = MS + 5001
    effects = []

    def start(method, path, *, headers, data):
        assert method == "POST" and path.endswith("/pipelines/pipe/updates")
        effects.append(json.loads(data.read())["full_refresh"])
        pipeline.state, pipeline.latest_updates = "RUNNING", [NS(update_id="new", state="RUNNING")]
        return {"update_id": "new"}

    edge.ws.api_client.do = start
    edge.forward()
    proof, = edge.records("VERIFICATION")
    assert edge.outcome() == "SUCCEEDED" and effects == [False]
    assert proof["target_id"] == "pipe" and json.loads(proof["detail"])["restart_id"] == "new"


def test_preflight_refusal_has_a_result_but_no_restore_owner_or_verification(edge):
    edge.freeze(MAINT)
    edge.state("c.s.m", "CONVERTING", "convert:other")
    with pytest.raises(RuntimeError, match="unresolved"):
        edge.forward()
    result, = edge.records("RESULT")
    assert edge.outcome() == result["outcome"] == "REFUSED"
    assert result["operation_id"] is result["conversion_cycle_id"] is None
    assert not edge.records("VERIFICATION") and not edge.ws.jobs.effects


@pytest.mark.parametrize("change", [
    "restore_operation_id='replaced'", "restore_verified_at=NULL", "restart_id=NULL",
    "restart_id='different-live-run'",
    "evidence=replace(evidence, 'cycle-t', 'superseded')",
    "evidence=replace(evidence, 'id-t', 'different-table')",
    "evidence=replace(evidence, 'convert:attempt', 'other-conversion')",
])
def test_changed_ledger_after_worker_verification_cannot_be_certified(edge, monkeypatch, change):
    edge.freeze(STREAM)
    edge.members = ["c.s.t"]
    start = edge.ws.jobs.run_now
    edge.ws.jobs.run_now = lambda **kw: setattr(edge.ws.jobs, "ids", (31,)) or start(**kw)
    restore = wr.Workloads.restore

    def drift(worker, rows, **kwargs):
        results = restore(worker, rows, **kwargs)
        assert results[0]["verified"]
        edge.db.db.execute(f"UPDATE ledger SET {change}")
        return results

    monkeypatch.setattr(wr.Workloads, "restore", drift)
    with pytest.raises(ValueError, match="Operation receipts"):
        edge.forward()
    assert edge.outcome() == "UNKNOWN" and not edge.records("COMPLETE")
    assert [e[0] for e in edge.ws.jobs.effects] == ["start", "update"]


def test_changed_schema_restore_member_cannot_be_certified(edge, monkeypatch):
    edge.freeze(PO)
    edge.ns.update(PLAN_RUN_ID="", WAVE_ID="", TARGET_SCHEMA="c.s")
    restore = wr.Workloads.restore

    def drift(worker, rows, **kwargs):
        results = restore(worker, rows, **kwargs)
        assert results[0]["verified"]
        edge.db.db.execute("UPDATE ledger SET evidence=replace(evidence, 'cycle-t', 'other-cycle')")
        return results

    monkeypatch.setattr(wr.Workloads, "restore", drift)
    with pytest.raises(ValueError, match="Operation receipts"):
        edge.forward()
    assert edge.outcome() == "UNKNOWN"
    assert not edge.records("COMPLETE") and not edge.records("RUN")
    assert len(edge.alters) == 1


@pytest.mark.parametrize("fault", ["partial", "unknown_task", "wrong_stage", "workspace", "no_selector",
                                   "other_wave", "missing_start"])
def test_invalid_identity_or_missing_selection_never_dispatches(edge, fault):
    edge.freeze(WRITER)
    edge.members = ["c.s.u"]
    if fault == "partial":
        del edge.params["receipt_repair_count"]
    elif fault == "unknown_task":
        edge.params["receipt_task_key"] = "unfreeze_batch"
    elif fault == "wrong_stage":
        edge.params["receipt_stage"] = "convert"
    elif fault == "workspace":
        edge.params["receipt_workspace_id"] = "8"
    elif fault in ("no_selector", "other_wave"):
        edge.params["receipt_task_key"] = "unfreeze_one_wave"
        if fault == "other_wave":
            receipts.expect(edge.db, "c", "s", dict(edge.execution(), task_key="select_batch", task_run_id="90"),
                            "unfreeze", [receipts.wave("old", "wave")])
    else:
        edge.receipts.lose = "STARTED"
    before = edge.db.read(), edge.db.claim()
    with pytest.raises((ValueError, RuntimeError)):
        edge.forward()
    assert before == (edge.db.read(), edge.db.claim()) and not edge.ws.jobs.effects
    assert not edge.records("VERIFICATION")
    if fault in ("partial", "unknown_task", "wrong_stage", "workspace"):
        assert not edge.receipts.rows()


@pytest.mark.parametrize("execute", [False, True])
def test_manual_preview_has_no_run_evidence_and_cannot_execute(edge, execute):
    edge.freeze(MAINT)
    edge.params.clear()
    edge.params.update(job_id="", job_run_id="")
    if execute:
        with pytest.raises(RuntimeError):
            edge.forward()
    else:
        edge.forward(execute=False)
    assert edge.execution() is None and edge.outcome() == "UNKNOWN"
    assert not edge.receipts.rows() and not edge.ws.jobs.effects and edge.db.claim()["status"] == "FROZEN"


def test_missing_verification_publication_does_not_replay_work(edge):
    edge.freeze(WRITER)
    edge.members = ["c.s.u"]
    edge.receipts.lose = "VERIFICATION"
    with pytest.raises(ValueError, match="readback"):
        edge.forward()
    assert edge.outcome() == "UNKNOWN" and not edge.records("COMPLETE")
    assert edge.db.claim()["status"] == "UNFROZEN" and len(edge.ws.jobs.effects) == 1


def test_lost_run_after_verified_restore_never_replays_or_repairs_at_leaf(edge):
    edge.freeze(WRITER)
    edge.members = ["c.s.u"]
    edge.receipts.lose = "RUN"
    with pytest.raises(ValueError, match="readback"):
        edge.forward()
    complete, = edge.records("COMPLETE")
    assert complete["outcome"] == "SUCCEEDED" and not edge.records("RUN")
    before = edge.receipts.merges.copy()
    assert edge.outcome() == "UNKNOWN"
    assert edge.receipts.merges == before
    assert edge.db.claim()["status"] == "UNFROZEN" and len(edge.ws.jobs.effects) == 1


def test_unexpected_completion_outcome_is_not_a_success(edge, monkeypatch):
    edge.freeze(WRITER)
    edge.members = ["c.s.u"]
    begin = receipts.begin

    def interrupted(*args, **kwargs):
        begin(*args, **kwargs)
        return NS(complete=lambda items: "UNKNOWN")

    monkeypatch.setattr(receipts, "begin", interrupted)
    with pytest.raises(RuntimeError, match="receipt"):
        edge.forward()
    assert edge.outcome() == "UNKNOWN" and len(edge.ws.jobs.effects) == 1


def test_unverified_execution_fails_after_durable_partial_result(edge, monkeypatch):
    edge.freeze(PO, STREAM)
    edge.members = ["c.s.t"]
    restore = wr.Workloads.restore

    def incomplete(worker, rows, **kwargs):
        results = restore(worker, rows, **kwargs)
        if rows[0]["op_kind"] == STREAM["op_kind"]:
            assert not results[0]["verified"]
            results[0]["status"] = "RESTORED"  # status alone cannot grant credit
        return results

    monkeypatch.setattr(wr.Workloads, "restore", incomplete)
    with pytest.raises(RuntimeError, match="unresolved"):
        edge.forward()
    assert edge.outcome() == "PARTIAL"
    assert {r["target_key"]: r["outcome"] for r in edge.records("RESULT")} == {
        PO["ledger_key"]: "SUCCEEDED", STREAM["ledger_key"]: "FAILED"}
    proof, = edge.records("VERIFICATION")
    assert proof["target_key"] == PO["ledger_key"] and edge.db.claim()["status"] == "RESTORE_PENDING"
