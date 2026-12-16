"""Unit tests for convert + audit pure logic. No Spark required."""

import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from migration import audit  # noqa: E402
from migration import convert as cv  # noqa: E402
from migration import locations as loc  # noqa: E402


# --------------------------------------------------------------------------- #
# classify_convert_error
# --------------------------------------------------------------------------- #

def test_classify_internal_error_retry():
    info = cv.classify_convert_error(
        "[DELTA_ALTER_TABLE_SET_MANAGED_INTERNAL_ERROR] something failed"
    )
    assert info["error_class"] == "DELTA_ALTER_TABLE_SET_MANAGED_INTERNAL_ERROR"
    assert info["disposition"] == cv.DISPOSITION_RETRY
    assert "same DBR" in info["guidance"].lower() or "do not change dbr" in info["guidance"].lower()


def test_classify_file_validation_retry_after_check():
    info = cv.classify_convert_error(
        "DELTA_ALTER_TABLE_SET_MANAGED_FAILED.FILE_VALIDATION_FAILED: missing files"
    )
    assert info["disposition"] == cv.DISPOSITION_RETRY_AFTER_CHECK
    assert "driver logs" in info["guidance"].lower()


def test_classify_truncated_log_terminal():
    info = cv.classify_convert_error("DELTA_TRUNCATED_TRANSACTION_LOG at version 5")
    assert info["disposition"] == cv.DISPOSITION_TERMINAL
    info2 = cv.classify_convert_error("DELTA_TXN_LOG_FAILED_INTEGRITY")
    assert info2["disposition"] == cv.DISPOSITION_TERMINAL


def test_classify_state_recover_errors_terminal():
    info = cv.classify_convert_error(
        "[DELTA_STATE_RECOVER_ERRORS] failed to recover table state from log"
    )
    assert info["error_class"] == "DELTA_STATE_RECOVER_ERRORS"
    assert info["disposition"] == cv.DISPOSITION_TERMINAL
    assert "do not blind-retry" in info["guidance"].lower()


def test_classify_unknown():
    info = cv.classify_convert_error("some random spark error")
    assert info["error_class"] == "UNKNOWN"
    assert info["disposition"] == cv.DISPOSITION_UNKNOWN


def test_classify_none_message():
    info = cv.classify_convert_error(None)
    assert info["disposition"] == cv.DISPOSITION_UNKNOWN


# --------------------------------------------------------------------------- #
# Type verification
# --------------------------------------------------------------------------- #

_HEADER = ("# Detailed Table Information", "", "")
_JSON_SQL = "DESCRIBE TABLE EXTENDED c.s.t AS JSON"
_TEXT_SQL = "DESCRIBE EXTENDED c.s.t"


def test_extract_and_is_type_managed_from_tuples():
    rows = [("type", "string"), _HEADER, ("Catalog", "c"), ("Type", "MANAGED"), ("Provider", "delta")]
    assert cv.extract_describe_extended_type(rows) == "MANAGED"
    assert cv.is_type_managed(rows) is True


def test_is_type_managed_external():
    rows = [("type", "MANAGED"), _HEADER, ("Type", "EXTERNAL")]
    assert cv.is_type_managed(rows) is False
    assert cv.is_type_external(rows) is True


def test_is_type_managed_table_type_key():
    rows = [_HEADER, ("Table Type", "MANAGED")]
    assert cv.is_type_managed(rows) is True


@pytest.mark.parametrize("rows", [
    [("Provider", "delta")],
    [("type", "EXTERNAL")],
    [("Type", "MANAGED"), _HEADER, ("Provider", "delta")],
    [("# Detailed Table Information", "string"), ("Type", "EXTERNAL")],
    [_HEADER, ("Type", "MANAGED"), ("Table Type", "EXTERNAL")],
    [_HEADER, ("Type", "MANAGED"), ("Type", "MANAGED")],
    [_HEADER, ("Type", None), ("Type", "EXTERNAL")],
    [_HEADER, ("Type", "EXTERNAL"), _HEADER],
    [_HEADER, ("# Constraints", ""), ("Type", "MANAGED")],
    [_HEADER, ("Type",)],
])
def test_text_type_requires_one_unambiguous_detail_row(rows):
    assert cv.extract_describe_extended_type(rows) is None
    assert cv.is_type_managed(rows) is False
    assert cv.is_type_external(rows) is False


# --------------------------------------------------------------------------- #
# build_convert_command
# --------------------------------------------------------------------------- #

def test_build_convert_command_variants():
    assert cv.build_convert_command("c.s.t", False) == "ALTER TABLE c.s.t SET MANAGED;"
    assert cv.build_convert_command("c.s.t", True) == "ALTER TABLE c.s.t SET MANAGED TRUNCATE UNIFORM HISTORY;"


# --------------------------------------------------------------------------- #
# reassert_gating and live metadata reads
# --------------------------------------------------------------------------- #

class _Row(dict):
    def asDict(self):
        return dict(self)


