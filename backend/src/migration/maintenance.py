"""Read-only workload evidence for the conversion gate and freeze bracket."""

from __future__ import annotations

import json
from collections.abc import Iterator
from contextlib import closing
from dataclasses import dataclass, field, fields

from . import executor as ex

_LAUNCH_KEYS = ("schedule", "trigger", "continuous")
_ACTIVE_STATES = {"QUEUED", "PENDING", "RUNNING", "TERMINATING"}
_RUN_PAGE_KEYS = {"runs", "has_more", "next_page_token", "prev_page_token"}
_MAX_RUN_PAGES = 1000  # Bound even a broken service returning fresh tokens forever.


@dataclass(frozen=True)
class JobObservation:
    """One Jobs snapshot. None means unknown; () proves absence on that read."""

    existence: str = ex.JOB_UNKNOWN
    pause_statuses: tuple[tuple[str, str], ...] | None = None
    active_run_ids: tuple[int, ...] | None = None
    # Keep immutable, detached launch blocks only (never persist task settings).
    trigger_settings_json: str | None = field(default=None, repr=False)

    @property
    def suspended(self) -> bool:
        return (
            self.existence == ex.JOB_PRESENT
            and self.pause_statuses is not None
            and all(key in _LAUNCH_KEYS and value == ex.PAUSE_PAUSED for key, value in self.pause_statuses)
            and self.active_run_ids == ()
        )


def _nonblank(value):
    return isinstance(value, str) and bool(value.strip())


def _complete_trigger(trigger):
    kinds = set(trigger) - {"pause_status"}
    if len(kinds) != 1:
        return False
    kind, = kinds
    spec = trigger[kind]
    if not isinstance(spec, dict):
        return False
    if kind == "file_arrival":
        return _nonblank(spec.get("url"))
    if kind == "table_update":
        tables = spec.get("table_names")
        return isinstance(tables, list) and bool(tables) and all(map(_nonblank, tables))
    if kind == "periodic":
        interval = spec.get("interval")
        return type(interval) is int and interval > 0 and _nonblank(spec.get("unit"))
    return kind == "model" and _nonblank(spec.get("condition"))


def launch_settings(blocks):
    """Build a Jobs.update patch only if the SDK preserves every launch field."""
    from databricks.sdk.service.jobs import JobSettings

    for key, block in blocks.items():
        if (key not in _LAUNCH_KEYS or not isinstance(block, dict)
                or block.get("pause_status") not in (ex.PAUSE_PAUSED, ex.PAUSE_UNPAUSED)):
            raise ValueError("Unsupported launch block or missing pause status")
    if "continuous" in blocks and len(blocks) != 1:
        raise ValueError("Ambiguous continuous job")
    if "schedule" in blocks and not all(_nonblank(blocks["schedule"].get(k))
                                        for k in ("quartz_cron_expression", "timezone_id")):
        raise ValueError("Incomplete schedule")
    if "trigger" in blocks and not _complete_trigger(blocks["trigger"]):
        raise ValueError("Unsupported or incomplete trigger")

    settings = JobSettings.from_dict(blocks)
    if settings.as_dict() != blocks:
        raise ValueError("SDK cannot round-trip the launch settings")
    return settings


def _launch_evidence(job):
    settings = job.get("settings")
    # Jobs 2.2 also supports a mutually exclusive triggers array. SDK 0.101
    # silently drops it. Reject even empty/malformed arrays before projection.
    if not isinstance(settings, dict) or not settings or "triggers" in settings:
        raise ValueError("Missing job settings or unsupported triggers")
    if (job.get("has_more", False) is not False
            or any(job.get(k, "") != "" for k in ("next_page_token", "prev_page_token", "page_token"))):
        raise ValueError("Incomplete job page")
    if job.get("trigger_state") is not None and "trigger" not in settings:
        raise ValueError("Missing trigger settings")

    blocks = {key: settings[key] for key in _LAUNCH_KEYS if key in settings}
    if not blocks and not _nonblank(settings.get("name")):
        tasks = settings.get("tasks")
        if not isinstance(tasks, list) or not tasks or not all(
                isinstance(task, dict) and _nonblank(task.get("task_key")) for task in tasks):
            raise ValueError("Insufficient evidence of an unscheduled job")
    # An unknown top-level setting could be another launch mechanism. Inspect
    # only its key; never decode or save the job's tasks or parameters.
    supported_keys = {f.name for f in fields(launch_settings(blocks))}
    if settings.keys() - supported_keys:
        raise ValueError("Unsupported job settings")
    statuses = tuple((key, block["pause_status"]) for key, block in blocks.items())
    return statuses, json.dumps(blocks, sort_keys=True, allow_nan=False)


