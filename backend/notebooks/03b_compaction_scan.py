# Databricks notebook source
# MAGIC %md
# MAGIC # 03b — Targeted compaction rescan + action-backlog refresh (READ-ONLY)
# MAGIC
# MAGIC The dedicated operator workflow to run against ONE `catalog.schema` immediately
# MAGIC before converting it. It re-scans `DESCRIBE HISTORY` for that scope only (with its
# MAGIC own deeper `history_limit`, ignoring the profiler's `history_scanned_at` marker),
# MAGIC attributes OPTIMIZE/compaction to job/pipeline/notebook/user/Predictive-Optimization
# MAGIC actors, rewrites `<manifest>.compaction_sources` + the manifest compaction columns,
# MAGIC then regenerates `<manifest>.migration_actions` for the scope.
# MAGIC
# MAGIC Read-only: it NEVER pauses/optimizes/converts anything. Safe to re-run; a scope with
# MAGIC nothing to do is an idempotent no-op. A failed `DESCRIBE HISTORY` leaves that table's
# MAGIC prior values untouched (recorded as `history_unavailable`, not "no compaction").

# COMMAND ----------

# MAGIC %md
# MAGIC ## Widgets

# COMMAND ----------

dbutils.widgets.text("manifest_catalog", "main", "Manifest catalog")
dbutils.widgets.text("manifest_schema", "migration", "Manifest schema")
dbutils.widgets.text("target_schema", "", "Target catalog.schema to rescan (preferred)")
dbutils.widgets.text("catalog_filter", "*", "Catalog filter (glob, * = all) — used when target_schema empty")
dbutils.widgets.text("schema_filter", "*", "Schema filter (glob, * = all) — used when target_schema empty")
dbutils.widgets.text("history_limit", "200", "DESCRIBE HISTORY LIMIT per table")
dbutils.widgets.text("recent_optimize_minutes", "120", "Window (min) to flag recent OPTIMIZE/compaction")
dbutils.widgets.text("parallelism", "8", "Parallel DESCRIBE HISTORY workers")
dbutils.widgets.dropdown("refresh_actions", "true", ["true", "false"], "Regenerate migration_actions for the scope")

MANIFEST_CATALOG = dbutils.widgets.get("manifest_catalog").strip()
MANIFEST_SCHEMA = dbutils.widgets.get("manifest_schema").strip()
TARGET_SCHEMA = dbutils.widgets.get("target_schema").strip()
CATALOG_FILTER = dbutils.widgets.get("catalog_filter").strip()
SCHEMA_FILTER = dbutils.widgets.get("schema_filter").strip()
HISTORY_LIMIT = max(1, int(dbutils.widgets.get("history_limit") or 200))
RECENT_OPTIMIZE_MINUTES = int(dbutils.widgets.get("recent_optimize_minutes") or 120)
PARALLELISM = max(1, int(dbutils.widgets.get("parallelism") or 8))
REFRESH_ACTIONS = dbutils.widgets.get("refresh_actions") == "true"

# COMMAND ----------

# MAGIC %md
# MAGIC ## Bootstrap `src/` on the path

# COMMAND ----------

import os
import sys


def _bootstrap_src() -> str:
    candidates = []
    cwd = os.getcwd()
    candidates += [cwd, os.path.dirname(cwd), os.path.dirname(os.path.dirname(cwd))]
    try:
        ctx = dbutils.notebook.entry_point.getDbutils().notebook().getContext()
        nb_dir = os.path.dirname(ctx.notebookPath().get())
        candidates += ["/Workspace" + os.path.dirname(nb_dir), "/Workspace" + nb_dir]
    except Exception:
        pass
    for base in candidates:
        if base and os.path.isdir(os.path.join(base, "src", "migration")):
            src_root = os.path.join(base, "src")
            if src_root not in sys.path:
                sys.path.insert(0, src_root)
            return src_root
    raise RuntimeError("Could not locate src/migration. Checked: " + ", ".join(c for c in candidates if c))


_bootstrap_src()

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone

from migration import actions as ax
from migration import audit
from migration import compaction as cp
from migration import executor as ex
from migration import lifecycle as lc
from migration import manifest as mf
from migration import scoping as sc
from migration import streaming as st
from migration import writers as wr

