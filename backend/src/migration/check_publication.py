"""Publish 03/05 checks under a lifecycle claim.

Only the manifest's stage pointer selects accepted checks in the append-only
audit log. Compatibility caches may lag acceptance after a crash; the claim
stays held until the scoped projection succeeds.
"""

from __future__ import annotations

from datetime import datetime, timezone
import json
from uuid import uuid4

from . import audit, concurrency, lifecycle, locations, manifest, validate


DRY_RUN_SCHEMA = (
    "full_name STRING, catalog STRING, schema STRING, size_band STRING, "
    "check_num INT, check_name STRING, status STRING, detail STRING, "
    "dry_run_state STRING, checked_at TIMESTAMP"
)


def refresh_uniform(op: lifecycle.Claim, table: dict) -> str:
    """Issue one requested refresh and prove Compatibility Mode matches the source version."""
    name = table["full_name"]
    parts = table["catalog"], table["schema"], table["table_name"]
    if op.stage != "validate" or name != manifest.plain_full_name(*parts):
        raise ValueError("Refresh requires a matching validation target")
    quoted = manifest.make_full_name(*parts)
    command = f"REFRESH TABLE {quoted} SYNC UNIFORM"
    detail = {"stage": op.stage, "kind": "refresh_uniform"}
    started = datetime.now(timezone.utc)

    def record(phase, error=None):
        now = datetime.now(timezone.utc)
        audit.append_audit_rows(op.spark, op.catalog, op.schema, [audit.build_audit_row(
            full_name=name, action=audit.ACTION_VALIDATE, phase=phase,
            operation_id=op.operation_id, operator=op.operator, sql_command=command,
            detail=json.dumps(detail), start_time=started, created_at=now,
            end_time=None if phase == audit.PHASE_STARTED else now,
            error_class=type(error).__name__ if error is not None else None,
            error_message=str(error) if error is not None else None,
        )])

    record(audit.PHASE_STARTED)
    try:
        op.consume_dispatch(name)
    except Exception as error:
        record(audit.PHASE_SKIPPED, error)
        raise
    try:
        op.spark.sql(command).collect()
        # The timestamp alone can describe a stale refresh. Use strict reads
        # here, not the advisory validation helpers that tolerate read errors.
        history = op.spark.sql(f"DESCRIBE HISTORY {quoted} LIMIT 1").collect()
        source = history[0]["version"] if history else None
        if type(source) is not int or source < 0:
            raise RuntimeError("Cannot verify SYNC UNIFORM: latest source version unavailable")
        detail["source_version"] = source
        info = locations.parse_desc_extended(op.spark.sql(f"DESCRIBE EXTENDED {quoted}").collect())
        refreshed = info.get("Last Refreshed Version")
        detail["refreshed_version"] = refreshed
        if refreshed != str(source):
            raise RuntimeError(f"SYNC UNIFORM unconfirmed: refreshed version {refreshed!r}, source {source}")
    except Exception as error:
        record(audit.PHASE_FAILED, error)
        raise
    record(audit.PHASE_SUCCESS)
    return refreshed


def _merge_cache(op, fqn, schema, checks, names):
    # A check may disappear on rerun (e.g. the optional writer schedule).
    # Restrict the target-only clause to exactly this verified set of tables.
    view = f"_checks_{uuid4().hex}"
    params = ", ".join("?" for _ in names)
    sql = (
        f"MERGE INTO {fqn} AS t USING {view} AS s "
        "ON t.full_name = s.full_name AND t.check_num = s.check_num "
        "WHEN MATCHED THEN UPDATE SET * "
        "WHEN NOT MATCHED THEN INSERT * "
        f"WHEN NOT MATCHED BY SOURCE AND t.full_name IN ({params}) THEN DELETE"
    )

    def merge():
        op.verify()  # including after every conflict backoff
        op.spark.sql(sql, args=names)

    op.spark.createDataFrame(checks, schema=schema).createOrReplaceTempView(view)
    try:
        concurrency.run_with_conflict_retry(merge)
    finally:
        op.spark.catalog.dropTempView(view)


def publish(op: lifecycle.Claim, checks: list[dict], updates: list[dict]) -> int:
    """Audit, accept by CAS retaining ownership, project the cache, then release."""
    if op.stage == "dry_run":
        fqn = f"{op.catalog}.{op.schema}.dry_run_results"
        schema = DRY_RUN_SCHEMA
        result, timestamp = "dry_run_state", "checked_at"
        pointer, fields = "dry_run_operation_id", ["blockers"]
        phases = {audit.STATE_DRY_RUN_OK: audit.PHASE_SUCCESS, audit.STATE_BLOCKED: audit.PHASE_FAILED}
    elif op.stage == "validate":
        fqn = validate.validation_results_fqn(op.catalog, op.schema)
        schema = ", ".join(f"{n} {t}" for n, t in validate.VALIDATION_COLUMNS)
        result, timestamp = "overall_state", "validated_at"
        pointer, fields = "validation_operation_id", ["validation_failed", "po_enabled"]
        phases = {audit.STATE_VALIDATED: audit.PHASE_SUCCESS, audit.STATE_CONVERTED: audit.PHASE_FAILED}
    else:
        raise ValueError("Only dry-run and validation claims can publish checks")

    states = {u["full_name"]: u["state"] for u in updates}
    keys = {(r["full_name"], r["check_num"]) for r in checks}
    if (len(states) != len(updates) or len(keys) != len(checks)
            or states.keys() != op._held.keys() or {name for name, _ in keys} != states.keys()
            or any(r[result] not in phases or r[result] != states[r["full_name"]] for r in checks)):
        raise ValueError("Check rows and verdicts must uniquely cover the entire claim")
    if not states:
        return 0

    def event(name, phase, kind, detail, target=None):
        return audit.build_audit_row(
            full_name=name, action=audit.ACTION_VALIDATE, phase=phase,
            operation_id=op.operation_id, operator=op.operator,
            from_state=op._held[name]["state"], to_state=target,
            detail=json.dumps({**detail, "stage": op.stage, "kind": kind}), created_at=datetime.now(timezone.utc),
        )

    audit.append_audit_rows(op.spark, op.catalog, op.schema, [
        event(row["full_name"], audit.PHASE_STARTED, "check", {**row, timestamp: row[timestamp].isoformat()})
        for row in checks
    ])
    audit.append_audit_rows(op.spark, op.catalog, op.schema, [
        event(name, phases[state], "verdict", {}, state)
        for name, state in states.items()
    ])

    # Legacy rows stay untouched until a durable, accepted result supersedes
    # them. A null pointer cannot attribute those rows to a historical attempt.
    op.verify()
    accepted = op.advance([{**row, pointer: op.operation_id} for row in updates],
                          ["state", *fields, "updated_at", pointer])
    if accepted != len(states):
        raise lifecycle.ClaimConflict("Incomplete check acceptance; inspect the retained claim")
    _merge_cache(op, fqn, schema, checks, sorted(states))
    op.release()
    return accepted