class _FakeDF:
    def __init__(self, rows):
        self._rows = rows

    def collect(self):
        return self._rows


class _FakeSpark:
    """Recording metadata reader. A successful text reply must never mask a bad JSON read."""

    def __init__(self, json_rows, *, text_rows=None, detail_rows=None):
        self.queries = []
        self.json_rows = json_rows
        self.text_rows = text_rows if text_rows is not None else [_HEADER, ("Type", "EXTERNAL")]
        self.detail_rows = detail_rows if detail_rows is not None else [_Row(properties={})]

    def sql(self, q):
        self.queries.append(q)
        rows = {
            _JSON_SQL: self.json_rows,
            _TEXT_SQL: self.text_rows,
            "DESCRIBE DETAIL c.s.t": self.detail_rows,
        }[q]
        if isinstance(rows, Exception):
            raise rows
        return _FakeDF(rows)


def _gate(describe_type="EXTERNAL", *, spark=None, **kw):
    base = dict(
        full_name_bt="c.s.t", uniform_iceberg_enabled=False,
        has_path_based_access=False, supports_truncate_uniform=True,
        managed_location_status=loc.ML_CONFIGURED,
    )
    base.update(kw)
    if spark is None:
        spark = _FakeSpark([(json.dumps({"type": describe_type}),)])
    return cv.reassert_gating(spark, **base)


@pytest.mark.parametrize("kind,disposition", [
    ("EXTERNAL", "READY"), ("MANAGED", "ALREADY_MANAGED"),
])
def test_live_and_post_reads_use_json_table_type_not_a_column(kind, disposition):
    payload = {"type": kind, "columns": [{"name": "type", "type": {"name": "string"}}]}
    spark = _FakeSpark([(json.dumps(payload),)])
    assert _gate(spark=spark) == {"disposition": disposition, "blockers": []}
    assert cv.verify_managed(spark, "c.s.t") is (kind == "MANAGED")
    assert cv.verify_external(spark, "c.s.t") is (kind == "EXTERNAL")
    assert spark.queries.count(_JSON_SQL) == 3
    assert _TEXT_SQL not in spark.queries


@pytest.mark.parametrize("rows", [
    [], [(None,)], [("not JSON",)], [('["EXTERNAL"]',)],
    [('{"columns":[{"name":"type","type":"MANAGED"}]}',)],
    [('{"type":null}',)], [('{"type":" "}',)], [('{"type":false}',)],
    [('{"type":"MANAGED","type":"EXTERNAL"}',)],
    [('{"type":"EXTERNAL","type":"EXTERNAL"}',)],
    [('{"type":"EXTERNAL","Type":"MANAGED"}',)],
    [('{"type":"EXTERNAL","table_type":"MANAGED"}',)],
    [('{"type":"EXTERNAL","num_rows":NaN}',)],
    [('{"type":"MANAGED"}',), ('{"type":"EXTERNAL"}',)],
    [('{"type":"MANAGED"}', "extra")],
    [_HEADER, ("Type", "EXTERNAL")],
])
def test_missing_or_ambiguous_json_never_falls_back_or_verifies(rows):
    spark = _FakeSpark(rows)
    assert _gate(spark=spark) == {"disposition": "BLOCKED", "blockers": ["table_type_unavailable"]}
    assert not cv.verify_managed(spark, "c.s.t")
    assert not cv.verify_external(spark, "c.s.t")
    assert spark.queries == [_JSON_SQL] * 3


@pytest.mark.parametrize("error", [
    PermissionError("permission denied for DESCRIBE TABLE EXTENDED c.s.t AS JSON"),
    TimeoutError("AS JSON timeout"),
    PermissionError("[PARSE_SYNTAX_ERROR] Syntax error at or near 'AS'."),
    TimeoutError("[PARSE_SYNTAX_ERROR] Syntax error at or near 'JSON'."),
    RuntimeError("[PARSE_SYNTAX_ERROR] Syntax error at or near 'c'."),
    RuntimeError("unsupported operation"),
])
def test_type_read_failure_is_not_a_legacy_syntax_signal(error):
    spark = _FakeSpark(error)
    assert _gate(spark=spark) == {"disposition": "BLOCKED", "blockers": ["table_type_unavailable"]}
    # Post-read failures retain the original exception for the worker's failure audit.
    for verify in (cv.verify_managed, cv.verify_external):
        with pytest.raises(type(error)):
            verify(spark, "c.s.t")
    assert spark.queries == [_JSON_SQL] * 3


@pytest.mark.parametrize("kind,disposition", [
    ("EXTERNAL", "READY"), ("MANAGED", "ALREADY_MANAGED"),
])
def test_only_unsupported_json_syntax_enables_scoped_legacy_read(kind, disposition):
    error = RuntimeError("[PARSE_SYNTAX_ERROR] Syntax error at or near 'AS': extra input 'AS'.")
    spark = _FakeSpark(error, text_rows=[
        _Row(col_name="type", data_type="string"),
        _Row(col_name="# Detailed Table Information", data_type=None),
        _Row(col_name="Type", data_type=kind),
    ])
    assert _gate(spark=spark) == {"disposition": disposition, "blockers": []}
    assert cv.verify_managed(spark, "c.s.t") is (kind == "MANAGED")
    assert cv.verify_external(spark, "c.s.t") is (kind == "EXTERNAL")
    assert [q for q in spark.queries if "EXTENDED" in q] == [_JSON_SQL, _TEXT_SQL] * 3


