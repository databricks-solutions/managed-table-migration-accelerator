"""H3.1: SDK data classes and recording fakes only. No client or Spark session."""

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock, call

import pytest
from databricks.sdk.service.jobs import Job, JobSettings

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from migration import executor as ex, workload_platform as wp  # noqa: E402


def _op(kind, target="42", schema="s", table="t"):
    po = kind == ex.OP_DISABLE_PO
    return ex.freeze_op_for_action(dict(
        action_kind={ex.OP_PAUSE_JOB: "FREEZE_COMPACTION", ex.OP_DISABLE_PO: "FREEZE_COMPACTION",
                     ex.OP_STOP_PIPELINE: "STOP_STREAM", ex.OP_STOP_STREAM_JOB: "STOP_STREAM",
                     ex.OP_PAUSE_WRITER_JOB: "STOP_WRITER_JOB"}[kind],
        scope="SCHEMA" if po else "TABLE", catalog="c", schema=schema,
        full_name=None if po else f"c.{schema}.{table}",
        target_kind="NONE" if po else "PIPELINE" if kind == ex.OP_STOP_PIPELINE else "JOB",
        target_id=None if po else target,
    ))


MAINT = _op(ex.OP_PAUSE_JOB)
WRITER = _op(ex.OP_PAUSE_WRITER_JOB)
STREAM = _op(ex.OP_STOP_STREAM_JOB)
PIPE = _op(ex.OP_STOP_PIPELINE, "pipe")
PO = _op(ex.OP_DISABLE_PO)
FORWARD = dict(policy=ex.POLICY_PREFER_PO, effective_po_enabled=False)
REF = datetime(2025, 1, 1, tzinfo=timezone.utc)
MS = int(REF.timestamp() * 1000)
SCHEDULE = {"pause_status": "UNPAUSED", "quartz_cron_expression": "0 0 8 * * ?", "timezone_id": "UTC"}
EVENT = {"pause_status": "UNPAUSED", "file_arrival": {"url": "/Volumes/c/s/v", "wait_after_last_change_seconds": 99}}
CONT = {"pause_status": "UNPAUSED", "task_retry_mode": "ON_FAILURE"}


class Jobs:
    def __init__(self, settings, ids=()):
        self.blocks = settings
        self.ids = ids
        self.effects = []
        self.run = NS(job_id=42, run_id=31, status=NS(state="RUNNING"), start_time=MS + 1, trigger="ONE_TIME")
        self.auto_ids = ()
        self.next_page_token = None

    def raw_job(self, *, job_id):
        assert job_id == 42
        settings = {**self.blocks, "name": "not a launch block", "tasks": [{"task_key": "unrelated"}]}
        job = dict(job_id=42, settings=settings)
        if self.next_page_token:
            job["next_page_token"] = self.next_page_token
        return job

    def get(self, *, job_id):
        return Job.from_dict(self.raw_job(job_id=job_id))

    def do(self, method, path, *, headers, query=None, data=None):
        if method == "GET":
            if path == "/api/2.2/jobs/runs/list":
                return {"runs": [vars(run) for run in self.list_runs(**query)]}
            assert path == "/api/2.2/jobs/get"
            return self.raw_job(**query)
        assert method == "POST"
        body = json.loads(data.read())
        if path == "/api/2.2/jobs/update":
            return self.update(job_id=body["job_id"], new_settings=JobSettings.from_dict(body["new_settings"]))
        if path == "/api/2.2/jobs/runs/cancel":
            return self.cancel_run(**body)
        assert path == "/api/2.2/jobs/run-now"
        return vars(self.run_now(**body))

    def list_runs(self, *, job_id, active_only):
        assert job_id == 42 and active_only is True
        return (NS(job_id=42, run_id=rid) for rid in self.ids)

    def update(self, *, job_id, new_settings):
        assert job_id == 42 and isinstance(new_settings, JobSettings)
        patch = new_settings.as_dict()
        self.effects.append(("update", patch))
        self.blocks = {**self.blocks, **patch}
        if patch.get("continuous", {}).get("pause_status") == "UNPAUSED":
            self.ids = self.auto_ids

    def cancel_run(self, *, run_id):
        self.effects.append(("cancel", run_id))  # deliberately asynchronous

    def run_now(self, *, job_id, idempotency_token):
        assert job_id == 42 and 0 < len(idempotency_token) <= 64
        self.effects.append(("start", job_id))
        return NS(run_id=31)

    def get_run(self, *, run_id):
        assert run_id == 31
        return self.run


