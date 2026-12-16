"""H6.1: exercise the actual terminal task with Jobs widgets and a recording receipt reader."""

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest
import yaml

import migration


BACKEND = Path(__file__).resolve().parents[2]
JOBS = {
    "03c_freeze": (None, "freeze", None),
    "11b_bulk_freeze": ("select_batch", "freeze_batch", None),
    "04_convert": ("select_waves", "convert_waves", "convert"),
    "11_bulk_convert": ("select_batch", "convert_batch", "convert"),
    "05_validate": (None, "validate", "validate"),
    "11c_bulk_validate": ("select_batch", "validate_batch", "validate"),
    "05b_unfreeze_verify": (None, "unfreeze_verify", "unfreeze"),
    "11d_bulk_unfreeze": ("select_batch", "unfreeze_batch", "unfreeze"),
    "06_rollback": (None, "rollback", None),
}
RECEIPT = {
    "manifest_catalog": "${var.manifest_catalog}",
    "manifest_schema": "${var.manifest_schema}",
    "job_id": "{{job.id}}",
    "job_run_id": "{{job.run_id}}",
    "receipt_workspace_id": "{{workspace.id}}",
    "receipt_task_key": "{{task.name}}",
    "receipt_task_run_id": "{{task.run_id}}",
    "receipt_execution_count": "{{task.execution_count}}",
    "receipt_repair_count": "{{job.repair_count}}",
}


def _job(name):
    key = f"job_{name}"
    return yaml.safe_load((BACKEND / f"resources/{key}.yml").read_text())["resources"]["jobs"][key]


@pytest.mark.parametrize("name", JOBS)
def test_exact_graph_has_one_read_only_leaf_after_worker_and_refresh(name):
    selector, worker, stage = JOBS[name]
    spec = _job(name)
    tasks = {task["task_key"]: task for task in spec["tasks"]}
    expected = {"recompute_next_step", "check_outcome", worker}
    if selector:
        expected.add(selector)
    assert tasks.keys() == expected and len(spec["tasks"]) == len(expected)
    refresh = tasks["recompute_next_step"]
    assert refresh["depends_on"] == [{"task_key": worker}]
    assert refresh["run_if"] == "ALL_DONE"
    assert refresh["run_job_task"] == {"job_id": "${resources.jobs.job_08_conductor.id}"}
    leaf = tasks["check_outcome"]
    assert leaf["run_if"] == "ALL_DONE"
    assert sorted(dep["task_key"] for dep in leaf["depends_on"]) == sorted(expected - {"check_outcome"})
    assert all(dep.keys() == {"task_key"} for dep in leaf["depends_on"])
    statuses = {
        "worker_task": worker,
        "worker_result": "{{tasks.%s.result_state}}" % worker,
        "conductor_result": "{{tasks.recompute_next_step.result_state}}",
    }
    notebooks = [leaf]
    if selector:
        statuses["selector_result"] = "{{tasks.%s.result_state}}" % selector
        assert tasks[worker]["depends_on"] == [{"task_key": selector}]
        assert tasks[worker].get("run_if", "ALL_SUCCESS") == "ALL_SUCCESS"
        notebooks.extend([tasks[selector], tasks[worker]["for_each_task"]["task"]])
    else:
        notebooks.append(tasks[worker])
    identity = {**RECEIPT, "receipt_stage": stage} if stage else {}
    assert leaf["notebook_task"] == {
        "notebook_path": "../notebooks/check_outcome.py",
        "base_parameters": {**statuses, **identity},
    }
    assert not ({p["name"] for p in spec["parameters"]} & (statuses.keys() | identity.keys()))
    for task in notebooks:
        base = task["notebook_task"]["base_parameters"]
        assert identity.items() <= base.items()
        assert task["max_retries"] == 0 and task["disable_auto_optimization"] is True
        assert not task.get("retry_on_timeout") and not task.get("disabled")


def test_bulk_validation_receipts_follow_actual_schema_children_not_waves():
    job = _job("11c_bulk_validate")
    each = next(t["for_each_task"] for t in job["tasks"] if t["task_key"] == "validate_batch")
    assert each["inputs"] == "{{tasks.select_batch.values.schema_targets}}"
    assert each["task"]["task_key"] == "validate_one_schema"
    base = each["task"]["notebook_task"]["base_parameters"]
    assert {key: base.get(key) for key in ("plan_run_id", "batch_id", "catalog_filter", "schema_filter")} == {
        "plan_run_id": "{{job.parameters.plan_run_id}}", "batch_id": "{{job.parameters.batch_id}}",
        "catalog_filter": "{{input.catalog_filter}}", "schema_filter": "{{input.schema_filter}}",
    }
    assert "wave_id" not in base


