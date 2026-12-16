"""Read-only suspension checks over coverage.read_compaction_inputs projections."""

import json
import sys
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock, call

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from migration import executor as ex, maintenance  # noqa: E402


def _source(actor="JOB", target="42", name="c.s.t"):
    catalog, schema, _ = name.split(".")
    return dict(actor_kind=actor, actor_id=target, full_name=name, catalog=catalog, schema=schema)


def _ledger(op_kind=ex.OP_PAUSE_JOB, target_id="42", *, catalog="c", schema="s",
            status=ex.LEDGER_FROZEN, dry_run=False, full_name="c.s.t"):
    po = op_kind == ex.OP_DISABLE_PO
    ref = f"{catalog}.{schema}" if po else full_name
    resource = ["PO", catalog, schema] if po else ["11", "JOB", target_id]
    return dict(op_kind=op_kind, target_id=target_id, catalog=catalog, schema=schema,
                status=status, dry_run=dry_run, scope="SCHEMA" if po else "TABLE",
                full_name=None if po else full_name, target_kind="NONE" if po else "JOB",
                ledger_key=ex.ledger_key(op_kind, ref, target_id), operation_id="freeze:one",
                resource_key=json.dumps(resource, separators=(",", ":")), verified_at=datetime(2026, 1, 1))


@pytest.fixture
def workspace():
    schedule = dict(pause_status="PAUSED", quartz_cron_expression="0 0 8 * * ?", timezone_id="UTC")
    job = dict(job_id=42, settings=dict(name="job", schedule=schedule))
    table = NS(effective_predictive_optimization_flag={"value": "DISABLE"})
    return NS(api_client=NS(do=Mock(return_value=job)), jobs=NS(list_runs=Mock(return_value=[])),
              tables=NS(get=Mock(return_value=table)))


@pytest.mark.parametrize("actors", [
    [],
    [_source("JOB", None), _source("NOTEBOOK"), _source("USER"), _source("PIPELINE"), _source("UNKNOWN")],
])
def test_successful_empty_or_manual_discovery_has_no_automatic_obligations(actors, monkeypatch):
    monkeypatch.setattr(ex, "workspace_client", lambda: pytest.fail("no automatic actor to probe"))
    assert maintenance.suspension_verified(None, actors, [_ledger()]) is True


@pytest.mark.parametrize("ledger", [
    [], [_ledger(target_id="43")], [_ledger(ex.OP_STOP_STREAM_JOB)],
    [_ledger(status="PLANNED")], [_ledger(status="UNFROZEN")], [_ledger(status="FAILED")],
    [_ledger(dry_run=True)], [_ledger(dry_run=None)], [_ledger(dry_run=0)],
])
def test_idle_paused_job_still_needs_real_coverage(workspace, ledger):
    assert maintenance.suspension_verified(None, [_source()], ledger, workspace=workspace, local_job_ids={"42"}) is False


@pytest.mark.parametrize("op_kind", [ex.OP_PAUSE_JOB, ex.OP_PAUSE_WRITER_JOB])
def test_real_pause_brackets_cover_same_job(workspace, op_kind):
    assert maintenance.suspension_verified(None, [_source()], [_ledger(op_kind)], workspace=workspace,
                                           local_job_ids={"42"}) is True


@pytest.mark.parametrize("catalog,schema", [("c", "s2"), ("other", "s")])
def test_po_needs_exact_schema_coverage(workspace, catalog, schema):
    sources = [_source("PREDICTIVE_OPTIMIZATION", None, "c.s.sibling")]
    ledger = [_ledger(ex.OP_DISABLE_PO, None, catalog=catalog, schema=schema)]
    assert maintenance.suspension_verified(None, sources, ledger, workspace=workspace) is False


class ResourceDoesNotExist(Exception):
    """Stand-in for the SDK exception recognized by the shared deletion predicate."""


def _check_job(workspace):
    return maintenance.suspension_verified(None, [_source()], [_ledger()], workspace=workspace, local_job_ids={"42"})


