"""Convert-time activity: prove absence separately for each enabled Delta history window."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from enum import Enum

from . import eligibility, windowing


class VacuumHistory(Enum):
    """A covered history interval is not a guarantee of logging by all clients."""

    NO_RECORDED_ACTIVITY = "NO_RECORDED_ACTIVITY"


_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
# Bound the input to each Spark window, not just the output fetched by Python.
_PREFIX_LIMITS = (32, 64, 128, 256, 512, 1024, 2048, 4096, 8192)
_RULES = {
    "compaction": (eligibility.is_compaction_operation, eligibility.COMPACTION_OPERATIONS),
    "write": (windowing.is_write_operation, windowing._WRITE_OPERATIONS),
    "vacuum": (eligibility.is_vacuum_operation, eligibility.VACUUM_OPERATIONS),
}


def _consistent(summary, latest, now_us):
    """A contiguous but stale history prefix cannot establish a negative."""
    first = summary.get("first_version")
    last = summary.get("last_version")
    ts = summary.get("last_us")
    op = summary.get("last_operation")
    boundary = summary.get("boundary_us")
    count = summary.get("row_count")
    return (
        type(summary.get("invalid")) is int and summary["invalid"] == 0
        and type(first) is int and type(last) is int and 0 <= first <= last
        and type(count) is int and 0 < count <= last - first + 1
        and type(ts) is int and ts <= now_us
        and isinstance(op, str) and bool(op.strip())
        and type(latest.get("version")) is int and latest["version"] == last
        and type(latest.get("ts_us")) is int and latest["ts_us"] == ts
        and latest.get("operation") == op
        and "boundary_us" in summary
        and ((boundary is None and first == 0 and count == last + 1)
             or (type(boundary) is int and boundary <= ts))
    )


def _hit(count):
    return type(count) is int and count > 0


def classify_activity(summary, latest, *, now_us, cutoffs):
    """Classify enabled checks from one aggregate and a separate latest commit.

    The newest break in version continuity bounds how far back we can see. Its
    timestamp must be *before* the cutoff: a missing commit could share that
    timestamp. No break means history goes all the way to version zero.

    Neither S3 nor ADLS defaults prove coverage across clients for the interval.
    """
    summary = summary if isinstance(summary, dict) else {}
    latest = latest if isinstance(latest, dict) else {}
    consistent = _consistent(summary, latest, now_us)
    ts, op = latest.get("ts_us"), latest.get("operation")
    result = {}
    for kind, cutoff in cutoffs.items():
        matches, _ = _RULES[kind]
        hits = summary.get(kind)
        latest_hit = type(ts) is int and cutoff <= ts <= now_us and isinstance(op, str) and matches(op)
        if latest_hit or _hit(hits):
            result[kind] = True
        elif (
            consistent and type(hits) is int and hits == 0
            and (summary["boundary_us"] is None or summary["boundary_us"] < cutoff)
        ):
            result[kind] = VacuumHistory.NO_RECORDED_ACTIVITY if kind == "vacuum" else False
        else:
            result[kind] = None
    return result


def _hit_count(kind, cutoff):
    # Same strip/upper + prefix vocabulary as the Python classifiers. No UDF.
    _, prefixes = _RULES[kind]
    predicate = " OR ".join(f"instr(recent_op, '{prefix}') = 1" for prefix in sorted(prefixes))
    return f"count(CASE WHEN ts_us >= {cutoff} AND ({predicate}) THEN 1 END) AS {kind}"


def _summary(history, now_us, cutoffs):
    # Keep the older commits for continuity and cutoff proof, but only classify
    # operations inside the longest enabled window. Never filter out bad rows.
    ordered = history.selectExpr(
        "version", "ts_us", "operation",
        "lag(version) OVER (ORDER BY version) AS prev_version",
        "lag(ts_us) OVER (ORDER BY version) AS prev_us",
        "lead(version) OVER (ORDER BY version) AS next_version",
        r"upper(regexp_replace(operation, r'(?U)^\s+', '')) AS op",
    )
    recent = ordered.selectExpr(
        "*", f"CASE WHEN ts_us BETWEEN {min(cutoffs.values())} AND {now_us} THEN op END AS recent_op",
    )
    return recent.selectExpr(
        "count(*) AS row_count",
        "min(version) AS first_version", "max(version) AS last_version",
        "max(ts_us) AS last_us",
        "max(CASE WHEN next_version IS NULL THEN operation END) AS last_operation",
        "count(CASE WHEN version IS NULL OR version < 0 OR version = prev_version "
        f"OR ts_us IS NULL OR ts_us > {now_us} OR ts_us < prev_us "
        "OR op IS NULL OR op = '' THEN 1 END) AS invalid",
        "max(CASE WHEN version > 0 AND (prev_version IS NULL OR prev_version <> version - 1) "
        "THEN ts_us END) AS boundary_us",
        *(_hit_count(kind, cutoff) for kind, cutoff in cutoffs.items()),
    )


def _read_one(spark, statement, *, now_us, cutoffs=None):
    """Only a scalar aggregate or the independent one-row tip reaches Python."""
    try:
        history = spark.sql(statement)
        types = dict(history.dtypes)
        if types.get("timestamp") != "timestamp" or types.get("operation") != "string":
            return {}
        # A missing version cannot prove continuity, but need not hide a hit.
        version = "version" if types.get("version") == "bigint" else "CAST(NULL AS BIGINT) AS version"
        frame = history.selectExpr(version, "operation", "unix_micros(`timestamp`) AS ts_us")
        if cutoffs:
            frame = _summary(frame, now_us, cutoffs)
        rows = frame.take(2)
        row = rows[0].asDict() if len(rows) == 1 else {}
        return row if isinstance(row, dict) else {}
    except Exception:
        return {}


def read_activity(spark, full_name_bt, *, now, optimize_minutes, write_minutes, vacuum_minutes):
    """True = hit, None = unknown, False = disabled or clear (never an enabled VACUUM).

    VACUUM with complete history and no hit returns a distinct observation.
    Only the conversion policy can combine it with independent live and human evidence.
    """
    windows = dict(compaction=optimize_minutes, write=write_minutes, vacuum=vacuum_minutes)
    result = {k: False if type(v) is int and v == 0 else None for k, v in windows.items()}
    if not isinstance(now, datetime):
        return result
    if now.tzinfo is None:  # Repository convention: naive datetimes are UTC.
        now = now.replace(tzinfo=timezone.utc)
    now_us = (now - _EPOCH) // timedelta(microseconds=1)
    cutoffs = {k: now_us - v * 60_000_000 for k, v in windows.items() if type(v) is int and v > 0}
    if not cutoffs:
        return result

    statement = f"DESCRIBE HISTORY {full_name_bt} LIMIT "
    observed = set()
    for limit in _PREFIX_LIMITS:
        summary = _read_one(spark, f"{statement}{limit}", now_us=now_us, cutoffs=cutoffs)
        observed.update(kind for kind in cutoffs if _hit(summary.get(kind)))
        boundary = summary.get("boundary_us")
        if summary.get("row_count") != limit or summary.get("first_version") == 0:
            break  # No more available rows. This alone never certifies coverage.
        if type(boundary) is int and boundary < min(cutoffs.values()):
            break

    # Never splice prefixes from different snapshots into a proof of absence.
    # Only positives survive a failed expansion or a changed/unreadable tip.
    latest = _read_one(spark, statement + "1", now_us=now_us)
    result.update(classify_activity(summary, latest, now_us=now_us, cutoffs=cutoffs))
    result.update(dict.fromkeys(observed, True))
    return result