def _execute(name, spark, **changes):
    tasks = {t["task_key"]: t for t in _job(name)["tasks"]}
    notebook = tasks["check_outcome"]["notebook_task"]
    resolved = {
        "{{workspace.id}}": "11", "{{job.id}}": "21", "{{job.run_id}}": "31",
        "{{job.repair_count}}": "0", "{{task.name}}": "check_outcome",
        "{{task.run_id}}": "49", "{{task.execution_count}}": "1",
        "${var.manifest_catalog}": "c", "${var.manifest_schema}": "s",
    }
    values = {
        key: "success" if value.endswith(".result_state}}") else resolved.get(value, value)
        for key, value in notebook["base_parameters"].items()
    }
    values.update(changes)
    dbutils = SimpleNamespace(widgets=SimpleNamespace(text=values.setdefault, get=values.__getitem__))
    path = BACKEND / "resources" / notebook["notebook_path"]
    exec(compile(path.read_text(), str(path), "exec"), dict(dbutils=dbutils, spark=spark))
    return dbutils


@pytest.mark.parametrize("name", [name for name, (_, _, stage) in JOBS.items() if stage])
def test_real_graph_uses_distinct_selector_worker_and_checker_attempts(name, monkeypatch):
    from migration import operation_receipts as receipts
    from .test_operational_outcomes import EXEC, SELECTOR, Spark

    monkeypatch.chdir(BACKEND / "notebooks")
    selector, task, stage = JOBS[name]
    tasks = {t["task_key"]: t for t in _job(name)["tasks"]}
    spark = Spark()
    child, worker = "single", task
    if selector:
        worker = tasks[task]["for_each_task"]["task"]["task_key"]
        child = receipts.schema("c", "s") if stage == "validate" else receipts.wave("p", "w")
        receipts.expect(spark, "c", "s", dict(SELECTOR, task_key=selector), stage, [child])
    receipts.begin(spark, "c", "s", dict(EXEC, task_key=worker), stage, child, [],
                   single=not selector).complete([])
    before = spark.merges.copy()
    _execute(name, spark)
    for task_id in (["40", "41"] if selector else ["41"]):
        with pytest.raises(RuntimeError, match="UNKNOWN"):
            _execute(name, spark, receipt_task_run_id=task_id)
    with pytest.raises((ValueError, RuntimeError)):
        _execute(name, spark, receipt_task_key=worker)
    assert spark.merges == before


@pytest.mark.parametrize("name,wrong_selector", [
    ("04_convert", "select_batch"), ("11_bulk_convert", "select_waves"),
    ("05_validate", "select_batch"), ("05b_unfreeze_verify", "select_batch"),
])
def test_checker_rejects_another_graphs_valid_empty_selector(name, wrong_selector, monkeypatch):
    from migration import operation_receipts as receipts
    from .test_operational_outcomes import SELECTOR, Spark

    monkeypatch.chdir(BACKEND / "notebooks")
    spark = Spark()
    receipts.expect(spark, "c", "s", dict(SELECTOR, task_key=wrong_selector), JOBS[name][2], [])
    with pytest.raises(RuntimeError, match="UNKNOWN"):
        _execute(name, spark)


def test_empty_selection_is_not_proof_for_a_later_repair(monkeypatch):
    from migration import operation_receipts as receipts
    from .test_operational_outcomes import SELECTOR, Spark

    monkeypatch.chdir(BACKEND / "notebooks")
    spark = Spark()
    receipts.expect(spark, "c", "s", dict(SELECTOR, task_key="select_batch"), "convert", [])
    before = spark.merges.copy()
    identity = dict(manifest_catalog="c", manifest_schema="s", job_id=SELECTOR["job_id"],
                    job_run_id=SELECTOR["job_run_id"], receipt_workspace_id=SELECTOR["workspace_id"],
                    receipt_task_key="check_outcome", receipt_task_run_id="49", receipt_execution_count="1")
    _execute("11_bulk_convert", spark, **identity, receipt_repair_count="0")
    with pytest.raises(RuntimeError, match="UNKNOWN"):
        _execute("11_bulk_convert", spark, **identity, receipt_repair_count="1")
    assert spark.merges == before


