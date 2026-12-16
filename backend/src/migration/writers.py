"""Writer attribution: WHO/WHAT writes a table, from lineage WRITE edges.

Pure, unit-testable logic only (a sibling of ``compaction.py``). The profiler runs the
``system.access.table_lineage`` read via Spark and passes plain Python dicts into these
functions. Lineage is a sampled ~90-day subset — absence of a writer is NOT proof there
is none (SR7): an empty/failed read degrades to ``writer_attribution_unavailable`` and the
caller leaves prior manifest values untouched rather than writing "no writers".
"""

from __future__ import annotations

from typing import Iterable, Optional

from . import external_writes as _ew
from . import streaming as st

# --------------------------------------------------------------------------- #
# Writer taxonomy
# --------------------------------------------------------------------------- #

WRITER_STREAMING = "STREAMING"
WRITER_COMPACTION_PO = "COMPACTION_PO"
WRITER_SCHEDULED_JOB = "SCHEDULED_JOB"
WRITER_EVENT_JOB = "EVENT_JOB"
WRITER_NOTEBOOK = "NOTEBOOK"
WRITER_USER = "USER"
WRITER_EXTERNAL = "EXTERNAL"

WRITER_CLASSES: frozenset = frozenset({
    WRITER_STREAMING, WRITER_COMPACTION_PO, WRITER_SCHEDULED_JOB, WRITER_EVENT_JOB,
    WRITER_NOTEBOOK, WRITER_USER, WRITER_EXTERNAL,
})
# Writers we never pause — advisory only (in-window writes fail loudly and retry; no loss).
ADHOC_WRITER_CLASSES: frozenset = frozenset({WRITER_NOTEBOOK, WRITER_USER, WRITER_EXTERNAL})

# Degraded-scan notes (mergeable via external_writes.merge_notes).
NOTE_WRITER_ATTRIBUTION_UNAVAILABLE = "writer_attribution_unavailable"
NOTE_WRITER_SCHEDULE_UNAVAILABLE = "writer_schedule_unavailable"  # used by Milestone C
# A lineage WRITE edge named a job the Jobs API proves deleted; the row was dropped (no stop/restart).
NOTE_WRITER_JOB_DELETED = "writer_job_deleted"

# entity_type buckets (lineage WRITE edges). external is delegated to external_writes.
_JOB_ENTITY_TYPES = {"JOB", "WORKFLOW"}
_NOTEBOOK_ENTITY_TYPES = {"NOTEBOOK"}
_USER_ENTITY_TYPES = {"QUERY", "DBSQL_QUERY", "SQL_QUERY", "DASHBOARD", "DBSQL_DASHBOARD",
                      "LEGACY_DASHBOARD"}

# Trigger types with NO predictable next-run (Milestone C treats these as MUST_STOP).
_EVENT_TRIGGER_TYPES = {"CONTINUOUS", "FILE_ARRIVAL", "TABLE_UPDATE", "MODEL_UPDATE"}


def direct_sql_evidence_sql(columns, metadata_fields) -> str:
    """All-null entity metadata means no Databricks entity, not no writer.

    A statement ID identifies SQL, not a person or a guarantee of inactivity.
    Evaluate before DISTINCT so a second, unproven NULL edge survives separately.
    """
    required = {"entity_type", "entity_id", "entity_run_id", "entity_metadata", "statement_id", "direct_access"}
    entities = {"job_info", "dashboard_id", "legacy_dashboard_id", "notebook_id", "sql_query_id",
                "dlt_pipeline_info", "genie_space_id", "alert_id"}
    if not required.issubset(columns) or not entities.issubset(metadata_fields):
        return "FALSE"
    # Check the complete struct including new entity types, not just the known fields.
    return """(l.entity_type IS NULL AND l.entity_id IS NULL AND l.entity_run_id IS NULL
        AND l.direct_access IS TRUE AND trim(l.statement_id) <> ''
        AND l.entity_metadata IS NOT NULL
        AND to_json(l.entity_metadata, map('ignoreNullFields','true')) = '{}')"""


def classify_writer(
    entity_type: Optional[str],
    trigger_type: Optional[str] = None,
    engine_info: Optional[str] = None,  # reserved for Milestone C engine-based refinement
) -> Optional[str]:
    """Classify one lineage WRITE edge into a ``writer_class`` (or ``None`` if unplaceable).

    ``trigger_type`` (known only once Milestone C's Jobs-API read lands) splits ``JOB`` into
    ``SCHEDULED_JOB`` vs ``EVENT_JOB``. Without it, a ``JOB`` defaults to ``SCHEDULED_JOB``
    (predictability is NOT assumed — the caller flags it low-confidence via ``trigger_known``).
    """
    e = (entity_type or "").strip().upper()
    if not e:
        return None
    if _ew.classify_entity_type(e) == "external":
        return WRITER_EXTERNAL
    if e in _NOTEBOOK_ENTITY_TYPES:
        return WRITER_NOTEBOOK
    if e in _USER_ENTITY_TYPES:
        return WRITER_USER
    if st.is_dlt_entity(e):
        return WRITER_EVENT_JOB  # a continuous pipeline is an unpredictable writer
    if e in _JOB_ENTITY_TYPES:
        t = (trigger_type or "").strip().upper()
        return WRITER_EVENT_JOB if t in _EVENT_TRIGGER_TYPES else WRITER_SCHEDULED_JOB
    return None