def _active_run_pair(run):
    """The active_only filter supplies liveness; reject contrary evidence if returned."""
    if not isinstance(run, dict) or type(run.get("end_time", 0)) is not int or run.get("end_time", 0) != 0:
        raise ValueError("Invalid or completed run")
    states = set()
    for key, state_key, terminal_key in (("status", "state", "termination_details"),
                                         ("state", "life_cycle_state", "result_state")):
        if key in run:
            details = run[key]
            if not isinstance(details, dict) or details.get(terminal_key) is not None:
                raise ValueError("Malformed or terminal run state")
            states.add(details.get(state_key))
    if len(states) > 1 or not states.issubset(_ACTIVE_STATES):
        raise ValueError("Inconsistent active run states")
    return run["job_id"], run["run_id"]


def _active_run_pages(request, job_id, headers):
    """Keep pagination metadata and distinguish successful empty JSON from a missing body."""
    query = {"job_id": job_id, "active_only": True}
    seen = set()
    for _ in range(_MAX_RUN_PAGES):
        response = request("GET", "/api/2.2/jobs/runs/list", query=query, headers=headers, raw=True)
        # Normal SDK decoding returns {} for JSON null and zero bytes, too.
        # Jobs 2.2 explicitly omits `runs` when there are no matches. Only
        # the initial, complete JSON page can establish this empty result.
        with closing(response["contents"]) as stream:
            page = json.load(stream)
        if not seen and isinstance(page, dict) and (not page or (
                page.keys() == {"has_more"} and page["has_more"] is False)):
            return
        if not isinstance(page, dict) or page.keys() - _RUN_PAGE_KEYS or not isinstance(page.get("runs"), list):
            raise ValueError("Incomplete active runs response")
        more = "next_page_token" in page
        if page.get("has_more", more) is not more or (seen and not more and not page["runs"]):
            raise ValueError("Contradictory runs continuation")
        for key in ("next_page_token", "prev_page_token"):
            if key in page:
                token = page[key]
                if not _nonblank(token) or not token.isprintable() or " " in token:
                    raise ValueError("Invalid runs page token")
        if "prev_page_token" in page and not seen:
            raise ValueError("Missing first runs page")
        for run in page["runs"]:
            yield _active_run_pair(run)
        if not more:
            return
        token = page["next_page_token"]
        if token in seen:
            raise ValueError("Repeated runs continuation")
        seen.add(token)
        query = {**query, "page_token": token}
    raise ValueError("Active runs page limit exceeded")


def _active_run_ids(workspace, job_id: int, headers) -> tuple[int, ...] | None:
    try:
        from databricks.sdk.core import ApiClient
        from databricks.sdk.service.jobs import JobsAPI

        jobs, api = workspace.jobs, workspace.api_client
        if isinstance(jobs, JobsAPI) or isinstance(api, ApiClient):
            pairs = _active_run_pages(api.do, job_id, headers)
        else:
            # Injected non-SDK services supply a complete iterator. Never use
            # this as a fallback for a failed or incomplete SDK page.
            runs = jobs.list_runs(job_id=job_id, active_only=True)
            if not isinstance(runs, (Iterator, list, tuple)):
                return None
            pairs = ((run.job_id, run.run_id) for run in runs)
        ids = {}
        for owner, rid in pairs:
            if type(owner) is not int or owner != job_id:
                return None
            if type(rid) is not int or not 0 < rid < 2**63 or rid in ids:
                return None
            ids[rid] = None
        return tuple(ids)
    except Exception:  # A failed page invalidates the whole snapshot, even on NotFound.
        return None