@pytest.fixture
def run_leaf(monkeypatch):
    monkeypatch.chdir(BACKEND / "notebooks")
    reader = Mock(spec=["execution", "read_outcome"])
    monkeypatch.setattr(migration, "operation_receipts", reader, raising=False)
    spark = object()

    def run(name="04_convert", outcome="SUCCEEDED", **changes):
        reader.read_outcome.return_value = outcome
        return _execute(name, spark, **changes)

    return run, reader, spark


@pytest.mark.parametrize("name", JOBS)
@pytest.mark.parametrize("outcome", ["SUCCEEDED", "NO_OP"])
def test_leaf_reads_the_attempt_once_except_for_status_only_jobs(run_leaf, name, outcome):
    run, reader, spark = run_leaf
    dbutils = run(name, outcome, manifest_catalog="control", manifest_schema="migration")
    stage = JOBS[name][2]
    assert reader.mock_calls == ([
        call.execution(dbutils),
        call.read_outcome(spark, "control", "migration", reader.execution.return_value, stage),
    ] if stage else [])


@pytest.mark.parametrize("key", ["selector_result", "worker_result", "conductor_result"])
@pytest.mark.parametrize("state", [
    "failed", "excluded", "canceled", "timedout", "upstream_failed", "upstream_canceled",
    "success_with_failures", "skipped", "", None, "{{tasks.other.result_state}}", "SUCCESS",
])
def test_non_success_is_not_saved_by_the_other_tasks_or_a_good_receipt(run_leaf, key, state):
    run, reader, _ = run_leaf
    with pytest.raises(RuntimeError):
        run(**{key: state})
    assert not reader.mock_calls


@pytest.mark.parametrize("name", JOBS)
def test_missing_worker_always_fails_even_after_successful_conductor(run_leaf, name):
    run, reader, _ = run_leaf
    with pytest.raises(RuntimeError):
        run(name, worker_result="")
    assert not reader.mock_calls


@pytest.mark.parametrize("outcome", ["REFUSED", "PARTIAL", "FAILED", "UNKNOWN", "", None, "SUCCESS"])
def test_bad_or_missing_receipt_cannot_be_repaired_by_repeating_work(run_leaf, outcome):
    run, reader, _ = run_leaf
    diagnostic = outcome if outcome in ("REFUSED", "PARTIAL", "FAILED") else "UNKNOWN"
    with pytest.raises(RuntimeError, match=diagnostic):
        run("11c_bulk_validate", outcome)
    reader.read_outcome.assert_called_once()


def test_unreadable_receipts_fail_without_retry(run_leaf):
    run, reader, _ = run_leaf
    reader.read_outcome.side_effect = RuntimeError("unavailable")
    with pytest.raises(RuntimeError, match="unavailable"):
        run("11d_bulk_unfreeze")
    reader.read_outcome.assert_called_once()


@pytest.mark.parametrize("changes", [
    {"worker_task": "unexpected"}, {"receipt_stage": "validate"}, {"receipt_stage": ""},
    {"receipt_stage": "rollback"}, {"selector_result": ""},
])
def test_malformed_fanout_never_downgrades_to_status_only(run_leaf, changes):
    run, reader, _ = run_leaf
    with pytest.raises(RuntimeError):
        run(**changes)
    assert not reader.mock_calls


@pytest.mark.parametrize("name", ["03c_freeze", "05_validate", "05b_unfreeze_verify", "06_rollback"])
def test_single_task_cannot_claim_a_selector_result(run_leaf, name):
    run, reader, _ = run_leaf
    with pytest.raises(RuntimeError):
        run(name, selector_result="success")
    assert not reader.mock_calls


@pytest.mark.parametrize("name,changes", [
    ("03c_freeze", {"worker_result": "failed"}),
    ("03c_freeze", {"conductor_result": "failed"}),
    ("11b_bulk_freeze", {"selector_result": ""}),
    ("11b_bulk_freeze", {"selector_result": "failed"}),
    ("11b_bulk_freeze", {"worker_result": "success_with_failures"}),
    ("11b_bulk_freeze", {"receipt_stage": "unfreeze"}),
])
def test_failed_freeze_cannot_be_masked_by_refresh_or_restore_receipts(run_leaf, name, changes):
    run, reader, _ = run_leaf
    with pytest.raises(RuntimeError):
        run(name, **changes)
    assert not reader.mock_calls