def _writer_confidence(writer_class: str, *, trigger_known: bool) -> str:
    if writer_class in (WRITER_SCHEDULED_JOB, WRITER_EVENT_JOB):
        return "high" if trigger_known else "low"
    if writer_class in (WRITER_NOTEBOOK, WRITER_USER, WRITER_EXTERNAL):
        return "medium"
    return "low"


def classify_writers(writer_rows: Optional[Iterable[dict]], *, trigger_known: bool = False) -> list[dict]:
    """Classify a table's WRITE-lineage rows into per-writer records.

    ``writer_rows`` items carry ``entity_type``, ``entity_id``, ``workspace_id`` and (optionally)
    ``trigger_type`` / ``engine_info``. Unplaceable rows are dropped (surfaced as a degrade
    note by :func:`writer_profile`). Preserve the actor's workspace even for ad-hoc writers.
    """
    out: list[dict] = []
    for r in (writer_rows or []):
        entity = r.get("entity_type")
        wc = classify_writer(entity, r.get("trigger_type"), r.get("engine_info"))
        if (r.get("direct_sql") is True and "entity_type" in r and entity is None
                and "entity_id" in r and r["entity_id"] is None and canonical_workspace_id(r.get("workspace_id"))):
            entity, wc = "SQL_STATEMENT", WRITER_USER
        if wc is None:
            continue
        eid = r.get("entity_id")
        out.append({
            "entity_type": entity,
            "entity_id": None if eid is None else str(eid),
            "actor_workspace_id": st.lineage_workspace_id(r),
            "writer_class": wc,
            "confidence": _writer_confidence(wc, trigger_known=trigger_known),
        })
    return out


def canonical_workspace_id(value) -> Optional[str]:
    """Use the same positive, canonical ID rule as physical resource claims."""
    from .resource_claims import _numeric_id

    try:
        return _numeric_id(value, "workspace_id")
    except ValueError:
        return None


def same_workspace(actor_workspace_id, workspace_id) -> bool:
    """Unavailable or malformed origins never match, even when both are missing."""
    origin = canonical_workspace_id(actor_workspace_id)
    return origin is not None and origin == canonical_workspace_id(workspace_id)


def local_job_id(row: dict, workspace_id) -> Optional[str]:
    """Only this SDK client's JOB/WORKFLOW lineage can be probed or excluded by id."""
    from .resource_claims import _numeric_id

    if (str(row.get("entity_type") or "").strip().upper() not in _JOB_ENTITY_TYPES
            or not same_workspace(st.lineage_workspace_id(row), workspace_id)):
        return None
    try:
        return _numeric_id(row.get("entity_id"), "job_id")
    except ValueError:
        return None


def compaction_job_actor_ids(compaction_rows: Optional[Iterable[dict]]) -> set[str]:
    """Job ids (as strings) that are compaction JOB actors for a table.

    Reads ``actor_kind`` / ``actor_id`` from ``compaction_sources`` rows. These are the
    maintenance jobs governed by the compaction/PO freeze bracket — the DESCRIBE-HISTORY
    attribution behind them is operation-aware and therefore authoritative. Non-JOB actors
    (``PREDICTIVE_OPTIMIZATION`` / ``NOTEBOOK`` / ``USER`` / null id) yield nothing.
    """
    out: set = set()
    for r in (compaction_rows or []):
        if (str(r.get("actor_kind") or "").strip().upper() in _JOB_ENTITY_TYPES
                and r.get("actor_id") is not None):
            out.add(str(r.get("actor_id")))
    return out


