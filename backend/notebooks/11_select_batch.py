# Databricks notebook source
# MAGIC %md
# MAGIC # 11 — Select batch: resolve a parallel-safe batch into wave + schema targets
# MAGIC
# MAGIC Resolves `batch_id` (from `wave_parallel_groups`, pinned to `plan_run_id`) into the
# MAGIC `for_each` inputs the bulk jobs consume. It (1) reconciles the manifest schema ONCE,
# MAGIC single-threaded, so no `ALTER TABLE` lands mid fan-out (MetadataChangedException would
# MAGIC fail every concurrent convert), and (2) RE-VERIFIES the batch is still conflict-free
# MAGIC against CURRENT maintenance, stream and writer signals before parallel fan-out.
# MAGIC Bulk convert also requires a review of the full batch, including completed waves.

# COMMAND ----------

dbutils.widgets.text("manifest_catalog", "main", "Manifest catalog")
dbutils.widgets.text("manifest_schema", "migration", "Manifest schema")
dbutils.widgets.text("job_id", "", "Databricks job id")
dbutils.widgets.text("job_run_id", "", "Databricks job run id")
dbutils.widgets.text("operator", "", "Operator (blank = current_user)")
dbutils.widgets.text("plan_run_id", "", "Plan generation id (required)")
dbutils.widgets.text("batch_id", "", "Parallel-safe batch id from wave_parallel_groups (required)")
dbutils.widgets.text("expected_batch_digest", "", "Reviewed batch digest (bulk convert only)")
dbutils.widgets.text("bulk_max_parallel", "4", "Max parallel waves in the batch")
dbutils.widgets.text("convert_remaining_only", "false",
                     "Fan out only over waves with tables left to convert (bulk convert resume)")

MANIFEST_CATALOG = dbutils.widgets.get("manifest_catalog").strip()
MANIFEST_SCHEMA = dbutils.widgets.get("manifest_schema").strip()
PLAN_RUN_ID = dbutils.widgets.get("plan_run_id").strip()
BATCH_ID = dbutils.widgets.get("batch_id").strip()
BULK_MAX_PARALLEL = max(1, int(dbutils.widgets.get("bulk_max_parallel") or 4))
CONVERT_REMAINING_ONLY = dbutils.widgets.get("convert_remaining_only").strip().lower() == "true"

if not CONVERT_REMAINING_ONLY and (not PLAN_RUN_ID or not BATCH_ID):
    raise ValueError("plan_run_id and batch_id are REQUIRED — launch the bulk campaign from "
                     "the Bulk Convert screen, which supplies both from wave_parallel_groups.")

# COMMAND ----------

import os
import sys
from datetime import datetime, timezone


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

from pyspark.sql import functions as F

from migration import audit
from migration import lineage as lin
from migration import manifest as mf
from migration import operation_receipts as receipts
from migration import parallelism as par

if CONVERT_REMAINING_ONLY:
    from migration import reviewed_scope as review

    EXPECTED_BATCH_DIGEST = dbutils.widgets.get("expected_batch_digest")
    audit.set_run_context(job_id=dbutils.widgets.get("job_id").strip(),
                          job_run_id=dbutils.widgets.get("job_run_id").strip())

# Reconcile the manifest schema ONCE, single-threaded, BEFORE fan-out. This is the
# MetadataChangedException defense: any ALTER TABLE ADD COLUMNS during parallel converts
# would fail every concurrent write. ensure_manifest_table runs the reconcile idempotently.
mf.ensure_manifest_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
audit.ensure_audit_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)

# COMMAND ----------

wpg_fqn = par.wave_parallel_groups_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
wave_plan_fqn = lin.wave_plan_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
_recovery = (
    "Use the single-wave jobs one at a time (05b for unfreeze) or inspect the ledger for manual "
    "recovery. Refresh evidence with the profiler and re-run the wave planner before retrying in parallel."
)


