"""SET MANAGED IN PLACE (opt-in migration mode): pure logic + wiring guards. No Spark."""

import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
import yaml

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from migration import audit  # noqa: E402
from migration import cleanup as cl  # noqa: E402
from migration import convert as cv  # noqa: E402
from migration import eligibility as elig  # noqa: E402
from migration import locations as loc  # noqa: E402
from migration import manifest as mf  # noqa: E402
from migration import provision as pv  # noqa: E402
from migration import telemetry as tm  # noqa: E402
from migration import validate as vd  # noqa: E402

ROOT = Path(__file__).resolve().parents[3]
NOTEBOOKS = ROOT / "backend" / "notebooks"
RESOURCES = ROOT / "backend" / "resources"


# --------------------------------------------------------------------------- #
# Mode vocabulary + command
# --------------------------------------------------------------------------- #

@pytest.mark.parametrize("raw,want", [
    (None, "COPY"), ("", "COPY"), ("  ", "COPY"), ("copy", "COPY"), ("COPY", "COPY"),
    ("IN_PLACE", "IN_PLACE"), ("in_place", "IN_PLACE"), ("in-place", "IN_PLACE"),
    (" In Place ", "IN_PLACE"),
])
def test_normalize_mode(raw, want):
    assert elig.normalize_mode(raw) == want


def test_normalize_mode_rejects_unknown():
    with pytest.raises(ValueError):
        elig.normalize_mode("MOVE")
    assert elig.is_in_place("MOVE") is False
    assert elig.is_in_place(None) is False
    assert elig.is_in_place("IN_PLACE") is True


def test_copy_commands_are_byte_identical_to_the_existing_path():
    fn = "`c`.`s`.`t`"
    assert elig.build_convert_command(fn, False) == f"ALTER TABLE {fn} SET MANAGED;"
    assert elig.build_convert_command(fn, True) == f"ALTER TABLE {fn} SET MANAGED TRUNCATE UNIFORM HISTORY;"
    assert elig.build_convert_command(fn, False, "COPY") == f"ALTER TABLE {fn} SET MANAGED;"
    assert elig.build_convert_command(fn, True, None) == f"ALTER TABLE {fn} SET MANAGED TRUNCATE UNIFORM HISTORY;"
    assert cv.build_convert_command is elig.build_convert_command


def test_in_place_command_and_uniform_refusal():
    fn = "`c`.`s`.`t`"
    assert elig.build_convert_command(fn, False, "IN_PLACE") == f"ALTER TABLE {fn} SET MANAGED IN PLACE;"
    with pytest.raises(ValueError):
        elig.build_convert_command(fn, True, "IN_PLACE")


# --------------------------------------------------------------------------- #
# In-place eligibility (spec cases)
# --------------------------------------------------------------------------- #

def _ip(**kw):
    base = dict(data_source_format="DELTA", uniform_iceberg_enabled=False, in_place_feature_enabled=True)
    base.update(kw)
    return elig.assess_in_place_eligibility(**base)


def test_in_place_eligible_delta_no_uniform_feature_enabled():
    assert _ip() == (True, [])


def test_in_place_blocks_non_delta():
    assert _ip(data_source_format="PARQUET") == (False, ["non_delta_format"])


def test_in_place_unknown_format_is_not_a_blocker():
    # Format unknown (NULL) is not proof of non-Delta; DESCRIBE DETAIL + the runtime gate decide.
    assert _ip(data_source_format=None) == (True, [])


def test_in_place_blocks_uniform():
    assert _ip(uniform_iceberg_enabled=True) == (False, ["uniform_iceberg_blocks_in_place"])


def test_in_place_blocks_when_preview_not_enabled():
    assert _ip(in_place_feature_enabled=False) == (False, ["in_place_preview_not_enabled"])


def test_in_place_reports_every_blocker_in_stable_order():
    ok, blockers = _ip(data_source_format="iceberg", uniform_iceberg_enabled=True, in_place_feature_enabled=False)
    assert not ok
    assert blockers == ["non_delta_format", "uniform_iceberg_blocks_in_place", "in_place_preview_not_enabled"]