def exclude_compaction_actor_writers(
    writer_rows: Optional[Iterable[dict]], compaction_job_ids: Iterable[str], *, workspace_id=None,
) -> list[dict]:
    """Drop only local WRITE-lineage jobs matching maintenance on THIS table.

    ``system.access.table_lineage`` records OPTIMIZE/VACUUM as a WRITE edge with no operation
    column, so a scheduled maintenance job is otherwise mis-attributed as a ``SCHEDULED_JOB``
    data-writer and double-bracketed: the compaction/PO path retires it (leaves it PAUSED) while
    the writer-stop path's forward-only unfreeze RESUMES it — the exact ``05b`` conflict
    (``expected PAUSED (retired=True) but schedule is 'UNPAUSED'``). History identifies a
    maintenance operation, not its workspace. Never use it to discard a foreign or ambiguous
    writer, or to establish the workspace of the maintenance actor itself.
    """
    ids = {str(j) for j in (compaction_job_ids or []) if j is not None}
    return [r for r in writer_rows or [] if not ids or local_job_id(r, workspace_id) not in ids]


def exclude_deleted_job_writers(
    writer_rows: Optional[Iterable[dict]], deleted_job_ids: Optional[Iterable], *, workspace_id=None,
) -> tuple[list[dict], list[dict]]:
    """Split WRITE-lineage rows into ``(kept, excluded)``, dropping JOB rows for deleted jobs.

    ``system.access.table_lineage`` keeps a WRITE edge for ~90 days after its job is deleted, so a
    job removed with a prior estate is otherwise attributed as a live ``SCHEDULED_JOB`` writer and
    emits a blocking ``STOP_WRITER_JOB`` that nothing can execute (the freeze skips a deleted job),
    deadlocking the convert. ``deleted_job_ids`` must come from a STRICT probe
    (``executor.probe_job_existence`` -> ``deleted_job_ids``): only the typed not-found proves a job
    is gone, so a permission/transient error never removes attribution. Only local JOB-type rows match;
    pipelines and ad-hoc writers pass through. Empty/None ids is a pass-through. Row dicts are
    returned verbatim (raw ``{entity_type, entity_id}`` or classified rows both work).
    """
    ids = {str(j) for j in (deleted_job_ids or []) if j is not None}
    rows = list(writer_rows or [])
    if not ids:
        return rows, []
    kept: list[dict] = []
    excluded: list[dict] = []
    for r in rows:
        if local_job_id(r, workspace_id) in ids:
            excluded.append(r)
        else:
            kept.append(r)
    return kept, excluded


def with_deleted_job_note(profile: dict, *, excluded: Optional[Iterable[dict]]) -> dict:
    """Return ``profile`` with ``NOTE_WRITER_JOB_DELETED`` merged into ``notes`` when any row was
    excluded, so the manifest keeps the evidence that a (now deleted) writer job existed."""
    if not list(excluded or []):
        return profile
    out = dict(profile)
    out["notes"] = _ew.merge_notes(profile.get("notes"), [NOTE_WRITER_JOB_DELETED])
    return out


def writer_profile(writer_rows: Optional[Iterable[dict]], *, trigger_known: bool = False) -> dict:
    """Aggregate a table's WRITE-lineage rows into a manifest-rollup profile.

    Degrades honestly: empty input, OR any row that could not be classified, adds
    ``NOTE_WRITER_ATTRIBUTION_UNAVAILABLE`` (never records "no writers / safe").
    """
    rows = list(writer_rows or [])
    classified = classify_writers(rows, trigger_known=trigger_known)
    classes = {c["writer_class"] for c in classified}
    job_ids = sorted({
        c["entity_id"] for c in classified
        if c["writer_class"] in (WRITER_SCHEDULED_JOB, WRITER_EVENT_JOB) and c["entity_id"]
    })
    attribution_unavailable = (not rows) or (len(classified) < len(rows))
    has_adhoc_positive = any(c in ADHOC_WRITER_CLASSES for c in classes)
    if has_adhoc_positive:
        has_adhoc = True                 # positive evidence is definite, even if some rows were unclassifiable
    elif attribution_unavailable:
        has_adhoc = None                 # SR7: an empty/partial read cannot rule out an ad-hoc writer
    else:
        has_adhoc = False                # every row classified, none ad-hoc -> definite no
    notes = [NOTE_WRITER_ATTRIBUTION_UNAVAILABLE] if attribution_unavailable else []
    return {
        "writer_classes": classes if classes else None,   # None only when NOTHING was classified
        "writer_job_ids": job_ids,
        "has_adhoc_writer": has_adhoc,
        "notes": _ew.merge_notes(None, notes),
    }


# --------------------------------------------------------------------------- #
# writer_sources detail table (mirrors compaction_sources)
# --------------------------------------------------------------------------- #

