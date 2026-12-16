"""Shared coverage checks for advisory 03/03c and authoritative 04.

PASS covers only the discovered set, not inactivity. A known gap is FAIL. Otherwise
unavailable, malformed or unproven discovery is UNKNOWN. Only PASS clears a required
gate. The readers supply evidence; the pure builders apply the same rule at each stage.
"""

from __future__ import annotations

import json
from typing import Callable, Iterable, Optional

from . import compaction as cp
from . import executor as ex
from . import gate_eval as ge
from . import manifest as mf
from . import producer_evidence as pe
from . import resource_claims
from . import streaming as st
from . import writers as wr

# Source tokens — which stage wrote a coverage row (the ``source`` column). The app uses
# these to say where a verdict came from and whether it is advisory or authoritative.
SOURCE_DRY_RUN = "03_dry_run"
SOURCE_FREEZE = "03c_freeze"
SOURCE_CONVERT = "04_convert"

# The detailed failing read is logged at the Spark edge. No clean reason on incomplete evidence.
COMPACTION_UNAVAILABLE_NOTE = "compaction_sources, freeze_ledger or producer_compaction evidence unavailable"
STREAM_UNAVAILABLE_NOTE = "streaming_plan, freeze_ledger or producer_stream evidence unavailable"
WRITER_UNAVAILABLE_NOTE = "writer_sources, freeze_ledger or producer_writer evidence unavailable"
QUEUE_UNKNOWN_NOTE = (
    "Action queue producer_actions UNKNOWN (advisory): refresh discovery before relying on the queue. "
    "Coverage does not establish that pre-convert actions are clear."
)
COMPACTION_CLEAN_REASON = (
    "All discovered schedulable compaction sources are covered by verified FROZEN freeze_ledger rows "
    "or confirmed deleted jobs."
)
STREAM_CLEAN_REASON = (
    "All discovered attributed streams are covered by verified FROZEN freeze_ledger rows or confirmed "
    "deleted jobs; no unattributed streams were discovered."
)
WRITER_CLEAN_REASON = (
    "All discovered schedulable writer jobs and pipelines are covered by verified FROZEN "
    "freeze_ledger rows or confirmed deleted jobs."
)


# --------------------------------------------------------------------------- #
# Pure row builders (reuse the shared gap functions + reason formatters + row builder)
# --------------------------------------------------------------------------- #

_SOURCE_FIELDS = {
    "compaction": ("actor_kind", "actor_id", (
        cp.ACTOR_JOB, cp.ACTOR_PIPELINE, cp.ACTOR_NOTEBOOK, cp.ACTOR_USER,
        cp.ACTOR_PREDICTIVE_OPTIMIZATION, cp.ACTOR_UNKNOWN,
    )),
    "stream": ("type", "job_or_pipeline_id", (st.TYPE_DLT, st.TYPE_STRUCTURED_STREAMING, st.TYPE_UNKNOWN)),
    "writer": ("writer_class", "entity_id", wr.WRITER_CLASSES),
}
_LEDGER_FIELDS = (
    "op_kind", "target_id", "status", "dry_run", "catalog", "schema", "full_name", "scope",
    "ledger_key", "resource_key", "operation_id", "verified_at", "original_json",
    "plan_run_id", "wave_id", "target_kind", "evidence",
)


def _text(value) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _job_id(value: str) -> bool:
    # Match the physical key exactly before 04 sends an ID to the integer Jobs API.
    try:
        return resource_claims._numeric_id(value, "job_id") == value
    except ValueError:
        return False


def _valid_source(row: dict, kind: str) -> bool:
    field, id_field, allowed = _SOURCE_FIELDS[kind]
    if not _text(row.get("full_name")) or not _text(row.get(field)) or row[field] not in allowed:
        return False
    if kind == "compaction" and row[field] == cp.ACTOR_PREDICTIVE_OPTIMIZATION:
        return (_text(row.get("catalog")) and _text(row.get("schema"))
                and row["full_name"].rpartition(".")[0] == f"{row['catalog']}.{row['schema']}")
    if id_field not in row:
        # Pure callers may omit irrelevant fields. A missing projection for a
        # potentially stoppable actor is different from an explicitly null id.
        return (kind == "compaction" and row[field] != cp.ACTOR_JOB
                or kind == "stream" and row[field] == st.TYPE_UNKNOWN
                or kind == "writer" and row[field] in wr.ADHOC_WRITER_CLASSES)
    # A genuinely unattributed row remains advisory. An ID with an unproven
    # namespace cannot be promoted to a job or waived by a Jobs not-found.
    if row[id_field] is None:
        return True
    if not _text(row[id_field]) or row[id_field] != row[id_field].strip():
        return False
    if kind == "compaction":
        return row[field] != cp.ACTOR_JOB or _job_id(row[id_field])
    if kind == "stream":
        if row.get("role") not in (st.ROLE_READ, st.ROLE_WRITE) or not _text(row.get("entity_type")):
            return False
        unit = ex.required_stream_stop_unit(row)
    elif row[field] in (wr.WRITER_SCHEDULED_JOB, wr.WRITER_EVENT_JOB):
        unit = ex.required_writer_stop_unit(row)
    else:
        entity = row.get("entity_type")
        return (_text(entity) and entity.strip().upper() not in ("JOB", "WORKFLOW")
                and not st.is_dlt_entity(entity))
    return unit is not None and (unit["op_kind"] == ex.OP_STOP_PIPELINE or _job_id(row[id_field]))