def _sdk_workspace(job, status=200, *, run_pages=None):
    """Real JobsAPI decoding and HTTP error mapping; no WorkspaceClient or network."""
    from databricks.sdk._base_client import _BaseClient
    from databricks.sdk.service.jobs import JobsAPI
    from requests import Request, Response

    pages = iter(run_pages) if run_pages is not None else None
    run_queries = []

    def respond(method, path, **kwargs):
        assert method == "GET"
        assert kwargs["headers"]["X-Databricks-Org-Id"] == "11"
        response = Response()
        response.url = "https://example.invalid" + path
        response.request = Request(method, response.url).prepare()
        response.headers["Content-Type"] = "application/json"
        if path == "/api/2.2/jobs/get":
            assert kwargs["params"] == {"job_id": 42}
            response.status_code = status
            response._content = json.dumps(job).encode()
        else:
            assert path == "/api/2.2/jobs/runs/list"
            run_queries.append(dict(kwargs["params"]))
            page = next(pages) if pages is not None else {"runs": []}
            if isinstance(page, Exception):
                raise page
            response.status_code = 200
            response._content = page if isinstance(page, bytes) else json.dumps(page).encode()
            response._content_consumed = True  # real requests.Response.iter_content over recorded bytes
        return response

    client = _BaseClient()
    client._session.request = Mock(side_effect=respond)
    config = NS(workspace_id="11")
    api = NS(_cfg=config, do=client.do)
    return NS(config=config, api_client=api, jobs=JobsAPI(api), run_queries=run_queries)


def _sdk_runs(*pages):
    return _sdk_workspace({"job_id": 42, "settings": {"name": "manual"}}, run_pages=pages)


def test_w01_has_more_without_a_token_cannot_clear_the_gate():
    # SDK 0.101.0 list_runs silently stops here and yields an empty iterator.
    w = _sdk_runs({"has_more": True, "runs": []})
    assert not _check_job(w)
    assert w.run_queries == [{"job_id": 42, "active_only": "true"}]


def test_sdk_never_falls_back_to_an_iterator_after_page_failure():
    w = _sdk_runs(PermissionError())
    w.jobs.list_runs = Mock(return_value=[])
    assert not _check_job(w)
    w.jobs.list_runs.assert_not_called()


def test_injected_workspace_factory_keeps_non_sdk_run_evidence(monkeypatch, workspace):
    monkeypatch.setattr("databricks.sdk.WorkspaceClient", lambda: workspace)
    workspace.jobs.list_runs.return_value = [NS(job_id=42, run_id=11)]
    assert maintenance.observe_job(workspace, 42).active_run_ids == (11,)


@pytest.mark.parametrize("page", [{}, {"has_more": False}, {"runs": []}])
def test_documented_empty_active_run_page_is_positive_evidence(page):
    # AWS and Azure Jobs 2.2 list-runs: runs is only included when there are runs.
    # A real JSON object is distinct from a missing HTTP payload or JSON null.
    w = _sdk_runs(page)
    assert _check_job(w) and len(w.run_queries) == 1


@pytest.mark.parametrize("page", [
    None, [], b"", b" ", b"{", {"has_more": True}, {"next_page_token": "x"},
    {"runs": None}, {"runs": {}}, {"runs": ""},
    {"runs": [], "has_more": 0}, {"runs": [], "has_more": "false"}, {"runs": [], "has_more": None},
    {"runs": [], "has_more": False, "next_page_token": "next"},
    {"runs": [], "next_page_token": None}, {"runs": [], "next_page_token": ""},
    {"runs": [], "next_page_token": "   "}, {"runs": [], "next_page_token": 1},
    {"runs": [], "next_page_token": "x\x00y"},
    {"runs": [], "prev_page_token": "not-the-first-page"}, {"runs": [], "page_token": "partial"},
    {"runs": [], "nextPageToken": "unknown"}, {"runs": [], "job_id": 43},
])
def test_incomplete_run_page_is_never_idle_or_followed(page):
    w = _sdk_runs(page, {"runs": []})
    observed = maintenance.observe_job(w, 42)
    assert observed.existence == ex.JOB_PRESENT
    assert observed.active_run_ids is None
    assert not observed.suspended
    assert len(w.run_queries) == 1


