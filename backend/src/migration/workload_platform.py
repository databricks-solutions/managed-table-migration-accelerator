"""One physical resource per call. No client construction, polling, or replay.

The caller owns the workspace-scoped claim, persists the first snapshot before
dispatch, and records the returned restart ID before polling. A raised mutation
can have taken effect. Only the verify functions are safe to repeat.
"""

from __future__ import annotations

import io
import json
import re
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from types import SimpleNamespace
from uuid import uuid4

from . import executor as ex, maintenance, verifier
from .provision import quote_ident


_JOB_OPS = {ex.OP_PAUSE_JOB, ex.OP_PAUSE_WRITER_JOB, ex.OP_STOP_STREAM_JOB}
_TERMINAL_UPDATES = {"COMPLETED", "CANCELED", "FAILED"}


def _value(value):
    return getattr(value, "value", value)


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _job_id(value):
    _require(type(value) in (int, str) and re.fullmatch(r"[1-9][0-9]{0,18}", str(value))
             and int(value) < 2**63, "Invalid job or run ID")
    return str(value)


def _pipeline_id(value):
    _require(isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_-]+", value),
             "Invalid pipeline or update ID")
    return value


def _target(op):
    kind, target = op.get("op_kind"), op.get("target_id")
    if kind == ex.OP_DISABLE_PO:
        cat, schema = op.get("catalog"), op.get("schema")
        _require(op.get("scope") == "SCHEMA" and op.get("target_kind") == "NONE" and target is None
                 and all(isinstance(s, str) and s and s == s.strip() and "." not in s for s in (cat, schema)),
                 "Invalid schema PO scope")
        return {"target_kind": "NONE", "target_id": None, "catalog": cat, "schema": schema}
    if op.get("scope") == "TABLE":
        if kind in _JOB_OPS and op.get("target_kind") == "JOB":
            return {"target_kind": "JOB", "target_id": _job_id(target)}
        if kind == ex.OP_STOP_PIPELINE and op.get("target_kind") == "PIPELINE":
            return {"target_kind": "PIPELINE", "target_id": _pipeline_id(target)}
    raise ValueError("Unsupported operation or inconsistent target")


def _group(ops):
    _require(isinstance(ops, (list, tuple)) and ops and all(isinstance(op, dict) for op in ops),
             "Expected a nonempty group of freeze operations")
    target = _target(ops[0])
    _require(all(_target(op) == target for op in ops), "Mixed physical resources")
    return {**target, "op_kinds": sorted({op["op_kind"] for op in ops})}


def _job(workspace, target):
    job = maintenance.observe_job(workspace, target)
    _require(job.existence == ex.JOB_PRESENT and job.pause_statuses is not None
             and job.trigger_settings_json is not None and job.active_run_ids is not None,
             "Missing job settings or complete active runs")
    statuses = dict(job.pause_statuses)
    active = [str(i) for i in sorted(job.active_run_ids)]
    return dict(trigger_settings_json=job.trigger_settings_json,
                trigger_type="+".join(statuses).upper() or "UNSCHEDULED",
                prior_pause_status=(ex.PAUSE_UNPAUSED if ex.PAUSE_UNPAUSED in statuses.values()
                                    else ex.PAUSE_PAUSED if statuses else None),
                active_run_ids=active, prior_run_id=active[0] if len(active) == 1 else None), job


def _pipeline(workspace, target):
    p = workspace.pipelines.get(pipeline_id=target)
    state = _value(p.state)
    _require(p.pipeline_id == target and state in ("IDLE", "RUNNING"), "Unknown or transitioning pipeline")
    _require(p.spec is not None and p.spec.trigger is None, "Missing spec or unsupported pipeline trigger")
    _require(type(p.last_modified) is int and p.last_modified > 0, "Missing pipeline configuration revision")
    _require(p.latest_updates is None or isinstance(p.latest_updates, list), "Invalid pipeline updates")
    seen = set()
    active = []
    for update in p.latest_updates or ():
        uid = _pipeline_id(update.update_id)
        _require(uid not in seen, "Conflicting pipeline updates")
        seen.add(uid)
        if _value(update.state) not in _TERMINAL_UPDATES:
            _require(_value(update.state) == "RUNNING", "Pipeline update is still transitioning")
            active.append(uid)
    _require(len(active) == int(state == "RUNNING"), "Ambiguous live pipeline update")
    return dict(trigger_type=state, pipeline_last_modified=p.last_modified,
                active_run_ids=active, prior_run_id=active[0] if active else None)


