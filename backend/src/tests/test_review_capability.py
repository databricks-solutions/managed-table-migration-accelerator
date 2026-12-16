"""Check real conversion job definitions through the SDK's Jobs Get decoder, offline."""

import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest
import yaml
from databricks.sdk.service.jobs import JobsAPI

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from migration.review_capability import require_capability  # noqa: E402

CONDUCTOR_ID = 84
NAMESPACE = dict(manifest_catalog="control", manifest_schema="migration")


@pytest.fixture(params=[False, True], ids=["wave", "batch"])
def bulk(request):
    return request.param


@pytest.fixture
def job(bulk):
    name = "job_11_bulk_convert" if bulk else "job_04_convert"
    path = Path(__file__).resolve().parents[2] / "resources" / f"{name}.yml"
    spec = yaml.safe_load(path.read_text())["resources"]["jobs"][name]
    # Jobs Get returns deployed values, not DAB templates. Keep Jobs' {{...}} references intact.
    variables = {
        "${var.manifest_catalog}": "control", "${var.manifest_schema}": "migration",
        "${var.table_owner_group}": " ", "${var.workspace_id}": " ",
        "${var.parallelism}": "4", "${var.bulk_max_parallel}": "4", "${var.telemetry_enabled}": "true",
    }
    selector, loop, tail, leaf = spec["tasks"]
    assert tail["run_job_task"] == {"job_id": "${resources.jobs.job_08_conductor.id}"}
    tail["run_job_task"]["job_id"] = CONDUCTOR_ID
    each = loop["for_each_task"]
    if bulk:
        each["concurrency"] = int(variables[each["concurrency"]])
    for param in spec["parameters"]:
        param["default"] = variables.get(param["default"], param["default"])
    for task in (selector, each["task"], leaf):
        base = task["notebook_task"]["base_parameters"]
        for key, value in base.items():
            base[key] = variables.get(value, value)
    return {"job_id": 42, "settings": {k: spec[k] for k in ("tags", "parameters", "tasks")}}


def _workspace(job):
    api = SimpleNamespace(_cfg=SimpleNamespace(workspace_id=None), do=Mock(return_value=job))
    return SimpleNamespace(jobs=JobsAPI(api)), api.do


def _refused(job, bulk):
    workspace, request = _workspace(job)
    with pytest.raises(ValueError, match="review"):
        require_capability(workspace, 42, bulk=bulk, conductor_id=CONDUCTOR_ID, **NAMESPACE)
    request.assert_called_once()


def test_legacy_conductor_leaf_is_not_proof_even_with_the_review_tag(job, bulk):
    tasks = job["settings"]["tasks"]
    tasks[:] = [task for task in tasks if task["task_key"] != "check_outcome"]
    for task in (tasks[0], tasks[1]["for_each_task"]["task"]):
        base = task["notebook_task"]["base_parameters"]
        for name in list(base):
            if name.startswith("receipt_"):
                del base[name]
    _refused(job, bulk)


def test_checks_only_the_bound_job_every_time_including_widget_ids(job, bulk):
    workspace, request = _workspace(job)
    require_capability(workspace, 42, bulk, conductor_id=CONDUCTOR_ID, **NAMESPACE)
    selector, loop, tail, leaf = job["settings"]["tasks"]
    for task in (selector, loop["for_each_task"]["task"], leaf):
        notebook = task["notebook_task"]
        notebook["notebook_path"] = notebook["notebook_path"].removesuffix(".py")
    loop["run_if"] = "ALL_SUCCESS"
    leaf["depends_on"].reverse()
    job["settings"]["tasks"] = [tail, leaf, loop, selector]  # order is not significant
    require_capability(workspace, "42", bulk, conductor_id=str(CONDUCTOR_ID), **NAMESPACE)
    job["settings"]["tags"]["mtm_review"] = "scope-v0"
    with pytest.raises(ValueError, match="review"):
        require_capability(workspace, 42, bulk, conductor_id=CONDUCTOR_ID, **NAMESPACE)
    assert len(request.call_args_list) == 3
    for args, kwargs in request.call_args_list:
        assert args[0] == "GET" and args[1].endswith("/jobs/get")
        assert kwargs["query"] == {"job_id": 42}


