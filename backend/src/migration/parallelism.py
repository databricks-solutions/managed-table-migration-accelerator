"""Parallel-batching logic for bulk convert.

Parallel-safety is a DERIVED property of the plan the wave planner already produced — this
module never changes how tables map to waves. Batches are capped and within-tier. Streaming
and unverified waves stay serial. Other waves must share neither an actual member schema
nor a job or pipeline across maintenance, streaming and writer roles.
"""

from __future__ import annotations

import itertools
import re
from collections import defaultdict
from datetime import datetime
from typing import Iterable, Optional

from . import compaction as _cp
from . import compat as _compat
from . import conductor as _cd
from . import coverage as _cov
from . import eligibility as _elig
from . import executor as _ex
from . import job_schedule as _js
from . import lineage as _lin
from . import manifest as _mf
from . import producer_evidence as _pe
from . import streaming as _st
from . import writers as _wr
from .bulk_decisions import (
    bulk_decisions_view_fqn as bulk_decisions_view_fqn,
    create_bulk_decisions_view_sql as create_bulk_decisions_view_sql,
)

JOB_ACTOR_KIND = "JOB"
STREAM_ATTRIBUTED_TYPES: tuple[str, ...] = ("DLT", "STRUCTURED_STREAMING")
DEFAULT_BULK_MAX_PARALLEL = 4

# Batch ordering mirrors the wave sequence (sequence_waves): pilot -> normal -> streaming ->
# compat -> share -> final_large. Lower rank = earlier campaign; pilot batches always first.
_DEFAULT_TIER_RANK: dict[str, int] = {
    _lin.BUCKET_PILOT: 0,
    _lin.BUCKET_NORMAL: 1,
    _lin.BUCKET_STREAMING: 2,
    _lin.BUCKET_COMPAT: 3,
    _lin.BUCKET_SHARE: 4,
    _lin.BUCKET_FINAL_LARGE: 5,
}


def _i(v) -> int:
    try:
        return int(v)
    except (TypeError, ValueError, OverflowError):
        return 0


def _number(v):
    try:
        return float(v)
    except (TypeError, ValueError, OverflowError):
        return 0.0


def wave_fingerprints(
    wave_plan_rows: Iterable[dict],
    compaction_rows: Iterable[dict],
    stream_rows: Iterable[dict],
    writer_rows: Iterable[dict] = (),
    *,
    unverified_tables: Iterable[str] = (),
    job_actor_kind: str = JOB_ACTOR_KIND,
    stream_types: tuple[str, ...] = STREAM_ATTRIBUTED_TYPES,
) -> list[dict]:
    """One fingerprint per (plan_run_id, wave_id). Pure."""
    resources = defaultdict(set)
    unavailable = set(unverified_tables)
    streaming_tables = set()
    for r in compaction_rows:
        name, kind = r["full_name"], r.get("actor_kind")
        if kind == job_actor_kind and r.get("actor_id"):
            # History has no proven workspace. Match the job in ANY origin, never
            # infer a local identity from an id or from the discovering workspace.
            resources[name].add(("JOB", str(r["actor_id"]), None, "compaction"))
        elif kind not in (_cp.ACTOR_PREDICTIVE_OPTIMIZATION, _cp.ACTOR_NOTEBOOK, _cp.ACTOR_USER):
            # A history PIPELINE actor carries a notebook id, not a pipeline id.
            unavailable.add(name)
    for role, rows, unit_for in (("stream", stream_rows, _ex.required_stream_stop_unit),
                                 ("writer", writer_rows, _ex.required_writer_stop_unit)):
        for r in rows:
            name = r["full_name"]
            if role == "stream":
                streaming_tables.add(name)
                if r.get("type") not in stream_types:
                    continue
            elif r.get("writer_class") in _wr.ADHOC_WRITER_CLASSES:
                continue
            unit = unit_for(r)
            if unit is None:
                unavailable.add(name)
                continue
            namespace = "PIPELINE" if unit["op_kind"] == _ex.OP_STOP_PIPELINE else "JOB"
            resources[name].add((namespace, unit["target_id"], r.get("actor_workspace_id"), role))

    grouped: dict[tuple, dict] = {}
    for w in wave_plan_rows:
        key = (w.get("plan_run_id"), w["wave_id"])
        fp = grouped.get(key)
        if fp is None:
            fp = {
                "plan_run_id": w.get("plan_run_id"), "wave_id": w["wave_id"],
                "wave_order": _i(w.get("wave_order")), "bucket": w.get("bucket"),
                "group_key": w.get("group_key"), "is_streaming": False,
                "schemas": set(), "resources": defaultdict(set), "attribution_unavailable": False,
                "compaction_job_ids": set(), "stream_ids": set(),
                "table_count": 0, "size_bytes": 0, "est_copy_min": 0.0,
                "max_downtime_min": 0.0, "recommended_warehouse": w.get("recommended_warehouse"),
            }
            grouped[key] = fp
        fp["table_count"] += 1
        fp["size_bytes"] += _i(w.get("table_size_bytes"))
        fp["est_copy_min"] += float(w.get("est_data_copy_minutes") or 0.0)
        fp["max_downtime_min"] = max(fp["max_downtime_min"], float(w.get("est_downtime_minutes") or 0.0))
        name = w["full_name"]
        catalog, schema = w.get("catalog"), w.get("schema")
        if not catalog or not schema or name.rpartition(".")[0] != f"{catalog}.{schema}":
            fp["attribution_unavailable"] = True
        else:
            fp["schemas"].add((catalog.casefold(), schema.casefold()))
        if name in unavailable or w.get("bucket") != fp["bucket"] or fp["bucket"] not in _lin.ALL_BUCKETS:
            fp["attribution_unavailable"] = True
        if name in streaming_tables or w.get("has_streaming") or w.get("bucket") == _lin.BUCKET_STREAMING:
            fp["is_streaming"] = True
        for namespace, target, workspace, role in resources.get(name, ()):
            fp["resources"][namespace, target].add((workspace, role))
            if role == "compaction":
                fp["compaction_job_ids"].add(target)
            elif role == "stream":
                fp["stream_ids"].add(target)

    out = []
    for fp in grouped.values():
        fp["schemas"] = frozenset(fp["schemas"])
        fp["resources"] = {k: frozenset(v) for k, v in fp["resources"].items()}
        fp["compaction_job_ids"] = frozenset(fp["compaction_job_ids"])
        fp["stream_ids"] = frozenset(fp["stream_ids"])
        fp["est_copy_min"] = round(fp["est_copy_min"], 2)
        out.append(fp)
    out.sort(key=lambda f: (f["wave_order"], str(f["wave_id"])))
    return out


