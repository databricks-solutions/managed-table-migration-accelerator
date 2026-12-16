"""Read-only deployment proof for reviewed single-wave and bulk conversion jobs.

Verify declarations, effective notebook inputs, retry policy, conductor and
outcome leaf against the scope-v1 contract shared with the app.
This proves the job wiring, not the reviewed membership or live conversion gates.
"""

from __future__ import annotations

import re


_WORKER = {
    "confirm_compaction_paused": "false",
    "confirm_vacuum_window": "false",
    "operator": "",
    "recent_optimize_minutes": "120",
    "require_pre_convert_actions_cleared": "true",
    "require_compaction_frozen": "true",
    "require_streams_stopped": "true",
    "owning_workspace": "",
    "require_owning_workspace": "true",
}
# Single-wave job parameters, but task-only constants on the bulk worker.
_BULK_FIXED = {
    "require_writers_stopped": "true",
    "require_ownership_leased": "true",
    "writer_schedule_safety_margin_min": "15",
    "recheck_writer_schedule_live": "false",
}
_WAVE = {"wave_ids": "", "expected_plan_run_id": "", "expected_scope_digest": "", "allow_unreviewed": "false"}
_WAVE_SELECTOR = {"target_schema": "", "bucket": "", "include_streaming": "false"}
_BATCH = {"batch_id": "", "expected_batch_digest": ""}
_SELECTED = {
    "selected_plan_run_id": "{{input.plan_run_id}}",
    "selected_wave_id": "{{input.wave_id}}",
    "selected_scope_digest": "{{input.scope_digest}}",
}
_CONVERT_RECEIPT = {
    "job_id": "{{job.id}}",
    "job_run_id": "{{job.run_id}}",
    "receipt_workspace_id": "{{workspace.id}}",
    "receipt_task_key": "{{task.name}}",
    "receipt_task_run_id": "{{task.run_id}}",
    "receipt_execution_count": "{{task.execution_count}}",
    "receipt_repair_count": "{{job.repair_count}}",
    "receipt_stage": "convert",
}


def _workspace_value(value) -> bool:
    # The bundle's unset workspace ID is a single space; the notebook then probes the runtime.
    return isinstance(value, str) and bool(re.fullmatch(r"[1-9][0-9]*| *", value))


def _literal(value) -> bool:
    return isinstance(value, str) and "{" not in value and "}" not in value


def _safe_parameters(parameters: list, bulk: bool) -> bool:
    if not isinstance(parameters, list):
        return False
    defaults = {}
    for param in parameters:
        name, value = param.get("name"), param.get("default")
        if not isinstance(name, str) or not isinstance(value, str) or name in defaults:
            return False
        defaults[name] = value
    # Jobs pushes *every* declaration down, overriding task pins even when omitted at launch.
    required = {**_WORKER, "convert_max_tables_per_wave": "300"}
    if bulk:
        return defaults == {**required, **_BATCH, "plan_run_id": ""}
    if not _workspace_value(defaults.pop("current_workspace_id", None)):
        return False
    if not _literal(defaults.pop("table_owner_group", None)):  # deprecated, deployment-specific
        return False
    return defaults == {**required, **_WAVE, **_WAVE_SELECTOR, **_BULK_FIXED}


def _only_task(task: dict, kind: str) -> bool:
    return (task.get("disabled", False) is False
            and {name for name in task if name.endswith("_task")} == {kind})


def _runs_notebook(task: dict, name: str, *, after: tuple[str, ...] = (), sibling: dict | None = None) -> bool:
    # Only the terminal check has predecessors. Their order in Jobs Get is immaterial.
    deps = task.get("depends_on", [])
    if (not _only_task(task, "notebook_task") or not _no_retries(task, notebook=True)
            or task.get("run_if", "ALL_SUCCESS") != ("ALL_DONE" if after else "ALL_SUCCESS")
            or not isinstance(deps, list) or len(deps) != len(after)
            or any({"task_key": key} not in deps for key in after)):
        return False
    path = task.get("notebook_task", {}).get("notebook_path")
    if not isinstance(path, str) or path.rsplit("/", 1)[-1] not in (name, name + ".py"):
        return False
    return sibling is None or path.rpartition("/")[0] == sibling["notebook_task"]["notebook_path"].rpartition("/")[0]


def _refs(names) -> dict:
    return {name: "{{job.parameters.%s}}" % name for name in names}


def _pinned_inputs(select: dict, worker: dict, bulk: bool, concurrency: int, manifest: dict) -> bool:
    """Check both task contracts, including inputs which bypass job declarations."""
    if type(concurrency) is not int or not 0 < concurrency < 2**53 or (not bulk and concurrency != 1):
        return False
    shared = {**manifest, **_CONVERT_RECEIPT, **_refs(_BATCH if bulk else _WAVE)}
    if bulk:
        selector = {**shared, "plan_run_id": "{{job.parameters.plan_run_id}}",
                    "convert_remaining_only": "true", "bulk_max_parallel": str(concurrency)}
        if not _workspace_value(worker.get("current_workspace_id")):
            return False
        controls = {**_BULK_FIXED, "current_workspace_id": worker["current_workspace_id"]}
    else:
        selector = {**shared, **_refs(_WAVE_SELECTOR), "operator": "{{job.parameters.operator}}"}
        controls = _refs((*_BULK_FIXED, "table_owner_group", "current_workspace_id"))

    parallelism, telemetry = worker.get("parallelism"), worker.get("telemetry_enabled")
    if not isinstance(parallelism, str) or not re.fullmatch(r"[1-9][0-9]*", parallelism):
        return False
    if telemetry not in ("true", "false"):
        return False
    # Exact maps also forbid legacy pins and overrides of notebook-only recency widgets.
    return select == selector and worker == {
        **shared, **_SELECTED, **_refs(_WORKER), **controls,
        "max_tables": "{{job.parameters.convert_max_tables_per_wave}}",
        "allow_restart": "false", "parallelism": parallelism, "telemetry_enabled": telemetry,
    }