@pytest.mark.parametrize("job_id", [None, "", "abc", "{{job.id}}", 0, -1, True, 1.5, "01", " 1", 2**53])
def test_invalid_id_refused_before_lookup(job_id):
    workspace = Mock()
    with pytest.raises(ValueError):
        require_capability(workspace, job_id, conductor_id=CONDUCTOR_ID, **NAMESPACE)
    with pytest.raises(ValueError):
        require_capability(workspace, 42, conductor_id=job_id, **NAMESPACE)
    assert workspace.mock_calls == []


def test_conductor_binding_must_be_explicit_and_distinct():
    workspace = Mock()
    with pytest.raises(ValueError):
        require_capability(workspace, 42, **NAMESPACE)
    with pytest.raises(ValueError):
        require_capability(workspace, 42, conductor_id="42", **NAMESPACE)
    assert workspace.mock_calls == []


def test_permission_error_never_retries_or_echoes_response():
    workspace = Mock()
    workspace.jobs.get.side_effect = PermissionError("private workspace detail")
    with pytest.raises(ValueError, match="review") as exc:
        require_capability(workspace, 42, conductor_id=CONDUCTOR_ID, **NAMESPACE)
    assert "private workspace detail" not in str(exc.value)
    assert workspace.mock_calls == [call.jobs.get(job_id=42)]


def test_wrong_binding_incomplete_page_or_missing_metadata_is_not_proof(job, bulk):
    _refused(job, not bulk)
    for change in ({"job_id": None}, {"job_id": 43}, {"job_id": "43"},
                   {"has_more": True}, {"next_page_token": "more"}, {"settings": None}):
        _refused({**job, **change}, bulk)
    for field in ("tags", "parameters", "tasks"):
        _refused({**job, "settings": {**job["settings"], field: None}}, bulk)


@pytest.mark.parametrize("bulk", [True])
@pytest.mark.parametrize("gate", ["require_ownership_leased", "require_writers_stopped"])
def test_bulk_fixed_safety_gates_cannot_be_disabled(job, bulk, gate):
    worker = job["settings"]["tasks"][1]["for_each_task"]["task"]
    worker["notebook_task"]["base_parameters"][gate] = "false"
    _refused(job, bulk)


def test_decoded_job_ids_are_not_coerced_again(job, bulk):
    # The pinned decoder normalizes int64 fields. Exercise malformed *decoded*
    # metadata separately so "42" or 42.0 from a different client cannot pass.
    workspace = Mock()
    for bad in ("42", 42.0):
        workspace.jobs.get.return_value.as_dict.return_value = {**job, "job_id": bad}
        with pytest.raises(ValueError):
            require_capability(workspace, 42, bulk, conductor_id=CONDUCTOR_ID, **NAMESPACE)
    for bad in (str(CONDUCTOR_ID), float(CONDUCTOR_ID)):
        job["settings"]["tasks"][2]["run_job_task"]["job_id"] = bad
        workspace.jobs.get.return_value.as_dict.return_value = job
        with pytest.raises(ValueError):
            require_capability(workspace, 42, bulk, conductor_id=CONDUCTOR_ID, **NAMESPACE)


def test_unique_declarations_with_safe_defaults(job, bulk):
    params = job["settings"]["parameters"]
    for param in params:
        name = param["name"]
        rest = [p for p in params if p is not param]
        job["settings"]["parameters"] = rest
        _refused(job, bulk)
        job["settings"]["parameters"] = [*params, param]
        _refused(job, bulk)
        if name != "table_owner_group":  # deprecated, deployment-specific
            wrong = "false" if param["default"] == "true" else "true"
            job["settings"]["parameters"] = [*rest, dict(name=name, default=wrong)]
            _refused(job, bulk)


