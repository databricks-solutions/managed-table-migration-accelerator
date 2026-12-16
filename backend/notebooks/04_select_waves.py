# Databricks notebook source
# MAGIC %md
# MAGIC # 04 (selector) — Resolve wave targets for the convert `for_each`
# MAGIC
# MAGIC Checks the current generation and full membership against the review. Records
# MAGIC the expected runnable waves (including an explicit empty set), then publishes
# MAGIC `reviewed_selection` followed by `{plan_run_id, wave_id, scope_digest}` objects
# MAGIC in `wave_targets` for `convert_waves`. No workload or table conversion runs here.
# MAGIC
# MAGIC Selector rules (see `lineage.resolve_wave_targets`):
# MAGIC - `wave_ids` (comma-separated) is exclusive with `target_schema`/`bucket`.
# MAGIC - `target_schema` is an exact `catalog.schema`; may combine with `bucket`.
# MAGIC - streaming waves are excluded from a schema/bucket scope unless
# MAGIC   `include_streaming=true` or `bucket=streaming`.
# MAGIC - no selector => error (there is no implicit convert-all). A valid scope with no
# MAGIC   runnable waves publishes `[]` and succeeds idempotently.

# COMMAND ----------

# MAGIC %md
# MAGIC ## How to set the widgets (operator guide)
# MAGIC
# MAGIC **Job 04 (convert)** normally takes exactly one explicit `wave_ids` value, with
# MAGIC `expected_plan_run_id` and `expected_scope_digest` from the same review. Explicitly
# MAGIC selecting a streaming wave counts as deliberate inclusion.
# MAGIC
# MAGIC **Expert Jobs/CLI only:** `allow_unreviewed=true` with both review fields empty
# MAGIC allows the broader selectors below. The resulting targets are still pinned.
# MAGIC
# MAGIC **Step 1 — choose ONE selector:**
# MAGIC
# MAGIC | Widget | Set it to | Example | Notes |
# MAGIC |---|---|---|---|
# MAGIC | `target_schema` | an exact `catalog.schema` | `edp_slv_dev.sales` | Expert only. Matches `wave_plan.group_key`. |
# MAGIC | `wave_ids` | one or more wave ids | `wave_03` | Comma-separated. **Exclusive** with `target_schema`/`bucket`. ⚠️ Via the CLI `--params` you can only pass ONE id (comma is the param separator); pass several only from the Jobs UI. |
# MAGIC
# MAGIC **Step 2 (optional) — refine a `target_schema` scope with `bucket`:**
# MAGIC
# MAGIC `bucket` is a **filter, not a standalone selector** — pair it with a `target_schema`
# MAGIC (a non-streaming `bucket` alone is rejected, since it would convert that bucket across
# MAGIC *every* schema in the plan). The one exception is `bucket=streaming`, which stays a valid
# MAGIC standalone selector (see Step 3 — a `target_schema` scope skips streaming waves).
# MAGIC
# MAGIC | `bucket` | Meaning / conversion window |
# MAGIC |---|---|
# MAGIC | `(all)` | No filter — every bucket in the scope (default). |
# MAGIC | `pilot` | Auto-picked proof-of-tooling wave — low blast radius, safe to convert during business hours. |
# MAGIC | `normal` | Routine tables — best converted during the owning team's off-peak hours. |
# MAGIC | `streaming` | Has streaming — coordinated window; **restart** every stream reader/writer immediately after convert. |
# MAGIC | `compat` | Has external (non-Databricks) readers — coordinated window; after convert move them to UC open APIs (Compatibility Mode only if they cannot). |
# MAGIC | `share` | Delta-shared — coordinated window; **re-share** to recipients after convert (not auto-updated). |
# MAGIC | `final_large` | Largest tables — schedule for a low-traffic window (overnight or weekend). |
# MAGIC
# MAGIC **Step 3 — streaming:** `include_streaming` defaults to `false`, so a `target_schema` /
# MAGIC `bucket` scope **skips** streaming waves. Convert them deliberately with `bucket=streaming`
# MAGIC (or set `include_streaming=true` to fold them into a schema pass).
# MAGIC
# MAGIC **Reminders:**
# MAGIC - The conversion-safety flags (`confirm_compaction_paused`, `recent_optimize_minutes`,
# MAGIC   `convert_max_tables_per_wave`) are set on **Job 04**, not here.
# MAGIC - Only waves with a remaining `DRY_RUN_OK` / `CONVERTING` member are runnable, so
# MAGIC   re-running a fully-migrated scope is a safe, empty no-op.
# MAGIC - An unknown `bucket` or a scope that matches no waves fails loudly (likely a typo).

