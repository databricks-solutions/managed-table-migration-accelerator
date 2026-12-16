"""E02: a bounded result must still cover each enabled history window."""

import calendar
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock

import pytest

from migration import eligibility, recency_evidence as recency, windowing


NOW = datetime(2026, 12, 13, 12, 30, 0, 123456, tzinfo=timezone.utc)
TABLE = "`c`.`s`.`t`"
WINDOWS = dict(now=NOW, optimize_minutes=120, write_minutes=5, vacuum_minutes=120)
UNKNOWN = dict(compaction=None, write=None, vacuum=None)
NO_RECORD = recency.VacuumHistory.NO_RECORDED_ACTIVITY
NO_HITS = dict(compaction=False, write=False, vacuum=NO_RECORD)
US = timedelta(microseconds=1)


def _row(version, operation="SET TBLPROPERTIES", timestamp=NOW):
    return dict(version=version, operation=operation, timestamp=timestamp)


def _micros(ts):
    return calendar.timegm(ts.utctimetuple()) * 1_000_000 + ts.microsecond


class Row(dict):
    def asDict(self):
        return dict(self)


class Frame:
    """Execute the reader's selectExpr projections locally, including its window functions."""

    def __init__(self, spark, rows):
        self.spark = spark
        self.rows = rows
        self.dtypes = spark.dtypes
        self.query = "SELECT * FROM history"

    def selectExpr(self, *expressions):
        projection = ", ".join(expressions).replace("r'(?U)", "'")
        self.query = f"SELECT {projection} FROM ({self.query})"
        return self

    def take(self, n):
        with closing(sqlite3.connect(":memory:")) as db:
            db.row_factory = sqlite3.Row
            db.create_function("unix_micros", 1, lambda s: _micros(datetime.fromisoformat(s)) if s else None)
            db.create_function("regexp_replace", 3, lambda s, p, r: re.sub(p, r, s) if s else s)
            db.execute("CREATE TABLE history (version, operation, timestamp)")
            for row in self.rows:
                ts = row.get("timestamp")
                stamp = ts.isoformat() if isinstance(ts, datetime) else ts
                db.execute("INSERT INTO history VALUES (?, ?, ?)", (row.get("version"), row.get("operation"), stamp))
            result = [Row(r) for r in db.execute(self.query)]
        self.spark.fetches.append((n, result))
        return result[:n]


class Spark:
    def __init__(self, rows, latest=None):
        self.rows = rows
        self.latest = latest
        self.by_limit = {}
        self.dtypes = [("operation", "string"), ("timestamp", "timestamp"), ("version", "bigint")]
        self.queries = []
        self.fetches = []
        self.conf = Mock()

    def sql(self, query):
        self.queries.append(query)
        match = re.search(r"\bLIMIT (\d+)$", query, re.I)
        limit = int(match[1]) if match else None
        rows = self.by_limit.get(limit, self.rows)
        if limit == 1 and self.latest is not None:
            rows = self.latest  # Deliberately malformed or changing final tip.
        elif not isinstance(rows, Exception):
            rows = rows[:limit]  # Delta returns the newest versions first, even on a timestamp tie.
        if isinstance(rows, Exception):
            raise rows
        return Frame(self, rows)


def _read(rows, *, latest=None, **overrides):
    return recency.read_activity(Spark(rows, latest), TABLE, **{**WINDOWS, **overrides})


@pytest.mark.parametrize("operation,kind", [
    ("OPTIMIZE", "compaction"), ("VACUUM START", "vacuum"), ("MERGE", "write"),
])
def test_recent_commit_at_position_51(operation, kind):
    rows = [_row(v) for v in range(50, 0, -1)] + [_row(0, operation, NOW - timedelta(minutes=1))]
    spark = Spark(rows)
    assert recency.read_activity(spark, TABLE, **WINDOWS)[kind] is True
    assert spark.queries == [f"DESCRIBE HISTORY {TABLE} LIMIT {n}" for n in (32, 64, 1)]
    assert len(spark.fetches) == 3
    assert all(n <= 2 and len(result) == 1 for n, result in spark.fetches)
    assert all("version" not in rows[0] for _, rows in spark.fetches[:-1])


