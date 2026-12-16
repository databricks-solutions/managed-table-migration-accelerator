"""SET MANAGED / verification wrappers + documented-failure classification.

Pure logic (error classification, Type==MANAGED assertion, post-conversion
checklist) is unit-tested. The actual ``ALTER TABLE ... SET MANAGED`` execution and
``DESCRIBE`` calls are thin Spark edges at the bottom.

Safety facts honored here:
- SET MANAGED resumes from where it left off if interrupted: retry by re-running the
  SAME command on the SAME DBR version. NEVER switch DBR versions between retries
  (causes VERSIONED_CLONE_INTERNAL_ERROR / metadata serialization mismatch).
- Never retry a mutation automatically; rollback is a separate operator launch.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from typing import Iterable, Optional

from . import eligibility as _elig
from . import locations as _loc
from . import path_access as _pa
from .recency_evidence import VacuumHistory
from .recovery import ROLLBACK_WINDOW_DAYS, point_age_status

# Re-export so the notebook has one import for command building.
build_unset_command = _elig.build_unset_command

# Days after rollback before Databricks auto-deletes the abandoned managed location.
ROLLBACK_ABANDONED_CLEANUP_DAYS = 7

# Disposition of a failed convert.
DISPOSITION_RETRY = "RETRY"                      # transient; safe to re-run same cmd/DBR
DISPOSITION_RETRY_AFTER_CHECK = "RETRY_AFTER_CHECK"  # investigate first, then retry
DISPOSITION_TERMINAL = "TERMINAL"                # corrupted source; do not blind-retry
DISPOSITION_UNKNOWN = "UNKNOWN"                  # unrecognized; manual review

# Pre-flight (reassert_gating) dispositions.
DISPOSITION_READY = "READY"                      # gates pass; safe to SET MANAGED
DISPOSITION_ALREADY_MANAGED = "ALREADY_MANAGED"  # already Type==MANAGED; reconcile, do NOT convert
DISPOSITION_BLOCKED = "BLOCKED"                  # a hard gate failed; do NOT convert
BLOCKER_UNEXPECTED_TABLE_TYPE = "unexpected_table_type"
CONVERT_EVIDENCE_BLOCKERS = frozenset({
    BLOCKER_UNEXPECTED_TABLE_TYPE, "table_type_unavailable", "uniform_evidence_unavailable",
    "access_evidence_unavailable", "conversion_evidence_unavailable",
    "recent_compaction_activity", "recent_write_activity", "recent_vacuum_activity",
    "compaction_history_unavailable", "write_history_unavailable", "vacuum_history_unavailable",
    "vacuum_window_unconfirmed", "maintenance_suspension_unverified",
    "convert_authority_denied", "convert_authority_unknown", "already_managed_at_dispatch",
    "uniform_changed_at_dispatch",
})


def classify_convert_error(message: Optional[str]) -> dict:
    """Map a SET MANAGED exception to {error_class, guidance, disposition}.

    These dispositions are diagnostic. An attempted mutation with uncertain
    outcome retains its owner until inspection, regardless of error class.
    """
    msg = message or ""
    u = msg.upper()

    if "DELTA_ALTER_TABLE_SET_MANAGED_INTERNAL_ERROR" in u:
        return {
            "error_class": "DELTA_ALTER_TABLE_SET_MANAGED_INTERNAL_ERROR",
            "guidance": (
                "Cluster likely shut down mid-convert. SET MANAGED resumes from where it "
                "left off — retry the SAME command on the SAME DBR version (do not change DBR)."
            ),
            "disposition": DISPOSITION_RETRY,
        }
    if "FILE_VALIDATION_FAILED" in u or "DELTA_ALTER_TABLE_SET_MANAGED_FAILED" in u:
        return {
            "error_class": "DELTA_ALTER_TABLE_SET_MANAGED_FAILED.FILE_VALIDATION_FAILED",
            "guidance": (
                "File validation failed. Check driver logs for missing files, verify they "
                "exist at the source storage location, then retry the same command."
            ),
            "disposition": DISPOSITION_RETRY_AFTER_CHECK,
        }
    if "DELTA_TRUNCATED_TRANSACTION_LOG" in u or "DELTA_TXN_LOG_FAILED_INTEGRITY" in u:
        return {
            "error_class": "DELTA_TRUNCATED_TRANSACTION_LOG/DELTA_TXN_LOG_FAILED_INTEGRITY",
            "guidance": (
                "Source transaction log is corrupted/truncated. Do NOT blind-retry — "
                "investigate and repair the source table first."
            ),
            "disposition": DISPOSITION_TERMINAL,
        }
    if "DELTA_STATE_RECOVER_ERRORS" in u:
        return {
            "error_class": "DELTA_STATE_RECOVER_ERRORS",
            "guidance": (
                "Delta could not reconstruct table state from the transaction log "
                "(corrupted/inaccessible source). Do NOT blind-retry — confirm DESCRIBE DETAIL "
                "succeeds and repair the source table first."
            ),
            "disposition": DISPOSITION_TERMINAL,
        }
    return {
        "error_class": "UNKNOWN",
        "guidance": "Unrecognized error during SET MANAGED. Inspect live state, audit and driver logs.",
        "disposition": DISPOSITION_UNKNOWN,
    }


def _normalized_type(value) -> Optional[str]:
    return value.strip().upper() if isinstance(value, str) and value.strip() else None


def _invalid_json_constant(token):
    # Python's default decoder accepts non-JSON NaN and infinities.
    raise ValueError(token)


def _json_table_type(rows) -> Optional[str]:
    """Read the single top-level ``type``. Never search nested column metadata."""
    if not isinstance(rows, (list, tuple)) or len(rows) != 1:
        return None
    row = rows[0]
    if not isinstance(row, (tuple, list)) or len(row) != 1 or not isinstance(row[0], str):
        return None
    try:
        # Preserve duplicate keys (a dict would silently trust the last type).
        # JSON objects become tuples of pairs; arrays remain lists.
        pairs = json.loads(row[0], object_pairs_hook=tuple, parse_constant=_invalid_json_constant)
    except (ValueError, RecursionError):
        return None
    if not isinstance(pairs, tuple):
        return None
    fields = [(k, v) for k, v in pairs if k.strip().lower() in ("type", "table_type", "table type")]
    if len(fields) != 1 or fields[0][0] != "type":
        return None
    return _normalized_type(fields[0][1])


def extract_describe_extended_type(rows) -> Optional[str]:
    """Legacy text report: accept exactly one Type in the detailed table section."""
    seen_header = in_details = False
    table_type = None
    for row in rows or []:
        row = row.asDict() if hasattr(row, "asDict") else row
        if isinstance(row, dict) and "data_type" in row:
            key, value = row.get("col_name"), row["data_type"]
        elif isinstance(row, (list, tuple)) and len(row) >= 2:
            key, value = row[:2]
        else:
            return None
        if not isinstance(key, str):
            return None
        key = key.strip().lower()
        if key == "# detailed table information":
            if seen_header or value not in ("", None):
                return None
            seen_header = in_details = True
        elif key.startswith("#"):
            in_details = False
        elif in_details and key in ("type", "table type"):
            if table_type is not None:
                return None
            table_type = _normalized_type(value)
            if table_type is None:
                return None
    return table_type


def is_type_managed(rows) -> bool:
    return extract_describe_extended_type(rows) == "MANAGED"


def post_conversion_checklist(
    *,
    full_name: str,
    needs_compatibility_mode: bool = False,
    compat_mode_sql: Optional[str] = None,
    is_delta_shared: bool = False,
    streaming_rows: Optional[Iterable[dict]] = None,
    po_enabled: Optional[bool] = None,
) -> list[str]:
    """Build the actionable post-conversion checklist (emit; trigger separately)."""
    items: list[str] = []

    streaming_rows = list(streaming_rows or [])
    if streaming_rows:
        items.append(
            f"Restart {len(streaming_rows)} streaming job(s)/pipeline(s) touching {full_name} "
            "(stop current, start new with same configuration)."
        )
        for s in streaming_rows:
            items.append(
                f"  - {s.get('type')} {s.get('role')} id={s.get('job_or_pipeline_id')} "
                f"owner={s.get('owner')}"
            )

    if needs_compatibility_mode and compat_mode_sql:
        items.append(
            "External read-only consumers: move them to the UC open APIs first (Unity REST / "
            "Iceberg REST, no second copy). Only if a reader cannot, enable Compatibility Mode "
            "(fill the empty external-location path first; do NOT auto-run):\n" + compat_mode_sql
        )

    if is_delta_shared:
        for cmd in _elig.build_reshare_commands(full_name):
            items.append("Delta Sharing re-share: " + cmd)

    po_note = (
        "Predictive Optimization auto-deletes old external-location data ~14 days after "
        "conversion. "
    )
    if po_enabled is False:
        po_note += "PO is DISABLED -> schedule VACUUM after day 14 (cleanup job)."
    else:
        po_note += "If PO is disabled, schedule VACUUM after day 14. Rollback window is 14 days."
    items.append(po_note)

    return items


# --------------------------------------------------------------------------- #
# Rollback (Prompt 7)
# --------------------------------------------------------------------------- #

_USE_CLOCK = object()


def rollback_window_status(
    conversion_end,
    now=_USE_CLOCK,
    window_days: int = ROLLBACK_WINDOW_DAYS,
) -> dict:
    """Check one proven conversion instant; use recovery.age_permissions for bounds.

    Returns {allowed: bool, days_elapsed: Optional[float], reason: str}.
    """
    if now is _USE_CLOCK:
        now = datetime.now(timezone.utc)
    return point_age_status(conversion_end, now, rollback=True, days=window_days)


def is_type_external(rows) -> bool:
    return extract_describe_extended_type(rows) == "EXTERNAL"


def post_rollback_checklist(
    *,
    full_name: str,
    is_delta_shared: bool = False,
    streaming_rows: Optional[Iterable[dict]] = None,
    restored_stream_targets: Optional[Iterable] = None,
) -> list[str]:
    """Actions required after UNSET MANAGED (mirror of the post-conversion steps).

    ``restored_stream_targets`` contains physical keys verified by this rollback.
    A bare id cannot suppress a required restart.
    """
    from .actions import stream_resource_key

    items: list[str] = []

    restored = set(restored_stream_targets or [])
    handled, advisory = [], []
    for stream in streaming_rows or []:
        key = stream_resource_key(stream) if stream.get("full_name") == full_name else None
        (handled if key and key in restored else advisory).append(stream)

    if handled:
        items.append(
            f"Restarted {len(handled)} streaming job(s)/pipeline(s) touching {full_name} from "
            "their checkpoints via the freeze ledger (exact restore, verified) — no manual "
            "restart needed."
        )
    if advisory:
        items.append(
            f"Restart {len(advisory)} streaming job(s)/pipeline(s) touching {full_name} "
            "AGAIN (stop current, start new) so they stop pointing at the managed location."
        )
        for s in advisory:
            items.append(
                f"  - {s.get('type')} {s.get('role')} id={s.get('job_or_pipeline_id')} "
                f"owner={s.get('owner')} workspace={s.get('actor_workspace_id')} actor={s.get('entity_type')}"
            )

    if is_delta_shared:
        for cmd in _elig.build_reshare_commands(full_name):
            items.append("Delta Sharing re-share: " + cmd)

    items.append(
        f"Expected: ~{ROLLBACK_ABANDONED_CLEANUP_DAYS} days after rollback, Databricks "
        "auto-deletes data in the now-abandoned managed location. The table reads from the "
        "external location again. Writes made to the managed location post-conversion are "
        "PRESERVED; commits between conversion and rollback are time-travelable by VERSION "
        "(not by TIMESTAMP)."
    )
    return items


def _live_uniform(properties: Optional[dict]) -> Optional[bool]:
    """Only a valid string map can prove the formats property is unset."""
    if not isinstance(properties, dict):
        return None
    formats = None
    for key, value in properties.items():
        if not isinstance(key, str) or not key.strip() or not isinstance(value, str):
            return None
        if key.strip().lower() != "delta.universalformat.enabledformats":
            continue
        if formats is not None or key != key.strip():
            return None
        formats = [part.strip().lower() for part in value.split(",")]
        if len(set(formats)) != len(formats) or not set(formats) <= {"iceberg", "hudi", "compatibility"}:
            return None
    return formats is not None and "iceberg" in formats


def resolve_uniform(snapshot_uniform, live_properties: Optional[dict]) -> tuple[Optional[bool], Optional[str]]:
    """Whether the convert needs ``TRUNCATE UNIFORM HISTORY``, from a live property read. Pure.

    The snapshot explains changes only. Missing, malformed or ambiguous live properties
    return ``(None, note)`` and cannot authorize either command.
    """
    live = _live_uniform(live_properties)
    if live is None:
        return None, "Live UniForm evidence unavailable: check DESCRIBE DETAIL table properties"
    if not isinstance(snapshot_uniform, bool) or live == snapshot_uniform:
        return live, None
    if live:
        return True, "Iceberg reads were enabled after profiling: converting with TRUNCATE UNIFORM HISTORY"
    return False, "Iceberg reads were turned off after profiling: converting with plain SET MANAGED"


def build_convert_command(full_name: str, uniform_iceberg_enabled: bool) -> str:
    """Never let an unavailable live verdict select the plain command by truthiness."""
    if not isinstance(uniform_iceberg_enabled, bool):
        raise ValueError("uniform_evidence_unavailable")
    return _elig.build_convert_command(full_name, uniform_iceberg_enabled)


def _unsupported_describe_json(exc: Exception) -> bool:
    """Require a Spark parser error specifically at the added AS JSON clause."""
    if isinstance(exc, OSError):  # including PermissionError, TimeoutError and ConnectionError
        return False
    try:
        get_class = getattr(exc, "getCondition", None) or getattr(exc, "getErrorClass", None)
        condition = get_class() if get_class else getattr(exc, "error_code", None)
        message = str(exc).lstrip()
        if condition is None:
            # Older runtimes expose only the formatted Spark diagnostic.
            if not message.startswith("[PARSE_SYNTAX_ERROR]"):
                return False
        elif condition != "PARSE_SYNTAX_ERROR":
            return False
        params = getattr(exc, "getMessageParameters", lambda: None)() or {}
        if "error" in params:
            return params["error"].strip("'").upper() in ("AS", "JSON")
        message = message.removeprefix("[PARSE_SYNTAX_ERROR]").lstrip()
        return bool(re.match(r"Syntax error at or near '(?:AS|JSON)'", message, re.I))
    except Exception:
        return False  # a broken diagnostic accessor must not replace the original error


def _metadata_blockers(
    *,
    table_type: Optional[str],
    detail_failure: Optional[dict],
    live_uniform: Optional[bool],
    uniform_iceberg_enabled: Optional[bool],
    supports_truncate_uniform: Optional[bool],
    has_path_based_access: Optional[bool],
    path_redirect_held: Optional[bool],
    managed_location_status: Optional[str],
) -> list[str]:
    """Collect independent failures, including known hazards alongside unknown evidence."""
    blockers = []
    if table_type is None:
        blockers.append("table_type_unavailable")
    elif table_type != "EXTERNAL":
        blockers.append(BLOCKER_UNEXPECTED_TABLE_TYPE)

    if uniform_iceberg_enabled is True and supports_truncate_uniform is False:
        # Historical blocker name; the actual runtime floor is 17.3 LTS or Serverless.
        blockers.append("runtime_below_17_2_uniform")
    if detail_failure:
        blockers.append(detail_failure["blocker"])
    if (not isinstance(uniform_iceberg_enabled, bool) or not isinstance(supports_truncate_uniform, bool)
            or (table_type == "EXTERNAL" and live_uniform is not uniform_iceberg_enabled)):
        blockers.append("uniform_evidence_unavailable")

    if not isinstance(has_path_based_access, bool) or not isinstance(path_redirect_held, bool):
        blockers.append("access_evidence_unavailable")
    if has_path_based_access is True:
        blockers.append("path_based_access_must_be_fixed_first")
    if path_redirect_held is True:
        blockers.append(_pa.BLOCKER_REDIRECT_CHECK)
    if managed_location_status == _loc.ML_NOT_CONFIGURED:
        blockers.append(_loc.NOTE_NO_MANAGED_LOCATION)
    elif managed_location_status != _loc.ML_CONFIGURED:
        blockers.append(_loc.NOTE_MANAGED_LOCATION_UNRESOLVED)
    return blockers


def apply_activity(gate: dict, *, compaction: Optional[bool], write: Optional[bool],
                   vacuum: Optional[bool] | VacuumHistory, window_minutes: Optional[int] = None,
                   vacuum_confirmed: bool = False, maintenance_verified: bool = False) -> dict:
    """Apply the final history read without refreshing metadata or clearing an earlier refusal."""
    if gate["disposition"] not in (DISPOSITION_READY, DISPOSITION_BLOCKED):
        return gate
    blockers = list(gate["blockers"])
    for recent, active, unavailable in (
        (compaction, "recent_compaction_activity", "compaction_history_unavailable"),
        (write, "recent_write_activity", "write_history_unavailable"),
    ):
        if recent is True:
            blockers.append(active)
        elif recent is not False:
            blockers.append(unavailable)
    if vacuum is True:
        blockers.append("recent_vacuum_activity")
        history = "RECENT_ACTIVITY"
    elif vacuum is VacuumHistory.NO_RECORDED_ACTIVITY and type(window_minutes) is int and window_minutes > 0:
        history = vacuum.value
    elif vacuum is False and (window_minutes is None or (type(window_minutes) is int and window_minutes == 0)):
        history = "DISABLED"
    else:
        blockers.append("vacuum_history_unavailable")
        history = "UNAVAILABLE"

    # Only the final history read supplies the window. A successful scan with
    # no logged event can never by itself establish a pause or human consent.
    if window_minutes is not None:
        if vacuum_confirmed is not True:
            blockers.append("vacuum_window_unconfirmed")
        if history != "DISABLED" and maintenance_verified is not True:
            blockers.append("maintenance_suspension_unverified")
        gate = {**gate, "vacuum_window": {
            "window_minutes": window_minutes,
            "history": history,
            "client_logging": "UNVERIFIED",
            "operator_confirmed": vacuum_confirmed is True,
            "maintenance_verified": None if history == "DISABLED" else maintenance_verified is True,
        }}
    return {**gate, "disposition": DISPOSITION_BLOCKED, "blockers": blockers} if blockers else gate


# --------------------------------------------------------------------------- #
# Spark edges (thin) — the only place that mutates a table.
# --------------------------------------------------------------------------- #

def _read_table_type(spark, full_name_bt: str) -> Optional[str]:
    """Use the DBR 16.2+ JSON contract. Never retry a denied, failed or malformed read."""
    try:
        rows = spark.sql(f"DESCRIBE TABLE EXTENDED {full_name_bt} AS JSON").collect()
    except Exception as exc:
        if not _unsupported_describe_json(exc):
            raise
        return extract_describe_extended_type(spark.sql(f"DESCRIBE EXTENDED {full_name_bt}").collect())
    return _json_table_type(rows)


def _read_detail(spark, full_name_bt: str) -> tuple[Optional[dict], Optional[dict]]:
    """Return live properties and any independent detail-check failure."""
    try:
        rows = spark.sql(f"DESCRIBE DETAIL {full_name_bt}").collect()
        if not isinstance(rows, (list, tuple)) or len(rows) != 1:
            return None, _elig.describe_detail_check(False)
        row = rows[0].asDict() if hasattr(rows[0], "asDict") else rows[0]
        return row.get("properties"), None
    except Exception as exc:
        return None, _elig.describe_detail_check(False, str(exc))


def read_live_properties(spark, full_name_bt: str) -> Optional[dict]:
    """An explicit empty map is valid; missing or malformed properties are unknown."""
    props, _ = _read_detail(spark, full_name_bt)
    return props if _live_uniform(props) is not None else None


def snapshot_version(spark, full_name_bt: str) -> int:
    row, = spark.sql(f"DESCRIBE HISTORY {full_name_bt} LIMIT 1").collect()
    version = row["version"]
    if type(version) is not int or version < 0:
        raise ValueError("Unverifiable Delta version")
    return version


def snapshot_pre_convert(spark, full_name_bt: str) -> dict:
    """Capture pre-convert version/numFiles/sizeInBytes for later validation."""
    out = {"version": None, "num_files": None, "size_bytes": None}
    try:
        before = snapshot_version(spark, full_name_bt)
        d = spark.sql(f"DESCRIBE DETAIL {full_name_bt}").collect()[0].asDict()
        if before != snapshot_version(spark, full_name_bt):
            return out
        out["version"] = before
        out["num_files"] = d.get("numFiles")
        out["size_bytes"] = d.get("sizeInBytes")
    except Exception:
        pass
    return out


def reassert_gating(
    spark,
    *,
    full_name_bt: str,
    uniform_iceberg_enabled: Optional[bool],
    has_path_based_access: Optional[bool],
    supports_truncate_uniform: Optional[bool],
    managed_location_status: Optional[str] = None,
    recent_compaction: Optional[bool] = False,
    recent_write: Optional[bool] = False,
    recent_vacuum: Optional[bool] = False,
    path_redirect_held: Optional[bool] = False,
) -> dict:
    """Return READY, ALREADY_MANAGED (do not convert), or BLOCKED with blocker tokens.

    Require EXTERNAL, healthy detail consistent with the selected UniForm command,
    CONFIGURED storage, and verified access (including ``path_access.native_hold``).
    Each activity flag is True for recent activity, False for clear or explicitly
    disabled, and None when history cannot establish the answer. Only False passes.
    """
    try:
        tbl_type = _read_table_type(spark, full_name_bt)
    except Exception:
        tbl_type = None
    if tbl_type == "MANAGED":
        return {"disposition": DISPOSITION_ALREADY_MANAGED, "blockers": []}
    props, detail_failure = _read_detail(spark, full_name_bt) if tbl_type == "EXTERNAL" else (None, None)
    blockers = _metadata_blockers(
        table_type=tbl_type, detail_failure=detail_failure, live_uniform=_live_uniform(props),
        uniform_iceberg_enabled=uniform_iceberg_enabled, supports_truncate_uniform=supports_truncate_uniform,
        has_path_based_access=has_path_based_access, path_redirect_held=path_redirect_held,
        managed_location_status=managed_location_status,
    )
    disposition = DISPOSITION_BLOCKED if blockers else DISPOSITION_READY
    return apply_activity({"disposition": disposition, "blockers": blockers},
                          compaction=recent_compaction, write=recent_write, vacuum=recent_vacuum)


def execute_set_managed(spark, command: str) -> None:
    """Run the SET MANAGED command. Caller handles exceptions/classification.

    Resumable: re-running the same command on the same DBR version is safe.
    """
    spark.sql(command)


def verify_managed(spark, full_name_bt: str) -> bool:
    """DESCRIBE EXTENDED -> Type == MANAGED."""
    return _read_table_type(spark, full_name_bt) == "MANAGED"


def execute_unset_managed(spark, full_name_bt: str) -> None:
    """Run UNSET MANAGED (rollback). Idempotent: re-running is safe."""
    spark.sql(build_unset_command(full_name_bt))


def verify_external(spark, full_name_bt: str) -> bool:
    """DESCRIBE EXTENDED -> Type == EXTERNAL."""
    return _read_table_type(spark, full_name_bt) == "EXTERNAL"