def _validated_inputs(kind, rows, ledger, reads_ok):
    """Keep known sources, but never invent a missing freeze from a malformed ledger."""
    try:
        if isinstance(ledger, (dict, str, bytes)) or isinstance(rows, (dict, str, bytes)):
            return [], [], False
        ledger = list(ledger)
        if not ex.valid_coverage_ledger(ledger):
            return [], [], False
        sources = list(rows)
        valid = [r for r in sources if isinstance(r, dict) and _valid_source(r, kind)]
        return valid, ledger, reads_ok is True and len(sources) == len(valid)
    except (TypeError, ValueError):
        return [], [], False


def _local_coverage_sources(rows, unit_for, workspace_id):
    """Only local units can use this client's deletion or ledger evidence.

    Keep manual rows for their normal advisories. A foreign or unknown actor
    is neither manual nor a local freeze candidate: it makes coverage incomplete.
    """
    return [r for r in rows if unit_for(r) is None or (
        _text(r.get("actor_workspace_id")) and wr.same_workspace(r["actor_workspace_id"], workspace_id)
    )]


def coverage_verdict(reads_ok: bool, gaps: list) -> str:
    if gaps:
        return ge.VERDICT_FAIL
    return ge.VERDICT_PASS if reads_ok is True else ge.VERDICT_UNKNOWN


def _coverage_row(*, reads_ok, gaps, report, clean_reason, unavailable, unattributed=None,
                  workspace_mismatch=False, **context):
    reads_ok = reads_ok and not workspace_mismatch
    verdict = coverage_verdict(reads_ok, gaps)
    lines = []
    detail = {"gaps": gaps if reads_ok or gaps else None}
    if unattributed is not None:
        detail["unattributed"] = unattributed if reads_ok or unattributed else None
        if unattributed:
            lines.append(ge.unattributed_caution(unattributed))
    if gaps:
        lines.extend(report(gaps))
    if workspace_mismatch:
        lines.append("Actor workspace is foreign or unknown. A local freeze or Jobs lookup cannot "
                     "verify this workload. Check lineage and the SDK workspace before converting.")
    elif not reads_ok:
        lines.append(f"{unavailable}, malformed or inconsistent with published details. "
                     "Check the read errors and refresh discovery before converting.")
    return ge.build_gate_eval_row(
        **context, verdict=verdict, passed=verdict == ge.VERDICT_PASS,
        reason="\n".join(lines) if lines else clean_reason, notes=None if reads_ok else unavailable,
        item_count=len(gaps) if reads_ok else None, detail=json.dumps(detail),
    )


def build_compaction_coverage_row(
    *,
    evaluated_at,
    plan_run_id: Optional[str],
    wave_id: Optional[str],
    group_key: Optional[str],
    compaction_source_rows: Iterable[dict],
    ledger_rows: Iterable[dict],
    source: str,
    operator: Optional[str] = None,
    job_run_id: Optional[str] = None,
    reads_ok: bool = True,
    absent_target_ids: Optional[Iterable] = None,
    workspace_id=None,
) -> tuple[dict, list[dict]]:
    """Return (gate row, known gaps). Only the verdict can clear the gate."""
    compaction_source_rows, ledger_rows, reads_ok = _validated_inputs(
        "compaction", compaction_source_rows, ledger_rows, reads_ok)
    gaps = ex.compaction_coverage_gap(
        compaction_source_rows, ledger_rows, absent_target_ids=absent_target_ids, workspace_id=workspace_id)
    row = _coverage_row(
        reads_ok=reads_ok, gaps=gaps, report=ge.compaction_gap_report,
        clean_reason=COMPACTION_CLEAN_REASON, unavailable=COMPACTION_UNAVAILABLE_NOTE,
        gate_kind=ge.GATE_COMPACTION_COVERAGE,
        evaluated_at=evaluated_at,
        plan_run_id=plan_run_id,
        wave_id=wave_id,
        group_key=group_key,
        source=source,
        operator=operator,
        job_run_id=job_run_id,
    )
    return row, gaps


