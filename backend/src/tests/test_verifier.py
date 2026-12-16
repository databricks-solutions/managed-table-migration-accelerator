"""Unit tests for the freeze verifier pure logic. No Spark/SDK required."""

import os
import sys
from datetime import datetime, timedelta, timezone

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from migration import actions as ac  # noqa: E402
from migration import executor as ex  # noqa: E402
from migration import maintenance  # noqa: E402
from migration import verifier as vf  # noqa: E402


# --------------------------------------------------------------------------- #
# freeze_verified
# --------------------------------------------------------------------------- #

@pytest.mark.parametrize("kind", [ex.OP_PAUSE_JOB, ex.OP_STOP_STREAM_JOB, ex.OP_PAUSE_WRITER_JOB])
@pytest.mark.parametrize("platform", [
    {}, {"pause_status": "PAUSED"}, {"active_run_id": None},
    {"pause_status": None, "active_run_id": None}, {"pause_status": "PAUSED", "active_run_id": None},
    {"job_observation": maintenance.JobObservation()}, {"job_observation": None},
])
def test_w01_missing_or_single_run_evidence_never_proves_idle(kind, platform):
    assert vf.freeze_verified(kind, platform) is False


def test_freeze_verified_disable_po():
    assert vf.freeze_verified(ex.OP_DISABLE_PO, {"po_enabled": False}) is True
    assert vf.freeze_verified(ex.OP_DISABLE_PO, {"po_enabled": True}) is False
    assert vf.freeze_verified(ex.OP_DISABLE_PO, {"po_enabled": None}) is False


@pytest.mark.parametrize("kind", [ex.OP_PAUSE_JOB, ex.OP_STOP_STREAM_JOB, ex.OP_PAUSE_WRITER_JOB])
@pytest.mark.parametrize("statuses,active,expected", [
    ((), (), True), ((("schedule", "PAUSED"), ("trigger", "PAUSED")), (), True),
    ((("schedule", "PAUSED"), ("continuous", "UNPAUSED")), (), False),
    ((("schedule", "UNPAUSED"),), (), False), (None, (), False),
    ((), None, False), ((), (1, 2), False), ((("trigger", "PAUSED"),), (9,), False),
])
def test_w01_all_launch_settings_and_all_runs_required(kind, statuses, active, expected):
    observed = maintenance.JobObservation(ex.JOB_PRESENT, statuses, active)
    assert vf.freeze_verified(kind, {"job_observation": observed}) is expected


@pytest.mark.parametrize("state", ["STOPPED", "STOPPING", "FAILED", "CANCELED", "RUNNING", None])
def test_freeze_verified_stop_pipeline_states(state):
    assert vf.freeze_verified(ex.OP_STOP_PIPELINE, {"pipeline_state": "IDLE"}) is True
    assert vf.freeze_verified(ex.OP_STOP_PIPELINE, {"pipeline_state": state}) is False


# --------------------------------------------------------------------------- #
# restart_verified — a run must start AFTER conversion
# --------------------------------------------------------------------------- #

REFERENCE = datetime(2026, 1, 1, 12, tzinfo=timezone.utc)
AFTER = REFERENCE + timedelta(microseconds=1)


@pytest.mark.parametrize("override", [
    dict(prior_run_id="r2"), dict(latest_run_id=None), dict(restart_id="r3"), dict(restart_id=None),
    dict(target_id="other"), dict(observed_target_id=None), dict(state="PENDING"), dict(state=None),
    dict(latest_start_ts=REFERENCE), dict(latest_start_ts=REFERENCE - timedelta(microseconds=1)),
    dict(latest_start_ts=AFTER.replace(tzinfo=None)), dict(convert_ts=None), dict(latest_start_ts=None),
    dict(latest_start_ts="2026-01-02"), dict(latest_start_ts=datetime.max.replace(tzinfo=timezone.utc)),
    dict(observed_at=None),
])
def test_w02_restart_needs_matching_live_target_run_and_strict_utc_time(override):
    proof = dict(prior_run_id="r1", latest_run_id="r2", convert_ts=REFERENCE, latest_start_ts=AFTER,
                 target_id="p", observed_target_id="p", restart_id="r2", state="RUNNING", observed_at=AFTER)
    assert vf.restart_verified(**proof) is True
    assert vf.restart_verified(**{**proof, **override}) is False


def test_no_fallback_on_new_run_id_or_latest_timestamp():
    assert vf.restart_verified("r1", "r2", REFERENCE, AFTER) is False
    assert vf.restart_verified("r1", "r2", None, None) is False
    assert vf.restart_verified("r1", "r1", None, None) is False
    assert vf.restart_verified(None, "r9", None, None) is False
    assert vf.restart_verified(None, None, None, None) is False


def test_resume_verified():
    assert vf.resume_verified(ex.OP_PAUSE_JOB, {"pause_status": "UNPAUSED"}) is True
    assert vf.resume_verified(ex.OP_PAUSE_JOB, {"pause_status": "PAUSED"}) is False
    assert vf.resume_verified(ex.OP_DISABLE_PO, {"po_enabled": True}) is True
    assert vf.resume_verified(ex.OP_DISABLE_PO, {"po_enabled": False}) is False


def test_writer_job_resume_verified_on_unpaused():
    assert vf.resume_verified(ex.OP_PAUSE_WRITER_JOB, {"pause_status": "UNPAUSED"}) is True
    assert vf.resume_verified(ex.OP_PAUSE_WRITER_JOB, {"pause_status": "PAUSED"}) is False


# --------------------------------------------------------------------------- #
# resolve_action
# --------------------------------------------------------------------------- #

def test_resolve_action_verified_is_done():
    status, resolution, ev = vf.resolve_action(ac.KIND_RESTART_STREAM, True, "run=99")
    assert status == ac.STATUS_DONE
    assert "verified" in resolution
    assert ev == "run=99"


def test_resolve_action_unverified_is_in_progress():
    status, resolution, _ = vf.resolve_action(ac.KIND_UNFREEZE_COMPACTION, False)
    assert status == ac.STATUS_IN_PROGRESS
    assert "awaiting" in resolution


def test_dry_run_resolution_leaves_action_open():
    status, resolution = vf.dry_run_resolution()
    assert status == ac.STATUS_OPEN
    assert "dry-run" in resolution