def test_unsupported_json_and_ambiguous_legacy_type_still_blocks():
    class ParseError(Exception):
        def getCondition(self):
            return "PARSE_SYNTAX_ERROR"

        def getMessageParameters(self):
            return {"error": "'JSON'"}

    spark = _FakeSpark(ParseError(), text_rows=[_HEADER, ("Type", "MANAGED"), ("Type", "EXTERNAL")])
    assert _gate(spark=spark) == {"disposition": "BLOCKED", "blockers": ["table_type_unavailable"]}
    assert not cv.verify_managed(spark, "c.s.t")
    assert not cv.verify_external(spark, "c.s.t")
    assert spark.queries == [_JSON_SQL, _TEXT_SQL] * 3


def test_spark_error_class_can_identify_json_syntax_without_message_prefix():
    class ParseError(Exception):
        def getErrorClass(self):
            return "PARSE_SYNTAX_ERROR"

    spark = _FakeSpark(ParseError("Syntax error at or near 'AS'."))
    assert cv.verify_external(spark, "c.s.t")
    assert spark.queries == [_JSON_SQL, _TEXT_SQL]


def test_reassert_gating_has_no_columnmapping_gate():
    assert _gate()["disposition"] == cv.DISPOSITION_READY
    with pytest.raises(TypeError):
        _gate(has_columnmapping_risk=True)


def test_reassert_gating_blocks_a_native_path_consumer_without_a_valid_opt_in():
    from migration import path_access as pa

    res = _gate(path_redirect_held=True)
    assert res["disposition"] == cv.DISPOSITION_BLOCKED
    assert res["blockers"] == [pa.BLOCKER_REDIRECT_CHECK]
    assert _gate()["blockers"] == []


def test_convert_re_check_catches_an_opt_in_that_lapsed_since_the_dry_run():
    from migration import path_access as pa

    consumers = pa.redirect_verdict(pa.native_path_consumers("s3://b/t", [
        {"path": "s3://b/t", "role": "READ", "entity_type": "JOB", "entity_id": "1",
         "last_event_time": None, "dbr_versions": ["18.2.x"]},
    ]))
    row = {"path_redirect_verdict": consumers["verdict"],
           "path_redirect_consumers": pa.serialize_consumers(consumers["consumers"]),
           "path_redirect_optin_status": pa.OPTIN_ACTIVE,
           "path_redirect_optin_fingerprint": pa.consumer_fingerprint(consumers["consumers"])}
    assert _gate(path_redirect_held=pa.native_hold(row))["blockers"] == []
    stale = {**row, "path_redirect_optin_fingerprint": "recorded-before-a-new-job-appeared"}
    assert _gate(path_redirect_held=pa.native_hold(stale))["blockers"] == [pa.BLOCKER_REDIRECT_CHECK]


def test_reassert_gating_ready_when_managed_location_configured():
    res = _gate(managed_location_status=loc.ML_CONFIGURED)
    assert res["disposition"] == cv.DISPOSITION_READY
    assert res["blockers"] == []


def test_reassert_gating_blocks_when_status_omitted():
    res = cv.reassert_gating(
        _FakeSpark([('{"type":"EXTERNAL"}',)]), full_name_bt="c.s.t", uniform_iceberg_enabled=False,
        has_path_based_access=False, supports_truncate_uniform=True,
    )
    assert res == {"disposition": "BLOCKED", "blockers": ["managed_location_unresolved"]}


@pytest.mark.parametrize("status", [None, "", "UNKNOWN", "CONFIGURED?", True])
def test_only_configured_is_positive_location_evidence(status):
    assert _gate(managed_location_status=status) == {
        "disposition": "BLOCKED", "blockers": ["managed_location_unresolved"],
    }


def test_reassert_gating_blocks_when_no_managed_location():
    res = _gate(managed_location_status=loc.ML_NOT_CONFIGURED)
    assert res["disposition"] == cv.DISPOSITION_BLOCKED
    assert loc.NOTE_NO_MANAGED_LOCATION in res["blockers"]


def test_reassert_gating_blocks_when_managed_location_unresolved():
    # Fail-closed: we could not prove a location exists -> block with the DISTINCT blocker.
    res = _gate(managed_location_status=loc.ML_UNRESOLVED)
    assert res["disposition"] == cv.DISPOSITION_BLOCKED
    assert loc.NOTE_MANAGED_LOCATION_UNRESOLVED in res["blockers"]
    assert loc.NOTE_NO_MANAGED_LOCATION not in res["blockers"]


