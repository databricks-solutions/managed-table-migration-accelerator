# Databricks notebook source
# MAGIC %md
# MAGIC # 05 — Validate converted tables
# MAGIC
# MAGIC For every table in `state='CONVERTED'`, validate the conversion and downstream health.
# MAGIC A full pass advances the table to `state='VALIDATED'`; any FAIL keeps it `CONVERTED`
# MAGIC with `validation_failed=true`. The job records this attempt's eight checks per table,
# MAGIC updates the latest `validation_results` cache and fails the task on any FAIL.
# MAGIC
# MAGIC The optional `REFRESH ... SYNC UNIFORM` is off by default. If requested, it must
# MAGIC be verified before publication. An uncertain refresh retains the claim for inspection.

# COMMAND ----------

dbutils.widgets.text("manifest_catalog", "main", "Manifest catalog")
dbutils.widgets.text("manifest_schema", "migration", "Manifest schema")
dbutils.widgets.text("operator", "", "Operator (server-injected attribution; blank = current_user)")
dbutils.widgets.text("catalog_filter", "*", "Catalog filter (glob)")
dbutils.widgets.text("schema_filter", "*", "Schema filter (glob)")
dbutils.widgets.dropdown("confirm_streaming", "true", ["true", "false"], "Confirm streaming restarts via SDK")
dbutils.widgets.dropdown("refresh_uniform", "false", ["true", "false"], "REFRESH ... SYNC UNIFORM for compat tables")

MANIFEST_CATALOG = dbutils.widgets.get("manifest_catalog").strip()
MANIFEST_SCHEMA = dbutils.widgets.get("manifest_schema").strip()
CATALOG_FILTER = dbutils.widgets.get("catalog_filter").strip()
SCHEMA_FILTER = dbutils.widgets.get("schema_filter").strip()
CONFIRM_STREAMING = dbutils.widgets.get("confirm_streaming") == "true"
REFRESH_UNIFORM = dbutils.widgets.get("refresh_uniform") == "true"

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

from datetime import datetime, timezone

from pyspark.sql import functions as F

from migration import actions as ax
from migration import audit
from migration import check_publication as cp
from migration import eligibility as elig
from migration import executor as ex
from migration import job_outcome
from migration import lifecycle as lc
from migration import manifest as mf
from migration import operation_receipts as receipts
from migration import producer_evidence as pe
from migration import restore_scope as rs
from migration import streaming as st
from migration import validate as vd
from migration import workload_platform as wp
from migration import writers as wr
import uc_ext2managed  # noqa: F401,E402  product marker (opt-out: telemetry_enabled=false)
from migration import telemetry as tm  # noqa: E402
TM = tm.start("05_validate", dbutils)  # usage telemetry: closed vocabulary only, never raises

_execution = receipts.execution(dbutils)
_params = dbutils.widgets.getAll()
if _execution is None or _params.get("receipt_stage") != "validate":
    raise RuntimeError("Validation requires a Jobs attempt. Launch job_05_validate or job_11c_bulk_validate.")
_bulk = _execution["task_key"] == "validate_one_schema"
if (_execution["task_key"] not in ("validate", "validate_one_schema")
        or any(bool(_params.get(k, "").strip()) != _bulk for k in ("plan_run_id", "batch_id"))):
    raise ValueError("Validation task and batch selection disagree; inspect the job parameters.")
_child = receipts.schema(CATALOG_FILTER, SCHEMA_FILTER) if _bulk else "single"
audit.set_run_context(job_id=_execution["job_id"], job_run_id=_execution["job_run_id"])

mf.reconcile_manifest_columns(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
manifest_fqn = mf.manifest_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
streaming_plan_fqn = st.streaming_plan_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
audit_fqn = audit.ensure_audit_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
spark.sql(vd.create_validation_results_sql(MANIFEST_CATALOG, MANIFEST_SCHEMA))
_op = (dbutils.widgets.get("operator") or "").strip()
OPERATOR = _op or spark.sql("SELECT current_user() AS u").collect()[0]["u"]
print(f"validate operator={OPERATOR} catalogs~{CATALOG_FILTER} schemas~{SCHEMA_FILTER}")


def _now():
    return datetime.now(timezone.utc)

# COMMAND ----------

# MAGIC %md
# MAGIC ## Load validation targets and their workload obligations

# COMMAND ----------

def _matches_scope(col, pattern):
    if _bulk:  # 11c supplies one literal schema, not a glob or a LIKE expression.
        return F.col(col) == pattern
    return F.lit(True) if pattern in ("", "*") else F.col(col).like(pattern.replace("*", "%"))


targets = (
    spark.table(manifest_fqn)
    .where(F.col("state").isin(sorted(lc._START["validate"])))
    .where(_matches_scope("catalog", CATALOG_FILTER))
    .where(_matches_scope("schema", SCHEMA_FILTER))
    .collect()
)
_names = [r["full_name"] for r in targets]
print(f"CONVERTED tables to validate: {len(targets)}")

# A missing plan, an incomplete producer publication or a missing restore ledger
# is unknown, not an empty restart list. Read only the selected table identities.
restart_obligations = {}
_restore_groups = {}
try:
    _streams = pe.read_detail(spark, streaming_plan_fqn, st.STREAM_IDENTITY, _names)
    _ledger = {name: [] for name in _names}
    _ledger_frame = spark.table(ex.freeze_ledger_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA))
    for _lr in ex.collect_ledger_rows(_ledger_frame.where(F.col("full_name").isin(_names))):
        _ledger[_lr["full_name"]].append(_lr)  # Reject any out-of-scope result.
        if _lr["operation_id"]:
            _restore_groups.setdefault(_lr["operation_id"], []).append(_lr)
    for r in targets:
        _fn = r["full_name"]
        restart_obligations[_fn] = ax.stream_restart_obligations(
            r.asDict(), _streams.get(_fn, []), _ledger.get(_fn, []))