WRITER_SOURCES_TABLE = "writer_sources"
WRITER_SOURCES_COLUMNS: tuple[tuple[str, str], ...] = (
    ("full_name", "STRING"),
    ("catalog", "STRING"),
    ("schema", "STRING"),
    ("entity_type", "STRING"),
    ("entity_id", "STRING"),
    ("writer_class", "STRING"),
    ("confidence", "STRING"),
    ("scanned_at", "TIMESTAMP"),
    ("notes", "STRING"),
    ("next_scheduled_run_at", "TIMESTAMP"),  # next scheduled fire for a SCHEDULED_JOB writer (profiler, best-effort); NULL otherwise
    ("actor_workspace_id", "STRING"),
)
WRITER_SOURCES_COLUMN_NAMES: tuple[str, ...] = tuple(c for c, _ in WRITER_SOURCES_COLUMNS)
WRITER_IDENTITY = ("writer_class", "entity_id", "entity_type", "actor_workspace_id")


def writer_sources_fqn(manifest_catalog: str, manifest_schema: str) -> str:
    return f"{manifest_catalog}.{manifest_schema}.{WRITER_SOURCES_TABLE}"


def create_writer_sources_table_sql(manifest_catalog: str, manifest_schema: str) -> str:
    cols = ",\n  ".join(f"{n} {t}" for n, t in WRITER_SOURCES_COLUMNS)
    return (
        f"CREATE TABLE IF NOT EXISTS "
        f"{writer_sources_fqn(manifest_catalog, manifest_schema)} (\n"
        f"  {cols}\n"
        f") USING DELTA"
    )


def delete_writer_rows_sql(fqn: str, full_names: Optional[Iterable[str]]) -> Optional[str]:
    """DELETE the given tables' existing ``writer_sources`` rows (delete-then-append)."""
    names = [n for n in (full_names or []) if n]
    if not names:
        return None
    quoted = ", ".join("'" + n.replace("'", "''") + "'" for n in names)
    return f"DELETE FROM {fqn} WHERE full_name IN ({quoted})"


def writer_source_rows(
    full_name: str, catalog: str, schema: str, classified: Optional[Iterable[dict]],
    scanned_at, notes: Optional[str] = None,
) -> list[dict]:
    """One detail row per classified writer for a table."""
    rows: list[dict] = []
    seen = set()
    for c in (classified or []):
        key = tuple(c.get(k) for k in WRITER_IDENTITY)
        if key in seen:
            continue
        seen.add(key)
        rows.append({
            "full_name": full_name,
            "catalog": catalog,
            "schema": schema,
            "entity_type": c.get("entity_type"),
            "entity_id": c.get("entity_id"),
            "actor_workspace_id": c.get("actor_workspace_id"),
            "writer_class": c.get("writer_class"),
            "confidence": c.get("confidence"),
            "scanned_at": scanned_at,
            "notes": notes,
        })
    return [{name: r.get(name) for name in WRITER_SOURCES_COLUMN_NAMES} for r in rows]


# Manifest rollup columns owned by this pass (UPDATE-only merge from the profiler).
MANIFEST_WRITER_COLUMNS: tuple[str, ...] = (
    "writer_classes", "has_adhoc_writer", "writer_scanned_at", "writer_notes",
)


def build_manifest_writer_update(full_name: str, profile: dict, scanned_at) -> dict:
    """Manifest column update dict for one table's writer profile (UPDATE-only merge)."""
    classes = profile.get("writer_classes") or set()
    return {
        "full_name": full_name,
        "writer_classes": ", ".join(sorted(classes)) if classes else None,
        "has_adhoc_writer": profile.get("has_adhoc_writer"),
        "writer_scanned_at": scanned_at,
        "writer_notes": profile.get("notes"),
    }


# --------------------------------------------------------------------------- #
# Spark edges (thin) — import pyspark locally so the module stays importable in CI.
# --------------------------------------------------------------------------- #

def writer_sources_struct_type():
    from pyspark.sql.types import (
        StringType,
        StructField,
        StructType,
        TimestampType,
    )

    sql_to_spark = {"STRING": StringType(), "TIMESTAMP": TimestampType()}
    return StructType(
        [StructField(n, sql_to_spark[t], True) for n, t in WRITER_SOURCES_COLUMNS]
    )


def _reconcile_columns(spark, fqn: str) -> list[str]:
    """ALTER TABLE ADD COLUMNS for any declared column missing from the table."""
    existing = {r["col_name"] for r in spark.sql(f"DESCRIBE TABLE {fqn}").collect() if r["col_name"]}
    missing = [(n, t) for n, t in WRITER_SOURCES_COLUMNS if n not in existing]
    if missing:
        adds = ", ".join(f"{n} {t}" for n, t in missing)
        spark.sql(f"ALTER TABLE {fqn} ADD COLUMNS ({adds})")
    return [n for n, _ in missing]


def ensure_writer_sources_table(spark, manifest_catalog: str, manifest_schema: str) -> str:
    spark.sql(create_writer_sources_table_sql(manifest_catalog, manifest_schema))
    fqn = writer_sources_fqn(manifest_catalog, manifest_schema)
    _reconcile_columns(spark, fqn)
    return fqn