@pytest.mark.parametrize("offset", [-US, timedelta(0), US])
def test_cutoff_tie_at_prefix_end_does_not_hide_position_51(offset):
    cutoff = NOW - timedelta(minutes=120)
    rows = [_row(v, timestamp=max(cutoff, cutoff + offset)) for v in range(51, 1, -1)]
    rows += [_row(1, "OPTIMIZE", cutoff + offset), _row(0, timestamp=cutoff - 2 * US)]
    spark = Spark(rows)
    result = recency.read_activity(spark, TABLE, **WINDOWS)
    assert result == dict(NO_HITS, compaction=offset >= timedelta(0))
    assert spark.queries == [f"DESCRIBE HISTORY {TABLE} LIMIT {n}" for n in (32, 64, 1)]


def test_stop_before_unneeded_history_but_not_before_longest_enabled_window():
    rows = [_row(v, timestamp=NOW - timedelta(minutes=6)) for v in range(200, 0, -1)]
    rows[50]["operation"] = "VACUUM END"
    rows[51]["timestamp"] = NOW - timedelta(minutes=121)
    for row in rows[52:]:
        row["timestamp"] = NOW - timedelta(days=1)
    rows[-1]["timestamp"] = None  # Unneeded rows should not enter the Spark sort.
    short = Spark(rows)
    assert recency.read_activity(short, TABLE, now=NOW, optimize_minutes=0, write_minutes=5,
                                 vacuum_minutes=0) == dict(NO_HITS, vacuum=False)
    assert short.queries == [f"DESCRIBE HISTORY {TABLE} LIMIT {n}" for n in (32, 1)]
    long = Spark(rows)
    assert recency.read_activity(long, TABLE, **WINDOWS) == dict(NO_HITS, vacuum=True)
    assert long.queries == [f"DESCRIBE HISTORY {TABLE} LIMIT {n}" for n in (32, 64, 1)]


def test_cap_leaves_unproven_long_window_unknown_even_if_older_history_exists():
    rows = [_row(v, timestamp=NOW - timedelta(minutes=6)) for v in range(8192, -1, -1)]
    rows[6]["operation"] = "VACUUM START"
    spark = Spark(rows)
    assert recency.read_activity(spark, TABLE, **WINDOWS) == dict(compaction=None, write=False, vacuum=True)
    limits = [32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 1]
    assert spark.queries == [f"DESCRIBE HISTORY {TABLE} LIMIT {n}" for n in limits]


@pytest.mark.parametrize("next_read", [PermissionError(), [], [_row(99), _row(98)]])
def test_earlier_hit_survives_failed_or_truncated_expansion(next_read):
    rows = [_row(v) for v in range(99, -1, -1)]
    rows[10]["operation"] = "VACUUM START"
    spark = Spark(rows, latest=[_row(100, "STREAMING UPDATE")])
    spark.by_limit[64] = next_read
    assert recency.read_activity(spark, TABLE, **WINDOWS) == dict(UNKNOWN, vacuum=True, write=True)
    assert spark.queries == [f"DESCRIBE HISTORY {TABLE} LIMIT {n}" for n in (32, 64, 1)]


def test_expansion_still_requires_current_tip_and_continuous_versions():
    rows = [_row(v) for v in range(50, -1, -1)]
    assert _read(rows, latest=[_row(51)]) == UNKNOWN
    del rows[32]
    assert _read(rows) == UNKNOWN


@pytest.mark.parametrize("rows", [PermissionError(), [], [_row(0, "OPTIMIZE", None)]])
def test_denied_empty_or_missing_time_is_not_clean(rows):
    assert _read(rows) == UNKNOWN