except Exception as err:  # noqa: BLE001
    print(f"Streaming restart evidence unavailable: {type(err).__name__}: {str(err)[:160]}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Streaming restart confirmation (best-effort via SDK)

# COMMAND ----------

def _streaming_restart_flags(full_name, proof):
    """Only the exact run/update recorded by a verified local restore can confirm a restart."""
    pairs = restart_obligations.get(full_name)
    if pairs is None:
        return [None]
    if not pairs or not CONFIRM_STREAMING or proof is None:
        return [None] * len(pairs)
    try:
        w = ex.workspace_client()
        workspace_id = w.get_workspace_id()
    except Exception:
        return [None] * len(pairs)
    flags = []
    for stream, row in pairs:
        flags.append(None)
        if (not row or not row.get("restart_id")
                or not wr.same_workspace(stream["actor_workspace_id"], workspace_id)):
            continue
        if stream["type"] == st.TYPE_DLT:
            if not st.is_dlt_entity(stream["entity_type"]):
                continue
        elif not wr.local_job_id(dict(stream, entity_id=stream["job_or_pipeline_id"]), workspace_id):
            continue
        group = _restore_groups.get(row.get("operation_id"), [])
        if any(not rs.matches_restore_cycle(r, proof) for r in group if r["full_name"] == full_name):
            continue
        original = ax.verified_local_restore(row, workspace_id, conversion_end=proof["end_time"], group=group)
        if original is None:
            continue
        if wp.verify_restored(spark, w, group, original, policy=ex.POLICY_PREFER_PO,
                              effective_po_enabled=False, restart_id=row["restart_id"],
                              not_before=row["restore_started_at"]):
            flags[-1] = True
    return flags

# COMMAND ----------

# MAGIC %md
# MAGIC ## Run the 8 validation checks per table

# COMMAND ----------

_control = spark, MANIFEST_CATALOG, MANIFEST_SCHEMA
_receipt = receipts.begin(*_control, _execution, "validate", _child, _names, single=not _bulk)
_tables = [r.asDict() for r in targets]
_workspace = ex.workspace_client() if any(t["state"] == elig.STATE_CONVERTED for t in _tables) else None
# Reject ambiguous history or a replaced UC object before taking any claims.
_proofs = vd.read_validation_cycles(*_control, _workspace, _tables)
op = lc.claim(*_control, targets, stage="validate", operator=OPERATOR)
vd.record_validation_cycles(op, _proofs)
all_rows = []
state_updates = []


def _require_unchanged(tables):
    current = vd.read_validation_cycles(*_control, _workspace, tables)
    if current != {t["full_name"]: _proofs[t["full_name"]] for t in tables if t["full_name"] in _proofs}:
        raise RuntimeError("Conversion changed during validation; inspect the retained claim")


for d in _tables:
    full_name = d["full_name"]
    bt = mf.make_full_name(d["catalog"], d["schema"], d["table_name"])
    snap = _proofs.get(full_name, {})
    pre_version = snap.get("pre_convert_version")
    pre_files = snap.get("pre_convert_num_files")
    pre_size = snap.get("pre_convert_size_bytes")
    results = []

    # 1. Type == MANAGED
    results.append((1, "type", *vd.type_status(vd.verify_managed(spark, bt))))

    # 2. Integrity (numFiles / sizeInBytes vs pre-convert snapshot)
    cur = vd.current_detail(spark, bt)
    results.append((2, "integrity", *vd.integrity_status(pre_files, pre_size, cur["num_files"], cur["size_bytes"])))

    # 3. Row-count vs pre-convert boundary (time-travel)
    pre_count = vd.count_as_of(spark, bt, pre_version)
    post_count = vd.count_current(spark, bt)
    results.append((3, "rowcount", *vd.rowcount_status(pre_count, post_count)))

    # 4. Readability (name-based sample SELECT)
    results.append((4, "readability", *vd.readability_status(vd.sample_read_ok(spark, bt))))

    # 5. History retained (pre-conversion versions present)
    results.append((5, "history_retained", *vd.history_retained_status(vd.history_min_version(spark, bt), pre_version)))

    # 6. Predictive Optimization status (record for cleanup job)
    po_enabled = vd.detect_po_enabled(spark, bt, d["catalog"])
    results.append((6, "predictive_optimization", *vd.po_status(po_enabled)))

    # 7. Streaming restart confirmation
    flags = _streaming_restart_flags(full_name, _proofs.get(full_name))
    restart = vd.streaming_restart_status(flags)
    if None in flags:
        restart = (vd.WARN, "UNKNOWN: inspect stream inventory, restore ledger and live runs before retrying.")
    results.append((7, "streaming_restart", *restart))

    # 8. Compatibility Mode confirmation (if applicable)
    props = cur.get("properties") or {}
    last_refreshed = None
    if d.get("needs_compatibility_mode"):
        if REFRESH_UNIFORM and full_name in _proofs:
            _require_unchanged([d])
            last_refreshed = cp.refresh_uniform(op, d)
        else:
            desc_ext = vd.describe_extended_map(spark, bt)
            last_refreshed = desc_ext.get("Last Refreshed Version") or desc_ext.get("Last Refreshed")
    results.append((8, "compatibility_mode", *vd.compat_status(
        bool(d.get("needs_compatibility_mode")),
        props.get("delta.universalFormat.enabledFormats"),
        last_refreshed,
    )))

    new_state, validation_failed = vd.finalize_validation(
        [{"status": s} for (_, _, s, _) in results], d["state"]
    )
    state_updates.append({
        "full_name": full_name, "state": new_state,
        "validation_failed": validation_failed, "po_enabled": po_enabled, "updated_at": _now(),
    })

    checked_at = _now()
    for (num, name, status, detail) in results:
        all_rows.append({
            "full_name": full_name, "catalog": d["catalog"], "schema": d["schema"],
            "check_num": num, "check_name": name, "status": status, "detail": detail,
            "overall_state": new_state, "validated_at": checked_at,
        })

print(f"Validated {len(targets)} tables -> {len(all_rows)} check rows")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Persist results + advance state (VALIDATED on full pass)

# COMMAND ----------

_require_unchanged(_tables)
if cp.publish(op, all_rows, state_updates) != len(targets):
    raise RuntimeError("Incomplete validation publication; inspect the accepted checks.")

# Seal only accepted checks, never a read of the mutable compatibility cache.
_items = vd.receipt_items(op.operation_id, _proofs, all_rows, state_updates)
_outcome = _receipt.complete(_items)
if _outcome != receipts.combine(item["outcome"] for item in _items):
    _outcome = "UNKNOWN"

validated = sum(1 for s in state_updates if s["state"] == elig.STATE_VALIDATED)
failed = sum(1 for s in state_updates if s["validation_failed"])
print(f"VALIDATED: {validated}   still CONVERTED (validation_failed): {failed}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Sign-off summary

# COMMAND ----------

vr = spark.createDataFrame(all_rows, schema=", ".join(f"{n} {t}" for n, t in vd.VALIDATION_COLUMNS))

print("=== Overall outcome ===")
vr.groupBy("overall_state").agg(F.countDistinct("full_name").alias("tables")).show(truncate=False)

print("=== Failed checks ===")
(
    vr.where(F.col("status") == vd.FAIL)
    .groupBy("check_name").agg(F.countDistinct("full_name").alias("tables"))
    .orderBy(F.desc("tables")).show(truncate=False)
)

print("=== Warnings (advisory) ===")
(
    vr.where(F.col("status") == vd.WARN)
    .groupBy("check_name").agg(F.countDistinct("full_name").alias("tables"))
    .orderBy(F.desc("tables")).show(truncate=False)
)

pending = sum(1 for s in state_updates if s["state"] == elig.STATE_CONVERTED)
print(f"SIGN-OFF: validated={validated}  failed={failed}  pending(CONVERTED)={pending}")

display(vr.orderBy("overall_state", "full_name", "check_num"))

# COMMAND ----------

# MAGIC %md
# MAGIC ### Usage telemetry (opt-out: `telemetry_enabled=false`)
# MAGIC One best-effort ping with banded validated / failed / pending counts. Never raises.

# COMMAND ----------

TM.finish(
    {"SUCCEEDED": tm.OUTCOME_OK, "NO_OP": tm.OUTCOME_NOOP}.get(_outcome, tm.OUTCOME_FAILED),
    mode=tm.MODE_EXECUTE,
    selector="none",
    counts={"targets": tm.size(state_updates), "validated": validated,
            "failed": failed, "pending": pending},
)
job_outcome.require_complete(_outcome)