def test_wave_in_place_refusals_names_each_table():
    rows = [
        {"full_name": "c.s.a", "data_source_format": "delta", "uniform_iceberg_enabled": False},
        {"full_name": "c.s.b", "data_source_format": "delta", "uniform_iceberg_enabled": True},
    ]
    assert cv.wave_in_place_refusals(rows, True) == [("c.s.b", ["uniform_iceberg_blocks_in_place"])]
    both = cv.wave_in_place_refusals(rows, False)
    assert [fn for fn, _ in both] == ["c.s.a", "c.s.b"]
    msg = cv.in_place_wave_refusal_message(both)
    assert "c.s.a" in msg and "c.s.b" in msg and "migration_mode=COPY" in msg


# --------------------------------------------------------------------------- #
# Error classification
# --------------------------------------------------------------------------- #

@pytest.mark.parametrize("error_class,disposition", [
    ("DELTA_ALTER_TABLE_SET_MANAGED_IN_PLACE_NOT_ENABLED", cv.DISPOSITION_TERMINAL),
    ("DELTA_ALTER_TABLE_SET_MANAGED_IN_PLACE_UNSUPPORTED", cv.DISPOSITION_TERMINAL),
    ("DELTA_ALTER_TABLE_SET_MANAGED_IN_PLACE_EXTERNAL_SHALLOW_CLONE", cv.DISPOSITION_TERMINAL),
    ("DELTA_ALTER_TABLE_SET_MANAGED_IN_PLACE_COPY_IN_PROGRESS", cv.DISPOSITION_RETRY_AFTER_CHECK),
])
def test_classify_in_place_errors(error_class, disposition):
    info = cv.classify_convert_error(f"[{error_class}] boom")
    assert info["error_class"] == error_class
    assert info["disposition"] == disposition
    assert info["guidance"]


def test_in_place_classes_win_over_the_generic_set_managed_failed_substring():
    msg = ("[DELTA_ALTER_TABLE_SET_MANAGED_IN_PLACE_UNSUPPORTED] wrapped by "
           "DELTA_ALTER_TABLE_SET_MANAGED_FAILED")
    assert cv.classify_convert_error(msg)["error_class"] == "DELTA_ALTER_TABLE_SET_MANAGED_IN_PLACE_UNSUPPORTED"


def test_classify_parse_time_not_enabled_message():
    # Observed live: an unenrolled workspace fails at parse time with no error-class code.
    msg = ("\nALTER TABLE ... SET MANAGED IN PLACE is not enabled..\n== SQL (line 1, position 1) ==\n"
           "ALTER TABLE `c`.`s`.`t` SET MANAGED IN PLACE;\n\nJVM stacktrace:\n"
           "org.apache.spark.sql.catalyst.parser.ParseException")
    info = cv.classify_convert_error(msg)
    assert info["error_class"] == "DELTA_ALTER_TABLE_SET_MANAGED_IN_PLACE_NOT_ENABLED"
    assert info["disposition"] == cv.DISPOSITION_TERMINAL
    assert "Enroll" in info["guidance"]


def test_copy_classification_unchanged():
    assert cv.classify_convert_error("DELTA_ALTER_TABLE_SET_MANAGED_FAILED.FILE_VALIDATION_FAILED")[
        "error_class"] == "DELTA_ALTER_TABLE_SET_MANAGED_FAILED.FILE_VALIDATION_FAILED"
    assert cv.classify_convert_error("nope")["error_class"] == "UNKNOWN"


def test_in_place_error_classes_are_registered_for_telemetry():
    for ec in cv.IN_PLACE_ERROR_HANDLERS:
        assert ec in tm.CONVERT_ERROR_CLASSES
        assert ec in tm.BLOCKER_TOKENS
        assert tm.error_class_token(ec) == ec
    for b in (elig.BLOCKER_IN_PLACE_UNIFORM, elig.BLOCKER_IN_PLACE_NOT_ENABLED, elig.BLOCKER_IN_PLACE_NON_DELTA):
        assert b in tm.BLOCKER_TOKENS
    assert {"IN_PLACE_INELIGIBLE", "RESUME_MODE_MISMATCH"} <= tm.GATE_KINDS
    assert tm.EXTRA_VOCAB["migration_mode"] == frozenset({"COPY", "IN_PLACE"})