def build_stream_coverage_row(
    *,
    evaluated_at,
    plan_run_id: Optional[str],
    wave_id: Optional[str],
    group_key: Optional[str],
    stream_rows: Iterable[dict],
    ledger_rows: Iterable[dict],
    source: str,
    operator: Optional[str] = None,
    job_run_id: Optional[str] = None,
    reads_ok: bool = True,
    absent_target_ids: Optional[Iterable] = None,
    workspace_id=None,
) -> tuple[dict, list[dict], list]:
    """Build ONE STREAM_STOP_COVERAGE gate row (and return gaps + unattributed streams).

    Reuses ``executor.stream_stop_coverage_gap`` / ``executor.required_stream_stop_unit``
    and ``gate_eval.stream_gap_report`` / ``unattributed_caution``. The reason composes the
    unattributed caution then the gap report in the SAME order as ``04_convert``. Returns
    ``(row, gaps, unattributed)``. ``absent_target_ids`` (streaming JOBs proven deleted) are
    skipped by the gate; a DLT pipeline id is never in that (jobs-only) set and stays required.
    """
    stream_rows, ledger_rows, reads_ok = _validated_inputs("stream", stream_rows, ledger_rows, reads_ok)
    unattributed = sorted(
        {
            r.get("full_name")
            for r in stream_rows
            if ex.required_stream_stop_unit(r) is None and r.get("full_name")
        }
    )
    local = _local_coverage_sources(stream_rows, ex.required_stream_stop_unit, workspace_id)
    gaps = ex.stream_stop_coverage_gap(
        local, ledger_rows, absent_target_ids=absent_target_ids, workspace_id=workspace_id)
    row = _coverage_row(
        reads_ok=reads_ok, gaps=gaps, report=ge.stream_gap_report, unattributed=unattributed,
        workspace_mismatch=len(local) != len(stream_rows),
        clean_reason=STREAM_CLEAN_REASON, unavailable=STREAM_UNAVAILABLE_NOTE,
        gate_kind=ge.GATE_STREAM_STOP_COVERAGE,
        evaluated_at=evaluated_at,
        plan_run_id=plan_run_id,
        wave_id=wave_id,
        group_key=group_key,
        source=source,
        operator=operator,
        job_run_id=job_run_id,
    )
    return row, gaps, unattributed


def build_writer_coverage_row(
    *,
    evaluated_at,
    plan_run_id: Optional[str],
    wave_id: Optional[str],
    group_key: Optional[str],
    writer_rows: Iterable[dict],
    ledger_rows: Iterable[dict],
    source: str,
    operator: Optional[str] = None,
    job_run_id: Optional[str] = None,
    reads_ok: bool = True,
    absent_target_ids: Optional[Iterable] = None,
    workspace_id=None,
) -> tuple[dict, list[dict]]:
    """Return (gate row, known gaps), skipping only jobs proven deleted."""
    writer_rows, ledger_rows, reads_ok = _validated_inputs("writer", writer_rows, ledger_rows, reads_ok)
    local = _local_coverage_sources(writer_rows, ex.required_writer_stop_unit, workspace_id)
    gaps = ex.writer_stop_coverage_gap(
        local, ledger_rows, absent_target_ids=absent_target_ids, workspace_id=workspace_id)
    row = _coverage_row(
        reads_ok=reads_ok, gaps=gaps, report=ge.writer_gap_report,
        workspace_mismatch=len(local) != len(writer_rows),
        clean_reason=WRITER_CLEAN_REASON, unavailable=WRITER_UNAVAILABLE_NOTE,
        gate_kind=ge.GATE_WRITER_STOP_COVERAGE,
        evaluated_at=evaluated_at,
        plan_run_id=plan_run_id,
        wave_id=wave_id,
        group_key=group_key,
        source=source,
        operator=operator,
        job_run_id=job_run_id,
    )
    return row, gaps


# --------------------------------------------------------------------------- #
# Thin Spark readers — reproduce 04_convert's exact per-wave scoping.
# --------------------------------------------------------------------------- #

def _collect(frame, *columns) -> list[dict]:
    # Resolve the required projection even on an empty relation (legacy schema drift).
    rows = frame.select(*columns).collect()
    if not isinstance(rows, list):
        raise ValueError("Malformed collect result")
    return [row.asDict() for row in rows]