@pytest.mark.parametrize("flag,blocker", [
    ("has_path_based_access", "access_evidence_unavailable"),
    ("path_redirect_held", "access_evidence_unavailable"),
    ("uniform_iceberg_enabled", "uniform_evidence_unavailable"),
    ("recent_compaction", "compaction_history_unavailable"),
    ("recent_write", "write_history_unavailable"),
    ("recent_vacuum", "vacuum_history_unavailable"),
])
@pytest.mark.parametrize("unknown", [None, 0, "false"])
def test_only_boolean_gate_flags_are_evidence(flag, blocker, unknown):
    assert _gate(**{flag: unknown}) == {"disposition": "BLOCKED", "blockers": [blocker]}


def test_unknown_and_disabled_checks_do_not_erase_positive_blockers():
    result = _gate(has_path_based_access=True, path_redirect_held=None,
                   recent_compaction=None, recent_write=False, recent_vacuum=True)
    assert result["disposition"] == "BLOCKED"
    assert set(result["blockers"]) == {
        "path_based_access_must_be_fixed_first", "access_evidence_unavailable",
        "compaction_history_unavailable", "recent_vacuum_activity",
    }


@pytest.mark.parametrize("value", [False, None, "NO_RECORDED_ACTIVITY", 0])
def test_enabled_vacuum_window_requires_an_actual_covered_observation(value):
    verdict = cv.apply_activity(_gate(), compaction=False, write=False, vacuum=value, window_minutes=120,
                                vacuum_confirmed=True, maintenance_verified=True)
    assert verdict["disposition"] == "BLOCKED"
    assert verdict["blockers"] == ["vacuum_history_unavailable"]
    assert verdict["vacuum_window"]["history"] == "UNAVAILABLE"


@pytest.mark.parametrize("minutes", [False, 0.0, "0", -1])
def test_ambiguous_window_never_selects_the_disabled_policy(minutes):
    verdict = cv.apply_activity(_gate(), compaction=False, write=False, vacuum=False, window_minutes=minutes,
                                vacuum_confirmed=True, maintenance_verified=True)
    assert verdict["disposition"] == "BLOCKED"
    assert "vacuum_history_unavailable" in verdict["blockers"]


def test_missing_type_still_reports_known_activity_without_attempting_a_fallback():
    spark = _FakeSpark(PermissionError("denied"))
    result = _gate(spark=spark, recent_write=True, recent_compaction=True, recent_vacuum=None)
    assert result["disposition"] == "BLOCKED"
    assert set(result["blockers"]) == {
        "table_type_unavailable", "recent_compaction_activity",
        "recent_write_activity", "vacuum_history_unavailable",
    }
    assert spark.queries == [_JSON_SQL]


def test_reassert_gating_blocks_on_recent_compaction():
    res = _gate(recent_compaction=True)
    assert res["disposition"] == cv.DISPOSITION_BLOCKED
    assert "recent_compaction_activity" in res["blockers"]


def test_reassert_gating_blocks_on_recent_write():
    # symmetric fail-safe for opportunistic converts: a live writer blocks conversion.
    res = _gate(recent_write=True)
    assert res["disposition"] == cv.DISPOSITION_BLOCKED
    assert "recent_write_activity" in res["blockers"]


def test_reassert_gating_recent_write_defaults_off():
    # default (no recent_write) must not block -> backward compatible.
    res = _gate()
    assert res["disposition"] == cv.DISPOSITION_READY
    assert "recent_write_activity" not in res["blockers"]


def test_reassert_gating_blocks_on_recent_vacuum():
    # a concurrent VACUUM deletes files during SET MANAGED -> hard block.
    res = _gate(recent_vacuum=True)
    assert res["disposition"] == cv.DISPOSITION_BLOCKED
    assert "recent_vacuum_activity" in res["blockers"]


def test_reassert_gating_recent_vacuum_defaults_off():
    # default (no recent_vacuum) must not block -> backward compatible.
    res = _gate()
    assert res["disposition"] == cv.DISPOSITION_READY
    assert "recent_vacuum_activity" not in res["blockers"]


def test_reassert_gating_already_managed():
    res = _gate(describe_type="MANAGED")
    assert res["disposition"] == cv.DISPOSITION_ALREADY_MANAGED
    assert res["blockers"] == []


def test_reassert_gating_unexpected_table_type():
    res = _gate(describe_type="VIEW")
    assert res["disposition"] == cv.DISPOSITION_BLOCKED
    assert cv.BLOCKER_UNEXPECTED_TABLE_TYPE in res["blockers"]


# --------------------------------------------------------------------------- #
# post_conversion_checklist
# --------------------------------------------------------------------------- #

def test_checklist_streaming_compat_share_po():
    items = cv.post_conversion_checklist(
        full_name="c.s.t",
        needs_compatibility_mode=True,
        compat_mode_sql="ALTER TABLE c.s.t SET TBLPROPERTIES(...);",
        is_delta_shared=True,
        streaming_rows=[{"type": "DLT", "role": "WRITE", "job_or_pipeline_id": "p1", "owner": "u@x"}],
        po_enabled=False,
    )
    joined = "\n".join(items)
    assert "Restart 1 streaming" in joined
    assert "Compatibility Mode" in joined
    assert "ALTER SHARE" in joined
    assert "VACUUM after day 14" in joined