def test_sdk_run_pages_keep_filters_and_capture_all_live_ids():
    w = _sdk_runs(
        {"runs": [{"job_id": 42, "run_id": 11, "status": {"state": "QUEUED"}}],
         "has_more": True, "next_page_token": "x"},
        {"runs": [{"job_id": 42, "run_id": 12}], "prev_page_token": "back", "next_page_token": "y"},
        {"runs": [{"job_id": 42, "run_id": 13, "state": {"life_cycle_state": "TERMINATING"}}],
         "has_more": False},
    )
    observed = maintenance.observe_job(w, 42)
    assert observed.active_run_ids == (11, 12, 13)
    assert not observed.suspended
    query = {"job_id": 42, "active_only": "true"}
    assert w.run_queries == [query, dict(query, page_token="x"), dict(query, page_token="y")]


def test_sdk_repeated_continuation_stops_before_revisiting_a_page():
    w = _sdk_runs(*({"runs": [], "next_page_token": token} for token in ("x", "y", "x")), {"runs": []})
    assert maintenance.observe_job(w, 42).active_run_ids is None
    assert len(w.run_queries) == 3


def test_sdk_has_more_cannot_end_without_the_promised_runs():
    w = _sdk_runs({"has_more": True, "runs": [], "next_page_token": "a"}, {"runs": []})
    assert maintenance.observe_job(w, 42).active_run_ids is None


def test_sdk_distinct_continuations_have_a_bound(monkeypatch):
    monkeypatch.setattr(maintenance, "_MAX_RUN_PAGES", 2)
    w = _sdk_runs({"runs": [], "next_page_token": "a"}, {"runs": [], "next_page_token": "b"}, {"runs": []})
    assert maintenance.observe_job(w, 42).active_run_ids is None
    assert len(w.run_queries) == 2


@pytest.mark.parametrize("last", [
    ResourceDoesNotExist(), PermissionError(), TimeoutError(), {}, {"runs": [], "has_more": True},
    {"runs": [{"job_id": 43, "run_id": 12}]}, {"runs": [{"job_id": 42, "run_id": 11}]},
    {"runs": [{"job_id": 42.0, "run_id": 12}]}, {"runs": [{"job_id": 42, "run_id": True}]},
    {"runs": [{"job_id": 42, "run_id": 0}]}, {"runs": [{"job_id": 42, "run_id": 2**63}]},
    {"runs": [{"run_id": 12}]}, {"runs": [{"job_id": 42}]}, {"runs": [None]},
    {"runs": [{"job_id": 42, "run_id": 12, "status": {"state": "TERMINATED"}}]},
    {"runs": [{"job_id": 42, "run_id": 12, "state": {"life_cycle_state": "SKIPPED"}}]},
    {"runs": [{"job_id": 42, "run_id": 12, "end_time": 123}]},
    {"runs": [{"job_id": 42, "run_id": 12, "state": {"life_cycle_state": "RUNNING", "result_state": "SUCCESS"}}]},
    {"runs": [{"job_id": 42, "run_id": 12, "status": {"state": "RUNNING", "termination_details": {}}}]},
    {"runs": [{"job_id": 42, "run_id": 12, "status": {"state": "RUNNING"}, "state": {"life_cycle_state": "PENDING"}}]},
])
def test_invalid_later_page_discards_all_active_run_ids(last):
    w = _sdk_runs({"runs": [{"job_id": 42, "run_id": 11}], "next_page_token": "more"}, last)
    observed = maintenance.observe_job(w, 42)
    assert observed.existence == ex.JOB_PRESENT
    assert observed.active_run_ids is None
    assert len(w.run_queries) == 2


def test_w01_sdk_invisible_trigger_is_not_an_idle_unscheduled_job():
    settings = {"name": "example", "triggers": [
        {"pause_status": "UNPAUSED", "periodic": {"interval": 1, "unit": "HOURS"}}]}
    w = _sdk_workspace({"job_id": 42, "settings": settings})
    # In SDK 0.101.0 this GET loses the entire triggers array. Even on a newer
    # SDK the three legacy properties alone tell us nothing about it.
    decoded = w.jobs.get(job_id=42).settings
    assert decoded.schedule is decoded.trigger is decoded.continuous is None
    assert not _check_job(w)
    observed = maintenance.observe_job(w, 42)
    assert observed.existence == ex.JOB_PRESENT
    assert observed.pause_statuses is observed.trigger_settings_json is None