def _pair_reasons(a: dict, b: dict):
    """One rule for both the conflict graph and the operator explanation."""
    if a["is_streaming"] or b["is_streaming"]:
        yield "streaming_isolated"
    for catalog, schema in a["schemas"] & b["schemas"]:
        yield f"shared_schema:{catalog}.{schema}"
    left, right = a["resources"], b["resources"]
    for key in left.keys() & right.keys():
        namespace, target = key
        for (wa, ra), (wb, rb) in itertools.product(left[key], right[key]):
            if wa is not None and wb is not None and wa != wb:
                continue
            if ra == rb == "compaction":
                yield f"shared_compaction_job:{target}"
            elif ra == rb == "stream":
                yield f"shared_stream:{target}"
            else:
                yield f"shared_{namespace.lower()}:{target}"


def wave_conflict_edges(fingerprints: list[dict]) -> set[frozenset]:
    """Positive conflicts. An unverified wave is independently restricted to serial work."""
    return {frozenset((a["wave_id"], b["wave_id"]))
            for a, b in itertools.combinations(fingerprints, 2) if any(_pair_reasons(a, b))}


def conflict_reasons(fingerprints: list[dict], edges: set[frozenset]) -> dict[str, list[str]]:
    """Per wave_id, the specific, human reasons it conflicts with any peer. Pure."""
    by_id = {f["wave_id"]: f for f in fingerprints}
    reasons: dict[str, set] = {f["wave_id"]: set() for f in fingerprints}
    for f in fingerprints:
        if f["attribution_unavailable"]:
            reasons[f["wave_id"]].add("attribution_unavailable")
        if f["is_streaming"]:
            reasons[f["wave_id"]].add("streaming_isolated")
    for edge in edges:
        a_id, b_id = tuple(edge)
        pair_reasons = set(_pair_reasons(by_id[a_id], by_id[b_id]))
        reasons[a_id].update(pair_reasons)
        reasons[b_id].update(pair_reasons)
    return {wid: sorted(rs) for wid, rs in reasons.items()}


def safe_batches(
    fingerprints: list[dict],
    edges: set[frozenset],
    *,
    max_parallel: int = DEFAULT_BULK_MAX_PARALLEL,
    tier_rank: Optional[dict[str, int]] = None,
) -> list[dict]:
    """Within-tier greedy graph coloring -> ordered, capped, conflict-free batches. Pure."""
    ranks = tier_rank or _DEFAULT_TIER_RANK
    cap = max(1, int(max_parallel))
    adjacency: dict[str, set] = {f["wave_id"]: set() for f in fingerprints}
    for edge in edges:
        a, b = tuple(edge)
        adjacency[a].add(b)
        adjacency[b].add(a)

    # Partition waves by tier, ordered by (tier_rank, wave_order, wave_id).
    tiers: dict[int, list[dict]] = {}
    for f in fingerprints:
        tiers.setdefault(ranks.get(f["bucket"], 99), []).append(f)

    batches: list[dict] = []
    order = 0
    for rank in sorted(tiers):
        members = sorted(tiers[rank], key=lambda f: (f["wave_order"], str(f["wave_id"])))
        serial = {m["wave_id"] for m in members if m["is_streaming"] or m["attribution_unavailable"]}
        colors: list[list[str]] = []   # each color = one batch of mutually non-conflicting waves
        for f in members:
            wid = f["wave_id"]
            placed = False
            if wid not in serial:
                for grp in colors:
                    if grp[0] not in serial and len(grp) < cap and adjacency[wid].isdisjoint(grp):
                        grp.append(wid); placed = True; break
            if not placed:
                colors.append([wid])
        for grp in colors:
            bucket = next(m["bucket"] for m in members if m["wave_id"] == grp[0])
            batches.append({
                "batch_id": f"batch_{order:02d}", "batch_order": order,
                "bucket": bucket, "wave_ids": grp, "parallel_degree": len(grp),
            })
            order += 1
    return batches