def _job(settings, ids=()):
    jobs = Jobs(settings, ids)
    return NS(jobs=jobs, config=NS(workspace_id=None), api_client=NS(do=jobs.do))


def _verified(w, ops, original, rid=None, ref=REF, policy=FORWARD):
    return wp.verify_restored(None, w, ops, original, restart_id=rid, not_before=ref, **policy)


@pytest.mark.parametrize("ops", [[], [MAINT, PIPE], [PO, _op(ex.OP_DISABLE_PO, schema="b")],
                                  [WRITER, _op(ex.OP_STOP_STREAM_JOB, "43")], [dict(STREAM, target_kind="PIPELINE")]])
def test_invalid_or_mixed_physical_groups_refuse_before_reads(ops):
    w = Mock()
    with pytest.raises(ValueError):
        wp.snapshot(None, w, ops)
    assert not w.mock_calls


@pytest.mark.parametrize("fail", ["get", "list_runs", "both", "missing_field", "missing_pause", "bad_cron",
                                  "unknown_trigger", "duplicate_run", "conflicting_continuous"])
def test_w01_unknown_or_unsupported_original_never_authorizes_an_effect(fail):
    w = _job({"schedule": SCHEDULE})
    if fail in ("get", "both"):
        w.jobs.raw_job = Mock(side_effect=PermissionError())
    if fail in ("list_runs", "both"):
        w.jobs.list_runs = Mock(side_effect=TimeoutError())
    if fail == "missing_field":
        w.jobs.raw_job = Mock(return_value={"job_id": 42})
    if fail == "missing_pause":
        w.jobs.blocks = {"continuous": {}}
    if fail == "bad_cron":
        w.jobs.blocks = {"schedule": {"pause_status": "UNPAUSED"}}
    if fail == "unknown_trigger":
        w.jobs.blocks = {"trigger": {"pause_status": "PAUSED", "future_trigger": {"name": "a"}}}
    if fail == "duplicate_run":
        w.jobs.ids = (11, 11)
    if fail == "conflicting_continuous":
        w.jobs.blocks["continuous"] = CONT
    with pytest.raises(ValueError):
        wp.snapshot(None, w, [STREAM])
    assert w.jobs.effects == []


@pytest.mark.parametrize("blocks", [
    {"triggers": [EVENT]}, {"triggers": []}, {"triggers": None},
    {"schedule": SCHEDULE, "triggers": [EVENT]},
    {"schedule": dict(SCHEDULE, extra_field="lost by SDK")},
    {"trigger": dict(EVENT, file_arrival={"url": "/Volumes/c/s/v", "future_option": 1})},
    {"continuous": dict(CONT, task_retry_mode="UNKNOWN")},
])
def test_w01_raw_launch_blocks_must_be_supported_and_lossless_before_snapshot(blocks):
    w = _job(blocks, (11,))
    with pytest.raises(ValueError):
        wp.snapshot(None, w, [STREAM])
    assert not w.jobs.effects


def test_w01_invisible_trigger_added_after_snapshot_blocks_freeze_and_restart():
    w = _job({})
    original = wp.snapshot(None, w, [STREAM])
    w.jobs.blocks["triggers"] = [EVENT]
    assert not wp.verify_frozen(None, w, [STREAM], original)
    with pytest.raises(ValueError):
        wp.apply_freeze(None, w, [STREAM], original)
    with pytest.raises(ValueError):
        wp.apply_restore(None, w, [STREAM], original, **FORWARD)
    assert not w.jobs.effects
    w.jobs.ids = (31,)
    assert not _verified(w, [STREAM], original, "31")