def test_vacuum_full_scan_without_record_is_not_missing_history_or_proven_absence():
    no_record = _read([_row(0)])["vacuum"]
    assert no_record is not None and no_record is not False and no_record is not True
    assert _read(PermissionError())["vacuum"] is None
    assert _read([_row(1)])["vacuum"] is None
    assert _read([_row(0, "VACUUM START")])["vacuum"] is True


@pytest.mark.parametrize("operation,kind,minutes,outside", [
    ("OPTIMIZE", "compaction", 120, False), ("VACUUM END", "vacuum", 120, NO_RECORD),
    ("STREAMING UPDATE", "write", 5, False),
])
@pytest.mark.parametrize("offset", [-US, timedelta(0), US])
def test_inclusive_microsecond_utc_cutoff(operation, kind, minutes, outside, offset):
    instant = NOW - timedelta(minutes=minutes) + offset
    event = instant.astimezone(timezone(timedelta(hours=-7)))
    now = NOW.astimezone(timezone(timedelta(hours=5, minutes=30)))
    rows = [_row(1), _row(0, operation, event)]
    assert _read(rows, now=now)[kind] is (outside if offset < timedelta(0) else True)


@pytest.mark.parametrize("operation", sorted(
    eligibility.COMPACTION_OPERATIONS | eligibility.VACUUM_OPERATIONS | set(windowing._WRITE_OPERATIONS)
) + ["SET TBLPROPERTIES", "RESTORE"])
def test_aggregate_matches_existing_classifiers(operation):
    op = "\t " + operation.lower() + " extra"
    assert _read([_row(1), _row(0, op)]) == {
        "compaction": eligibility.is_compaction_operation(op),
        "write": windowing.is_write_operation(op),
        "vacuum": True if eligibility.is_vacuum_operation(op) else NO_RECORD,
    }


def test_no_enabled_check_needs_no_history():
    spark = Spark(PermissionError())
    assert recency.read_activity(spark, TABLE, now=NOW, optimize_minutes=0, write_minutes=0,
                                 vacuum_minutes=0) == dict(compaction=False, write=False, vacuum=False)
    assert spark.queries == []


def test_disabled_checks_are_independent_of_positive_and_unavailable_checks():
    assert _read([_row(2, "OPTIMIZE"), _row(1, "VACUUM START"), _row(0, "WRITE")],
                 optimize_minutes=0, vacuum_minutes=0) == dict(compaction=False, write=True, vacuum=False)
    assert _read(PermissionError(), write_minutes=0) == dict(compaction=None, write=False, vacuum=None)
    assert _read([_row(0)], vacuum_minutes=0) == dict(compaction=False, write=False, vacuum=False)


def test_version_zero_or_witness_before_each_inclusive_cutoff():
    cutoff = NOW - timedelta(minutes=120)
    assert _read([_row(0)]) == NO_HITS
    assert _read([_row(97, timestamp=cutoff - US)]) == NO_HITS
    # An earlier, unavailable commit might share the exact cutoff.
    for t in [cutoff, cutoff + US]:
        assert _read([_row(97, timestamp=t)]) == dict(compaction=None, write=False, vacuum=None)
    assert _read([_row(97)]) == UNKNOWN


def test_gaps_only_invalidate_windows_they_can_intersect():
    old = _row(0, timestamp=NOW - timedelta(days=1))
    assert _read([_row(2), old]) == UNKNOWN
    middle = _row(2, timestamp=NOW - timedelta(minutes=6))
    assert _read([_row(3), middle, old]) == dict(compaction=None, write=False, vacuum=None)
    assert _read([_row(3), middle, old], optimize_minutes=5, write_minutes=120) == {
        "compaction": False, "write": None, "vacuum": None,
    }


@pytest.mark.parametrize("bad", [
    _row(None), _row(-1), _row(0), _row(2), _row(1, None), _row(1, "\t "),
    _row(1, "OPTIMIZE", NOW + US), _row(1, timestamp=None), _row(1, timestamp="not a timestamp"),
])
def test_invalid_commit_never_certifies_clean(bad):
    assert _read([_row(2), bad, _row(0)]) == UNKNOWN