def read_wave_fingerprints(spark, catalog, schema, plan_rows, *, logger=print) -> list[dict]:
    """Shared 02/11 Spark edge. Verify the current detail multiset for every wave member.

    Read receipts last: a producer invalidates its receipt before replacing any detail.
    Verified empty is valid only for the discovered set, never proof of inactivity.
    """
    names = [r["full_name"] for r in plan_rows]
    if not names:
        return []
    sources = {
        "compaction": _cp.compaction_sources_fqn(catalog, schema),
        "stream": _st.streaming_plan_fqn(catalog, schema),
        "writer": _wr.writer_sources_fqn(catalog, schema),
    }
    details = {}
    try:
        for kind, fqn in sources.items():
            details[kind] = _pe.read_detail(spark, fqn, _pe.DETAIL_KEYS[kind][1:], names)
        fqn = _mf.manifest_fqn(catalog, schema)
        receipts = _pe.read_detail(spark, fqn, ["operation_id", *(f"producer_{k}" for k in sources)], names)
    except Exception as exc:  # noqa: BLE001 — cannot certify any member after a failed read
        logger(f"Parallel attribution unavailable: {fqn} ({type(exc).__name__}).")
        return wave_fingerprints(plan_rows, [], [], [], unverified_tables=names)

    unavailable = set()
    verified = {kind: [] for kind in sources}
    for name in names:
        publication = receipts.get(name, [])
        for kind, by_table in details.items():
            rows = by_table.get(name, [])
            if (_pe.proven(publication, [name], kind)
                    and _pe.details_match(publication[0], kind, rows)
                    and all(_cov._valid_source(r, kind) for r in rows)):
                verified[kind].extend(rows)
            else:
                unavailable.add(name)
    return wave_fingerprints(plan_rows, verified["compaction"], verified["stream"], verified["writer"],
                             unverified_tables=unavailable)


# --------------------------------------------------------------------------- #
# Control table: wave_parallel_groups (one row per wave, rewritten per plan_run_id)
# --------------------------------------------------------------------------- #

WAVE_PARALLEL_GROUPS_TABLE = "wave_parallel_groups"
WAVE_PARALLEL_GROUPS_COLUMNS: tuple[tuple[str, str], ...] = (
    ("plan_run_id", "STRING"),
    ("wave_id", "STRING"),
    ("wave_order", "INT"),
    ("bucket", "STRING"),
    ("group_key", "STRING"),
    ("batch_id", "STRING"),
    ("batch_order", "INT"),
    ("parallel_degree", "INT"),
    ("blocked_from_parallel", "BOOLEAN"),
    ("conflict_reason", "STRING"),
    ("table_count", "INT"),
    ("size_bytes", "BIGINT"),
    ("est_copy_min", "DOUBLE"),
    ("max_downtime_min", "DOUBLE"),
    ("recommended_warehouse", "STRING"),
    ("computed_at", "TIMESTAMP"),
)
WAVE_PARALLEL_GROUPS_COLUMN_NAMES: tuple[str, ...] = tuple(c for c, _ in WAVE_PARALLEL_GROUPS_COLUMNS)


def wave_parallel_groups_fqn(manifest_catalog: str, manifest_schema: str) -> str:
    return f"{manifest_catalog}.{manifest_schema}.{WAVE_PARALLEL_GROUPS_TABLE}"


def create_wave_parallel_groups_table_sql(manifest_catalog: str, manifest_schema: str) -> str:
    cols = ",\n  ".join(f"{n} {t}" for n, t in WAVE_PARALLEL_GROUPS_COLUMNS)
    return (
        f"CREATE TABLE IF NOT EXISTS "
        f"{wave_parallel_groups_fqn(manifest_catalog, manifest_schema)} (\n  {cols}\n) USING DELTA"
    )


def wave_parallel_groups_struct_type():
    from pyspark.sql.types import (
        BooleanType, DoubleType, IntegerType, LongType, StringType,
        StructField, StructType, TimestampType,
    )
    sql_to_spark = {
        "STRING": StringType(), "BIGINT": LongType(), "INT": IntegerType(),
        "BOOLEAN": BooleanType(), "DOUBLE": DoubleType(), "TIMESTAMP": TimestampType(),
    }
    return StructType([StructField(n, sql_to_spark[t], True) for n, t in WAVE_PARALLEL_GROUPS_COLUMNS])


def build_wave_parallel_group_row(**kwargs) -> dict:
    return {name: kwargs.get(name) for name in WAVE_PARALLEL_GROUPS_COLUMN_NAMES}


def build_parallel_group_rows(
    fingerprints: list[dict],
    batches: list[dict],
    reasons: dict[str, list[str]],
    *,
    plan_run_id: str,
    computed_at,
) -> list[dict]:
    """One typed wave_parallel_groups row per wave. Pure."""
    batch_of: dict[str, dict] = {}
    for b in batches:
        for wid in b["wave_ids"]:
            batch_of[wid] = b
    rows: list[dict] = []
    for f in fingerprints:
        wid = f["wave_id"]
        b = batch_of[wid]
        degree = b["parallel_degree"]
        wave_reasons = reasons.get(wid, [])
        if degree > 1:
            reason = None
        elif wave_reasons:
            reason = "; ".join(wave_reasons)
        else:
            reason = "sole_wave_in_tier"
        rows.append(build_wave_parallel_group_row(
            plan_run_id=plan_run_id, wave_id=wid, wave_order=f["wave_order"],
            bucket=f["bucket"], group_key=f["group_key"], batch_id=b["batch_id"],
            batch_order=b["batch_order"], parallel_degree=degree,
            blocked_from_parallel=(degree == 1), conflict_reason=reason,
            table_count=f["table_count"], size_bytes=f["size_bytes"],
            est_copy_min=f["est_copy_min"], max_downtime_min=f["max_downtime_min"],
            recommended_warehouse=f["recommended_warehouse"], computed_at=computed_at,
        ))
    rows.sort(key=lambda r: (r["batch_order"], r["wave_order"], str(r["wave_id"])))
    return rows