def test_w01_paginated_job_cannot_authorize_cancellation():
    w = _job({}, (11,))
    original = wp.snapshot(None, w, [WRITER])
    w.jobs.next_page_token = "more"
    with pytest.raises(ValueError):
        wp.apply_freeze(None, w, [WRITER], original)
    assert not w.jobs.effects


def test_w01_before_image_is_immutable_and_serialized_edits_are_refused():
    w = _job({}, (11, 12))
    original = wp.snapshot(None, w, [STREAM])
    with pytest.raises(TypeError):
        original["prior_run_id"] = "99"
    with pytest.raises(TypeError):
        original["active_run_ids"][0] = "99"
    persisted = json.loads(json.dumps(original))
    persisted["active_run_ids"].clear()
    w.jobs.ids = ()
    assert not wp.verify_frozen(None, w, [STREAM], persisted)
    assert wp.verify_frozen(None, w, [STREAM], original)


@pytest.mark.parametrize("ops", [[WRITER], [STREAM], [MAINT, WRITER, STREAM, _op(ex.OP_STOP_STREAM_JOB, table="u")]])
def test_w01_all_blocks_all_runs_one_physical_dispatch_and_delayed_cancellation(ops):
    w = _job({"schedule": SCHEDULE, "trigger": EVENT}, (11, 12))
    original = wp.snapshot(None, w, ops)
    persisted = json.dumps(original, sort_keys=True)
    assert original["prior_pause_status"] == "UNPAUSED"
    assert json.loads(persisted)["active_run_ids"] == ["11", "12"]
    assert original["prior_run_id"] is None
    assert json.loads(original["trigger_settings_json"]) == w.jobs.blocks
    wp.apply_freeze(None, w, ops, original)
    assert w.jobs.effects == [
        ("update", {"schedule": dict(SCHEDULE, pause_status="PAUSED"), "trigger": dict(EVENT, pause_status="PAUSED")}),
        ("cancel", 11), ("cancel", 12),
    ]
    w.jobs.ids = (12,)
    assert not wp.verify_frozen(None, w, ops, original)
    w.jobs.ids = ()
    assert wp.verify_frozen(None, w, ops, original)
    assert json.dumps(original, sort_keys=True) == persisted
    rid = wp.apply_restore(None, w, ops, json.loads(persisted), **FORWARD)
    assert w.jobs.blocks == {"schedule": SCHEDULE, "trigger": EVENT}
    assert w.jobs.effects.count(("start", 42)) == int(STREAM in ops)
    assert rid == ("31" if STREAM in ops else None)
    w.jobs.ids = (31,) if rid else ()
    assert _verified(w, ops, original, rid)
    assert json.dumps(original, sort_keys=True) == persisted


@pytest.mark.parametrize("ops", [[MAINT], [WRITER], [STREAM]])
def test_explicit_unscheduled_idle_is_not_unpaused(ops):
    w = _job({})
    original = wp.snapshot(None, w, ops)
    assert original["trigger_type"] == "UNSCHEDULED"
    assert original["prior_pause_status"] is None
    wp.apply_freeze(None, w, ops, original)
    assert wp.verify_frozen(None, w, ops, original)
    wp.apply_restore(None, w, ops, original, **FORWARD)
    assert w.jobs.effects == ([("start", 42)] if STREAM in ops else [])