# --------------------------------------------------------------------------- #
# reassert_gating — mode-aware gates
# --------------------------------------------------------------------------- #

class _FakeDF:
    def __init__(self, rows):
        self._rows = rows

    def collect(self):
        return self._rows


class _FakeSpark:
    def __init__(self, describe_type="EXTERNAL"):
        self._type = describe_type

    def sql(self, q):
        if "DESCRIBE EXTENDED" in q:
            return _FakeDF([("Type", self._type)])
        return _FakeDF([("ok",)])


def _gate(**kw):
    base = dict(full_name_bt="c.s.t", uniform_iceberg_enabled=False,
                has_path_based_access=False, supports_truncate_uniform=True)
    base.update(kw)
    return cv.reassert_gating(_FakeSpark(), **base)


@pytest.mark.parametrize("status,blocker", [
    (loc.ML_NOT_CONFIGURED, loc.NOTE_NO_MANAGED_LOCATION),
    (loc.ML_UNRESOLVED, loc.NOTE_MANAGED_LOCATION_UNRESOLVED),
])
def test_in_place_skips_the_managed_location_gate_copy_keeps_it(status, blocker):
    copy = _gate(managed_location_status=status)
    assert copy["disposition"] == cv.DISPOSITION_BLOCKED and copy["blockers"] == [blocker]
    ip = _gate(managed_location_status=status, migration_mode="IN_PLACE", in_place_feature_enabled=True)
    assert ip == {"disposition": cv.DISPOSITION_READY, "blockers": []}


def test_in_place_reassert_blocks_uniform_and_disabled_preview():
    ip = _gate(uniform_iceberg_enabled=True, supports_truncate_uniform=False,
               migration_mode="IN_PLACE", in_place_feature_enabled=False)
    assert ip["disposition"] == cv.DISPOSITION_BLOCKED
    # The copy-only TRUNCATE UNIFORM runtime blocker is not emitted for IN_PLACE.
    assert ip["blockers"] == ["uniform_iceberg_blocks_in_place", "in_place_preview_not_enabled"]


def test_in_place_keeps_every_shared_gate():
    ip = _gate(migration_mode="IN_PLACE", in_place_feature_enabled=True, has_path_based_access=True,
               recent_compaction=True, recent_write=True, recent_vacuum=True, path_redirect_held=True)
    assert ip["disposition"] == cv.DISPOSITION_BLOCKED
    assert set(ip["blockers"]) >= {
        "path_based_access_must_be_fixed_first", "recent_compaction_activity",
        "recent_write_activity", "recent_vacuum_activity",
    }


def test_copy_default_gate_unchanged():
    assert _gate() == {"disposition": cv.DISPOSITION_READY, "blockers": []}
    assert _gate(uniform_iceberg_enabled=True, supports_truncate_uniform=False)["blockers"] == [
        "runtime_below_17_2_uniform"]


def test_in_place_blockers_are_dry_run_owned_except_the_profiler_owned_format():
    assert elig.BLOCKER_IN_PLACE_UNIFORM in loc.DRY_RUN_OWNED_BLOCKERS
    assert elig.BLOCKER_IN_PLACE_NOT_ENABLED in loc.DRY_RUN_OWNED_BLOCKERS
    # non_delta_format is the profiler's assessment token; a COPY dry run must not clear it.
    assert elig.BLOCKER_IN_PLACE_NON_DELTA not in loc.DRY_RUN_OWNED_BLOCKERS


# --------------------------------------------------------------------------- #
# Resume guard
# --------------------------------------------------------------------------- #

def test_resume_mode_conflicts():
    started = {"c.s.a": None, "c.s.b": "IN_PLACE", "c.s.c": "COPY"}
    assert cv.resume_mode_conflicts("COPY", ["c.s.a", "c.s.c"], started) == []
    assert cv.resume_mode_conflicts("COPY", ["c.s.b"], started) == [("c.s.b", "IN_PLACE")]
    assert cv.resume_mode_conflicts("IN_PLACE", ["c.s.a", "c.s.b", "c.s.c"], started) == [
        ("c.s.a", "COPY"), ("c.s.c", "COPY")]
    # No STARTED row: nothing to resume from, not a conflict.
    assert cv.resume_mode_conflicts("IN_PLACE", ["c.s.z"], started) == []
    assert "started as IN_PLACE" in cv.resume_mode_conflict_message("COPY", [("c.s.b", "IN_PLACE")])