def wave_ids_for_batch(group_rows: Iterable[dict], batch_id: str) -> list[str]:
    """Member wave_ids of one batch_id, de-duplicated, ordered by (wave_order, wave_id). Pure.

    Reads wave_parallel_groups rows (as dicts). Used by 03d to expand a batch selector into the
    exact set of waves to lease — the bulk mirror of the single-wave (plan_run_id, wave_id) path.
    """
    matched = [g for g in group_rows if str(g.get("batch_id")) == str(batch_id)]
    matched.sort(key=lambda g: (_i(g.get("wave_order")), str(g.get("wave_id"))))
    out: list[str] = []
    seen: set = set()
    for g in matched:
        wid = g.get("wave_id")
        if wid is not None and wid not in seen:
            seen.add(wid)
            out.append(wid)
    return out


# --------------------------------------------------------------------------- #
# WS5.0: shared readiness rollup + next-step recommendation (pure, no Spark)
# Consumed identically by the 11_bulk_cockpit notebook and the app bulk screen.
# --------------------------------------------------------------------------- #

STEP_BULK_DRY_RUN = "bulk_dry_run"
STEP_BULK_FREEZE = "bulk_freeze"
STEP_BULK_LEASE = "bulk_lease"
STEP_BULK_CONVERT = "bulk_convert"
STEP_BULK_VALIDATE = "bulk_validate"
STEP_BULK_UNFREEZE = "bulk_unfreeze"
STEP_BULK_RESHARE = "bulk_reshare"
STEP_BULK_COMPAT = "bulk_compat"
STEP_BULK_OPTIMIZE = "bulk_optimize"
STEP_BULK_DONE = "bulk_done"

# The one-wave finish order (conductor.post_convert_step), applied to the whole batch.
BULK_FINISH_ORDER: tuple[str, ...] = (
    STEP_BULK_UNFREEZE, STEP_BULK_RESHARE, STEP_BULK_COMPAT, STEP_BULK_OPTIMIZE)

_READY = "READY"
_DONE = "DONE"
_BLOCKED = "BLOCKED"
_AWAITING = "AWAITING_ACTIONS"
_ROLLED_BACK = "ROLLED_BACK"


def dry_run_filters(group_key) -> Optional[tuple[str, str]]:
    """``(catalog_filter, schema_filter)`` for ``job_03_dry_run`` over one wave's group key. Pure.

    A ``catalog_schema`` grain key (``cat.sch``) scopes one schema; a ``catalog`` grain key scopes
    the catalog (``schema_filter='*'``). A blank key returns ``None``: never an estate-wide dry run."""
    gk = str(group_key or "").strip()
    if not gk:
        return None
    cat, _, sch = gk.partition(".")
    return (cat, sch or "*") if cat else None


def _member_to_convert(s: dict) -> bool:
    """A member that still has tables to SET MANAGED: READY, or DRY_RUN_OK/CONVERTING rows."""
    return (str(s.get("wave_state") or "") == _READY
            or _i(s.get("dry_run_ok")) + _i(s.get("converting")) > 0)


def _pre_convert_split(s: dict) -> tuple[int, int]:
    """``(freeze_owed, lease_actions)`` for one member's open PRE_CONVERT holds. Pure.

    ``open_pre_convert`` lumps the freeze/stop actions with ``LEASE_OWNERSHIP``, which only
    ``03d`` closes. With the wave_status split (``open_pre_convert_auto`` / ``_manual``, manual
    already excludes the lease) the remainder is the lease. A row without the split keeps the
    legacy reading — everything owes the freeze — never a silent green light (as the conductor).
    """
    pre = _i(s.get("open_pre_convert"))
    auto, manual = s.get("open_pre_convert_auto"), s.get("open_pre_convert_manual")
    if auto is None and manual is None:
        return pre, 0
    auto, manual = _i(auto), _i(manual)
    return auto + manual, max(0, pre - auto - manual)


def batch_finish_step(member_status_rows: Iterable[dict], open_freeze: int = 0) -> Optional[str]:
    """Legacy entry point: only a published single batch can name a finish step."""
    rows = list(member_status_rows)
    batches = batch_readiness(rows, rows)
    return batches[0]["finish_step"] if len(batches) == 1 else None


def _consistent_step(disposition, step):
    return (
        (disposition == "ACTIVE" and step in (STEP_BULK_FREEZE, STEP_BULK_LEASE, STEP_BULK_CONVERT,
                                               STEP_BULK_VALIDATE, *BULK_FINISH_ORDER))
        or (disposition == "REVIEW" and step in (None, STEP_BULK_DRY_RUN))
        or (disposition == "FINISHED" and step == STEP_BULK_DONE)
        or (disposition == "UNKNOWN" and step is None)
    )