def test_job_parameters_cannot_override_pins_or_mix_review_contracts(job, bulk):
    params = job["settings"]["parameters"]
    forbidden = ["wave_id", "selected_wave_id", "selected_plan_run_id", "selected_scope_digest",
                 "selected_other", "job_id", "job_run_id", "convert_remaining_only", "manifest_catalog",
                 "manifest_schema", "Selected_wave_id", "bad key", "max_tables", "parallelism",
                 "allow_restart", "recent_write_minutes", "recent_vacuum_minutes", "bulk_max_parallel",
                 "worker_result", "selector_result", "conductor_result", "receipt_task_key", "receipt_stage"]
    forbidden += (["allow_unreviewed", "wave_ids", "expected_plan_run_id", "expected_scope_digest",
                   "target_schema", "bucket", "include_streaming", "current_workspace_id"]
                  if bulk else ["plan_run_id", "batch_id", "expected_batch_digest"])
    for key in forbidden:
        job["settings"]["parameters"] = [*params, dict(name=key, default="false" if key == "allow_unreviewed" else "")]
        _refused(job, bulk)
    job["settings"]["parameters"] = [*params, dict(name="require_other", default=True)]
    _refused(job, bulk)
    if bulk:
        for name in ("require_writers_stopped", "require_ownership_leased"):
            job["settings"]["parameters"] = [*params, dict(name=name, default="true")]
            _refused(job, bulk)


def test_each_notebook_input_is_required_and_must_be_bound_as_deployed(job, bulk):
    select, loop, _, leaf = job["settings"]["tasks"]
    for task in (select, loop["for_each_task"]["task"], leaf):
        base = task["notebook_task"]["base_parameters"]
        for name, original in list(base.items()):
            del base[name]
            _refused(job, bulk)
            base[name] = ("true" if name in ("confirm_vacuum_window", "confirm_compaction_paused", "allow_restart")
                          else "{{job.parameters.other}}")
            _refused(job, bulk)
            base[name] = original
    require_capability(_workspace(job)[0], 42, bulk, conductor_id=CONDUCTOR_ID, **NAMESPACE)


def test_rejects_unexpected_widget_overrides_and_selector_drift(job, bulk):
    select, loop, _, _ = job["settings"]["tasks"]
    each = loop["for_each_task"]
    worker = each["task"]["notebook_task"]["base_parameters"]
    for name in ("require_other", "recent_vacuum_minutes", "recent_write_minutes", "convert_max_tables_per_wave"):
        worker[name] = "0"
        _refused(job, bulk)
        del worker[name]
    if bulk:
        for name in ("target_schema", "bucket", "include_streaming"):
            select["notebook_task"]["base_parameters"][name] = "other"
            _refused(job, bulk)
            del select["notebook_task"]["base_parameters"][name]
    each["concurrency"] = 2
    _refused(job, bulk)


def test_valid_deploy_specific_values_are_not_hardcoded(job, bulk):
    select, loop, _, _ = job["settings"]["tasks"]
    each = loop["for_each_task"]
    worker = each["task"]["notebook_task"]["base_parameters"]
    worker.update(telemetry_enabled="false", parallelism="7")
    if bulk:
        worker["current_workspace_id"] = "12345"
        select["notebook_task"]["base_parameters"]["bulk_max_parallel"] = "2"
        each["concurrency"] = 2
    else:
        next(p for p in job["settings"]["parameters"] if p["name"] == "current_workspace_id")["default"] = "12345"
    require_capability(_workspace(job)[0], 42, bulk, conductor_id=CONDUCTOR_ID, **NAMESPACE)


@pytest.mark.parametrize("field", ["manifest_catalog", "manifest_schema"])
def test_matching_tasks_do_not_prove_the_reviewed_namespace(job, bulk, field):
    select, loop, _, leaf = job["settings"]["tasks"]
    for task in (select, loop["for_each_task"]["task"], leaf):
        task["notebook_task"]["base_parameters"][field] = "other"
    _refused(job, bulk)
    require_capability(_workspace(job)[0], 42, bulk, conductor_id=CONDUCTOR_ID, **{**NAMESPACE, field: "other"})