def _read_plan():
    batch_rows = spark.table(wpg_fqn).where(
        (F.col("plan_run_id") == PLAN_RUN_ID) & (F.col("batch_id") == BATCH_ID)
    ).collect()
    if not batch_rows:
        raise RuntimeError(
            f"batch {BATCH_ID} not in wave_parallel_groups for plan {PLAN_RUN_ID}. "
            "Re-run the wave planner + reopen the Bulk Convert screen (plan drift).")

    batch_wave_ids = sorted({r["wave_id"] for r in batch_rows})
    if CONVERT_REMAINING_ONLY and len(batch_wave_ids) != len(batch_rows):
        raise ValueError("Duplicate batch members; review the batch again")
    if len(batch_wave_ids) > BULK_MAX_PARALLEL:
        raise RuntimeError(
            f"batch {BATCH_ID} has {len(batch_wave_ids)} waves > bulk_max_parallel={BULK_MAX_PARALLEL}. "
            "Lower the planner's batch cap or raise bulk_max_parallel; refusing an over-cap batch.")

    plan_wave_rows = [r.asDict() for r in spark.table(wave_plan_fqn).where(
        (F.col("plan_run_id") == PLAN_RUN_ID) & (F.col("wave_id").isin(batch_wave_ids))).collect()]
    plan_wave_ids = {r["wave_id"] for r in plan_wave_rows}
    missing_from_plan = [wid for wid in batch_wave_ids if wid not in plan_wave_ids]
    if missing_from_plan:
        raise RuntimeError(
            f"batch {BATCH_ID} references wave(s) {missing_from_plan} absent from wave_plan for "
            f"plan {PLAN_RUN_ID} (stale batch / plan drift). Re-run the wave planner + reopen the "
            "Bulk Convert screen. Refusing to publish under-covered schema targets.")
    return batch_wave_ids, plan_wave_rows


def _read_members(plan_wave_rows):
    # A partial manifest read cannot prove that only one wave remains.
    plan = {r["full_name"]: r for r in plan_wave_rows}
    try:
        manifest = spark.table(mf.manifest_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)).where(
            F.col("full_name").isin(list(plan))).select(
                "full_name", "eligibility", "state", "state_revision", "operation_id").collect()
        if (len(plan) != len(plan_wave_rows) or len(manifest) != len(plan)
                or {r["full_name"] for r in manifest} != set(plan)):
            raise ValueError("Missing or duplicate manifest members")
        return [{**plan[r["full_name"]], **r.asDict()} for r in manifest]
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"Batch {BATCH_ID} resume evidence unavailable ({type(exc).__name__}). {_recovery}") from exc


def _workload_check(batch_wave_ids, plan_wave_rows):
    # Positive conflicts still veto the original batch before resume filtering.
    if len(batch_wave_ids) == 1:
        return []
    fps = par.read_wave_fingerprints(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, plan_wave_rows)
    if CONVERT_REMAINING_ONLY and sorted(f["wave_id"] for f in fps) != batch_wave_ids:
        raise RuntimeError(f"Batch workload evidence unavailable. {_recovery}")
    edges = par.wave_conflict_edges(fps)
    mixed_tiers = len({r["bucket"] for r in plan_wave_rows}) != 1
    if edges or mixed_tiers:
        reasons = par.conflict_reasons(fps, edges)
        if mixed_tiers:
            reasons["batch"] = ["mixed_risk_tiers"]
        raise RuntimeError(f"Refusing conflicting batch {BATCH_ID}: {reasons}. {_recovery}")
    return fps


def _remaining_waves(batch_wave_ids, _members):
    # 04_convert runs coverage gates before selecting targets, so skip already unfrozen waves.
    fanout_wave_ids = par.waves_with_remaining_convert(batch_wave_ids, _members)
    if not fanout_wave_ids:
        _held = par.held_back_members(_members)
        if _held:
            _shown = ", ".join(f"{fn} ({el or 'no eligibility'})" for fn, el in _held[:10])
            _more = f" and {len(_held) - 10} more" if len(_held) > 10 else ""
            raise RuntimeError(
                f"batch {BATCH_ID} has no ELIGIBLE table left in DRY_RUN_OK/CONVERTING. "
                f"{len(_held)} table(s) were held back after the dry run (eligibility no longer "
                f"ELIGIBLE): {_shown}{_more}. Resolve their blockers (e.g. the FIX_PATH_ACCESS "
                "action — switch path-based readers/writers to name-based access), "
                "re-run the profiler, then the dry run (03), before bulk convert can take them.")
        else:
            raise RuntimeError(
                f"batch {BATCH_ID} has no ELIGIBLE table left in DRY_RUN_OK/CONVERTING — "
                "nothing left to convert. Run bulk validate (11c) "
                "if the converted members are not yet validated.")
    return fanout_wave_ids