def test_paused_blocks_stay_paused_even_on_mixed_status_restore():
    paused = dict(SCHEDULE, pause_status="PAUSED")
    w = _job({"schedule": paused, "trigger": EVENT})
    original = wp.snapshot(None, w, [WRITER])
    wp.apply_freeze(None, w, [WRITER], original)
    wp.apply_restore(None, w, [WRITER], original, **FORWARD)
    assert w.jobs.effects == [("update", {"trigger": dict(EVENT, pause_status="PAUSED")}),
                              ("update", {"trigger": EVENT})]
    assert w.jobs.blocks["schedule"] == paused
    w.jobs.blocks["schedule"] = SCHEDULE
    assert not _verified(w, [WRITER], original)


@pytest.mark.parametrize("policy,po,resume", [(ex.POLICY_PREFER_PO, True, False),
                                             (ex.POLICY_PREFER_PO, None, True),
                                             (ex.POLICY_ROLLBACK_EXACT, True, True)])
def test_maintenance_waits_never_cancels_and_follows_executor_policy(policy, po, resume):
    kw = dict(policy=policy, effective_po_enabled=po)
    w = _job({"trigger": EVENT}, (11, 12))
    original = wp.snapshot(None, w, [MAINT])
    wp.apply_freeze(None, w, [MAINT], original)
    assert w.jobs.effects == [("update", {"trigger": dict(EVENT, pause_status="PAUSED")})]
    assert not wp.verify_frozen(None, w, [MAINT], original)
    w.jobs.ids = ()
    assert wp.verify_frozen(None, w, [MAINT], original)
    assert wp.apply_restore(None, w, [MAINT], original, **kw) is None
    assert (w.jobs.blocks["trigger"] == EVENT) is resume
    assert _verified(w, [MAINT], original, policy=kw)


@pytest.mark.parametrize("change", ["drift", "new_run", "wrong_target", "incomplete_original", "denied"])
def test_w01_refuse_stale_or_incomplete_freeze_without_effects(change):
    w = _job({"schedule": SCHEDULE})
    original = json.loads(json.dumps(wp.snapshot(None, w, [WRITER])))
    if change == "drift":
        w.jobs.blocks["schedule"] = dict(SCHEDULE, timezone_id="Europe/Paris")
    if change == "new_run":
        w.jobs.ids = (99,)
    if change == "wrong_target":
        original["target_id"] = "43"
    if change == "incomplete_original":
        del original["trigger_settings_json"]
    if change == "denied":
        w.jobs.list_runs = Mock(side_effect=PermissionError())
    with pytest.raises(ValueError):
        wp.apply_freeze(None, w, [WRITER], original)
    assert not wp.verify_frozen(None, w, [WRITER], original)
    assert w.jobs.effects == []


def test_configuration_change_while_paused_is_not_overwritten():
    w = _job({"trigger": EVENT})
    original = wp.snapshot(None, w, [WRITER])
    wp.apply_freeze(None, w, [WRITER], original)
    w.jobs.blocks["trigger"] = {"pause_status": "PAUSED", "periodic": {"interval": 2, "unit": "HOURS"}}
    assert not wp.verify_frozen(None, w, [WRITER], original)
    with pytest.raises(ValueError):
        wp.apply_restore(None, w, [WRITER], original, **FORWARD)
    assert not _verified(w, [WRITER], original)
    assert len(w.jobs.effects) == 1


def test_scheduled_stream_rechecks_settings_between_start_and_unpause():
    w = _job({"schedule": SCHEDULE})
    original = wp.snapshot(None, w, [STREAM])
    wp.apply_freeze(None, w, [STREAM], original)

    def start(**kwargs):
        w.jobs.blocks["schedule"]["timezone_id"] = "Europe/Paris"
        return NS(run_id=31)

    w.jobs.run_now = Mock(side_effect=start)
    with pytest.raises(ValueError):
        wp.apply_restore(None, w, [STREAM], original, **FORWARD)
    w.jobs.run_now.assert_called_once()
    assert w.jobs.blocks["schedule"] == dict(SCHEDULE, timezone_id="Europe/Paris", pause_status="PAUSED")