def _complete_snapshot(rows, statuses, status_count):
    """Validate the transport as well as the in-view membership checks."""
    if not rows or not len(rows) == len(statuses) == status_count:
        return False
    first = rows[0]
    as_of = first.get("batch_as_of")
    if not isinstance(as_of, datetime):
        if not isinstance(as_of, str) or not re.match(r"^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:", as_of):
            return False
        try:
            datetime.fromisoformat(as_of.replace("Z", "+00:00"))
        except ValueError:
            return False
    decisions = {}
    sizes = defaultdict(int)
    recommended = set()
    for row in rows:
        plan, wave, batch = (row.get(k) for k in ("plan_run_id", "wave_id", "batch_id"))
        if not all(isinstance(v, str) and re.fullmatch(r"[^\s,;]+", v) for v in (plan, wave, batch)):
            return False
        status = statuses.get((plan, wave))
        step, disposition = row.get("batch_next_step"), row.get("batch_disposition")
        if (not status or plan != first.get("plan_run_id")
                or row.get("group_count") != len(rows) or row.get("plan_wave_count") != len(rows)
                or not row.get("batch_as_of") or row["batch_as_of"] != first.get("batch_as_of")
                or row.get("batch_decision_version") != "bulk-v1"
                or not _consistent_step(disposition, step)
                or row.get("batch_rollup") not in (_READY, _DONE, _BLOCKED, _AWAITING, _ROLLED_BACK, "IN_PROGRESS")
                or (disposition == "FINISHED") != (row["batch_rollup"] == _DONE)
                or (row["batch_rollup"] == _BLOCKED and step is not None)
                or row.get("batch_plan_finished") is not (disposition == "FINISHED")
                or (step is not None and row.get("batch_evidence_complete") is not True)
                or not isinstance(row.get("batch_remaining_reasons"), str)
                or (step is not None and row.get("converting") != 0)):
            return False
        for _, name, typ in BATCH_JOINED_COLUMNS:
            value = row.get(name)
            if (name not in row or status.get(name) != value
                    or (typ == "INT" and (type(value) is not int or value < 0))
                    or (typ == "BOOLEAN" and type(value) is not bool)):
                return False
        if (not dry_run_filters(row["group_key"]) or row["bucket"] not in _DEFAULT_TIER_RANK
                or row["table_count"] < 1 or row["total_tables"] + row["dropped"] != row["table_count"]
                or row["blocked_from_parallel"] != (row["parallel_degree"] == 1)
                or (row["bucket"] == "streaming" and (row["parallel_degree"] != 1
                    or (step in (STEP_BULK_FREEZE, STEP_BULK_LEASE, STEP_BULK_CONVERT)
                        and not row["batch_explicit_start"])))
                or (row["batch_recommended"] and (disposition != "ACTIVE" or row["batch_explicit_start"]))
                or (step == STEP_BULK_DONE and (not row["batch_all_validated"] or row["batch_open_freeze"]
                    or row["total_tables"] != row["validated"] + row["cleaned"] + row["converted_external"]
                    or row["open_post_convert_holding"] or row["optimize_pending"]))
                or not row["open_compat"] + row["open_reshare"] <= row["open_post_convert_holding"] <= row["open_post_convert"]
                or row["open_pre_convert_auto"] + row["open_pre_convert_manual"]
                   + row["open_pre_convert_lease_unverified"] > row["open_pre_convert"]):
            return False
        sizes[batch] += 1
        signature = tuple(row[k] for k in ("batch_order", "bucket", *_DECISION_COLUMNS))
        if decisions.setdefault(batch, signature) != signature:
            return False
        if row["batch_recommended"]:
            recommended.add(batch)
    return len(recommended) <= 1 and all(sizes[r["batch_id"]] == r["parallel_degree"] for r in rows)


def _decision(row, complete):
    if not complete:
        return dict(next_step=None, disposition="UNKNOWN", evidence_complete=False, plan_finished=False,
                    remaining_reasons="Incomplete or stale batch evidence. Review the current plan.",
                    as_of=None, recommended=False, started=False, all_validated=False,
                    open_freeze=None, rollup=_BLOCKED)
    return {key.removeprefix("batch_"): row[key] for key in _DECISION_COLUMNS
            if key not in ("batch_decision_version", "batch_explicit_start")}