@pytest.mark.parametrize("field", ["manifest_catalog", "manifest_schema"])
def test_requires_independent_resolved_namespace_before_lookup(field):
    workspace = Mock()
    for value in (None, "", " ", " other", "other ", "a.b", "${var.manifest_schema}", "{{job.id}}", 1):
        with pytest.raises(ValueError, match="namespace"):
            require_capability(workspace, 42, conductor_id=CONDUCTOR_ID, **{**NAMESPACE, field: value})
    with pytest.raises(ValueError, match="namespace"):
        require_capability(workspace, 42, conductor_id=CONDUCTOR_ID)
    assert workspace.mock_calls == []


def test_no_unresolved_manifest_or_control_substitutions(job, bulk):
    select, loop, _, _ = job["settings"]["tasks"]
    each = loop["for_each_task"]
    for task in (select, each["task"]):
        task["notebook_task"]["base_parameters"]["manifest_schema"] = "${var.manifest_schema}"
    _refused(job, bulk)
    for task in (select, each["task"]):
        task["notebook_task"]["base_parameters"]["manifest_schema"] = "migration"
    if bulk:
        each["concurrency"] = 2**53
        select["notebook_task"]["base_parameters"]["bulk_max_parallel"] = str(2**53)
    else:
        owner = next(p for p in job["settings"]["parameters"] if p["name"] == "table_owner_group")
        owner["default"] = "{{job.parameters.other}}"
    _refused(job, bulk)


def test_conductor_must_be_enabled_unconditional_and_without_overrides(job, bulk):
    select, loop, tail, leaf = job["settings"]["tasks"]
    for change in (
        {"run_job_task": None}, {"run_job_task": {"job_id": 99}}, {"disabled": True},
        {"run_if": "ALL_SUCCESS"}, {"run_if": None}, {"depends_on": []},
        {"depends_on": [{"task_key": select["task_key"]}]},
        {"depends_on": [{"task_key": loop["task_key"], "outcome": "true"}]},
        {"depends_on": [*tail["depends_on"], {"task_key": select["task_key"]}]},
        {"notebook_task": select["notebook_task"]}, {"for_each_task": loop["for_each_task"]}, {"sql_task": {}},
    ):
        job["settings"]["tasks"] = [select, loop, {**tail, **change}, leaf]
        _refused(job, bulk)
    for key, value in (("job_parameters", {"pin_action": "CLEAR"}), ("notebook_params", {"pin_action": "CLEAR"}),
                       ("python_params", ["x"]), ("pipeline_params", {"full_refresh": True})):
        override = {**tail["run_job_task"], key: value}
        job["settings"]["tasks"] = [select, loop, {**tail, "run_job_task": override}, leaf]
        _refused(job, bulk)


def test_leaf_must_check_all_three_tasks_unconditionally_and_exclusively(job, bulk):
    select, loop, refresh, leaf = job["settings"]["tasks"]
    deps = leaf["depends_on"]
    earlier = [select, loop, refresh]
    for tasks in (earlier, [*earlier, leaf, leaf], [*earlier, leaf, {**leaf, "task_key": "extra"}]):
        job["settings"]["tasks"] = tasks
        _refused(job, bulk)
    for change in (
        {"task_key": "other"}, {"disabled": True}, {"run_if": "ALL_SUCCESS"},
        {"depends_on": []}, {"depends_on": deps[1:]}, {"depends_on": [*deps, deps[0]]},
        {"depends_on": [deps[0], deps[0], deps[2]]},
        {"depends_on": [{**deps[0], "outcome": "true"}, *deps[1:]]},
        {"run_job_task": refresh["run_job_task"]}, {"notebook_task": None},
    ):
        job["settings"]["tasks"] = [*earlier, {**leaf, **change}]
        _refused(job, bulk)
    job["settings"]["tasks"] = [*earlier, leaf]
    leaf["notebook_task"]["base_parameters"]["extra"] = "true"
    _refused(job, bulk)