def test_checklist_minimal():
    items = cv.post_conversion_checklist(full_name="c.s.t")
    # Only the PO note should appear when nothing else applies.
    assert len(items) == 1
    assert "Predictive Optimization" in items[0]


# --------------------------------------------------------------------------- #
# audit state machine + row builder
# --------------------------------------------------------------------------- #

def test_valid_transitions():
    assert audit.is_valid_transition(audit.STATE_DRY_RUN_OK, audit.STATE_CONVERTING) is True
    assert audit.is_valid_transition(audit.STATE_CONVERTING, audit.STATE_CONVERTED) is True
    assert audit.is_valid_transition(audit.STATE_CONVERTED, audit.STATE_VALIDATED) is True
    assert audit.is_valid_transition(audit.STATE_CONVERTED, audit.STATE_ROLLING_BACK) is True


def test_invalid_transition():
    assert audit.is_valid_transition(audit.STATE_VALIDATED, audit.STATE_CONVERTING) is False
    assert audit.is_valid_transition(audit.STATE_CLEANED, audit.STATE_CONVERTED) is False


def test_self_transition_allowed():
    assert audit.is_valid_transition(audit.STATE_CONVERTING, audit.STATE_CONVERTING) is True


def test_unknown_from_state_allows_any():
    assert audit.is_valid_transition(None, audit.STATE_CONVERTED) is True


# --------------------------------------------------------------------------- #
# Out-of-band reconcile states (CONVERTED_EXTERNAL / DROPPED) + RECONCILE action
# --------------------------------------------------------------------------- #

def test_converted_external_reachable_from_external_side_states():
    # A human can SET MANAGED out from under any of these (incl. ROLLED_BACK).
    for src in (
        audit.STATE_DISCOVERED, audit.STATE_ASSESSED, audit.STATE_ELIGIBLE,
        audit.STATE_BLOCKED, audit.STATE_DRY_RUN_OK, audit.STATE_ROLLED_BACK,
    ):
        assert audit.is_valid_transition(src, audit.STATE_CONVERTED_EXTERNAL) is True, src


def test_converting_is_not_a_converted_external_source():
    # CONVERTING mid-flight reconciliation is owned by job_04_convert, not the profiler.
    assert audit.is_valid_transition(audit.STATE_CONVERTING, audit.STATE_CONVERTED_EXTERNAL) is False


def test_converted_external_forward_downstream_matches_converted_minus_rollback():
    assert audit.is_valid_transition(audit.STATE_CONVERTED_EXTERNAL, audit.STATE_VALIDATED) is True
    assert audit.is_valid_transition(audit.STATE_CONVERTED_EXTERNAL, audit.STATE_BLOCKED) is True
    # No provable 14-day window => no rollback edge for an externally-converted table.
    assert audit.is_valid_transition(audit.STATE_CONVERTED_EXTERNAL, audit.STATE_ROLLING_BACK) is False


def test_dropped_reachable_from_every_non_terminal_state_and_re_enters():
    for src in (
        audit.STATE_DISCOVERED, audit.STATE_ASSESSED, audit.STATE_ELIGIBLE,
        audit.STATE_BLOCKED, audit.STATE_DRY_RUN_OK, audit.STATE_CONVERTING,
        audit.STATE_CONVERTED, audit.STATE_VALIDATED, audit.STATE_ROLLING_BACK,
        audit.STATE_ROLLED_BACK, audit.STATE_CONVERTED_EXTERNAL,
    ):
        assert audit.is_valid_transition(src, audit.STATE_DROPPED) is True, src
    # A re-created table re-enters discovery; DROPPED is never a dead end.
    assert audit.is_valid_transition(audit.STATE_DROPPED, audit.STATE_DISCOVERED) is True
    assert audit.is_valid_transition(audit.STATE_DROPPED, audit.STATE_ASSESSED) is True


def test_dropped_and_converted_external_not_reachable_from_cleaned():
    assert audit.is_valid_transition(audit.STATE_CLEANED, audit.STATE_DROPPED) is False
    assert audit.is_valid_transition(audit.STATE_CLEANED, audit.STATE_CONVERTED_EXTERNAL) is False


def test_out_of_band_rollback_routes_converted_validated_to_assessed():
    assert audit.is_valid_transition(audit.STATE_CONVERTED, audit.STATE_ASSESSED) is True
    assert audit.is_valid_transition(audit.STATE_VALIDATED, audit.STATE_ASSESSED) is True


def test_reconcile_action_defined():
    assert audit.ACTION_RECONCILE == "RECONCILE"


def test_transitions_round_trip_through_is_valid_transition():
    for from_state, targets in audit._TRANSITIONS.items():
        for to_state in targets:
            assert audit.is_valid_transition(from_state, to_state) is True