manifest_fqn = mf.manifest_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
streaming_plan_fqn = st.streaming_plan_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
compaction_sources_fqn = cp.ensure_compaction_sources_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
audit.ensure_audit_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
mf.reconcile_manifest_columns(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
OPERATOR = spark.sql("SELECT current_user() AS u").collect()[0]["u"]


def _now():
    return datetime.now(timezone.utc)


def _q(value: str) -> str:
    return value.replace("'", "''")


# Resolve the scope predicate. target_schema (catalog.schema) is the precise, preferred
# selector; catalog_filter/schema_filter globs are the fallback.
if TARGET_SCHEMA:
    parts = TARGET_SCHEMA.split(".")
    if len(parts) != 2 or not all(parts):
        raise ValueError(f"target_schema must be 'catalog.schema'; got {TARGET_SCHEMA!r}")
    _cat, _sch = parts
    SCOPE_PRED = f"catalog = '{_q(_cat)}' AND schema = '{_q(_sch)}'"
else:
    def _glob(col: str, pat: str) -> str:
        if pat in ("", "*"):
            return "TRUE"
        return f"{col} LIKE '{_q(pat.replace('*', '%'))}'"

    SCOPE_PRED = f"{_glob('catalog', CATALOG_FILTER)} AND {_glob('schema', SCHEMA_FILTER)}"

print(f"Scope predicate: {SCOPE_PRED}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Rescan history + attribute compaction for the scope

# COMMAND ----------

from migration import producer_evidence as pe

in_scope = [
    r.asDict()
    for r in spark.table(manifest_fqn).where(SCOPE_PRED)
    .select("full_name", "catalog", "schema", "table_name", "state", "state_revision", "operation_id").collect()
]
print(f"Tables in scope: {len(in_scope)}")


def _scan_table(d: dict) -> dict:
    """One DESCRIBE HISTORY read -> compaction summary (thread-safe, read-only)."""
    full_name_bt = mf.make_full_name(d["catalog"], d["schema"], d["table_name"])
    try:
        df = spark.sql(f"DESCRIBE HISTORY {full_name_bt} LIMIT {HISTORY_LIMIT}")
        cols, rows = pe.history_rows(df)
        parsed = [cp.parse_history_row(r) for r in rows]
        summary = cp.summarize_compaction(
            parsed, now=_now(), recent_window_minutes=RECENT_OPTIMIZE_MINUTES,
            attribution_available=cp.has_attribution(cols),
        )
    except Exception as err:  # noqa: BLE001
        print(f"History unavailable for {full_name_bt}: {type(err).__name__}: {str(err)[:120]}")
        return {**d, "summary": cp.degraded_summary(cp.NOTE_HISTORY_UNAVAILABLE)}
    return {**d, "summary": summary}


results = []
if in_scope:
    with ThreadPoolExecutor(max_workers=PARALLELISM) as pool:
        futures = [pool.submit(_scan_table, d) for d in in_scope]
        for f in as_completed(futures):
            results.append(f.result())

# Only rewrite tables that produced a REAL summary (a failed read yields a degraded
# summary with compaction_count=None — leave those tables' prior values untouched).
real = [r for r in results if pe.compaction_complete(r["summary"])]
degraded = [r for r in results if not pe.compaction_complete(r["summary"])]

ts = _now()
# Failures invalidate proof even when action regeneration was explicitly disabled.
comp_names = [r["full_name"] for r in real]
scope_names = [d["full_name"] for d in in_scope]
if in_scope:
    rescan_claim = lc.claim(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, in_scope,
                            stage="profile", operator=OPERATOR)
if REFRESH_ACTIONS and in_scope:
    # Schema-wide actions affect even newly discovered tables, whose owners
    # cannot be checked by verifying the original table claims.
    _new_names = ({r["full_name"] for r in spark.table(manifest_fqn).where(SCOPE_PRED).select("full_name").collect()}
                  - set(scope_names))
    if _new_names:
        rescan_claim.release()  # no detail or actions published
        audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [
            audit.build_audit_row(full_name=fn, action=audit.ACTION_LIFECYCLE_CLAIM, phase=audit.PHASE_SKIPPED,
                                  operation_id=rescan_claim.operation_id, operator=OPERATOR, created_at=_now(),
                                  detail="rescan_scope_expanded") for fn in sorted(_new_names)
        ])
        raise lc.ClaimConflict("New manifest tables appeared during compaction scan; refresh before rescanning")
if real:
    pe.begin_replacement(rescan_claim, comp_names, "compaction")
    del_sql = cp.delete_compaction_rows_sql(compaction_sources_fqn, comp_names)
    if del_sql:
        rescan_claim.verify()
        spark.sql(del_sql)
    detail_rows = []
    manifest_updates = []
    for r in real:
        actors = cp.compaction_source_rows(r["full_name"], r["catalog"], r["schema"], r["summary"], ts)
        detail_rows.extend(actors)
        upd = cp.build_manifest_compaction_update(r["full_name"], r["summary"], ts)
        upd["producer_compaction"] = pe.receipt(rescan_claim.operation_id, True, kind="compaction", details=actors)
        upd["producer_actions"] = f"PENDING:{rescan_claim.operation_id}"
        upd["updated_at"] = ts
        manifest_updates.append(upd)
    if detail_rows:
        rescan_claim.verify()
        spark.createDataFrame(
            detail_rows, schema=cp.compaction_sources_struct_type()
        ).write.mode("append").saveAsTable(compaction_sources_fqn)
    rescan_claim.advance(manifest_updates, [*cp.MANIFEST_COMPACTION_COLUMNS, "updated_at",
                                            "producer_compaction", "producer_actions"])
if degraded:
    rescan_claim.advance([
        dict(full_name=r["full_name"], producer_compaction=pe.receipt(rescan_claim.operation_id, False),
             producer_actions=f"PENDING:{rescan_claim.operation_id}") for r in degraded
    ], ["producer_compaction", "producer_actions"])

with_actors = sum(1 for r in real if r["summary"].get("actor_count"))
print(f"Compaction rescan: {len(real)} table(s) rewritten "
      f"({with_actors} with attributed compaction actors); "
      f"{len(degraded)} prior details retained (history or attribution unavailable).")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Regenerate the action backlog for the scope

# COMMAND ----------

actions_read = False
complete = set()
if not REFRESH_ACTIONS:
    print("refresh_actions=false -> skipping migration_actions refresh.")
elif not in_scope:
    print("No tables in scope -> nothing to regenerate.")
else:
    try:
        ax.ensure_actions_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
        manifest_rows = [r.asDict() for r in spark.table(manifest_fqn)
                         .where(sc.full_name_in_predicate(scope_names)).collect()]
        if sorted(r["full_name"] for r in manifest_rows) != sorted(scope_names):
            raise ValueError("Incomplete manifest for compaction refresh")
        streaming_by_table, compaction_by_table, writer_by_table = pe.action_inputs(
            spark, scope_names, streaming_plan_fqn, compaction_sources_fqn,
            wr.writer_sources_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA))
        # Verify the published writer set before applying the fresh exclusion below.
        complete, schemas = pe.retirement_scope(
            manifest_rows, compaction_by_table, streaming_by_table, writer_by_table)
        action_scope = sc.wave_member_predicate(sorted(complete), sorted(schemas))
        open_in_scope = pe.open_actions(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, action_scope)
        _obligations = ex.read_frozen_ledger_rows(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, where_predicate=action_scope)
        _open_brackets = ax.read_open_bracket_actions(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, where_predicate=action_scope,
            expected_actions=open_in_scope)
        _protected = ax.protected_bracket_keys(_obligations) if _open_brackets else set()
        actions_read = True
    except Exception as err:  # noqa: BLE001
        complete = set()
        print(f"Action inputs unavailable; preserving obligations: {type(err).__name__}: {str(err)[:160]}")