@pytest.mark.parametrize("failure", ["get", "unpause", "receipt", None])
def test_known_run_receipt_precedes_every_follow_up_read_and_write(failure):
    w = _job({"schedule": SCHEDULE})
    original = wp.snapshot(None, w, [STREAM])
    wp.apply_freeze(None, w, [STREAM], original)
    events = []
    job, update = w.jobs.raw_job, w.jobs.update

    def record(kind):
        events.append(kind)
        if kind == failure:
            raise TimeoutError(kind)

    def get(**kwargs):
        if w.jobs.effects[-1][0] == "start":
            record("get")
        return job(**kwargs)

    def resume(**kwargs):
        update(**kwargs)
        record("unpause")

    def persist(rid):
        assert rid == "31"
        record("receipt")

    w.jobs.raw_job, w.jobs.update = get, resume
    if failure:
        with pytest.raises((TimeoutError, ValueError)):
            wp.apply_restore(None, w, [STREAM], original, **FORWARD, on_restart=persist)
    else:
        assert wp.apply_restore(None, w, [STREAM], original, **FORWARD, on_restart=persist) == "31"
    order = ["receipt", "get", "unpause"]
    assert events == (order[:order.index(failure) + 1] if failure else order)


@pytest.mark.parametrize("rid", [None, 0, 11, "incorrect"])
def test_invalid_or_prior_run_id_never_checkpointed_or_unpaused(rid):
    w = _job({"schedule": SCHEDULE}, (11,))
    original = wp.snapshot(None, w, [STREAM])
    wp.apply_freeze(None, w, [STREAM], original)
    w.jobs.ids = ()
    w.jobs.run_now = Mock(return_value=NS(run_id=rid))
    persist = Mock()
    with pytest.raises(ValueError):
        wp.apply_restore(None, w, [STREAM], original, **FORWARD, on_restart=persist)
    persist.assert_not_called()
    assert w.jobs.blocks["schedule"]["pause_status"] == "PAUSED"


def test_mixed_roles_cannot_retire_a_writer_as_redundant_maintenance():
    ops = [WRITER, MAINT]
    w = _job({"schedule": SCHEDULE})
    original = wp.snapshot(None, w, ops)
    wp.apply_freeze(None, w, ops, original)
    policy = dict(FORWARD, effective_po_enabled=True)
    assert wp.apply_restore(None, w, ops, original, **policy) is None
    assert w.jobs.blocks == {"schedule": SCHEDULE}
    assert _verified(w, ops, original, policy=policy)


@pytest.mark.parametrize("override", [dict(policy=ex.POLICY_EXACT_RESTORE), dict(policy=""),
                                      dict(effective_po_enabled="false")])
def test_unknown_restore_policy_refuses_before_dispatch(override):
    w = _job({})
    original = wp.snapshot(None, w, [STREAM])
    with pytest.raises(ValueError):
        wp.apply_restore(None, w, [STREAM], original, **{**FORWARD, **override})
    assert not w.jobs.effects


@pytest.mark.parametrize("auto_ids,trigger", [((), "CONTINUOUS"), ((31, 32), "CONTINUOUS"),
                                             ((31,), "ONE_TIME"), ((31,), "CONTINUOUS")])
def test_continuous_unpause_is_itself_the_only_restart(auto_ids, trigger):
    w = _job({"continuous": CONT}, (11,))
    original = wp.snapshot(None, w, [STREAM])
    assert original["prior_run_id"] == "11" and original["trigger_type"] == "CONTINUOUS"
    wp.apply_freeze(None, w, [STREAM], original)
    w.jobs.ids, w.jobs.auto_ids, w.jobs.run.trigger = (), auto_ids, trigger
    if auto_ids == (31,) and trigger == "CONTINUOUS":
        assert wp.apply_restore(None, w, [STREAM], original, **FORWARD) == "31"
        assert _verified(w, [STREAM], original, "31")
    else:
        with pytest.raises(ValueError):
            wp.apply_restore(None, w, [STREAM], original, **FORWARD)
        assert not _verified(w, [STREAM], original)
    assert w.jobs.effects == [("update", {"continuous": dict(CONT, pause_status="PAUSED")}),
                              ("cancel", 11), ("update", {"continuous": CONT})]