def test_audit_row_has_all_columns_and_truncates_message():
    row = audit.build_audit_row(
        full_name="c.s.t", action=audit.ACTION_CONVERT, phase=audit.PHASE_FAILED,
        error_message="x" * 5000,
    )
    assert set(row.keys()) == set(audit.AUDIT_COLUMN_NAMES)
    assert len(row["error_message"]) == 4000
    assert row["audit_id"]  # auto-generated uuid


def test_audit_ddl_contains_columns():
    ddl = audit.create_audit_table_sql("main", "migration")
    assert "audit_log" in ddl
    for name, _ in audit.AUDIT_COLUMNS:
        assert name in ddl


def test_audit_row_includes_job_provenance_columns():
    audit.set_run_context(job_id=None, job_run_id=None)  # clean slate
    row = audit.build_audit_row(
        full_name="c.s.t", action=audit.ACTION_CONVERT, phase=audit.PHASE_SUCCESS,
    )
    assert "job_id" in row and "job_run_id" in row
    assert row["job_id"] is None and row["job_run_id"] is None


def test_audit_ambient_run_context_is_stamped_and_overridable():
    try:
        audit.set_run_context(job_id="123", job_run_id="456")
        row = audit.build_audit_row(
            full_name="c.s.t", action=audit.ACTION_CONVERT, phase=audit.PHASE_STARTED,
        )
        assert row["job_id"] == "123" and row["job_run_id"] == "456"
        # Explicit kwarg overrides the ambient context.
        row2 = audit.build_audit_row(
            full_name="c.s.t", action=audit.ACTION_CONVERT, phase=audit.PHASE_STARTED,
            job_run_id="999",
        )
        assert row2["job_run_id"] == "999" and row2["job_id"] == "123"
        # Empty strings normalize to None (a notebook run off a job).
        audit.set_run_context(job_id="", job_run_id="")
        row3 = audit.build_audit_row(
            full_name="c.s.t", action=audit.ACTION_CONVERT, phase=audit.PHASE_STARTED,
        )
        assert row3["job_id"] is None and row3["job_run_id"] is None
    finally:
        audit.set_run_context(job_id=None, job_run_id=None)  # reset for other tests


def test_audit_ddl_and_column_names_include_job_provenance():
    assert audit.AUDIT_COLUMN_NAMES[-2:] == ("job_id", "job_run_id")
    ddl = audit.create_audit_table_sql("main", "migration")
    assert "job_id STRING" in ddl and "job_run_id STRING" in ddl


# --------------------------------------------------------------------------- #
# Rollback (Prompt 7)
# --------------------------------------------------------------------------- #

from datetime import datetime, timedelta, timezone  # noqa: E402


def test_build_unset_command_reexport():
    assert cv.build_unset_command("c.s.t") == "ALTER TABLE c.s.t UNSET MANAGED;"


def test_rollback_window_allowed_within_14_days():
    now = datetime(2026, 1, 20, tzinfo=timezone.utc)
    end = now - timedelta(days=10)
    out = cv.rollback_window_status(end, now=now)
    assert out["allowed"] is True
    assert out["days_elapsed"] == pytest.approx(10.0, abs=0.1)


def test_rollback_window_refused_after_14_days():
    now = datetime(2026, 1, 20, tzinfo=timezone.utc)
    end = now - timedelta(days=15)
    out = cv.rollback_window_status(end, now=now)
    assert out["allowed"] is False
    assert "no longer safe" in out["reason"]


def test_rollback_window_boundary_exactly_14_days():
    now = datetime(2026, 1, 20, tzinfo=timezone.utc)
    end = now - timedelta(days=14)
    assert cv.rollback_window_status(end, now=now)["allowed"] is False


@pytest.mark.parametrize("age, limit, expected", [
    (14, 15, False), (15, 30, False), (7, 7, False), (6, 7, True),
    (1, None, False), (1, float("inf"), False),
])
def test_rollback_window_optional_limit_can_only_shorten(age, limit, expected):
    now = datetime(2026, 1, 20, tzinfo=timezone.utc)
    out = cv.rollback_window_status(now - timedelta(days=age), now, window_days=limit)
    assert out["allowed"] is expected


def test_rollback_window_no_end_time_refused():
    out = cv.rollback_window_status(None, now=datetime(2026, 1, 20, tzinfo=timezone.utc))
    assert out["allowed"] is False
    assert out["days_elapsed"] is None


def test_rollback_window_negative_elapsed_refused():
    now = datetime(2026, 1, 20, tzinfo=timezone.utc)
    end = now + timedelta(hours=1)  # clock skew
    out = cv.rollback_window_status(end, now=now)
    assert out["allowed"] is False
    assert out["days_elapsed"] is None


def test_rollback_window_mixed_naive_and_aware_datetimes():
    now = datetime(2026, 1, 20, tzinfo=timezone.utc)
    end_naive = datetime(2026, 1, 10)  # 10 days earlier, naive
    out = cv.rollback_window_status(end_naive, now=now)
    assert out["allowed"] is False
    assert out["days_elapsed"] is None