def _schema(workspace, group):
    name = f"{group['catalog']}.{group['schema']}"
    schema = workspace.schemas.get(full_name=name)
    _require(schema.full_name == name and isinstance(schema.schema_id, str) and schema.schema_id,
             "Schema identity unavailable")
    setting = _value(schema.enable_predictive_optimization)
    effective = ex.po_effective_from_api_flag(schema.effective_predictive_optimization_flag)
    _require(effective is not None and setting in ("INHERIT", "ENABLE" if effective else "DISABLE"),
             "Missing or inconsistent schema PO settings")
    return dict(schema_id=schema.schema_id, prior_po_setting=setting, prior_po_enabled=effective)


def _read(workspace, group):
    job = None
    if group["target_kind"] == "JOB":
        state, job = _job(workspace, group["target_id"])
    elif group["target_kind"] == "PIPELINE":
        state = _pipeline(workspace, group["target_id"])
    else:
        state = _schema(workspace, group)
    return {**group, "prior_pause_status": None, "prior_po_enabled": None,
            "prior_run_id": None, "trigger_type": None, **state}, job


def _digest(data):
    return sha256(json.dumps(data, allow_nan=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


class _Original(dict):
    """Read-only dict of scalars and tuples, directly serializable by json.dumps."""

    def _readonly(self, *args, **kwargs):
        raise TypeError("The original workload snapshot is immutable")

    __setitem__ = __delitem__ = __ior__ = clear = pop = popitem = setdefault = update = _readonly

    def __deepcopy__(self, memo):
        return self


def snapshot(spark, workspace, ops) -> dict:
    """Return a detached JSON before-image. The digest detects edits after persistence."""
    state, _ = _read(workspace, _group(ops))
    # A unique dispatch scope per real freeze. The two restore policies must not
    # reuse one another's Jobs idempotency token across a subsequent rollback.
    state["snapshot_id"] = uuid4().hex
    state["digest"] = _digest(state)
    return _Original({k: tuple(v) if isinstance(v, list) else v for k, v in state.items()})


def _checked(ops, original):
    group = _group(ops)
    data = {k: list(v) if isinstance(v, tuple) else v for k, v in original.items()}
    digest = data.pop("digest", None)
    _require(digest == _digest(data) and data.get("snapshot_id")
             and all(data.get(k) == v for k, v in group.items()), "Incomplete, changed or unrelated snapshot")
    data.pop("snapshot_id")
    return group, data


def _paused(blocks):
    return {kind: dict(block, pause_status=ex.PAUSE_PAUSED) for kind, block in blocks.items()}


class _OnceBody(io.BytesIO):
    """Non-rewindable JSON stream with a known Content-Length."""

    def __len__(self):
        return self.getbuffer().nbytes

    def seekable(self):
        return False

    def seek(self, *args):
        raise io.UnsupportedOperation("Workload mutations cannot be replayed")


class _OncePost:
    """Keep generated SDK request/response handling, but prevent its JSON POST retry loop.

    The Python SDK does not retry non-seekable request streams. Its ordinary JSON
    path retries even on a timeout after dispatch; setting retry_timeout_seconds=0
    selects the default timeout instead. Don't modify the caller's shared client.
    """

    def __init__(self, workspace):
        self._cfg = workspace.config
        self._api = workspace.api_client

    def do(self, method, path, *, headers, body=None):
        _require(method == "POST", "Unexpected workload mutation method")
        data = _OnceBody(json.dumps(body or {}, allow_nan=False).encode())
        return self._api.do(method, path, headers={**headers, "Content-Type": "application/json"}, data=data)


def _writes(workspace):
    if getattr(workspace, "api_client", None) is None:
        return workspace  # Injected single-attempt services, no SDK transport.
    from databricks.sdk.service.jobs import JobsAPI
    from databricks.sdk.service.pipelines import PipelinesAPI

    api = _OncePost(workspace)
    return SimpleNamespace(jobs=JobsAPI(api), pipelines=PipelinesAPI(api))


def _update(workspace, target, before, after):
    changed = {k: v for k, v in after.items() if v != before[k]}
    if changed:
        workspace.jobs.update(job_id=int(target), new_settings=maintenance.launch_settings(changed))


def _alter_po(spark, original, setting):
    _require(setting in ("DISABLE", "ENABLE", "INHERIT"), "Unsupported PO setting")
    name = ".".join(quote_ident(original[k]) for k in ("catalog", "schema"))
    spark.sql(f"ALTER SCHEMA {name} {setting} PREDICTIVE OPTIMIZATION")


def apply_freeze(spark, workspace, ops, original) -> None:
    """Dispatch once against the same live before-image. Cancellation is asynchronous."""
    group, before = _checked(ops, original)
    current, _ = _read(workspace, group)
    _require(current == before, "Workload changed since snapshot")
    target = group["target_id"]
    if group["target_kind"] == "JOB":
        blocks = json.loads(before["trigger_settings_json"])
        writes = _writes(workspace)
        _update(writes, target, blocks, _paused(blocks))
        if set(group["op_kinds"]) & {ex.OP_STOP_STREAM_JOB, ex.OP_PAUSE_WRITER_JOB}:
            for rid in before["active_run_ids"]:
                ex.cancel_run(writes, rid)
    elif group["target_kind"] == "PIPELINE":
        if before["trigger_type"] == "RUNNING":
            ex.stop_pipeline(_writes(workspace), target)
    elif before["prior_po_enabled"]:
        _alter_po(spark, before, "DISABLE")


def _frozen(workspace, group, before):
    current, job = _read(workspace, group)
    kind = group["op_kinds"][0]
    if job is not None:
        return (verifier.freeze_verified(kind, {"job_observation": job})
                and json.loads(current["trigger_settings_json"]) == _paused(json.loads(before["trigger_settings_json"])))
    if kind == ex.OP_STOP_PIPELINE:
        return (verifier.freeze_verified(kind, {"pipeline_state": current["trigger_type"]})
                and current["pipeline_last_modified"] == before["pipeline_last_modified"])
    setting = "DISABLE" if before["prior_po_enabled"] else before["prior_po_setting"]
    return (verifier.freeze_verified(kind, {"po_enabled": current["prior_po_enabled"]})
            and current["schema_id"] == before["schema_id"] and current["prior_po_setting"] == setting)


def verify_frozen(spark, workspace, ops, original) -> bool:
    """One positive read only. An incomplete read or any remaining work stays pending."""
    try:
        return _frozen(workspace, *_checked(ops, original))
    except Exception:
        return False


def _restore_plan(ops, original, policy, effective_po_enabled):
    _require(policy in (ex.POLICY_PREFER_PO, ex.POLICY_ROLLBACK_EXACT), "Unknown restore policy")
    _require(effective_po_enabled is None or type(effective_po_enabled) is bool, "Invalid effective PO evidence")
    group, before = _checked(ops, original)
    decisions = [ex.restore_op_from_ledger(
        dict(op, prior_pause_status=before["prior_pause_status"], prior_po_enabled=before["prior_po_enabled"]),
        policy=policy, effective_po_enabled=effective_po_enabled) for op in ops]
    # A shared writer or stream is not redundant maintenance. Resume only its
    # originally unpaused blocks; the retirement decision alone cannot retire it.
    resume = any(d["resume_schedule"] or (d["should_act"] and d["restore_kind"] in
                 (ex.RESTORE_RESUME_JOB, ex.RESTORE_RESUME_WRITER_JOB, ex.RESTORE_ENABLE_PO)) for d in decisions)
    restart = any(d["should_act"] and d["restore_kind"] in
                  (ex.RESTORE_START_STREAM_JOB, ex.RESTORE_START_PIPELINE) for d in decisions)
    return group, before, resume, restart


def _run(workspace, target, rid):
    run = workspace.jobs.get_run(run_id=int(_job_id(rid)))
    _require(type(run.job_id) is int and type(run.run_id) is int
             and str(run.job_id) == target and str(run.run_id) == rid, "Wrong job or run")
    return run


def _auto_run(workspace, target, before):
    """Unpausing continuous is the launch. No fallback to run_now on a slow response."""
    current, _ = _job(workspace, target)
    _require(current["trigger_settings_json"] == before["trigger_settings_json"]
             and len(current["active_run_ids"]) == 1, "Continuous restart not yet attributable")
    rid, = current["active_run_ids"]
    _require(_value(_run(workspace, target, rid).trigger) == "CONTINUOUS", "Ambiguous continuous restart")
    return rid


def apply_restore(spark, workspace, ops, original, *, policy, effective_po_enabled,
                  on_restart=None) -> str | None:
    """Checkpoint the attributed ID before any follow-up call. It is not restart proof."""
    group, before, resume, restart = _restore_plan(ops, original, policy, effective_po_enabled)
    _require(_frozen(workspace, group, before), "Not frozen or already restarted; inspect before proceeding")

    def checkpoint(rid):
        _require(rid not in before["active_run_ids"], "Restart returned a prior ID")
        if on_restart is not None:
            on_restart(rid)
        return rid

    target = group["target_id"]
    if group["target_kind"] == "NONE":
        if resume:
            _alter_po(spark, before, before["prior_po_setting"])
        return None
    writes = _writes(workspace)
    if group["target_kind"] == "PIPELINE":
        return checkpoint(_pipeline_id(ex.start_pipeline(writes, target, full_refresh=False)))

    blocks = json.loads(before["trigger_settings_json"])
    continuous = resume and "continuous" in blocks
    rid = None
    if restart and not continuous:
        # Dispatch under the pause so restoring a cron/event trigger cannot
        # race our initial decision to start. Never wait on the SDK waiter.
        token = _digest([original["snapshot_id"], policy])
        result = writes.jobs.run_now(job_id=int(target), idempotency_token=token)
        rid = checkpoint(_job_id(getattr(result, "response", result).run_id))
        if resume:
            current, _ = _job(workspace, target)
            _require(current["active_run_ids"] in ([], [rid])
                     and json.loads(current["trigger_settings_json"]) == _paused(blocks),
                     "Job changed during restart; inspect before resuming triggers")
    if resume:
        _update(writes, target, _paused(blocks), blocks)
    if restart and continuous:
        return checkpoint(_auto_run(workspace, target, before))
    return rid


def _started(ms):
    _require(type(ms) is int and ms > 0, "Missing UTC epoch milliseconds")
    return datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=ms)


def _running_job(workspace, target, rid, continuous):
    run = _run(workspace, target, rid)
    status, legacy = getattr(run, "status", None), getattr(run, "state", None)
    states = {_value(getattr(status, "state", None)), _value(getattr(legacy, "life_cycle_state", None))} - {None}
    _require(states == {"RUNNING"} and not getattr(run, "end_time", None)
             and getattr(status, "termination_details", None) is None
             and getattr(legacy, "result_state", None) is None, "Run not active")
    if continuous:
        _require(_value(run.trigger) == "CONTINUOUS", "Unrelated continuous run")
    return str(run.job_id), str(run.run_id), "RUNNING", _started(run.start_time)


def _running_update(workspace, target, rid):
    update = workspace.pipelines.get_update(pipeline_id=target, update_id=_pipeline_id(rid)).update
    _require(not any(getattr(update, k, None) for k in (
        "full_refresh", "full_refresh_selection", "refresh_selection", "reset_checkpoint_selection",
        "full_refresh_selection_by_path", "refresh_selection_by_path", "rewind_spec",
        "validate_only", "test_only")), "Not an incremental whole-pipeline update")
    # The SDK exposes creation_time, not execution start. Creation strictly
    # after the boundary plus a live RUNNING state proves the lower bound.
    return update.pipeline_id, update.update_id, _value(update.state), _started(update.creation_time)


def verify_restored(spark, workspace, ops, original, *, policy, effective_po_enabled,
                    restart_id: str | None, not_before: datetime | None) -> bool:
    """Verify exact policy-selected settings plus any required, specific live restart."""
    try:
        group, before, resume, restart = _restore_plan(ops, original, policy, effective_po_enabled)
        current, job = _read(workspace, group)
        if job is not None:
            blocks = json.loads(before["trigger_settings_json"])
            expected = blocks if resume else _paused(blocks)
            if json.loads(current["trigger_settings_json"]) != expected:
                return False
        elif group["target_kind"] == "NONE":
            return restart_id is None and current == before
        elif current["pipeline_last_modified"] != before["pipeline_last_modified"]:
            return False
        if not restart:
            return restart_id is None
        if (not restart_id or restart_id in before["active_run_ids"]
                or current["active_run_ids"] != [restart_id]):
            return False
        target = group["target_id"]
        if job is not None:
            proof = _running_job(workspace, target, restart_id, resume and "continuous" in blocks)
        else:
            proof = _running_update(workspace, target, restart_id)
        owner, run, state, started = proof
        return verifier.restart_verified(
            before["prior_run_id"], run, not_before, started, target_id=target,
            observed_target_id=owner, restart_id=restart_id, state=state, observed_at=datetime.now(timezone.utc))
    except Exception:
        return False