def _read_receipts(spark, catalog, schema, scope):
    manifest = spark.table(mf.manifest_fqn(catalog, schema)).where(scope)
    return _collect(manifest, "full_name", "operation_id", *pe.COLUMNS)


def _published_details_match(receipts, names, kind, sources):
    """Compare each member's multiset, including members with zero current rows."""
    if pe.proven(receipts, names, kind) is not True:
        return False
    by_name = {name: [] for name in names}
    for row in sources:
        name = row["full_name"]
        if name in by_name:
            by_name[name].append(row)
        elif kind != "compaction" or row["actor_kind"] != cp.ACTOR_PREDICTIVE_OPTIMIZATION:
            return False
        # A sibling's schema-wide PO adds a freeze obligation but is not part
        # of any member's table-level publication.
    return all(pe.details_match(r, kind, by_name[r["full_name"]]) is True for r in receipts)


def _read_inputs(spark, catalog, schema, kind, source_fqn, member_names, logger, *, wave_schemas=None):
    """Read a complete source/ledger pair and separately establish discovery provenance.

    A failed ledger read cannot establish any gap. A missing discovery receipt, on
    the other hand, cannot erase gaps already established by two successful reads.
    """
    reading = source_fqn
    try:
        from pyspark.sql import functions as F

        names = list(member_names or [])
        schema_only = kind == "compaction" and member_names is None
        if not schema_only and (isinstance(member_names, str) or not names or not all(map(_text, names))):
            raise ValueError("Missing wave members")
        member_scope = F.col("full_name").isin(names)
        source_scope = member_scope
        ledger_scope = member_scope
        if kind == "compaction":
            schemas = {f"{c}.{s}" for c, s in wave_schemas if _text(c) and _text(s)}
            if not schemas or (not schema_only and schemas != {n.rpartition(".")[0] for n in names}):
                raise ValueError("Inconsistent wave schemas")
            in_schema = F.concat_ws(".", F.col("catalog"), F.col("schema")).isin(sorted(schemas))
            if schema_only:
                member_scope = in_schema
            source_scope = member_scope | (in_schema & (F.col("actor_kind") == cp.ACTOR_PREDICTIVE_OPTIMIZATION))
            ledger_scope = member_scope | (in_schema & (F.col("op_kind") == ex.OP_DISABLE_PO))
        sources = _collect(spark.table(source_fqn).where(source_scope), *pe.DETAIL_KEYS[kind])
        reading = ex.freeze_ledger_fqn(catalog, schema)
        ledger_rows = ex.collect_ledger_rows(spark.table(reading).where(ledger_scope), _LEDGER_FIELDS)
    except Exception as exc:  # noqa: BLE001 — required evidence, never translate a read error to success
        logger(f"{kind} coverage: {reading} unavailable ({type(exc).__name__}: {str(exc)[:120]})")
        return [], [], False

    sources, ledger_rows, valid = _validated_inputs(kind, sources, ledger_rows, True)
    if not valid:
        logger(f"{kind} coverage: malformed {source_fqn} or freeze_ledger rows")
    try:
        receipts = _read_receipts(spark, catalog, schema, member_scope)
        if schema_only:
            names = [r["full_name"] for r in receipts]
            valid = valid and schemas == {n.rpartition(".")[0] for n in names}
        proven = _published_details_match(receipts, names, kind, sources)
        if not proven:
            logger(f"{kind} coverage: table_manifest producer_{kind} missing or inconsistent with {source_fqn}")
    except Exception as exc:  # noqa: BLE001 — retain known gaps; do not certify the total
        logger(f"{kind} coverage: table_manifest unavailable ({type(exc).__name__}: {str(exc)[:120]})")
        proven = False
    return sources, ledger_rows, valid and proven


def read_compaction_inputs(
    spark,
    manifest_catalog: str,
    manifest_schema: str,
    wave_schemas: Iterable[tuple],
    *,
    member_names: Optional[Iterable[str]] = None,
    logger: Callable[[str], None] = print,
) -> tuple[list[dict], list[dict], bool]:
    """Exact table members plus schema-wide PO; no sibling-wave maintenance jobs.

    Legacy schema-only callers must prove discovery for every manifest table in scope.
    Wave callers always supply the complete member list, never the runnable subset.
    """
    return _read_inputs(spark, manifest_catalog, manifest_schema, "compaction",
                        cp.compaction_sources_fqn(manifest_catalog, manifest_schema),
                        member_names, logger, wave_schemas=wave_schemas)


