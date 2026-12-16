"""R02: the accelerator's UTC policy, independent of Spark and the wall clock."""

import json
from datetime import date, datetime, timedelta, timezone, tzinfo
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from migration import cleanup, convert, recovery


CASES = json.loads((Path(__file__).parent / "fixtures/recovery_age_cases.json").read_text())
START = datetime(2026, 1, 1, tzinfo=timezone.utc)


@pytest.mark.parametrize("delta_us, expected", [
    (-1_000_000, (True, False)), (-1, (True, False)),
    (0, (False, False)),
    (1, (False, True)), (1_000_000, (False, True)),
])
def test_no_overlap_at_1209600_seconds(delta_us, expected):
    now = START + timedelta(seconds=1_209_600, microseconds=delta_us)
    rollback = convert.rollback_window_status(START, now)
    sweep = cleanup.cleanup_age_status(START, now)
    assert (rollback["allowed"], sweep["eligible"]) == expected
    assert rollback.keys() == {"allowed", "days_elapsed", "reason"}
    assert sweep.keys() == {"eligible", "days_elapsed", "reason"}
    # The two-decimal display value must not decide either permission.
    assert rollback["days_elapsed"] == sweep["days_elapsed"] == 14.0


@pytest.mark.parametrize("case", CASES, ids=lambda c: c["id"])
def test_shared_age_policy(case):
    result = recovery.age_permissions(case["start"], case["end"], case["now"])
    assert result["rollback"] is case["rollback"]
    assert result["cleanup"] is case["cleanup"]
    assert result["disposition"] == case["disposition"]
    assert result["reason"] == case["reason"]
    assert not (result["rollback"] and result["cleanup"])
    assert result["evaluated_at"] == recovery.utc(case["now"])
    if case["disposition"] == "UNVERIFIABLE":
        assert result["rollback_deadline"] is result["cleanup_deadline"] is None
    else:
        assert result["rollback_deadline"] == recovery.utc(case["start"]) + timedelta(hours=336)
        assert result["cleanup_deadline"] == recovery.utc(case["end"]) + timedelta(hours=336)
    for key in ("evaluated_at", "rollback_deadline", "cleanup_deadline"):
        assert result[key] is None or result[key].tzinfo is timezone.utc


@pytest.mark.parametrize("naive", [datetime(2026, 1, 1), "2026-01-01 00:00:00"])
def test_only_explicit_legacy_utc_proof_accepts_naive(naive):
    assert recovery.utc(naive) is None
    assert recovery.utc(naive, legacy_utc="false") is None
    proven = recovery.utc(naive, legacy_utc=True)
    assert proven == START
    assert recovery.age_permissions(proven, proven, START)["rollback"]


def test_legacy_proof_never_overwrites_an_explicit_offset():
    assert recovery.utc("2025-12-31T17:00:00-07:00", legacy_utc=True) == START
    assert recovery.utc(START.astimezone(timezone(timedelta(hours=8)))) == START


@pytest.mark.parametrize("value", [
    None, "", 0, True, date(2026, 1, 1), "2026-01-01", "not a date",
    "2026-02-30T00:00:00Z", "2026-01-01T00:00:00+01:60", "2026-01-01T00:00:00.0000001Z",
    "0001-01-01T00:00:00+01:00", "2026-01-01T00:00:00-00:00", datetime(2026, 1, 1, tzinfo=tzinfo()),
    datetime(2026, 3, 8, 2, 30, tzinfo=ZoneInfo("America/Chicago")),  # skipped at spring-forward
])
def test_invalid_timestamps_are_not_proof(value):
    assert recovery.utc(value, legacy_utc=True) is None
    for times in [(value, START, START), (START, value, START), (START, START, value)]:
        result = recovery.age_permissions(*times)
        assert not result["rollback"] and not result["cleanup"]
        assert result["rollback_deadline"] is result["cleanup_deadline"] is None


def test_unrepresentable_deadline_proves_neither_permission():
    last = datetime.max.replace(tzinfo=timezone.utc)
    result = recovery.age_permissions(last, last, last)
    assert not result["rollback"] and not result["cleanup"]
    assert result["rollback_deadline"] is result["cleanup_deadline"] is None


@pytest.mark.parametrize("month, rollback, cleanup", [(3, True, False), (11, False, True)])
def test_fourteen_local_days_are_not_336_hours_across_dst(month, rollback, cleanup):
    central = ZoneInfo("America/Chicago")
    start = datetime(2026, month, 1, tzinfo=central)
    result = recovery.age_permissions(start, start, start + timedelta(days=14))
    assert result["rollback"] is rollback
    assert result["cleanup"] is cleanup


def test_explicit_fall_back_offsets_are_distinct_instants():
    first = datetime(2026, 11, 1, 1, 30, tzinfo=ZoneInfo("America/Chicago"), fold=0)
    second = first.replace(fold=1)
    result = recovery.age_permissions(first, second, "2026-11-15T07:00:00Z")
    assert result["reason"] == "uncertainty_gap"
    assert result["cleanup_deadline"] - result["rollback_deadline"] == timedelta(hours=1)