# COMMAND ----------

# MAGIC %md
# MAGIC ## Widgets

# COMMAND ----------

dbutils.widgets.text("manifest_catalog", "main", "Manifest catalog")
dbutils.widgets.text("manifest_schema", "migration", "Manifest schema")
dbutils.widgets.text("operator", "", "Operator (server-injected attribution; blank = current_user)")
dbutils.widgets.text("job_id", "", "Databricks job id")
dbutils.widgets.text("job_run_id", "", "Databricks job run id")
dbutils.widgets.text("expected_plan_run_id", "", "Reviewed plan generation")
dbutils.widgets.text("expected_scope_digest", "", "Reviewed wave digest")
dbutils.widgets.dropdown("allow_unreviewed", "false", ["false", "true"], "Expert Jobs/CLI selection only")
dbutils.widgets.text("target_schema", "", "Exact catalog.schema (blank = use wave_ids)")
dbutils.widgets.text("wave_ids", "", "Explicit wave ids (comma-separated; exclusive with target_schema)")
# bucket is a fixed enum — a dropdown prevents typos and surfaces every value (incl. pilot).
# "(all)" is the sentinel for "no bucket filter" (dropdowns can't use an empty value reliably).
dbutils.widgets.dropdown(
    "bucket", "(all)",
    ["(all)", "pilot", "normal", "streaming", "compat", "share", "final_large"],
    "Bucket filter ((all) = every bucket in scope)",
)
dbutils.widgets.dropdown("include_streaming", "false", ["true", "false"], "Allow streaming waves in a schema scope")

MANIFEST_CATALOG = dbutils.widgets.get("manifest_catalog").strip()
MANIFEST_SCHEMA = dbutils.widgets.get("manifest_schema").strip()
RAW_WAVE_IDS = dbutils.widgets.get("wave_ids")
RAW_TARGET_SCHEMA = dbutils.widgets.get("target_schema")
RAW_BUCKET = dbutils.widgets.get("bucket")
EXPECTED_PLAN_RUN_ID = dbutils.widgets.get("expected_plan_run_id")
EXPECTED_SCOPE_DIGEST = dbutils.widgets.get("expected_scope_digest")
ALLOW_UNREVIEWED = dbutils.widgets.get("allow_unreviewed")
TARGET_SCHEMA = RAW_TARGET_SCHEMA.strip() or None
WAVE_IDS = [w.strip() for w in RAW_WAVE_IDS.split(",") if w.strip()]
_bucket = RAW_BUCKET.strip()
BUCKET = None if _bucket in ("", "(all)") else _bucket
INCLUDE_STREAMING = dbutils.widgets.get("include_streaming") == "true"

# COMMAND ----------

# MAGIC %md
# MAGIC ## Bootstrap + imports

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

import json
from datetime import datetime, timezone

from migration import audit
from migration import gate_eval as ge
from migration import lineage as lin
from migration import manifest as mf
from migration import operation_receipts as receipts
from migration import reviewed_scope as review

mf.reconcile_manifest_columns(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
audit.ensure_audit_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
wave_plan_fqn = lin.wave_plan_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
manifest_fqn = mf.manifest_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)


def _now():
    return datetime.now(timezone.utc)


def _operator():
    _op = (dbutils.widgets.get("operator") or "").strip()
    if _op:
        return _op
    try:
        return spark.sql("SELECT current_user() AS u").collect()[0]["u"]
    except Exception:  # noqa: BLE001
        return None


def _job_run_id():
    run_id = dbutils.widgets.get("job_run_id").strip()
    if run_id:
        return run_id
    try:
        ctx = dbutils.notebook.entry_point.getDbutils().notebook().getContext()
        opt = ctx.tags().get("jobRunId")
        return opt.get() if opt.isDefined() else None
    except Exception:  # noqa: BLE001
        return None

# COMMAND ----------

# MAGIC %md
# MAGIC ## Resolve targets (pure) + publish the task value

# COMMAND ----------