def read_stream_inputs(
    spark,
    manifest_catalog: str,
    manifest_schema: str,
    wave_member_names: Iterable[str],
    *,
    logger: Callable[[str], None] = print,
) -> tuple[list[dict], list[dict], bool]:
    """Read member streaming_plan rows, the ledger and scoped stream discovery proof."""
    return _read_inputs(spark, manifest_catalog, manifest_schema, "stream",
                        st.streaming_plan_fqn(manifest_catalog, manifest_schema),
                        wave_member_names, logger)


def read_writer_inputs(
    spark,
    manifest_catalog: str,
    manifest_schema: str,
    wave_member_names: Iterable[str],
    *,
    logger: Callable[[str], None] = print,
) -> tuple[list[dict], list[dict], bool]:
    """Read member writer_sources rows, the ledger and scoped writer discovery proof."""
    return _read_inputs(spark, manifest_catalog, manifest_schema, "writer",
                        wr.writer_sources_fqn(manifest_catalog, manifest_schema),
                        wave_member_names, logger)


# --------------------------------------------------------------------------- #
# Wave-grain preview (advisory) — used by 03_dry_run and 03c_freeze.
# --------------------------------------------------------------------------- #

def evaluate_wave_coverage(
    spark,
    manifest_catalog: str,
    manifest_schema: str,
    wave_rows: list[dict],
    *,
    evaluated_at,
    source: str,
    operator: Optional[str] = None,
    job_run_id: Optional[str] = None,
    absent_target_ids: Optional[Iterable] = None,
    workspace_id=None,
    logger: Callable[[str], None] = print,
) -> list[dict]:
    """Evaluate coverage gates for ONE wave from its full member rows (advisory).

    ``wave_rows`` are the wave's members from ``wave_plan`` (each carrying
    ``plan_run_id``/``wave_id``/``group_key``/``catalog``/``schema``/``full_name``). The
    wave MUST be passed with its FULL membership — evaluating a partial member set would
    produce a false PASS. Reuses the readers + pure builders; returns the gate rows
    (never raises — advisory callers persist via ``try_append_gate_eval_rows``).
    """
    if not wave_rows:
        return []
    first = wave_rows[0]
    context = dict(evaluated_at=evaluated_at, source=source, operator=operator, job_run_id=job_run_id,
                   workspace_id=workspace_id,
                   plan_run_id=first.get("plan_run_id"), wave_id=first.get("wave_id"),
                   group_key=first.get("group_key"), absent_target_ids=set(absent_target_ids or []))
    wave_schemas = {(r.get("catalog"), r.get("schema")) for r in wave_rows}
    member_names = [r.get("full_name") for r in wave_rows]

    cs_rows, comp_ledger, comp_ok = read_compaction_inputs(
        spark, manifest_catalog, manifest_schema, wave_schemas, member_names=member_names, logger=logger
    )
    comp_row, _ = build_compaction_coverage_row(
        **context, compaction_source_rows=cs_rows, ledger_rows=comp_ledger, reads_ok=comp_ok,
    )

    st_rows, st_ledger, st_ok = read_stream_inputs(
        spark, manifest_catalog, manifest_schema, member_names, logger=logger
    )
    stream_row, _, _ = build_stream_coverage_row(
        **context, stream_rows=st_rows, ledger_rows=st_ledger, reads_ok=st_ok,
    )

    wr_rows, wr_ledger, wr_ok = read_writer_inputs(
        spark, manifest_catalog, manifest_schema, member_names, logger=logger
    )
    writer_row, _ = build_writer_coverage_row(
        **context, writer_rows=wr_rows, ledger_rows=wr_ledger, reads_ok=wr_ok,
    )
    rows = [comp_row, stream_row, writer_row]
    # Queue publication is distinct from the three coverage verdicts. Only
    # 04 checks the live queue, and its override is independent of these gates.
    try:
        from pyspark.sql import functions as F

        receipts = _read_receipts(spark, manifest_catalog, manifest_schema, F.col("full_name").isin(member_names))
        queue_proven = pe.proven(receipts, member_names, "actions") is True
    except Exception as exc:  # noqa: BLE001 — an advisory cannot block a preview
        logger(f"{source} {first.get('wave_id')} queue evidence unavailable ({type(exc).__name__})")
        queue_proven = False
    if not queue_proven:
        logger(f"{source} {first.get('wave_id')} {QUEUE_UNKNOWN_NOTE}")
        for row in rows:
            row["notes"] = "\n".join(filter(None, (row["notes"], QUEUE_UNKNOWN_NOTE)))
    for row in rows:
        if row["verdict"] == ge.VERDICT_UNKNOWN:
            logger(f"{source} {row['wave_id']} {row['gate_kind']} UNKNOWN: {row['reason']}")
    return rows