@pytest.mark.parametrize("invalid_now", [None, "invalid", datetime(2026, 1, 20)])
def test_rollback_window_invalid_clock(invalid_now):
    out = cv.rollback_window_status(datetime(2026, 1, 18, tzinfo=timezone.utc), now=invalid_now)
    assert out["allowed"] is False
    assert out["days_elapsed"] is None


def test_is_type_external():
    assert cv.is_type_external([_HEADER, ("Type", "EXTERNAL")]) is True
    assert cv.is_type_external([_HEADER, ("Type", "MANAGED")]) is False
    assert cv.is_type_external([("Provider", "delta")]) is False


def test_post_rollback_checklist():
    items = cv.post_rollback_checklist(
        full_name="c.s.t",
        is_delta_shared=True,
        streaming_rows=[{"type": "DLT", "role": "WRITE", "job_or_pipeline_id": "p1", "owner": "u"}],
    )
    joined = "\n".join(items)
    assert "Restart 1 streaming" in joined
    assert "ALTER SHARE" in joined
    assert "abandoned managed location" in joined
    assert "VERSION" in joined  # version-not-timestamp time-travel note


def test_post_rollback_checklist_minimal():
    items = cv.post_rollback_checklist(full_name="c.s.t")
    assert len(items) == 1
    assert "abandoned managed location" in items[0]


def test_post_rollback_restart_proof_never_crosses_actor_or_workspace():
    row = dict(full_name="c.s.t", type="STRUCTURED_STREAMING", role="WRITE",
               job_or_pipeline_id="7", entity_type="JOB", actor_workspace_id="11")
    rows = [row, dict(row, entity_type="NOTEBOOK"), dict(row, actor_workspace_id="22"),
            dict(row, type="DLT", entity_type="PIPELINE")]
    for proof, remaining in [({"7"}, 4), ({'["11","JOB","7"]'}, 3)]:
        text = "\n".join(cv.post_rollback_checklist(
            full_name="c.s.t", streaming_rows=rows, restored_stream_targets=proof))
        assert f"Restart {remaining} streaming" in text


def test_post_rollback_checklist_omits_restored_streams_and_notes_them():
    items = cv.post_rollback_checklist(
        full_name="c.s.t",
        streaming_rows=[
            {"full_name": "c.s.t", "type": "DLT", "role": "WRITE", "job_or_pipeline_id": "p1",
             "owner": "u", "entity_type": "PIPELINE", "actor_workspace_id": "11"},
            {"type": "STRUCTURED_STREAMING", "role": "WRITE", "job_or_pipeline_id": "j2", "owner": "u"},
        ],
        restored_stream_targets={'["11","PIPELINE","p1"]'},
    )
    joined = "\n".join(items)
    # p1 was restarted by the restore pass -> verified summary line, not an advisory reminder.
    assert "Restarted 1 streaming" in joined
    assert "verified" in joined.lower()
    # j2 had no ledger coverage -> still advisory.
    assert "Restart 1 streaming" in joined
    assert "id=j2" in joined
    assert "id=p1" not in joined  # the restored one is not listed as a manual TODO


def test_post_rollback_checklist_all_restored_has_no_advisory_restart():
    items = cv.post_rollback_checklist(
        full_name="c.s.t",
        streaming_rows=[{"full_name": "c.s.t", "type": "DLT", "role": "WRITE", "job_or_pipeline_id": "p1",
                         "owner": "u", "entity_type": "PIPELINE", "actor_workspace_id": "11"}],
        restored_stream_targets={'["11","PIPELINE","p1"]'},
    )
    joined = "\n".join(items)
    assert "Restarted 1 streaming" in joined
    assert "Restart 1 streaming" not in joined  # no advisory reminder when all were restored


# --------------------------------------------------------------------------- #
# resolve_uniform — live Iceberg-reads re-check before building the convert command
# --------------------------------------------------------------------------- #
_FORMATS = "delta.universalFormat.enabledFormats"
_ICEBERG = {_FORMATS: "iceberg"}


def test_resolve_uniform_live_iceberg_after_profiling_uses_truncate():
    uniform, note = cv.resolve_uniform(False, _ICEBERG)
    assert uniform is True and "TRUNCATE UNIFORM HISTORY" in note
    assert cv.build_convert_command("`c`.`s`.`t`", uniform).endswith(
        "SET MANAGED TRUNCATE UNIFORM HISTORY;")


def test_resolve_uniform_live_off_after_profiling_uses_plain_set_managed():
    uniform, note = cv.resolve_uniform(True, {})
    assert uniform is False and "plain SET MANAGED" in note


def test_resolve_uniform_agreement_has_no_note():
    assert cv.resolve_uniform(True, _ICEBERG) == (True, None)
    assert cv.resolve_uniform(False, {"x": "y"}) == (False, None)
    assert cv.resolve_uniform(None, {}) == (False, None)