def test_prepaused_continuous_stream_never_unpauses_or_repeats_a_start():
    w = _job({"continuous": dict(CONT, pause_status="PAUSED")})
    original = wp.snapshot(None, w, [STREAM])
    assert wp.apply_restore(None, w, [STREAM], original, **FORWARD) == "31"
    w.jobs.ids = (31,)
    with pytest.raises(ValueError):
        wp.apply_restore(None, w, [STREAM], original, **FORWARD)
    assert _verified(w, [STREAM], original, "31")
    assert w.jobs.effects == [("start", 42)]


def test_w02_timeout_after_dispatch_requires_inspection_not_latest_run_or_retry():
    w = _job({})
    original = wp.snapshot(None, w, [STREAM])
    w.jobs.run_now = Mock(side_effect=TimeoutError())
    with pytest.raises(TimeoutError):
        wp.apply_restore(None, w, [STREAM], original, **FORWARD)
    w.jobs.ids = (31,)
    assert not _verified(w, [STREAM], original)
    assert _verified(w, [STREAM], original, "31")
    w.jobs.run_now.assert_called_once()


@pytest.mark.parametrize("kind", ["pause", "cancel", "start", "pipeline_stop", "pipeline_start"])
def test_generated_sdk_mutations_do_not_replay_on_transport_timeout(kind):
    """Exercise the SDK retry path with no real transport, identity, workspace or sleep."""
    from databricks.sdk._base_client import _BaseClient
    from databricks.sdk.service.jobs import JobsAPI
    from databricks.sdk.service.pipelines import PipelinesAPI
    from requests import Timeout

    clock = NS(time=lambda: 0, sleep=Mock(side_effect=AssertionError("implicit SDK retry")))
    client = _BaseClient(clock=clock)
    client._perform = Mock(side_effect=Timeout("unknown outcome"))
    config = NS(workspace_id=None)
    jobs = Jobs({"schedule": SCHEDULE} if kind == "pause" else {}, (11,) if kind == "cancel" else ())

    def do(method, path, **kwargs):
        if kwargs.pop("raw", False):
            from io import BytesIO

            assert method == "GET" and path.endswith("/runs/list")
            return {"contents": BytesIO(json.dumps(jobs.do(method, path, **kwargs)).encode())}
        transport = jobs if method == "GET" else client
        return transport.do(method, path, **kwargs)

    transport = NS(_cfg=config, do=do)
    w = NS(api_client=transport, config=config, jobs=JobsAPI(transport), pipelines=PipelinesAPI(transport))
    w.jobs.list_runs = jobs.list_runs
    w.pipelines.get = _pipeline().pipelines.get
    if kind == "pipeline_start":
        p = w.pipelines.get.return_value
        p.state, p.latest_updates = "IDLE", []
    ops = [PIPE if kind.startswith("pipeline") else STREAM]
    original = wp.snapshot(None, w, ops)
    with pytest.raises(Timeout):
        if kind.endswith("start"):
            wp.apply_restore(None, w, ops, original, **FORWARD)
        else:
            wp.apply_freeze(None, w, ops, original)
    client._perform.assert_called_once()
    clock.sleep.assert_not_called()
    sent = client._perform.call_args.kwargs
    assert sent["headers"]["Content-Type"] == "application/json"
    payload = json.loads(sent["data"].read())
    if kind == "pipeline_start":
        assert payload == {"full_refresh": False}
    elif kind == "pause":
        assert payload == {"job_id": 42, "new_settings": {"schedule": dict(SCHEDULE, pause_status="PAUSED")}}
    elif kind == "cancel":
        assert payload == {"run_id": 11}
    elif kind == "start":
        assert payload["job_id"] == 42 and payload["idempotency_token"]