def test_w01_requires_raw_transport_even_when_generated_get_looks_safe():
    w = _sdk_workspace({"job_id": 42, "settings": {"name": "manual"}})
    w.jobs.get = Mock(side_effect=AssertionError("lossy typed read"))
    assert _check_job(w)
    w.jobs.get.assert_not_called()
    del w.api_client
    assert not _check_job(w)
    w.jobs.get.assert_not_called()


@pytest.mark.parametrize("status,code,expected", [
    (403, "PERMISSION_DENIED", ex.JOB_UNKNOWN), (404, "RESOURCE_DOES_NOT_EXIST", ex.JOB_DELETED),
])
def test_only_job_get_typed_absence_qualifies_as_deleted(status, code, expected):
    w = _sdk_workspace({"error_code": code, "message": "not found"}, status)
    assert maintenance.observe_job(w, 42).existence == expected
    assert _check_job(w) is (expected == ex.JOB_DELETED)


@pytest.mark.parametrize("patch", [
    {"next_page_token": "more"}, {"has_more": True}, {"settings": {}},
    {"prev_page_token": "previous"}, {"page_token": "partial"},
    {"settings": {"name": None}}, {"settings": {"tasks": []}},
    {"trigger_state": {"file_arrival": {}}},
    {"settings": {"name": "job", "future_trigger": {"pause_status": "UNPAUSED"}}},
    {"settings": {"name": "job", "next_page_token": "more"}},
    {"settings": {"name": "job", "triggers": []}},
    {"settings": {"name": "job", "triggers": None}},
    {"settings": {"name": "job", "triggers": [{"pause_status": "PAUSED"}]}},
    {"settings": {"name": "job", "continuous": None}},
    {"settings": {"schedule": {"pause_status": "PAUSED"}}},
    {"settings": {"trigger": {"pause_status": "PAUSED"}}},
    {"settings": {"trigger": {"pause_status": "PAUSED", "file_arrival": {"url": " "}}}},
    {"settings": {"trigger": {"pause_status": "PAUSED", "table_update": {"table_names": [None]}}}},
    {"settings": {"trigger": {"pause_status": "PAUSED", "periodic": {"interval": True, "unit": "HOURS"}}}},
    {"settings": {"continuous": {"pause_status": "PAUSED", "new_field": "ignored by SDK"}}},
    {"settings": {"trigger": {"pause_status": "PAUSED", "periodic": {
        "interval": 1, "unit": "HOURS", "new_field": 99}}}},
])
def test_partial_or_lossy_job_settings_never_prove_suspension(patch):
    w = _sdk_workspace({"job_id": 42, "settings": {"name": "job"}, **patch})
    assert not _check_job(w)


def test_unsupported_launch_flags_cannot_prove_suspension():
    observed = maintenance.JobObservation(ex.JOB_PRESENT, (("triggers", "PAUSED"),), ())
    assert not observed.suspended


def test_deduplicate_per_call_not_across_checks(workspace, monkeypatch):
    monkeypatch.setattr(ex, "workspace_client", lambda: workspace)
    sources = [_source(), _source(name="c.s.another")]
    ledger = [_ledger(), _ledger(full_name="c.s.another")]
    assert maintenance.suspension_verified(None, iter(sources), ledger, local_job_ids={"42"}) is True
    workspace.api_client.do.assert_called_once_with(
        "GET", "/api/2.2/jobs/get", query={"job_id": 42}, headers={"Accept": "application/json"})
    workspace.jobs.list_runs.assert_called_once_with(job_id=42, active_only=True)
    # One physical read does not remove either table's ledger obligation.
    assert maintenance.suspension_verified(None, sources, ledger[:1], local_job_ids={"42"}) is False
    workspace.api_client.do.return_value["settings"]["schedule"]["pause_status"] = "UNPAUSED"
    assert maintenance.suspension_verified(None, sources, ledger, local_job_ids={"42"}) is False


