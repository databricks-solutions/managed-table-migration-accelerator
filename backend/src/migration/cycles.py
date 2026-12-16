"""Conversion facts anchored to the manifest cycle, not a latest-by-time lookup."""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from . import audit, eligibility, manifest, recovery

_MATCH = ("operation_id", "uc_table_id", "plan_run_id", "wave_id", "runtime_version", "sql_command")
_SNAPSHOT = ("pre_convert_version", "pre_convert_num_files", "pre_convert_size_bytes")
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _text(value):
    return isinstance(value, str) and value and value == value.strip()


def instant(micros):
    """Never interpret a naive timestamp returned in a Spark driver's local zone."""
    try:
        return _EPOCH + timedelta(microseconds=micros) if type(micros) is int else None
    except OverflowError:
        return None


def live_identity(workspace, name, expected_type):
    table = workspace.tables.get(full_name=name)
    kind = getattr(table.table_type, "value", table.table_type)
    if (table.full_name != name or kind != expected_type or not _text(table.table_id)
            or expected_type not in ("EXTERNAL", "MANAGED")):
        raise ValueError(f"UC table identity or type is not proven for {name}")
    return table.table_id


def require_live(workspace, full_name, proof, expected_type):
    if (not proof or proof.get("full_name") != full_name
            or live_identity(workspace, full_name, expected_type) != proof.get("uc_table_id")):
        raise ValueError(f"UC object identity changed or unavailable for {full_name}; inspect before continuing")


def new_cycle(workspace, name, snapshot):
    if not all(type(snapshot.get(k)) is int and snapshot[k] >= 0 for k in ("version", "num_files", "size_bytes")):
        raise ValueError(f"Incomplete original Delta snapshot for {name}")
    return dict(full_name=name, conversion_cycle_id=uuid4().hex, uc_table_id=live_identity(workspace, name, "EXTERNAL"))


def require_conversion_receipts(spark, catalog, schema, intents, outcomes=()):
    """A successful append alone proves neither completeness nor uniqueness."""
    from .lifecycle import ClaimConflict

    expected = {r["full_name"]: [r] for r in intents}
    for result in outcomes:
        expected[result["full_name"]].append(result)
    by_name = defaultdict(list)
    for row in read_events(spark, catalog, schema, expected):
        by_name[row["full_name"]].append(row)
    for name, wanted in expected.items():
        intent = wanted[0]
        history = by_name[name]
        cycle = intent["conversion_cycle_id"]
        stored = [r for r in history if r["conversion_cycle_id"] == cycle
                  or r["operation_id"] == intent["operation_id"]]
        # created_at is returned in driver local time. The two command bounds
        # are projected as exact UTC microseconds by read_events.
        if (len(stored) != len(wanted)
                or any(r.get("audit_id_count", 1) != 1 for r in stored)
                or any(not any(all(r[k] == v for k, v in item.items() if k != "created_at")
                               for r in stored) for item in wanted)
                or (len(wanted) == 2 and wanted[1]["phase"] == audit.PHASE_SUCCESS
                    and not proven_cycle(name, cycle, history))):
            raise ClaimConflict(f"{name}: missing or conflicting conversion receipt; inspect the attempt")


def proven_cycle(name, cycle, events):
    """Only one matching command and positive verification may establish both bounds."""
    parts = name.split(".") if _text(name) else []
    if len(parts) != 3 or not all(map(_text, parts)) or not _text(cycle):
        return None
    events = list(events)
    if any(isinstance(e.get("full_name"), str) and e["full_name"].lower() == name.lower()
           and e["full_name"] != name for e in events):
        return None
    rows = [e for e in events if e.get("full_name") == name and e.get("action") == audit.ACTION_CONVERT]
    current = [e for e in rows if e.get("conversion_cycle_id") == cycle]
    if len(current) != 2 or {r.get("phase") for r in current} != {audit.PHASE_STARTED, audit.PHASE_SUCCESS}:
        return None
    intent, outcome = sorted(current, key=lambda r: r["phase"])
    # A repeated receipt is ambiguous even if a different action or table reused its ID.
    for receipt in current:
        key = receipt.get("audit_id")
        if (not _text(key) or receipt.get("audit_id_count", 1) != 1
                or sum(e.get("audit_id") == key for e in events) != 1):
            return None
    target = manifest.make_full_name(*parts)
    if (not all(_text(intent.get(k)) and intent[k] == outcome.get(k) for k in _MATCH)
            or intent["sql_command"] not in {eligibility.build_convert_command(target, flag) for flag in (False, True)}
            or outcome.get("error_class") not in (None, "") or outcome.get("error_message") not in (None, "")
            or not all(type(intent.get(k)) is int and intent[k] >= 0 for k in _SNAPSHOT)
            or intent.get("from_state") != audit.STATE_DRY_RUN_OK
            or intent.get("to_state") != audit.STATE_CONVERTING
            or outcome.get("from_state") != audit.STATE_CONVERTING
            or outcome.get("to_state") != audit.STATE_CONVERTED):
        return None
    start = recovery.utc(intent.get("start_time"))
    dispatch = recovery.utc(outcome.get("start_time"))
    end = recovery.utc(outcome.get("end_time"))
    if not (start and dispatch and end and start <= dispatch <= end):
        return None
    for other in rows:
        if other.get("conversion_cycle_id") != cycle and other.get("phase") == audit.PHASE_SUCCESS:
            other_end = recovery.utc(other.get("end_time"))
            if other_end is None or other_end >= start:
                return None
    return dict(full_name=name, conversion_cycle_id=cycle, start_time=start, end_time=end,
                **{k: intent[k] for k in (*_MATCH, *_SNAPSHOT)})


def read_events(spark, catalog, schema, names):
    """Read all cycles before historical filtering. Bind names and retain exact UTC precision."""
    names = set(names)
    if not names:
        return []
    fqn = audit.audit_log_fqn(catalog, schema)
    rows = spark.sql(
        f"SELECT *, unix_micros(start_time) AS start_us, unix_micros(end_time) AS end_us "
        f"FROM (SELECT *, count(*) OVER (PARTITION BY audit_id) AS audit_id_count FROM {fqn}) a "
        f"WHERE lower(full_name) IN ({','.join('lower(?)' for _ in names)}) "
        "AND action IN ('CONVERT','ROLLBACK','RECONCILE','CLEANUP')", args=sorted(names)).collect()
    if len({n.lower() for n in names}) != len(names) or any(r["full_name"] not in names for r in rows):
        raise ValueError("Ambiguous audit membership: table name spelling differs")
    return [dict(r.asDict(), start_time=instant(r["start_us"]), end_time=instant(r["end_us"])) for r in rows]


def read_cycles(spark, catalog, schema, names):
    names = set(names)
    if not names:
        return {}
    fqn = manifest.manifest_fqn(catalog, schema)
    rows = spark.sql(f"SELECT full_name, conversion_cycle_id FROM {fqn} "
                     f"WHERE lower(full_name) IN ({','.join('lower(?)' for _ in names)})", args=sorted(names)).collect()
    keys = {r["full_name"]: r["conversion_cycle_id"] for r in rows}
    if len(keys) != len(rows) or keys.keys() != names or len({n.lower() for n in names}) != len(names):
        raise ValueError("Incomplete or duplicate cycle membership")
    by_name = defaultdict(list)
    for event in read_events(spark, catalog, schema, names):
        by_name[event["full_name"]].append(event)
    return {name: proof for name, key in keys.items() if (proof := proven_cycle(name, key, by_name[name]))}