@pytest.mark.parametrize("change", [
    dict(job_id=43), dict(run_id=32), dict(start_time=None), dict(start_time=MS), dict(start_time=MS - 1),
    dict(start_time="bad"), dict(start_time=MS * 1000), dict(status=None), dict(status=NS(state="TERMINATING")),
    dict(status=NS(state="PENDING")), dict(state=NS(life_cycle_state="FAILED")), dict(end_time=MS + 2),
    dict(run_id="31"), dict(job_id="42"), dict(status=NS(state="RUNNING", termination_details=NS())),
    dict(state=NS(life_cycle_state="RUNNING", result_state="FAILED")),
])
def test_w02_job_restart_requires_specific_new_running_run_and_time(change):
    w = _job({}, (11, 12))
    original = wp.snapshot(None, w, [STREAM])
    w.jobs.ids = (31,)
    assert _verified(w, [STREAM], original, "31")
    assert not _verified(w, [STREAM], original, "31", None)
    assert not _verified(w, [STREAM], original, "31", REF.replace(tzinfo=None))
    assert not _verified(w, [STREAM], original, "31", REF + timedelta(milliseconds=1))
    assert not _verified(w, [STREAM], original, "32")
    w.jobs.run = NS(**{**vars(w.jobs.run), **change})
    assert not _verified(w, [STREAM], original, "31")
    assert not w.jobs.effects


def test_no_pre_freeze_run_can_serve_as_restart_even_if_repaired():
    w = _job({}, (11, 31))
    original = wp.snapshot(None, w, [STREAM])
    w.jobs.ids = (31,)
    assert not _verified(w, [STREAM], original, "31")


def _pipeline():
    p = NS(pipeline_id="pipe", state="RUNNING", last_modified=1,
           latest_updates=[NS(update_id="old", state="RUNNING")], spec=NS(trigger=None, continuous=True))
    update = NS(pipeline_id="pipe", update_id="new", state="RUNNING", creation_time=MS + 1,
                full_refresh=False, validate_only=False)
    return NS(pipelines=NS(get=Mock(return_value=p), stop=Mock(),
                           start_update=Mock(return_value=NS(update_id="new")),
                           get_update=Mock(return_value=NS(update=update))))


def test_w01_pipeline_stop_and_incremental_restart_are_asynchronous():
    w = _pipeline()
    p = w.pipelines.get.return_value
    ops = [PIPE, _op(ex.OP_STOP_PIPELINE, "pipe", table="u")]
    original = wp.snapshot(None, w, ops)
    assert original["prior_run_id"] == "old"
    wp.apply_freeze(None, w, ops, original)
    w.pipelines.stop.assert_called_once_with(pipeline_id="pipe")
    p.state = "STOPPING"
    assert not wp.verify_frozen(None, w, ops, original)
    p.state = "IDLE"
    assert not wp.verify_frozen(None, w, ops, original)
    p.latest_updates[0].state = "CANCELED"
    assert wp.verify_frozen(None, w, ops, original)
    assert wp.apply_restore(None, w, ops, original, **FORWARD) == "new"
    w.pipelines.start_update.assert_called_once_with(pipeline_id="pipe", full_refresh=False)
    assert not _verified(w, ops, original, "new")
    p.state, p.latest_updates = "RUNNING", [NS(update_id="new", state="RUNNING")]
    assert _verified(w, ops, original, "new")
    w.pipelines.get_update.assert_called_with(pipeline_id="pipe", update_id="new")
    with pytest.raises(ValueError):
        wp.apply_restore(None, w, ops, original, **FORWARD)
    w.pipelines.start_update.assert_called_once()