def test_one_enabled_selector_and_one_dependent_loop_only(job, bulk):
    select, loop, tail, leaf = job["settings"]["tasks"]
    worker = loop["for_each_task"]["task"]
    for tasks in ([select, loop], [select, tail], [loop, tail], [select, select, loop, tail],
                  [select, loop, loop, tail], [select, loop, tail, tail], [select, loop, worker, tail],
                  [select, loop, {**worker, "task_key": tail["task_key"]}],
                  [select, loop, {**loop, "task_key": tail["task_key"]}]):
        job["settings"]["tasks"] = [*tasks, leaf]
        _refused(job, bulk)
    for change in ({"depends_on": []}, {"depends_on": [{"task_key": "other"}]},
                   {"depends_on": [*loop["depends_on"], {"task_key": "other"}]},
                   {"depends_on": [{"task_key": select["task_key"], "outcome": "true"}]},
                   {"max_retries": 1}, {"retry_on_timeout": True},
                   {"run_if": "ALL_DONE"}, {"for_each_task": None}):
        job["settings"]["tasks"] = [select, {**loop, **change}, tail, leaf]
        _refused(job, bulk)
    job["settings"]["tasks"] = [select, loop, tail, leaf]
    for task in (select, loop, worker):
        task["disabled"] = True
        _refused(job, bulk)
        del task["disabled"]
        task["run_job_task"] = tail["run_job_task"]
        _refused(job, bulk)
        del task["run_job_task"]
    loop["for_each_task"]["inputs"] = "{{tasks.other.values.wave_targets}}"
    _refused(job, bulk)


def test_exact_notebook_paths_and_selected_pins_no_legacy_pair(job, bulk):
    select, loop, _, leaf = job["settings"]["tasks"]
    worker = loop["for_each_task"]["task"]
    for task in (select, worker, leaf):
        notebook = task["notebook_task"]
        path = notebook["notebook_path"]
        for other in (path + ".old", path + "/other", "/notebooks/not_" + path.split("/")[-1],
                      "/other/" + path.split("/")[-1]):
            notebook["notebook_path"] = other
            _refused(job, bulk)
        notebook["notebook_path"] = path
    pins = worker["notebook_task"]["base_parameters"]
    for name in ("selected_wave_id", "selected_plan_run_id", "selected_scope_digest"):
        value = pins.pop(name)
        _refused(job, bulk)
        pins[name] = "{{input.other}}"
        _refused(job, bulk)
        pins[name] = value
    for key in ("wave_id", "plan_run_id"):
        pins[key] = ""
        _refused(job, bulk)
        del pins[key]


def test_no_task_overrides_of_run_identity_or_scope(job, bulk):
    select, loop, _, _ = job["settings"]["tasks"]
    for task in (select, loop["for_each_task"]["task"]):
        base = task["notebook_task"]["base_parameters"]
        for name in ("job_id", "job_run_id", "expected_batch_digest" if bulk else "expected_scope_digest"):
            original = base[name]
            base[name] = "{{job.parameters.other}}"
            _refused(job, bulk)
            base[name] = original
        other = "allow_unreviewed" if bulk else "batch_id"
        base[other] = "true"
        _refused(job, bulk)
        del base[other]
    if bulk:
        select["notebook_task"]["base_parameters"]["convert_remaining_only"] = "false"
        _refused(job, bulk)


@pytest.mark.parametrize("change", [
    dict(max_retries=None), dict(max_retries=False), dict(max_retries=1), dict(max_retries=-1),
    dict(disable_auto_optimization=None), dict(disable_auto_optimization=False), dict(retry_on_timeout=True),
])
def test_no_automatic_notebook_replay_even_with_the_review_tag(job, bulk, change):
    select, loop, _, leaf = job["settings"]["tasks"]
    for task in (select, loop["for_each_task"]["task"], leaf):
        original = task.copy()
        task.update(change)
        _refused(job, bulk)
        task.clear()
        task.update(original)