def test_time_reversal_in_version_order_is_not_coverage():
    assert _read([_row(2), _row(1, timestamp=NOW - US), _row(0)]) == UNKNOWN


@pytest.mark.parametrize("latest", [
    [], PermissionError(), [_row(2)], [_row(0)], [_row(None)], [_row(1, timestamp=NOW - US)],
    [_row(1, "RESTORE")], [_row(1), _row(0)],
])
def test_missing_stale_or_inconsistent_latest_version(latest):
    assert _read([_row(1), _row(0)], latest=latest) == UNKNOWN


def test_positive_findings_win_despite_partial_evidence_and_unreadable_tip():
    rows = [_row(9), _row(7, "OPTIMIZE"), _row(6, "VACUUM START"), _row(5, timestamp=None)]
    assert _read(rows, latest=PermissionError()) == dict(compaction=True, write=None, vacuum=True)
    assert _read(rows, latest=[_row(10, "COPY INTO")]) == dict(compaction=True, write=True, vacuum=True)


@pytest.mark.parametrize("malformed", [None, [], {"compaction": False, "write": "0"}])
def test_malformed_aggregate_or_tip_cannot_hide_the_other_positive(malformed):
    spark = Spark([_row(1, "MERGE"), _row(0, "OPTIMIZE")])
    recency.read_activity(spark, TABLE, **WINDOWS)
    summary, tip = (rows[0] for _, rows in spark.fetches)
    bounds = dict(now_us=_micros(NOW), cutoffs={k: _micros(NOW - timedelta(minutes=5)) for k in UNKNOWN})
    assert recency.classify_activity(malformed, tip, **bounds) == dict(UNKNOWN, write=True)
    assert recency.classify_activity(summary, malformed, **bounds) == dict(UNKNOWN, compaction=True, write=True)


def test_missing_version_column_invalidates_negatives_only():
    spark = Spark([_row(1), _row(0, "REORG")])
    spark.dtypes = [field for field in spark.dtypes if field[0] != "version"]
    assert recency.read_activity(spark, TABLE, **WINDOWS) == dict(UNKNOWN, compaction=True)


def test_naive_utc_clock_does_not_round_a_microsecond_into_the_window():
    now = NOW.replace(year=2500, tzinfo=None)
    rows = [_row(1, timestamp=now), _row(0, "INSERT", now - timedelta(minutes=5) - US)]
    assert _read(rows, now=now) == NO_HITS


@pytest.mark.parametrize("column,wrong_type", [
    ("timestamp", "string"), ("timestamp", "timestamp_ntz"), ("operation", "int"), ("version", "double"),
])
def test_history_schema_drift_is_not_silently_coerced(column, wrong_type):
    spark = Spark([_row(0)])
    spark.dtypes = [(name, wrong_type if name == column else typ) for name, typ in spark.dtypes]
    assert recency.read_activity(spark, TABLE, **WINDOWS) == UNKNOWN


@pytest.mark.parametrize("storage", ["aws_s3", "azure_adls"])
@pytest.mark.parametrize("session_setting", [None, False, "true", True])
def test_no_record_does_not_establish_complete_logging_on_either_cloud(storage, session_setting):
    spark = Spark([_row(1), _row(0)])
    spark.conf.get.return_value = session_setting
    table = f"`c`.`s`.`{storage}`"
    assert recency.read_activity(spark, table, **WINDOWS) == NO_HITS
    spark.conf.get.assert_not_called()
    summary, tip = (rows[0] for _, rows in spark.fetches)
    cutoffs = {"vacuum": _micros(NOW - timedelta(minutes=120))}
    assert recency.classify_activity(summary, tip, now_us=_micros(NOW), cutoffs=cutoffs)["vacuum"] is NO_RECORD
    assert recency.classify_activity(summary, {}, now_us=_micros(NOW), cutoffs=cutoffs)["vacuum"] is None