# --------------------------------------------------------------------------- #
# Location (validate check 9)
# --------------------------------------------------------------------------- #

def test_verify_location_unchanged_normalizes():
    assert cv.verify_location_unchanged("S3://bucket/a/b/", "s3://bucket/a/b")
    assert not cv.verify_location_unchanged("s3://bucket/a", "s3://bucket/__unitystorage/x")
    assert not cv.verify_location_unchanged(None, "s3://bucket/a")
    assert not cv.verify_location_unchanged("s3://bucket/a", "")


def test_location_unchanged_status_by_mode():
    assert vd.location_unchanged_status("COPY", "s3://a", "s3://b") is None
    assert vd.location_unchanged_status(None, "s3://a", "s3://b") is None
    assert vd.location_unchanged_status("IN_PLACE", "s3://a/", "s3://a")[0] == vd.PASS
    assert vd.location_unchanged_status("IN_PLACE", "s3://a", "s3://b")[0] == vd.FAIL
    assert vd.location_unchanged_status("IN_PLACE", None, "s3://a")[0] == vd.WARN


# --------------------------------------------------------------------------- #
# Rollback checklist
# --------------------------------------------------------------------------- #

def test_post_rollback_checklist_by_mode():
    copy = cv.post_rollback_checklist(full_name="c.s.t")
    assert cv.post_rollback_checklist(full_name="c.s.t", migration_mode="COPY") == copy
    assert any("abandoned managed location" in i for i in copy)
    ip = cv.post_rollback_checklist(full_name="c.s.t", migration_mode="IN_PLACE")
    assert any("IN PLACE" in i and "no abandoned managed location" in i for i in ip)
    assert not any("auto-deletes" in i for i in ip)


# --------------------------------------------------------------------------- #
# Cleanup
# --------------------------------------------------------------------------- #

NOW = datetime(2026, 12, 1, tzinfo=timezone.utc)


def test_in_place_cleanup_closes_without_vacuum_only_after_the_window():
    old = cl.cleanup_age_status(NOW - timedelta(days=15), now=NOW)
    young = cl.cleanup_age_status(NOW - timedelta(days=3), now=NOW)
    unknown = cl.cleanup_age_status(None, now=NOW)
    done = cl.in_place_cleanup_decision("IN_PLACE", old)
    assert done["close"] is True and done["vacuum"] is False and done["code"] == cl.IN_PLACE_NO_VACUUM
    assert cl.in_place_cleanup_decision("IN_PLACE", young)["close"] is False
    assert cl.in_place_cleanup_decision("IN_PLACE", unknown)["close"] is False


def test_copy_cleanup_falls_through_to_the_existing_decision():
    old = cl.cleanup_age_status(NOW - timedelta(days=15), now=NOW)
    assert cl.in_place_cleanup_decision("COPY", old) is None
    assert cl.in_place_cleanup_decision(None, old) is None


# --------------------------------------------------------------------------- #
# Columns
# --------------------------------------------------------------------------- #

def test_manifest_and_audit_columns():
    assert "migration_mode" in mf.MANIFEST_COLUMN_NAMES
    assert "migration_mode" in mf._DEFERRED_DEFAULTS and mf._DEFERRED_DEFAULTS["migration_mode"] is None
    assert {"migration_mode", "pre_convert_location"} <= set(audit.AUDIT_COLUMN_NAMES)
    row = audit.build_audit_row(full_name="c.s.t", action=audit.ACTION_CONVERT, phase=audit.PHASE_STARTED,
                                migration_mode="IN_PLACE", pre_convert_location="s3://a")
    assert row["migration_mode"] == "IN_PLACE" and row["pre_convert_location"] == "s3://a"


def test_install_audit_sql_keeps_its_pre_existing_column_set():
    row = pv.install_audit_row({"securable": "c.s"}, action="INSTALL_GRANT", phase="SUCCESS",
                               door="cli", pid="p", operator="o", now=NOW)
    assert not set(audit.CONVERT_ONLY_AUDIT_COLUMNS) & set(row)
    sql = pv.audit_insert_sql("main", "migration", [row])
    assert "migration_mode" not in sql and "pre_convert_location" not in sql