@pytest.mark.parametrize("block", ["schedule", "trigger", "continuous"])
@pytest.mark.parametrize("status", ["PAUSED", "UNPAUSED", None, "UNKNOWN"])
def test_every_present_block_must_be_explicitly_paused(workspace, block, status):
    config = {"schedule": {"quartz_cron_expression": "0 0 8 * * ?", "timezone_id": "UTC"},
              "trigger": {"periodic": {"interval": 1, "unit": "HOURS"}}, "continuous": {}}
    workspace.api_client.do.return_value["settings"] = {block: dict(config[block], pause_status=status)}
    assert _check_job(workspace) is (status == "PAUSED")


@pytest.mark.parametrize("settings", [None, NS(), {"schedule": None}, {"trigger": {}}])
def test_unavailable_settings_are_not_an_unscheduled_job(workspace, settings):
    workspace.api_client.do.return_value["settings"] = settings
    assert _check_job(workspace) is False


@pytest.mark.parametrize("state", ["QUEUED", "PENDING", "RUNNING", "TERMINATING"])
def test_proven_unscheduled_job_still_requires_idle_runs(workspace, state):
    del workspace.api_client.do.return_value["settings"]["schedule"]
    assert _check_job(workspace) is True
    workspace.jobs.list_runs.return_value = [NS(job_id=42, run_id=1, status=NS(state=state))]
    assert _check_job(workspace) is False


@pytest.mark.parametrize("returned", [None, 43, 42.0, "42"])
def test_get_must_identify_the_expected_job(workspace, returned):
    workspace.api_client.do.return_value["job_id"] = returned
    assert _check_job(workspace) is False


@pytest.mark.parametrize("target", ["not-a-job", "0", "-1", "4_2", "+42", "42 "])
def test_invalid_id_cannot_claim_a_deleted_job(workspace, target):
    workspace.api_client.do.side_effect = ResourceDoesNotExist()
    assert maintenance.suspension_verified(
        None, [_source(target=target)], [_ledger(target_id=target)], workspace=workspace,
    ) is False
    workspace.api_client.do.assert_not_called()


def test_local_not_found_is_not_proof_for_an_unattributed_maintenance_job(workspace):
    workspace.api_client.do.side_effect = ResourceDoesNotExist()
    assert maintenance.suspension_verified(None, [_source()], [], workspace=workspace) is False
    workspace.api_client.do.assert_not_called()


def test_only_typed_job_get_absence_exempts_that_id(workspace):
    workspace.api_client.do.side_effect = ResourceDoesNotExist()
    local = dict(workspace=workspace, local_job_ids={"42", "43"})
    assert maintenance.suspension_verified(None, [_source()], [], **local) is True
    workspace.jobs.list_runs.assert_not_called()
    other = dict(workspace.api_client.do.return_value, job_id=43)
    workspace.api_client.do.side_effect = lambda *a, query, **kw: other if query["job_id"] == 43 else _gone()
    sources = [_source(), _source(target="43")]
    assert maintenance.suspension_verified(None, sources, [], **local) is False
    assert maintenance.suspension_verified(None, sources, [_ledger(target_id="43")], **local) is True


def _gone():
    raise ResourceDoesNotExist()


@pytest.mark.parametrize("error", [RuntimeError("Job not found"), PermissionError(), TimeoutError()])
def test_job_get_error_cannot_be_covered_by_ledger(workspace, error):
    workspace.api_client.do.side_effect = error
    assert _check_job(workspace) is False


def test_client_construction_failure_is_not_a_deletion(monkeypatch):
    monkeypatch.setattr(ex, "workspace_client", _gone)
    assert maintenance.suspension_verified(None, [_source()], [_ledger()], local_job_ids={"42"}) is False


@pytest.mark.parametrize("error", [ResourceDoesNotExist(), PermissionError(), TimeoutError()])
def test_failed_runs_page_is_not_an_empty_result_or_a_deleted_job(workspace, error):
    def pages():
        yield from ()
        raise error

    workspace.jobs.list_runs.return_value = pages()
    assert _check_job(workspace) is False


@pytest.mark.parametrize("runs", [None, {}, "", [NS()], [NS(job_id=43, run_id=5)]])
def test_malformed_runs_cannot_prove_idle(workspace, runs):
    workspace.jobs.list_runs.return_value = runs
    assert _check_job(workspace) is False