@pytest.mark.parametrize("change", [
    dict(last_modified=None), dict(state="STOPPING"), dict(pipeline_id="other"), dict(spec=None),
    dict(spec=NS(trigger=NS(cron=NS()))), dict(latest_updates=[]), dict(state="IDLE", latest_updates={}),
    dict(latest_updates=[NS(update_id="old", state="RUNNING"), NS(update_id="old", state="FAILED")]),
])
def test_incomplete_or_conflicting_pipeline_evidence_refuses_snapshot(change):
    w = _pipeline()
    w.pipelines.get.return_value = NS(**{**vars(w.pipelines.get.return_value), **change})
    with pytest.raises(ValueError):
        wp.snapshot(None, w, [PIPE])
    w.pipelines.stop.assert_not_called()


@pytest.mark.parametrize("change", [
    dict(state="INITIALIZING"), dict(state="STOPPING"), dict(state="COMPLETED"), dict(update_id="other"),
    dict(pipeline_id="other"), dict(creation_time=MS), dict(creation_time=None), dict(validate_only=True),
    dict(full_refresh=True), dict(full_refresh_selection=["t"]), dict(rewind_spec=NS()),
    dict(refresh_selection_by_path=["src"]), dict(full_refresh_selection_by_path=["src"]),
])
def test_w02_no_unrelated_or_stale_pipeline_update_can_substitute_for_a_restart(change):
    w = _pipeline()
    original = wp.snapshot(None, w, [PIPE])
    assert not _verified(w, [PIPE], original, "old")
    w.pipelines.get.return_value.latest_updates[0].update_id = "new"
    assert _verified(w, [PIPE], original, "new")
    update = w.pipelines.get_update.return_value.update
    w.pipelines.get_update.return_value.update = NS(**{**vars(update), **change})
    assert not _verified(w, [PIPE], original, "new")
    w.pipelines.start_update.assert_not_called()


def _schema(setting, effective):
    return NS(full_name="c.s", schema_id="schema-id", enable_predictive_optimization=setting,
              effective_predictive_optimization_flag=NS(value=effective))


@pytest.mark.parametrize("setting,effective", [("INHERIT", "ENABLE"), ("ENABLE", "ENABLE"),
                                               ("DISABLE", "DISABLE"), ("INHERIT", "DISABLE")])
def test_po_restore_preserves_inheritance_and_checks_effective_value(setting, effective):
    spark = Mock()
    schema = _schema(setting, effective)
    w = NS(schemas=NS(get=Mock(return_value=schema)))
    original = wp.snapshot(spark, w, [PO])
    assert original["prior_po_enabled"] is (effective == "ENABLE")
    wp.apply_freeze(spark, w, [PO], original)
    if effective == "ENABLE":
        assert not wp.verify_frozen(spark, w, [PO], original)
        w.schemas.get.return_value = _schema("DISABLE", "DISABLE")
    assert wp.verify_frozen(spark, w, [PO], original)
    assert wp.apply_restore(spark, w, [PO], original, **FORWARD) is None
    if effective == "ENABLE":
        assert not _verified(w, [PO], original)
        assert spark.sql.call_args_list == [
            call("ALTER SCHEMA `c`.`s` DISABLE PREDICTIVE OPTIMIZATION"),
            call(f"ALTER SCHEMA `c`.`s` {setting} PREDICTIVE OPTIMIZATION"),
        ]
    else:
        spark.sql.assert_not_called()
    w.schemas.get.return_value = schema
    assert _verified(w, [PO], original)
    schema.schema_id = "replacement"
    assert not _verified(w, [PO], original)


@pytest.mark.parametrize("setting,effective", [(None, "ENABLE"), ("ENABLE", None), ("INHERIT", "INHERIT"),
                                               ("DISABLE", "ENABLE"), ("ENABLE", "NOT_DISABLED")])
def test_unknown_po_is_not_off_or_authority_to_change_schema(setting, effective):
    spark = Mock()
    w = NS(schemas=NS(get=Mock(return_value=_schema(setting, effective))))
    with pytest.raises(ValueError):
        wp.snapshot(spark, w, [PO])
    spark.sql.assert_not_called()