@pytest.mark.parametrize("snapshot", [True, False, None])
def test_unreadable_uniform_never_uses_a_snapshot_or_builds_a_command(snapshot):
    uniform, note = cv.resolve_uniform(snapshot, None)
    assert uniform is None and "unavailable" in note.lower()
    assert _gate(uniform_iceberg_enabled=uniform) == {
        "disposition": "BLOCKED", "blockers": ["uniform_evidence_unavailable"],
    }
    with pytest.raises(ValueError, match="uniform_evidence_unavailable"):
        cv.build_convert_command("c.s.t", uniform)


@pytest.mark.parametrize("properties", [
    [], {None: "value"}, {"": "value"}, {"someKey": None},
    {_FORMATS: False}, {_FORMATS: ["iceberg"]}, {_FORMATS: None}, {_FORMATS: ""},
    {_FORMATS: "noticeberg"}, {_FORMATS: "iceberg,"}, {_FORMATS: "iceberg,,hudi"},
    {_FORMATS: "unknown"}, {_FORMATS: "iceberg,Iceberg"},
    {_FORMATS: "iceberg", _FORMATS.lower(): "hudi"},
])
def test_malformed_live_properties_cannot_choose_either_uniform_command(properties):
    uniform, note = cv.resolve_uniform(True, properties)
    assert uniform is None and "unavailable" in note.lower()
    spark = _FakeSpark([('{"type":"EXTERNAL"}',)], detail_rows=[_Row(properties=properties)])
    assert cv.read_live_properties(spark, "c.s.t") is None
    assert _gate(spark=spark)["blockers"] == ["uniform_evidence_unavailable"]


@pytest.mark.parametrize("properties,uniform", [
    ({}, False), ({"other": "iceberg"}, False),
    ({_FORMATS: "compatibility"}, False), ({_FORMATS: "hudi"}, False),
    (_ICEBERG, True), ({_FORMATS: " Iceberg, hudi "}, True), ({_FORMATS.lower(): "ICEBERG"}, True),
])
def test_explicit_properties_map_decides_uniform(properties, uniform):
    spark = _FakeSpark([('{"type":"EXTERNAL"}',)], detail_rows=[_Row(properties=properties)])
    props = cv.read_live_properties(spark, "c.s.t")
    assert props == properties
    assert cv.resolve_uniform(uniform, props) == (uniform, None)
    assert _gate(spark=spark, uniform_iceberg_enabled=uniform)["disposition"] == "READY"


@pytest.mark.parametrize("rows", [
    [], [_Row()], [_Row(properties=None)], [_Row(properties=[])],
    [_Row(properties=[(_FORMATS, "iceberg")])],
    [_Row(properties={}), _Row(properties=_ICEBERG)],
])
def test_detail_requires_one_row_with_a_properties_map(rows):
    spark = _FakeSpark([('{"type":"EXTERNAL"}',)], detail_rows=rows)
    assert cv.read_live_properties(spark, "c.s.t") is None
    assert "uniform_evidence_unavailable" in _gate(spark=spark)["blockers"]


@pytest.mark.parametrize("error,blocker", [
    (PermissionError("PERMISSION_DENIED"), "convert_identity_cannot_read"),
    (RuntimeError("broken log"), "corrupted_or_inaccessible"),
])
def test_failed_detail_keeps_precise_blocker_as_well_as_unavailable_uniform(error, blocker):
    spark = _FakeSpark([('{"type":"EXTERNAL"}',)], detail_rows=error)
    props = cv.read_live_properties(spark, "c.s.t")
    assert props is None
    result = _gate(spark=spark, uniform_iceberg_enabled=cv.resolve_uniform(False, props)[0])
    assert result["disposition"] == "BLOCKED"
    assert set(result["blockers"]) == {blocker, "uniform_evidence_unavailable"}


@pytest.mark.parametrize("planned,properties", [(True, {}), (False, _ICEBERG)])
def test_gate_rejects_uniform_change_between_resolution_and_detail_check(planned, properties):
    spark = _FakeSpark([('{"type":"EXTERNAL"}',)], detail_rows=[_Row(properties=properties)])
    assert _gate(spark=spark, uniform_iceberg_enabled=planned) == {
        "disposition": "BLOCKED", "blockers": ["uniform_evidence_unavailable"],
    }


def test_uniform_requires_proven_runtime_support_and_keeps_runtime_blocker():
    spark = _FakeSpark([('{"type":"EXTERNAL"}',)], detail_rows=[_Row(properties=_ICEBERG)])
    assert _gate(spark=spark, uniform_iceberg_enabled=True, supports_truncate_uniform=False) == {
        "disposition": "BLOCKED", "blockers": ["runtime_below_17_2_uniform"],
    }
    for unknown in (None, "true", 1):
        result = _gate(spark=spark, uniform_iceberg_enabled=True, supports_truncate_uniform=unknown)
        assert result == {"disposition": "BLOCKED", "blockers": ["uniform_evidence_unavailable"]}