if actions_read:
    # As in 00, a maintenance id can exclude only a writer proven local.
    # If SDK identity is unavailable, retain all writer obligations.
    _writer_workspace_id = None
    if writer_by_table:
        try:
            _writer_workspace_id = ex.workspace_client().get_workspace_id()
        except Exception as err:  # noqa: BLE001
            print(f"Writer exclusion unavailable ({type(err).__name__}: {str(err)[:120]}); keeping all writers")
    writer_by_table = {
        _fn: wr.exclude_compaction_actor_writers(
            _rows, wr.compaction_job_actor_ids(compaction_by_table.get(_fn, [])), workspace_id=_writer_workspace_id)
        for _fn, _rows in writer_by_table.items()
    }

    wave_by_table: dict = {}
    try:
        wp = f"{MANIFEST_CATALOG}.{MANIFEST_SCHEMA}.wave_plan"
        for r in spark.table(wp).where(SCOPE_PRED).select(
            "full_name", "plan_run_id", "wave_id"
        ).collect():
            wave_by_table[r["full_name"]] = {"plan_run_id": r["plan_run_id"], "wave_id": r["wave_id"]}
    except Exception:  # noqa: BLE001
        pass

    now = _now()
    generated = ax.generate_actions(
        manifest_rows,
        streaming_by_table=streaming_by_table,
        compaction_by_table=compaction_by_table,
        writer_by_table=writer_by_table,
        wave_by_table=wave_by_table,
        source="03b_compaction_scan",
        now=now,
    )
    generated_keys = [r["action_key"] for r in generated]
    stale = ax.regeneration_obsolete_keys(open_in_scope, complete, schemas, manifest_rows,
                                         generated_keys, _open_brackets, _protected)
    rescan_claim.verify()
    ax.merge_action_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, generated)

    if stale:
        rescan_claim.verify()
        ax.mark_obsolete(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, stale, updated_at=now)

    print(f"migration_actions: generated/refreshed {len(generated)} action(s); "
          f"marked {len(stale)} obsolete for the scope.")

if in_scope:
    pe.finish_actions(rescan_claim, scope_names, complete, enabled=REFRESH_ACTIONS)

# COMMAND ----------

# MAGIC %md
# MAGIC ## Open actions for the scope (quick look)

# COMMAND ----------

try:
    display(
        spark.table(ax.action_queue_open_view_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA))
        .where(SCOPE_PRED)
    )
except Exception as err:  # noqa: BLE001
    print(f"action_queue_open view unavailable ({str(err)[:120]})")