def test_observation_preserves_trigger_kinds_and_runs_across_pages(workspace):
    settings = workspace.api_client.do.return_value["settings"]
    settings["trigger"] = {"pause_status": "UNPAUSED", "periodic": {"interval": 1, "unit": "HOURS"}}

    def pages(*, job_id, active_only):
        assert active_only is True
        yield NS(job_id=job_id, run_id=11, status=NS(state="RUNNING"))
        yield NS(job_id=job_id, run_id=12, status=NS(state="QUEUED"))

    workspace.jobs.list_runs.side_effect = pages
    observed = maintenance.observe_job(workspace, "42")
    assert observed.existence == ex.JOB_PRESENT
    assert dict(observed.pause_statuses) == {"schedule": "PAUSED", "trigger": "UNPAUSED"}
    assert observed.active_run_ids == (11, 12)
    del settings["trigger"]
    assert _check_job(workspace) is False


def test_partial_run_list_is_unknown_not_an_actionable_snapshot(workspace):
    def pages():
        yield NS(job_id=42, run_id=11)
        raise TimeoutError()

    workspace.jobs.list_runs.return_value = pages()
    observed = maintenance.observe_job(workspace, 42)
    assert observed.active_run_ids is None
    assert observed.suspended is False


@pytest.mark.parametrize("ids", [(7, 7), (2**63,), (False,), (4.0,)])
def test_ambiguous_active_ids_invalidate_the_entire_observation(workspace, ids):
    workspace.jobs.list_runs.return_value = [NS(job_id=42, run_id=value) for value in ids]
    assert maintenance.observe_job(workspace, 42).active_run_ids is None


def test_launch_config_is_detached_and_excludes_unrelated_job_settings(workspace):
    block = {"pause_status": "UNPAUSED", "table_update": {"table_names": ["c.s.t"]}}
    workspace.api_client.do.return_value["settings"] = dict(trigger=block, tasks=[{"task_key": "irrelevant"}])
    observed = maintenance.observe_job(workspace, 42)
    block["table_update"]["table_names"].append("c.s.other")
    assert json.loads(observed.trigger_settings_json) == {
        "trigger": {"pause_status": "UNPAUSED", "table_update": {"table_names": ["c.s.t"]}}}
    assert observed.pause_statuses == (("trigger", "UNPAUSED"),)
    workspace.api_client.do.assert_called_once()


def test_po_checks_every_distinct_discovery_name_including_siblings(workspace):
    sources = [_source("PREDICTIVE_OPTIMIZATION", None, name)
               for name in ("c.s.t", "c.s.t", "c.s.sibling", "c.b.t")]
    ledger = [_ledger(ex.OP_DISABLE_PO, None, schema=s) for s in ("s", "b")]
    assert maintenance.suspension_verified(None, sources, ledger, workspace=workspace) is True
    assert workspace.tables.get.call_count == 3
    workspace.tables.get.assert_has_calls([call(full_name=name) for name in ("c.s.t", "c.s.sibling", "c.b.t")],
                                          any_order=True)
    workspace.tables.get.side_effect = lambda full_name: NS(
        effective_predictive_optimization_flag={"value": "ENABLE" if full_name == "c.s.sibling" else "DISABLE"})
    assert maintenance.suspension_verified(None, sources, ledger, workspace=workspace) is False


@pytest.mark.parametrize("flag", [None, {"value": "INHERIT"}, {"value": "ENABLE"}, ResourceDoesNotExist()])
def test_po_needs_resolved_disable_never_describe_or_a_job_exemption(workspace, flag):
    workspace.api_client.do.side_effect = ResourceDoesNotExist()
    if isinstance(flag, Exception):
        workspace.tables.get.side_effect = flag
    else:
        workspace.tables.get.return_value.effective_predictive_optimization_flag = flag
    sources = [_source(), _source("PREDICTIVE_OPTIMIZATION", None)]
    spark = Mock()
    assert maintenance.suspension_verified(
        spark, sources, [_ledger(ex.OP_DISABLE_PO, None)], workspace=workspace, local_job_ids={"42"},
    ) is False
    workspace.tables.get.assert_called_once_with(full_name="c.s.t")
    spark.sql.assert_not_called()