def _no_retries(task: dict, *, notebook: bool = False) -> bool:
    # Serverless notebooks need both explicit settings.
    retries = task.get("max_retries", None if notebook else 0)
    return (type(retries) is int and retries == 0 and task.get("retry_on_timeout", False) is False
            and (not notebook or task.get("disable_auto_optimization") is True))


def _reviewed_wiring(tasks: list, bulk: bool, conductor_id: int, manifest: dict) -> bool:
    if not isinstance(tasks, list) or len(tasks) != 4:
        return False
    selector, notebook, loop = (("select_batch", "11_select_batch", "convert_batch") if bulk else
                                ("select_waves", "04_select_waves", "convert_waves"))
    by_key = {task["task_key"]: task for task in tasks}
    if by_key.keys() != {selector, loop, "recompute_next_step", "check_outcome"}:
        return False
    tail = by_key["recompute_next_step"]
    run_job = tail.get("run_job_task", {})
    if (not _only_task(tail, "run_job_task") or not _no_retries(tail) or tail.get("run_if") != "ALL_DONE"
            or tail.get("depends_on") != [{"task_key": loop}]
            or type(run_job.get("job_id")) is not int or run_job != {"job_id": conductor_id}):
        return False
    select = by_key[selector]
    if not _runs_notebook(select, notebook):
        return False
    convert = by_key[loop]
    if (not _only_task(convert, "for_each_task")
            or not _no_retries(convert) or convert.get("run_if", "ALL_SUCCESS") != "ALL_SUCCESS"
            or convert.get("depends_on") != [{"task_key": selector}]):
        return False
    each = convert.get("for_each_task", {})
    worker = each.get("task", {})
    if (each.get("inputs") != "{{tasks.%s.values.wave_targets}}" % selector
            or worker.get("task_key") != "convert_one_wave"
            or not _runs_notebook(worker, "04_convert", sibling=select)):
        return False
    leaf = by_key["check_outcome"]
    if not _runs_notebook(leaf, "check_outcome", after=(selector, loop, "recompute_next_step"), sibling=select):
        return False
    if leaf["notebook_task"].get("base_parameters") != {
        **manifest, **_CONVERT_RECEIPT, "worker_task": loop,
        "selector_result": "{{tasks.%s.result_state}}" % selector,
        "worker_result": "{{tasks.%s.result_state}}" % loop,
        "conductor_result": "{{tasks.recompute_next_step.result_state}}",
    }:
        return False
    return _pinned_inputs(select["notebook_task"].get("base_parameters", {}),
                          worker["notebook_task"].get("base_parameters", {}), bulk, each.get("concurrency"), manifest)


def _binding_id(job_id: int | str | None) -> int:
    if isinstance(job_id, str) and re.fullmatch(r"[1-9][0-9]{0,15}", job_id):
        job_id = int(job_id)  # Jobs widgets carry strings.
    if type(job_id) is not int or not 0 < job_id < 2**53:
        raise ValueError("Missing or invalid reviewed conversion or conductor job ID")
    return job_id


def require_capability(workspace_client, job_id: int | str, bulk: bool = False, *,
                       conductor_id: int | str | None = None, manifest_catalog: str | None = None,
                       manifest_schema: str | None = None) -> None:
    """Check the launch job against the caller's independently resolved conductor and review namespace."""
    job_id = _binding_id(job_id)
    conductor_id = _binding_id(conductor_id)
    if job_id == conductor_id or type(bulk) is not bool:
        raise ValueError("Invalid reviewed conversion job binding")
    manifest = {"manifest_catalog": manifest_catalog, "manifest_schema": manifest_schema}
    if not all(isinstance(v, str) and re.fullmatch(r"[A-Za-z0-9_]+", v) for v in manifest.values()):
        raise ValueError("Missing or invalid reviewed conversion namespace")
    try:
        job = workspace_client.jobs.get(job_id=job_id).as_dict()
        settings = job.get("settings", {})
        if (type(job.get("job_id")) is int and job["job_id"] == job_id
                and job.get("has_more", False) is False and job.get("next_page_token", "") == ""
                and settings.get("tags", {}).get("mtm_review") == "scope-v1"
                and _safe_parameters(settings.get("parameters"), bulk)
                and _reviewed_wiring(settings.get("tasks"), bulk, conductor_id, manifest)):
            return
    except Exception:
        # An unreadable or malformed response is not proof. Do not expose SDK details.
        raise ValueError("Cannot verify reviewed conversion support via Jobs Get") from None
    raise ValueError("Deployed job does not meet the scope-v1 reviewed conversion contract")