def batch_readiness(
    group_rows: list[dict],
    wave_status_rows: list[dict],
    open_freeze_by_batch: Optional[dict[str, int]] = None,
    *,
    explicit_batch: str = "",
) -> list[dict]:
    """Project one decision per batch from the same complete, pinned view read.

    The old optional ledger argument is ignored: a second (possibly capped,
    differently pinned) read cannot establish or erase outstanding work.
    """
    status_by_key: dict[tuple, dict] = {
        (s.get("plan_run_id"), s.get("wave_id")): s for s in wave_status_rows
    }
    complete = _complete_snapshot(group_rows, status_by_key, len(wave_status_rows))

    batches: dict[str, list[dict]] = {}
    for g in group_rows:
        streaming = g.get("bucket") == "streaming" or "streaming_isolated" in str(g.get("conflict_reason"))
        if g.get("blocked_from_parallel") and (
            not streaming
            or (g.get("batch_explicit_start") and g.get("batch_id") != explicit_batch)
        ):
            continue
        batches.setdefault(g.get("batch_id"), []).append(g)

    out: list[dict] = []
    for batch_id, members in batches.items():
        members = sorted(members, key=lambda g: (_i(g.get("wave_order")), str(g.get("wave_id"))))
        head = members[0]

        member_states: list[str] = []
        open_pre = open_post = open_blocking = 0
        open_lease = open_lease_to_convert = 0
        open_pre_freeze = open_pre_lease = open_lease_unverified = 0
        readers_undecided = readers_fgac_required = 0
        rolled_back_wave_ids: list[str] = []
        rolled_back_tables = 0
        dry_run_scopes: list[dict] = []
        converted_unvalidated = 0
        waves_need_freeze = 0
        table_count = size_bytes = 0
        est_copy_min = 0.0
        max_downtime_min = 0.0
        sched_members: list[dict] = []
        for g in members:
            table_count += _i(g.get("table_count"))
            size_bytes += _i(g.get("size_bytes"))
            est_copy_min += _number(g.get("est_copy_min"))
            max_downtime_min = max(max_downtime_min, _number(g.get("max_downtime_min")))
            s = status_by_key.get((g.get("plan_run_id"), g.get("wave_id"))) or {}
            member_states.append(str(s.get("wave_state") or ""))
            pre = _i(s.get("open_pre_convert"))
            open_pre += pre
            open_post += _i(s.get("open_post_convert"))
            open_blocking += _i(s.get("open_blocking"))
            open_lease += _i(s.get("open_lease"))
            # wave_status already counts only members still to convert (advisory, never a hold).
            readers_undecided += _i(s.get("readers_undecided"))
            readers_fgac_required += _i(s.get("readers_fgac_required"))
            freeze_owed, lease_actions = _pre_convert_split(s)
            open_pre_freeze += freeze_owed
            if _member_to_convert(s):
                open_lease_to_convert += _i(s.get("open_lease"))
                open_pre_lease += lease_actions
                open_lease_unverified += _i(s.get("open_pre_convert_lease_unverified"))
            # A rolled-back table is EXTERNAL again and needs a fresh dry run (03 re-selects any
            # ELIGIBLE table) before the batch can convert it.
            rb = _i(s.get("rolled_back"))
            if rb > 0:
                rolled_back_wave_ids.append(g.get("wave_id"))
                rolled_back_tables += rb
                f = dry_run_filters(g.get("group_key"))
                if f and not any((d["catalog_filter"], d["schema_filter"]) == f for d in dry_run_scopes):
                    dry_run_scopes.append({"wave_id": g.get("wave_id"), "catalog_filter": f[0],
                                           "schema_filter": f[1]})
            # wave_status.converted counts tables CURRENTLY in state CONVERTED (not yet validated).
            converted_unvalidated += _i(s.get("converted"))
            if freeze_owed > 0:
                waves_need_freeze += 1
            # Schedule-safety rollup: reuse the wave-level rollup so a batch is aggregated
            # exactly like a wave — worst member verdict governs, earliest fire is next write.
            sched_members.append({
                "writer_schedule_verdict": s.get("wave_writer_verdict"),
                "next_scheduled_write_at": s.get("wave_next_scheduled_write_at"),
            })

        sched = _js.wave_schedule_safety(sched_members)

        ready_count = sum(1 for st in member_states if st == _READY)
        total_count = len(members)
        decision = _decision(head, complete)
        step = decision["next_step"]
        started = decision["started"]

        out.append({
            "plan_run_id": head.get("plan_run_id"),
            "batch_id": batch_id,
            "batch_order": _i(head.get("batch_order")),
            "parallel_degree": _i(head.get("parallel_degree")),
            "bucket": head.get("bucket"),
            "member_wave_ids": [g.get("wave_id") for g in members],
            "table_count": table_count,
            "size_bytes": size_bytes,
            "est_copy_min": round(est_copy_min, 2),
            "max_downtime_min": max_downtime_min,
            "ready_count": ready_count if complete else None,
            "total_count": total_count,
            "open_pre_convert": open_pre,
            "open_pre_convert_freeze": open_pre_freeze,
            "open_pre_convert_lease": open_pre_lease,
            "open_pre_convert_lease_unverified": open_lease_unverified,
            "open_post_convert": open_post,
            "open_blocking": open_blocking,
            "open_lease": open_lease,
            "open_lease_to_convert": open_lease_to_convert,
            "readers_undecided": readers_undecided,
            "readers_fgac_required": readers_fgac_required,
            "readers_attention": readers_undecided + readers_fgac_required,
            "converted_unvalidated": converted_unvalidated,
            "waves_need_freeze": waves_need_freeze,
            **decision,
            "convert_ready": step == STEP_BULK_CONVERT and not started,
            "resume_convert": step == STEP_BULK_CONVERT and started,
            "finish_step": step if step in BULK_FINISH_ORDER else None,
            "deferred_post_convert": sum(_i(g.get("deferred_post_convert")) for g in members),
            "rolled_back_wave_ids": rolled_back_wave_ids,
            "rolled_back_tables": rolled_back_tables,
            "dry_run_scopes": dry_run_scopes if step == STEP_BULK_DRY_RUN else [],
            "batch_writer_verdict": sched["wave_verdict"],
            "batch_next_scheduled_write_at": sched["wave_next_scheduled_write_at"],
        })
    out.sort(key=lambda r: (r["batch_order"], str(r["batch_id"])))
    return out


def order_batches_for_recommendation(
    rollups: Iterable[dict],
    *,
    tier_rank: Optional[dict[str, int]] = None,
) -> list[dict]:
    """Put the published winner first. Tier and schedule are evaluated once, inside the view."""
    rows = list(rollups)
    winner = recommended_batch(rows)
    return [winner, *(r for r in rows if r is not winner)] if winner else rows


def next_bulk_step(batch_rollup: dict) -> Optional[str]:
    """The published step or no executable advice. Never infer one from display counts."""
    if batch_rollup.get("evidence_complete") is not True:
        return None
    step = batch_rollup.get("next_step")
    return step if _consistent_step(batch_rollup.get("disposition"), step) else None


def lease_step_note(batch_rollup: dict) -> Optional[str]:
    """Why a batch still routes to Authorize after one ran, or ``None``. Pure.

    ``03d`` leaves a convert-permission action it applied but could not verify IN_PROGRESS, and
    re-running it re-checks the table and closes the action (granting again is a no-op). Only said
    while Authorize is the next step."""
    n = _i(batch_rollup.get("open_pre_convert_lease_unverified"))
    if n <= 0 or next_bulk_step(batch_rollup) != STEP_BULK_LEASE:
        return None
    return _cd.unverified_lease_text(n)


_BULK_PRE_CONVERT_STEPS = (STEP_BULK_DRY_RUN, STEP_BULK_FREEZE, STEP_BULK_LEASE, STEP_BULK_CONVERT)