def observe_job(workspace, job_id: str | int) -> JobObservation:
    """Read one job's launch settings and all live runs without changing either."""
    try:
        expected = int(job_id)
        if not 0 < expected < 2**63 or str(expected) != str(job_id):
            return JobObservation()
        request = workspace.api_client.do
        headers = {"Accept": "application/json"}
        workspace_id = getattr(getattr(workspace, "config", None), "workspace_id", None)
        if workspace_id:
            headers["X-Databricks-Org-Id"] = workspace_id
    except Exception:
        return JobObservation()

    try:
        # Same client, workspace routing and privileges as JobsAPI.get. Never
        # fall back to its lossy generated model if raw evidence is unavailable.
        job = request("GET", "/api/2.2/jobs/get", query={"job_id": expected}, headers=headers)
    except Exception as exc:
        # Only the lookup of this job can exempt it from ledger coverage.
        return JobObservation(ex.JOB_DELETED if ex._is_definitive_not_found(exc) else ex.JOB_UNKNOWN)
    if not isinstance(job, dict) or type(job.get("job_id")) is not int or job["job_id"] != expected:
        return JobObservation()

    try:
        statuses, config = _launch_evidence(job)
    except Exception:
        # Neither clearance nor a rewrite may rely on a partial set of flags.
        statuses = config = None
    return JobObservation(ex.JOB_PRESENT, statuses, _active_run_ids(workspace, expected, headers), config)


def _obligations(sources, target_name=None):
    """Jobs belong to an exact table; a PO signal on any sibling covers the schema."""
    jobs, po_tables = set(), set()
    for row in sources:
        unit = ex.required_freeze_unit(row)
        if unit is None:
            continue
        name = row["full_name"]
        if unit["op_kind"] == ex.OP_PAUSE_JOB:
            if target_name is None or name == target_name:
                jobs.add(unit["target_id"])
        elif unit["op_kind"] == ex.OP_DISABLE_PO:
            if target_name is None or name.rpartition(".")[0] == target_name.rpartition(".")[0]:
                po_tables.add(name)
        else:
            raise ValueError("Unexpected maintenance operation")
    return jobs, po_tables


def suspension_verified(spark, source_rows, ledger_rows, *, workspace=None,
                        target_name=None, wave_sources=None, local_job_ids=()) -> bool:
    """Require both real freeze coverage and current suspension of discovered actors.

    Pass only validated, receipt-checked ``coverage.read_compaction_inputs`` rows
    for the current scope, including sibling PO sources. A successful empty read
    is valid; manual work belongs to the action gate. ``spark`` is intentionally
    unused: a DESCRIBE string cannot substitute for the resolved UC flag. On a
    per-table recheck, require the same obligations seen at wave admission.
    """
    try:
        sources = list(source_rows)
        jobs, po_tables = _obligations(sources)
        # A Jobs GET in the wrong workspace can find an unrelated paused job
        # or return a genuine 404. Neither result proves a local obligation.
        if not jobs.issubset(local_job_ids):
            return False
        if target_name is not None or wave_sources is not None:
            if not target_name or wave_sources is None:
                return False
            if (jobs, po_tables) != _obligations(wave_sources, target_name):
                return False
            if po_tables:
                # A sibling's effective flag says nothing about a table override.
                po_tables.add(target_name)

        if workspace is None and (jobs or po_tables):
            workspace = ex.workspace_client()
        deleted = set()
        for job_id in sorted(jobs):
            observed = observe_job(workspace, job_id)
            if observed.existence == ex.JOB_DELETED:
                deleted.add(job_id)
            elif not observed.suspended:
                return False

        if ex.compaction_coverage_gap(sources, ledger_rows, absent_target_ids=deleted):
            return False
        return all(ex.read_effective_po_for_table(workspace, name) is False for name in sorted(po_tables))
    except Exception:  # Unavailable client or incomplete evidence cannot clear the gate.
        return False