def _selection(reviewed):
    wp = spark.table(wave_plan_fqn).select(
        "plan_run_id", "wave_id", "wave_order", "bucket", "group_key", "full_name"
    )
    states = spark.table(manifest_fqn).select("full_name", "eligibility", "state", "state_revision", "operation_id")
    rows = [r.asDict() for r in wp.join(states, on="full_name", how="left").collect()]
    # Never resolve a reused wave id against a different generation, even for a no-op.
    plan = lin.current_plan_run_id(rows)
    if reviewed and plan != EXPECTED_PLAN_RUN_ID:
        raise ValueError("Plan generation changed; review the wave again")
    candidates = lin.resolve_wave_targets(
        rows, wave_ids=WAVE_IDS or None, target_schema=TARGET_SCHEMA, bucket=BUCKET,
        include_streaming=INCLUDE_STREAMING, include_inactive=True,
    )
    ids = [w["wave_id"] for w in candidates]
    waves = [review.read_wave(spark=spark, catalog=MANIFEST_CATALOG, schema=MANIFEST_SCHEMA,
                              plan_run_id=plan, wave_id=wid) for wid in ids]
    if reviewed and (ids != [RAW_WAVE_IDS] or waves[0]["scope_digest"] != EXPECTED_SCOPE_DIGEST):
        raise ValueError("Wave review changed; review the wave again")
    included = set(ids)
    return lin.reviewed_selection(plan, ids, [r for r in rows if r["wave_id"] in included],
                                  waves, allow_unreviewed=not reviewed)


JOB_RUN_ID = _job_run_id()
audit.set_run_context(job_id=dbutils.widgets.get("job_id").strip(), job_run_id=JOB_RUN_ID)
try:
    reviewed = review.check_request(
        wave_ids=RAW_WAVE_IDS, target_schema=RAW_TARGET_SCHEMA, bucket=RAW_BUCKET,
        expected_plan_run_id=EXPECTED_PLAN_RUN_ID, expected_scope_digest=EXPECTED_SCOPE_DIGEST,
        allow_unreviewed=ALLOW_UNREVIEWED,
    )
    selection = _selection(reviewed)
    # Repeat the entire selector, not just the target list: an inactive wave can
    # become actionable, or an expert schema selector can gain another wave.
    if _selection(reviewed) != selection:
        raise ValueError("Wave selection changed before publication; review again")
except Exception as exc:
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [audit.build_audit_row(
        full_name="04_select_waves", phase="FAILED",
        action="REVIEWED_SCOPE_MISMATCH" if isinstance(exc, ValueError) else "WAVE_SELECTION_REFUSED",
        detail="Wave selection refused; refresh and review again", error_class=type(exc).__name__,
        operator=_operator(), created_at=_now(),
    )])
    raise

digests = dict(selection["waves"])
targets = [dict(plan_run_id=selection["plan_run_id"], wave_id=wid, scope_digest=digests[wid])
           for wid in selection["targets"]]
lin.task_value_size("reviewed_selection", selection)
size_bytes = lin.task_value_size("wave_targets", targets)

_execution = receipts.execution(dbutils)
if (_execution is None or _execution["task_key"] != "select_waves"
        or dbutils.widgets.getAll().get("receipt_stage") != "convert"):
    raise ValueError("Wave selection requires the select_waves attempt of job_04_convert")
_children = [receipts.wave(t["plan_run_id"], t["wave_id"]) for t in targets]
receipts.expect(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _execution, "convert", _children)

dbutils.jobs.taskValues.set(key="reviewed_selection", value=selection)
dbutils.jobs.taskValues.set(key="wave_targets", value=targets)

_lines = ge.wave_target_report(targets, size_bytes)
for _ln in _lines:
    print(_ln)

# Persist the resolution (append-only) so a read-only UI can show which waves will convert
# without recomputing lineage.resolve_wave_targets. One row per select_waves run; this is a
# selector-level verdict, so wave_id is NULL and the resolved list lives in detail (display-
# only). Failure-isolated so telemetry never blocks publishing the task value.
_selector = json.dumps({"wave_ids": WAVE_IDS or None, "target_schema": TARGET_SCHEMA,
                        "bucket": BUCKET, "include_streaming": INCLUDE_STREAMING})
try:
    ge.ensure_gate_eval_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
except Exception as _ge_ex:  # noqa: BLE001
    print(f"WARN: could not ensure {ge.GATE_EVAL_TABLE} (resolution unaffected): {str(_ge_ex)[:200]}")
ge.try_append_gate_eval_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [ge.build_gate_eval_row(
    gate_kind=ge.GATE_WAVE_TARGET_RESOLUTION, evaluated_at=_now(),
    verdict=(ge.VERDICT_RESOLVED if targets else ge.VERDICT_EMPTY), passed=bool(targets),
    reason="\n".join(_lines),
    plan_run_id=selection["plan_run_id"], wave_id=None,
    group_key=TARGET_SCHEMA, item_count=len(targets),
    detail=json.dumps({"selector": json.loads(_selector), "targets": targets}),
    selector=_selector, include_streaming=INCLUDE_STREAMING,
    source="04_select_waves", operator=_operator(), job_run_id=JOB_RUN_ID,
)])