def reader_step_note(batch_rollup: dict) -> Optional[str]:
    """The pre-convert external-reader warning for a batch still to convert, or ``None``. Pure;
    advisory (the same ``compat.preconvert_reader_warning`` text as every single-wave surface)."""
    if next_bulk_step(batch_rollup) not in _BULK_PRE_CONVERT_STEPS:
        return None
    text = _compat.preconvert_reader_warning(
        _i(batch_rollup.get("readers_undecided")), _i(batch_rollup.get("readers_fgac_required")))
    return text or None


def rolled_back_step_note(batch_rollup: dict) -> Optional[str]:
    """Why a batch routes to the dry run: which member(s) were rolled back, or ``None``. Pure."""
    ids = [str(w) for w in batch_rollup.get("rolled_back_wave_ids") or []]
    if not ids:
        return None
    one = len(ids) == 1
    return (f"{', '.join(ids)} {'was' if one else 'were'} rolled back; re-run "
            f"{'its dry run' if one else 'their dry runs'} (job_03_dry_run, one per schema) before "
            "this batch can convert again.")


def recommended_batch(rollups: Iterable[dict]) -> Optional[dict]:
    """Never nominate a substitute from a partial read."""
    choices = [r for r in rollups if r.get("recommended") is True]
    if len(choices) == 1 and choices[0].get("disposition") == "ACTIVE" and next_bulk_step(choices[0]):
        return choices[0]
    return None


def waves_with_remaining_convert(wave_ids: Iterable[str], member_rows: Iterable[dict]) -> list[str]:
    """The batch waves that still have a table for ``04_convert`` to SET MANAGED (D4). Pure.

    ``04_convert`` runs its coverage gates before it selects targets, so re-running it on a wave
    that is converted and already unfrozen fails the compaction gate. A resumed bulk convert fans
    out only over waves with an ELIGIBLE member in DRY_RUN_OK or CONVERTING — the exact set
    ``04_convert`` selects. ``member_rows`` carry ``wave_id``, ``eligibility`` and ``state``.
    Keeps ``wave_ids`` order.
    """
    remaining = {str(r.get("wave_id")) for r in member_rows or []
                 if str(r.get("eligibility") or "") == _elig.ELIGIBLE
                 and str(r.get("state") or "") in (_elig.STATE_DRY_RUN_OK, _elig.STATE_CONVERTING)}
    return [w for w in wave_ids or [] if str(w) in remaining]


def held_back_members(member_rows: Iterable[dict]) -> list[tuple[str, str]]:
    """Batch tables still in DRY_RUN_OK/CONVERTING whose eligibility is no longer ELIGIBLE. Pure.

    The profiler's path-access pass can downgrade a table to NEEDS_REVIEW after its dry run while
    its state stays DRY_RUN_OK: the bulk rollup still counts it (``resume_convert``) but
    ``waves_with_remaining_convert`` and ``04_convert`` skip it. Returns ``(full_name,
    eligibility)`` sorted by ``full_name`` so ``11_select_batch`` can name them.
    """
    held = {(str(r.get("full_name")), str(r.get("eligibility") or ""))
            for r in member_rows or []
            if str(r.get("state") or "") in (_elig.STATE_DRY_RUN_OK, _elig.STATE_CONVERTING)
            and str(r.get("eligibility") or "") != _elig.ELIGIBLE}
    return sorted(held)


# --------------------------------------------------------------------------- #
# M6.4: the cockpit's joined read, open-freeze count and exit summary (pure, no Spark).
# 11_bulk_cockpit and the e2e harness read a batch through these, so both see the same rollup.
# --------------------------------------------------------------------------- #

