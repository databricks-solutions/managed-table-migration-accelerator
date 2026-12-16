"""Verify freeze/unfreeze ops against PLATFORM TRUTH, then resolve action lifecycle.

Execution without verification is the "done lie": an executor that flips an action to
DONE just because it issued an API call, not because the platform actually reflects the
change. It consumes observations gathered at the platform edge and decides:

- was the freeze really applied? (job paused / PO disabled / stream stopped)
- was the stream really restarted AFTER conversion? (a new run started past ``convert_ts``)
- what lifecycle status + resolution should the paired action get?

Pure, fully unit-testable (no Spark/SDK). It only ever writes to the OPERATOR/executor-owned
action columns via ``actions.set_action_progress`` at the notebook edge — never IDENTITY or
GENERATOR-owned columns.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Optional

from . import actions as _ac
from . import executor as _ex
from . import validate as _val
from .maintenance import JobObservation


# --------------------------------------------------------------------------- #
# Freeze verification (pre-convert)
# --------------------------------------------------------------------------- #

def freeze_verified(op_kind: str, platform: dict) -> bool:
    """Require positive suspension evidence. Legacy single-run probes are ambiguous."""
    if not isinstance(platform, dict):
        return False
    op = (op_kind or "").strip().upper()
    if op in (_ex.OP_PAUSE_JOB, _ex.OP_STOP_STREAM_JOB, _ex.OP_PAUSE_WRITER_JOB):
        job = platform.get("job_observation")
        return isinstance(job, JobObservation) and job.suspended
    if op == _ex.OP_DISABLE_PO:
        return platform.get("po_enabled") is False
    if op == _ex.OP_STOP_PIPELINE:
        return platform.get("pipeline_state") == "IDLE"
    return False


# --------------------------------------------------------------------------- #
# Restore verification (post-convert)
# --------------------------------------------------------------------------- #

def restart_verified(
    prior_run_id,
    latest_run_id,
    convert_ts,
    latest_start_ts,
    *,
    target_id=None,
    observed_target_id=None,
    restart_id=None,
    state=None,
    observed_at=None,
) -> bool:
    """Match a live run/update to a specific target, dispatch and strict UTC boundary."""
    for key in (target_id, restart_id):
        if not isinstance(key, str) or not key or key.strip() != key:
            return False
    for ts in (convert_ts, latest_start_ts, observed_at):
        if not isinstance(ts, datetime) or ts.utcoffset() != timedelta(0):
            return False
    return (
        state == "RUNNING"
        and target_id == observed_target_id
        and restart_id == latest_run_id
        and (prior_run_id is None or str(prior_run_id) != restart_id)
        and convert_ts < latest_start_ts <= observed_at
    )


def resume_verified(op_kind: str, platform: dict) -> bool:
    """Did the restore op land? (job unpaused / PO re-enabled)."""
    op = (op_kind or "").strip().upper()
    if op == _ex.OP_PAUSE_JOB or op == _ex.OP_PAUSE_WRITER_JOB:
        return str(platform.get("pause_status") or "").upper() == _ex.PAUSE_UNPAUSED
    if op == _ex.OP_DISABLE_PO:
        return platform.get("po_enabled") is True
    return False


# --------------------------------------------------------------------------- #
# Advisory rollups reusing the validate vocabulary
# --------------------------------------------------------------------------- #

def streaming_restart_rollup(restart_flags) -> tuple[str, str]:
    """Reuse validate.streaming_restart_status for a wave-level restart summary."""
    return _val.streaming_restart_status(restart_flags)


def po_rollup(po_enabled: Optional[bool]) -> tuple[str, str]:
    return _val.po_status(po_enabled)


# --------------------------------------------------------------------------- #
# Action lifecycle resolution
# --------------------------------------------------------------------------- #

def resolve_action(action_kind: str, verified: bool, evidence: Optional[str] = None) -> tuple[str, str, Optional[str]]:
    """Map a verification outcome to (status, resolution, evidence) for the paired action.

    Verified -> DONE (the platform reflects the change). Applied-but-unverified stays
    IN_PROGRESS so the wave gate keeps the action open until platform truth confirms it.
    """
    if verified:
        return _ac.STATUS_DONE, "verified against platform state", evidence
    return _ac.STATUS_IN_PROGRESS, "op applied; awaiting platform confirmation", evidence


def dry_run_resolution() -> tuple[str, str]:
    """Status/resolution note for a dry-run (nothing executed, action untouched)."""
    return _ac.STATUS_OPEN, "dry-run: planned only (no API call made)"