def _select_batch():
    batch_wave_ids, plan_wave_rows = _read_plan()
    members = _read_members(plan_wave_rows) if CONVERT_REMAINING_ONLY else []
    fps = _workload_check(batch_wave_ids, plan_wave_rows)
    fanout_wave_ids = _remaining_waves(batch_wave_ids, members) if CONVERT_REMAINING_ONLY else batch_wave_ids

    # An actual singleton (including a one-wave convert resume) has no cross-wave fan-out.
    unverified = [f["wave_id"] for f in fps if f["attribution_unavailable"]]
    if len(fanout_wave_ids) > 1 and unverified:
        raise RuntimeError(
            f"Refusing parallel launch of {BATCH_ID}: attribution unavailable for {unverified}. {_recovery}")

    schemas = sorted({(r["catalog"], r["schema"]) for r in plan_wave_rows},
                     key=lambda cs: (cs[0] or "", cs[1] or ""))
    schema_targets = [{"catalog_filter": c, "schema_filter": s} for c, s in schemas]
    wave_targets = [{"plan_run_id": PLAN_RUN_ID, "wave_id": wid} for wid in fanout_wave_ids]
    if not CONVERT_REMAINING_ONLY:
        return wave_targets, schema_targets, None, fps

    # This independent read validates the generation and the complete batch, not
    # just the still-runnable subset. It must agree with the launch checks above.
    batch = review.read_batch(spark=spark, catalog=MANIFEST_CATALOG, schema=MANIFEST_SCHEMA,
                              plan_run_id=PLAN_RUN_ID, batch_id=BATCH_ID)
    if (batch["plan_run_id"] != PLAN_RUN_ID or batch["batch_id"] != BATCH_ID
            or batch["batch_digest"] != EXPECTED_BATCH_DIGEST):
        raise ValueError("Batch review changed; review the batch again")
    selection = lin.reviewed_selection(PLAN_RUN_ID, batch_wave_ids, members, batch["waves"],
                                       batch_id=BATCH_ID, batch_digest=batch["batch_digest"])
    if selection["targets"] != fanout_wave_ids:
        raise ValueError("Remaining waves changed; review the batch again")
    digests = dict(selection["waves"])
    for target in wave_targets:
        target["scope_digest"] = digests[target["wave_id"]]
    return wave_targets, schema_targets, selection, fps


def _operator():
    operator = dbutils.widgets.get("operator").strip()
    if operator:
        return operator
    try:
        return spark.sql("SELECT current_user() AS u").collect()[0]["u"]
    except Exception:
        return None


# COMMAND ----------

if CONVERT_REMAINING_ONLY:
    try:
        if not PLAN_RUN_ID or not BATCH_ID or not EXPECTED_BATCH_DIGEST.strip():
            raise ValueError("Bulk convert requires plan_run_id, batch_id and expected_batch_digest")
        result = _select_batch()
        # Repeat the live checks too: workload evidence isn't part of the digest.
        if _select_batch() != result:
            raise ValueError("Batch or workload selection changed before publication; review again")
    except Exception as exc:
        audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [audit.build_audit_row(
            full_name="11_select_batch", phase="FAILED",
            action="REVIEWED_SCOPE_MISMATCH" if isinstance(exc, ValueError) else "BULK_SELECTION_REFUSED",
            detail="Batch selection refused; refresh and review again", error_class=type(exc).__name__,
            operator=_operator(), created_at=datetime.now(timezone.utc),
        )])
        raise
    wave_targets, schema_targets, selection, _ = result
    lin.task_value_size("reviewed_selection", selection)
else:
    wave_targets, schema_targets, _, _ = _select_batch()

lin.task_value_size("wave_targets", wave_targets)
lin.task_value_size("schema_targets", schema_targets)

# Only 11b supplies neither Jobs identity nor receipt widgets to this selector.
# A missing stage on a receipt-bearing task must not make it a freeze launch.
_execution = receipts.execution(dbutils)
_params = dbutils.widgets.getAll()
if CONVERT_REMAINING_ONLY or _execution is not None or any(k.startswith("receipt_") for k in _params):
    _stage = _params.get("receipt_stage")
    _allowed = ("convert",) if CONVERT_REMAINING_ONLY else ("validate", "unfreeze")
    if _execution is None or _execution["task_key"] != "select_batch" or _stage not in _allowed:
        raise ValueError("Batch selection requires a select_batch attempt matching the receipt stage")
    if _stage == "validate":
        _children = [receipts.schema(t["catalog_filter"], t["schema_filter"]) for t in schema_targets]
    else:
        _children = [receipts.wave(t["plan_run_id"], t["wave_id"]) for t in wave_targets]
    receipts.expect(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _execution, _stage, _children)

if CONVERT_REMAINING_ONLY:
    _skipped = [wid for wid, _ in selection["waves"] if wid not in selection["targets"]]
    if _skipped:
        print(f"resume: skipping wave(s) with no ELIGIBLE table in DRY_RUN_OK/CONVERTING: {_skipped}")
    dbutils.jobs.taskValues.set(key="reviewed_selection", value=selection)

mode = "verified conflict-free for discovered actors" if len(wave_targets) > 1 else "serial wave execution"
print(f"batch {BATCH_ID}: {len(wave_targets)} wave(s), {len(schema_targets)} schema(s); {mode}.")
dbutils.jobs.taskValues.set(key="wave_targets", value=wave_targets)
dbutils.jobs.taskValues.set(key="schema_targets", value=schema_targets)