# (expression, alias, type): the type lets a statement-API reader (every value a string) re-type
# the row before batch_readiness, which tests blocked_from_parallel by plain truthiness.
WAVE_INPUT_COLUMNS: tuple[tuple[str, str, str], ...] = (
    ("g.plan_run_id", "plan_run_id", "STRING"),
    ("g.batch_id", "batch_id", "STRING"),
    ("g.batch_order", "batch_order", "INT"),
    ("g.parallel_degree", "parallel_degree", "INT"),
    ("g.blocked_from_parallel", "blocked_from_parallel", "BOOLEAN"),
    ("g.conflict_reason", "conflict_reason", "STRING"),
    ("g.wave_id", "wave_id", "STRING"),
    ("g.wave_order", "wave_order", "INT"),
    ("g.bucket", "bucket", "STRING"),
    ("g.group_key", "group_key", "STRING"),
    ("g.table_count", "table_count", "INT"),
    ("g.size_bytes", "size_bytes", "INT"),
    ("g.est_copy_min", "est_copy_min", "DOUBLE"),
    ("g.max_downtime_min", "max_downtime_min", "DOUBLE"),
    ("g.recommended_warehouse", "recommended_warehouse", "STRING"),
    ("s.wave_state", "wave_state", "STRING"),
    ("s.fully_migrated", "fully_migrated", "BOOLEAN"),
    ("s.open_blocking", "open_blocking", "INT"),
    ("s.open_pre_convert", "open_pre_convert", "INT"),
    ("s.open_pre_convert_auto", "open_pre_convert_auto", "INT"),
    ("s.open_pre_convert_manual", "open_pre_convert_manual", "INT"),
    ("s.open_pre_convert_lease_unverified", "open_pre_convert_lease_unverified", "INT"),
    ("s.open_post_convert", "open_post_convert", "INT"),
    ("s.open_lease", "open_lease", "INT"),
    ("s.total_tables", "total_tables", "INT"),
    ("s.dry_run_ok", "dry_run_ok", "INT"),
    ("s.converting", "converting", "INT"),
    ("s.converted", "converted", "INT"),
    ("s.validated", "validated", "INT"),
    ("s.cleaned", "cleaned", "INT"),
    ("s.converted_external", "converted_external", "INT"),
    ("s.rolled_back", "rolled_back", "INT"),
    ("s.open_post_convert_holding", "open_post_convert_holding", "INT"),
    ("s.open_reshare", "open_reshare", "INT"),
    ("s.open_compat", "open_compat", "INT"),
    ("s.readers_undecided", "readers_undecided", "INT"),
    ("s.readers_fgac_required", "readers_fgac_required", "INT"),
    ("s.optimize_pending", "optimize_pending", "BOOLEAN"),
    ("s.wave_writer_verdict", "wave_writer_verdict", "STRING"),
    ("s.wave_next_scheduled_write_at", "wave_next_scheduled_write_at", "TIMESTAMP"),
    ("(s.wave_state = 'READY')", "convert_ready", "BOOLEAN"),
)
_DECISION_COLUMNS = {
    "batch_decision_version": "STRING", "batch_as_of": "TIMESTAMP", "batch_disposition": "STRING",
    "batch_rollup": "STRING", "batch_next_step": "STRING", "batch_remaining_reasons": "STRING",
    "batch_evidence_complete": "BOOLEAN", "batch_plan_finished": "BOOLEAN", "batch_open_freeze": "INT",
    "batch_explicit_start": "BOOLEAN", "batch_started": "BOOLEAN", "batch_all_validated": "BOOLEAN",
    "batch_recommended": "BOOLEAN",
}
BATCH_JOINED_COLUMNS = WAVE_INPUT_COLUMNS + tuple(
    (f"g.{key}", key, typ) for key, typ in {
        "blocked": "INT", "dropped": "INT", "deferred_post_convert": "INT",
        "plan_wave_count": "INT", "group_count": "INT", **_DECISION_COLUMNS,
    }.items()
)
_PLAN_RUN_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_LEDGER_FROZEN = "FROZEN"
_SUMMARY_KEYS = ("batch_id", "batch_order", "rollup", "member_wave_ids", "table_count",
                 "convert_ready", "resume_convert", "all_validated", "open_pre_convert",
                 "open_pre_convert_freeze", "open_pre_convert_lease",
                 "open_pre_convert_lease_unverified",
                 "open_lease_to_convert", "open_freeze", "finish_step",
                 "readers_undecided", "readers_fgac_required", "readers_attention",
                 "rolled_back_wave_ids", "dry_run_scopes", "disposition", "evidence_complete",
                 "plan_finished", "remaining_reasons", "as_of", "deferred_post_convert")


def batch_joined_sql(groups_fqn: str, status_fqn: str, plan_run_id: str) -> str:
    """Same pinned projection as the app; retain the old harness call signature."""
    if not _PLAN_RUN_ID.fullmatch(str(plan_run_id or "")):
        raise ValueError(f"not a plan_run_id: {plan_run_id!r}")
    cols = ",\n  ".join(f"g.{alias}" for _, alias, _ in BATCH_JOINED_COLUMNS)
    prefix = groups_fqn.rpartition(".")[0]
    if prefix != status_fqn.rpartition(".")[0]:
        raise ValueError("Mismatched control schemas")
    return (f"SELECT\n  {cols}\nFROM {prefix}.bulk_decisions g\n"
            f"WHERE g.plan_run_id = '{plan_run_id}'\nORDER BY g.batch_order, g.wave_order")


def frozen_ledger_sql(ledger_fqn: str) -> str:
    """The real (non-dry-run) FROZEN ``freeze_ledger`` rows, keyed for ``open_freeze_by_batch``."""
    return (f"SELECT plan_run_id, wave_id FROM {ledger_fqn} "
            f"WHERE status = '{_LEDGER_FROZEN}' AND dry_run = false")


def open_freeze_by_batch(joined_rows: Iterable[dict], frozen_rows: Iterable[dict]) -> dict[str, int]:
    """FROZEN ledger rows per ``batch_id`` via each row's ``(plan_run_id, wave_id)``. Pure."""
    wave_to_batch = {(r.get("plan_run_id"), r.get("wave_id")): r.get("batch_id")
                     for r in joined_rows or []}
    counts: dict[str, int] = {}
    for lr in frozen_rows or []:
        batch_id = wave_to_batch.get((lr.get("plan_run_id"), lr.get("wave_id")))
        if batch_id is not None:
            counts[batch_id] = counts.get(batch_id, 0) + 1
    return counts


def cockpit_summary(plan_run_id: Optional[str], rollups: Iterable[dict], *, batch_id: str = "",
                    lease_note: str = "", action: str = "show") -> dict:
    """The cockpit's exit value (JSON-safe): the recommended batch, each batch's rollup and next
    step, and the selected batch's next step. Output only; no gate reads it."""
    rollups = list(rollups or [])
    reco = recommended_batch(rollups)
    batches = [{**{k: r.get(k) for k in _SUMMARY_KEYS}, "next_step": next_bulk_step(r)} for r in rollups]
    selected = next((b for b in batches if b["batch_id"] == batch_id), None) if batch_id else None
    return {"plan_run_id": plan_run_id or None, "action": action, "lease_note": lease_note,
            "recommended_batch": reco["batch_id"] if reco else None, "batch_id": batch_id or None,
            "next_step": selected["next_step"] if selected else None, "batches": batches}