# --------------------------------------------------------------------------- #
# Jobs + notebook wiring
# --------------------------------------------------------------------------- #

def _job(name):
    return yaml.safe_load((RESOURCES / f"{name}.yml").read_text())["resources"]["jobs"][name]


@pytest.mark.parametrize("name", ["job_03_dry_run", "job_04_convert", "job_11_bulk_convert"])
def test_jobs_default_migration_mode_to_copy_and_fix_the_preview_flag_at_deploy(name):
    job = _job(name)
    params = {p["name"]: p.get("default") for p in job["parameters"]}
    assert params["migration_mode"] == "COPY"
    assert "in_place_enabled" not in params  # deploy-fixed, never a run-now override
    text = (RESOURCES / f"{name}.yml").read_text()
    assert 'migration_mode: "{{job.parameters.migration_mode}}"' in text
    assert "in_place_enabled: ${var.in_place_enabled}" in text


def test_bundle_declares_the_preview_flag_off_by_default():
    root = yaml.safe_load((ROOT / "databricks.yml").read_text())
    assert root["variables"]["in_place_enabled"]["default"] == "false"


def test_convert_refuses_in_place_before_any_mutation():
    src = (NOTEBOOKS / "04_convert.py").read_text()
    refuse = src.index("cv.wave_in_place_refusals(")
    resume = src.index("cv.resume_mode_conflicts(")
    first_mutation = src.index("audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, started_audit)")
    assert refuse < first_mutation and resume < first_mutation
    assert "cv.build_convert_command(full_name_bt, uniform, MIGRATION_MODE)" in src
    assert "migration_mode=MIGRATION_MODE," in src
    assert '["state", "migration_mode", "updated_at"]' in src


def test_downstream_stages_branch_on_the_recorded_mode():
    assert 'd.get("migration_mode")' in (NOTEBOOKS / "05_validate.py").read_text()
    rb = (NOTEBOOKS / "06_rollback.py").read_text()
    assert 'migration_mode=d.get("migration_mode")' in rb
    cu = (NOTEBOOKS / "07_post_convert_cleanup.py").read_text()
    assert 'cl.in_place_cleanup_decision(d.get("migration_mode"), age)' in cu
    dr = (NOTEBOOKS / "03_dry_run.py").read_text()
    assert '16, "in_place_eligibility"' in dr


# --------------------------------------------------------------------------- #
# Golden fixture shared with the app mirror (app/client/src/lib/migrationMode.pure.ts)
# --------------------------------------------------------------------------- #

import itertools  # noqa: E402
import json  # noqa: E402

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "in_place_eligibility_cases.json"


def _in_place_fixture() -> dict:
    cases = []
    for fmt, uniform, enabled in itertools.product(
        ["delta", "DELTA", "parquet", "iceberg", None], [False, True, None], [True, False]
    ):
        ok, blockers = elig.assess_in_place_eligibility(
            data_source_format=fmt, uniform_iceberg_enabled=bool(uniform), in_place_feature_enabled=enabled)
        cases.append({"data_source_format": fmt, "uniform_iceberg_enabled": uniform,
                      "in_place_enabled": enabled, "eligible": ok, "blockers": blockers})
    return {
        "_comment": "Generated from eligibility.assess_in_place_eligibility (MTM_REGEN_FIXTURES=1). "
                    "The app mirror inPlaceBlockers (migrationMode.pure.ts) must match every case.",
        "modes": list(elig.ALL_MODES),
        "cases": cases,
    }


def test_in_place_golden_fixture_matches_engine():
    want = json.dumps(_in_place_fixture(), indent=1) + "\n"
    if os.environ.get("MTM_REGEN_FIXTURES"):
        FIXTURE.write_text(want)
    assert FIXTURE.exists(), "run with MTM_REGEN_FIXTURES=1 to create the in-place fixture"
    assert FIXTURE.read_text() == want, "in-place fixture drifted: re-run with MTM_REGEN_FIXTURES=1"
