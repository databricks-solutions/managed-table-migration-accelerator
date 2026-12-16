# Databricks notebook source
# MAGIC %md
# MAGIC # 04 — Convert: EXTERNAL → MANAGED (`SET MANAGED`)
# MAGIC
# MAGIC Converts tables that are `ELIGIBLE` **and** `DRY_RUN_OK`. This is the only notebook
# MAGIC that mutates tables. It must run from a Databricks job on a cluster pinned to a single
# MAGIC DBR 17.3 LTS+ version (or Serverless) — **never change DBR between retries** (causes
# MAGIC `VERSIONED_CLONE_INTERNAL_ERROR`).
# MAGIC
# MAGIC Guarantees: re-asserts pre-flight before each convert, `SET MANAGED` is resumable,
# MAGIC verifies `Type==MANAGED`, and writes a full audit trail. **Never** VACUUMs or UNSETs.

# COMMAND ----------

# MAGIC %md
# MAGIC ## Widgets

# COMMAND ----------

# Converts EXACTLY ONE wave (plan_run_id + wave_id), driven by the stage-04 selector via
# a Workflow for_each. There is no implicit "convert all" and no catalog/schema scoping
# (those could silently make a selected wave partial). A wave is atomic: the whole
# remaining wave is accepted or the run fails before mutating any table.
dbutils.widgets.text("manifest_catalog", "main", "Manifest catalog")
dbutils.widgets.text("job_id", "", "Databricks job id (provenance; set by the job)")
dbutils.widgets.text("job_run_id", "", "Databricks job run id (provenance; set by the job)")
dbutils.widgets.text("manifest_schema", "migration", "Manifest schema")
dbutils.widgets.text("operator", "", "Operator (server-injected attribution; blank = current_user)")
dbutils.widgets.text("selected_plan_run_id", "", "Internal selector plan")
dbutils.widgets.text("selected_wave_id", "", "Internal selector wave")
dbutils.widgets.text("selected_scope_digest", "", "Internal selector member digest")
dbutils.widgets.text("wave_ids", "", "Original wave selector")
dbutils.widgets.text("expected_plan_run_id", "", "Reviewed single-wave generation")
dbutils.widgets.text("expected_scope_digest", "", "Reviewed single-wave membership")
dbutils.widgets.text("allow_unreviewed", "false", "Explicit expert Jobs/CLI selector")
dbutils.widgets.text("plan_run_id", "", "Bulk generation only")
dbutils.widgets.text("batch_id", "", "Bulk selection only")
dbutils.widgets.text("expected_batch_digest", "", "Reviewed batch membership")
dbutils.widgets.text("max_tables", "300", "Max tables per wave (whole wave must fit; else fail)")
dbutils.widgets.text("parallelism", "4", "Parallel converts (different tables only; keep small)")
dbutils.widgets.dropdown("confirm_compaction_paused", "false", ["true", "false"],
                         "Confirm OPTIMIZE/Predictive Optimization paused (required true)")
dbutils.widgets.dropdown("confirm_vacuum_window", "false", ["true", "false"],
                         "Confirm no VACUUM in lookback or through conversion; logging can be incomplete")
dbutils.widgets.text("recent_optimize_minutes", "120",
                     "Block convert if OPTIMIZE/compaction ran within this many minutes")
dbutils.widgets.text("recent_write_minutes", "0",
                     "Block convert if a data write committed within this many minutes (0=off; fail-safe for opportunistic converts)")
dbutils.widgets.text("recent_vacuum_minutes", "120",
                     "Block convert if a VACUUM committed within this many minutes (concurrent VACUUM can fail SET MANAGED)")
dbutils.widgets.dropdown("allow_restart", "false", ["true", "false"], "Auto-restart streaming via Jobs API")
dbutils.widgets.dropdown("require_pre_convert_actions_cleared", "true", ["true", "false"],
                         "Block convert while blocking PRE_CONVERT freeze/stop actions are open")
dbutils.widgets.dropdown("require_compaction_frozen", "true", ["true", "false"],
                         "Assert the freeze ledger covers every discovered compaction job/PO for the schema")
dbutils.widgets.dropdown("require_streams_stopped", "true", ["true", "false"],
                         "Assert the freeze ledger covers every attributed stream (job/pipeline) in the wave")
dbutils.widgets.dropdown("require_writers_stopped", "true", ["true", "false"],
    "Machine-verify attributed writer jobs are stopped (freeze ledger)")
dbutils.widgets.dropdown("require_ownership_leased", "true", ["true", "false"],
                         "Block tables the convert identity is not authorized to SET MANAGED")
dbutils.widgets.text("table_owner_group", "", "Deprecated, ignored (ownership never changes)")
dbutils.widgets.text("owning_workspace", "",
                     "Assert THIS workspace owns the wave's catalogs (federation override; D4.2)")
dbutils.widgets.dropdown("require_owning_workspace", "true", ["true", "false"],
                         "Block SET MANAGED on a table discovered by a DIFFERENT workspace (D4.2)")
# Authoritative current workspace/org id (var.workspace_id) for the ownership guard's CURRENT
# side. Deterministic on serverless; distinct from owning_workspace (the operator's override).
dbutils.widgets.text("current_workspace_id", "",
                     "This workspace's numeric id (var.workspace_id; blank = runtime probe)")
# Writer-schedule advisory re-check (F2). Mirrors the profiler's margin widget EXACTLY so the
# gate-time re-derivation uses the same downtime+margin the verdict was stamped with.
dbutils.widgets.text("writer_schedule_safety_margin_min", "15",
                     "Safety margin (min) added to est downtime for the writer-schedule verdict")
dbutils.widgets.dropdown("recheck_writer_schedule_live", "false", ["true", "false"],
    "Re-read each attributed writer job's schedule from the Jobs API at convert time (bounded; advisory)")


def _boolean_widget(name):
    value = dbutils.widgets.get(name)
    if value not in ("true", "false"):
        raise ValueError(f"{name} must be exactly 'true' or 'false'")
    return value == "true"


def _window_minutes(name):
    value = dbutils.widgets.get(name)
    if not isinstance(value, str) or not value.isascii() or not value.isdecimal():
        raise ValueError(f"{name} must be a non-negative integer (0 disables the check)")
    return int(value)


MANIFEST_CATALOG = dbutils.widgets.get("manifest_catalog").strip()
MANIFEST_SCHEMA = dbutils.widgets.get("manifest_schema").strip()
PLAN_RUN_ID = dbutils.widgets.get("selected_plan_run_id")
WAVE_ID = dbutils.widgets.get("selected_wave_id")
MAX_TABLES = int(dbutils.widgets.get("max_tables"))
PARALLELISM = max(1, int(dbutils.widgets.get("parallelism")))
CONFIRM_COMPACTION_PAUSED = _boolean_widget("confirm_compaction_paused")
CONFIRM_VACUUM_WINDOW = _boolean_widget("confirm_vacuum_window")
RECENT_OPTIMIZE_MINUTES = _window_minutes("recent_optimize_minutes")
RECENT_WRITE_MINUTES = _window_minutes("recent_write_minutes")
RECENT_VACUUM_MINUTES = _window_minutes("recent_vacuum_minutes")
ALLOW_RESTART = _boolean_widget("allow_restart")
REQUIRE_ACTIONS_CLEARED = _boolean_widget("require_pre_convert_actions_cleared")
REQUIRE_COMPACTION_FROZEN = _boolean_widget("require_compaction_frozen")
REQUIRE_STREAMS_STOPPED = _boolean_widget("require_streams_stopped")
REQUIRE_WRITERS_STOPPED = _boolean_widget("require_writers_stopped")
REQUIRE_OWNERSHIP_LEASED = _boolean_widget("require_ownership_leased")
OWNER_GROUP = dbutils.widgets.get("table_owner_group").strip()
if OWNER_GROUP:
    print(f"NOTICE: table_owner_group={OWNER_GROUP!r} is deprecated and ignored — ownership never "
          "changes; the convert gate checks the convert identity's privileges instead.")
OWNING_WORKSPACE = dbutils.widgets.get("owning_workspace").strip()
REQUIRE_OWNING_WORKSPACE = _boolean_widget("require_owning_workspace")
CURRENT_WORKSPACE_ID_PARAM = dbutils.widgets.get("current_workspace_id").strip()
WRITER_SCHEDULE_SAFETY_MARGIN_MIN = float(dbutils.widgets.get("writer_schedule_safety_margin_min") or 15)
RECHECK_LIVE = dbutils.widgets.get("recheck_writer_schedule_live") == "true"

if not PLAN_RUN_ID or not WAVE_ID:
    raise ValueError("selected_plan_run_id and selected_wave_id are REQUIRED — run job_04_convert via the selector, "
                     "not this notebook directly with a blank wave.")
if not CONFIRM_COMPACTION_PAUSED:
    raise ValueError("confirm_compaction_paused must be 'true' — pause scheduled OPTIMIZE / "
                     "Predictive Optimization for the conversion window before converting.")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Bootstrap + imports + runtime gate (fail fast)

# COMMAND ----------

import json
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

from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager, suppress
from datetime import datetime, timezone

from pyspark.sql import functions as F

from migration import actions as ax
from migration import actor_origin
from migration import audit
from migration import authority as authz
from migration import compat as cm
from migration import conversion_pins
from migration import convert as cv
from migration import coverage as cov
from migration import cycles
from migration import eligibility as elig
from migration import executor as ex
from migration import gate_eval as ge
from migration import job_schedule as _sched
from migration import lifecycle as lc
from migration import lineage as lin
from migration import locations as loc
from migration import maintenance
from migration import manifest as mf
from migration import operation_receipts as receipts
from migration import path_access as pa
from migration import producer_evidence as pe
from migration import recency_evidence as revidence
from migration import reconcile as rc
from migration import reviewed_scope as review
from migration import run_ledger as rl
from migration import scoping as sc
from migration import stage_ledger as sl
from migration import streaming as st
from migration import writers as wr
import uc_ext2managed  # noqa: F401,E402  product marker (opt-out: telemetry_enabled=false)
from migration import telemetry as tm  # noqa: E402
TM = tm.start("04_convert", dbutils)  # usage telemetry: closed vocabulary only, never raises

manifest_fqn = mf.manifest_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
streaming_plan_fqn = st.streaming_plan_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
# Upgrade the manifest and audit tables in the selector, not in parallel wave workers.
audit_fqn = audit.audit_log_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
# Ensure the append-only gate-evaluation table exists (best-effort: telemetry must
# never abort a convert). Its writes below are also failure-isolated via try_append.
try:
    ge.ensure_gate_eval_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
except Exception as _ge_ex:  # noqa: BLE001
    print(f"WARN: could not ensure {ge.GATE_EVAL_TABLE} (gate verdicts unaffected): {str(_ge_ex)[:200]}")


def _now():
    return datetime.now(timezone.utc)


def _job_run_id():
    """Best-effort Jobs run id for provenance (None off-cluster / on error)."""
    try:
        ctx = dbutils.notebook.entry_point.getDbutils().notebook().getContext()
        opt = ctx.tags().get("jobRunId")
        return opt.get() if opt.isDefined() else None
    except Exception:  # noqa: BLE001
        return None


def _detect_runtime():
    raw = None
    for key in ("spark.databricks.clusterUsageTags.sparkVersion",
                "spark.databricks.clusterUsageTags.effectiveSparkVersion"):
        try:
            raw = spark.conf.get(key)
            if raw:
                break
        except Exception:
            continue
    import os
    # Databricks sets IS_SERVERLESS=TRUE on serverless compute (cluster-usage tags are absent there).
    is_serverless = os.environ.get("IS_SERVERLESS", "").strip().lower() == "true"
    for key in ("spark.databricks.clusterUsageTags.clusterName",
                "spark.databricks.clusterUsageTags.computeType"):
        try:
            if "serverless" in (spark.conf.get(key) or "").lower():
                is_serverless = True
        except Exception:
            pass
    return elig.parse_dbr_version(raw), is_serverless, raw


RUNTIME_VERSION, IS_SERVERLESS, RAW_VERSION = _detect_runtime()
if IS_SERVERLESS and not (RAW_VERSION or "").strip():
    RAW_VERSION = "serverless"
# RUN_AS is the executor identity (the one that runs SET MANAGED); OPERATOR is human attribution
# (app-injected, may be a display name). stage_run_ledger.principal is contractually RUN_AS — the
# app reads it as the convert run_as for the ownership preflight.
RUN_AS = spark.sql("SELECT current_user() AS u").collect()[0]["u"]
_op = (dbutils.widgets.get("operator") or "").strip()
OPERATOR = _op or RUN_AS
# Federation attribution (D4.2): which workspace is running this convert. Compared against
# each table's discovered_in_workspace_id (WS1 provenance) by the ownership guard below.
# Authoritative-first (var.workspace_id) so the CURRENT side is deterministic on serverless.
WORKSPACE_ID = rl.resolve_workspace_id(spark, explicit=CURRENT_WORKSPACE_ID_PARAM)
# Record this run's Jobs provenance once so every audit row carries a verifiable run link.
JOB_ID = dbutils.widgets.get("job_id").strip()
JOB_RUN_ID = dbutils.widgets.get("job_run_id").strip() or _job_run_id()
audit.set_run_context(job_id=JOB_ID, job_run_id=JOB_RUN_ID)
# Start of this convert run — stamped on the stage-run ledger row appended at the end so EVERY
# launch is recorded (with a no_op flag) even when a fully-converted wave has nothing to do.
RUN_STARTED_AT = _now()
print(f"runtime raw={RAW_VERSION} parsed={RUNTIME_VERSION} serverless={IS_SERVERLESS} operator={OPERATOR}")

if not elig.runtime_supports_set_managed(RUNTIME_VERSION, IS_SERVERLESS):
    with suppress(Exception):
        TM.trip("RUNTIME")
    raise RuntimeError(
        f"Runtime gate FAILED: SET MANAGED requires DBR 17.3 LTS+ or Serverless. Detected {RAW_VERSION}."
    )
SUPPORTS_TRUNCATE_UNIFORM = elig.runtime_supports_truncate_uniform(RUNTIME_VERSION, IS_SERVERLESS)
print(f"SET MANAGED ok; TRUNCATE UNIFORM HISTORY supported: {SUPPORTS_TRUNCATE_UNIFORM}")


def _detect_cores():
    """Best-effort classic active-executor cores. Serverless returns None (autoscales)."""
    if IS_SERVERLESS:
        return None
    try:
        per = spark.conf.get("spark.executor.cores")
        per = int(per) if per else None
    except Exception:
        per = None
    if not per:
        return None
    try:
        # Active executors excluding the driver.
        n = max(0, len([e for e in spark.sparkContext._jsc.sc().statusTracker().getExecutorInfos()]) - 1)
    except Exception:
        return None
    return per * n if n else None


ACTUAL_CORES = _detect_cores()  # compared against the wave recommendation after selection

# COMMAND ----------

# MAGIC %md
# MAGIC ## Select tables to convert (ELIGIBLE + DRY_RUN_OK + filters + wave)

# COMMAND ----------

wave_plan_fqn = f"{MANIFEST_CATALOG}.{MANIFEST_SCHEMA}.wave_plan"

# Plan-drift guard: the exact (plan_run_id, wave_id) pair must exist in the CURRENT plan.
# If the planner re-ran between selector and convert, fail before mutating anything.
try:
    wave_rows = spark.table(wave_plan_fqn).where(
        (F.col("plan_run_id") == PLAN_RUN_ID) & (F.col("wave_id") == WAVE_ID)
    ).collect()
except Exception as err:  # noqa: BLE001
    with suppress(Exception):
        TM.trip("PLAN_DRIFT")
    raise RuntimeError(f"{wave_plan_fqn} unavailable: {err}") from err
if not wave_rows:
    with suppress(Exception):
        TM.trip("PLAN_DRIFT")
    raise RuntimeError(
        f"plan drift: (plan_run_id={PLAN_RUN_ID}, wave_id={WAVE_ID}) is not in the current "
        f"{wave_plan_fqn}. Re-run the planner + selector."
    )

WAVE_BUCKET = wave_rows[0]["bucket"]
WAVE_RECOMMENDED_CORES = wave_rows[0]["recommended_cores"]
wave_member_names = [r["full_name"] for r in wave_rows]
# The wave's members define its action/ledger scope (actions carry NULL plan/wave and can
# NEVER be matched on them — see migration.scoping.wave_member_predicate). Computed once here
# and reused by both the blocking-action gate and the compaction-coverage gate below.
wave_schemas = sorted({(r["catalog"], r["schema"]) for r in wave_rows})

# Keep this original snapshot through the gates. Include interrupted and owned
# members so the claim refuses the wave instead of silently converting a subset.
targets = (
    spark.table(manifest_fqn)
    .where(F.col("full_name").isin(wave_member_names))
    .where(((F.col("eligibility") == elig.ELIGIBLE) & (F.col("state") == elig.STATE_DRY_RUN_OK))
           | F.col("state").isin(elig.STATE_CONVERTING, elig.STATE_ROLLING_BACK)
           | F.col("operation_id").isNotNull())
    .collect()
)

_execution = receipts.execution(dbutils)
if (not _execution or _execution["task_key"] != "convert_one_wave"
        or dbutils.widgets.get("receipt_stage") != "convert"):
    raise ValueError("Missing or incompatible conversion receipt identity")
_operation = receipts.begin(
    spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _execution, "convert",
    receipts.wave(PLAN_RUN_ID, WAVE_ID), [t["full_name"] for t in targets])


def _refusal(gate, reason):
    """The whole wave is refused before claim. Never change the targets' manifest state."""
    message = f"{gate}: refusing wave {WAVE_ID} plan={PLAN_RUN_ID}: {reason}"
    now = _now()
    rows = [audit.build_audit_row(
        full_name=t["full_name"], action=audit.ACTION_CONVERT, phase=audit.PHASE_SKIPPED,
        from_state=t["state"], operator=OPERATOR, runtime_version=RAW_VERSION,
        plan_run_id=PLAN_RUN_ID, wave_id=WAVE_ID,
        detail=json.dumps({"gate": gate, "message": message,
                           "dispatched": False if t["state"] == elig.STATE_DRY_RUN_OK
                           and t["operation_id"] is None else None}),
        start_time=now, end_time=now, created_at=now,
    ) for t in targets]
    try:
        audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, rows)
        if rows:
            _operation.complete(receipts.conversion_items(rows, refusal=gate))
    except Exception as err:  # noqa: BLE001 — fail loud with BOTH errors
        message += f"; could not persist refusal audit or receipts: {type(err).__name__}: {str(err)[:200]}"
    return message


@contextmanager
def _required_evidence(gate):
    """Reader/validation errors block, including an exception before a verdict exists."""
    try:
        yield
    except Exception as err:  # noqa: BLE001
        reason = f"{type(err).__name__}: {str(err)[:2000]}"
        if gate in ge.ALL_GATE_KINDS:
            with suppress(Exception):  # an observation cannot suppress the refusal
                unknown = ge.build_gate_eval_row(
                    gate_kind=gate, evaluated_at=_now(), verdict=ge.VERDICT_UNKNOWN,
                    passed=False, reason=reason, **_gate_context)
                ge.try_append_gate_eval_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [unknown])
        with suppress(Exception):
            TM.trip(gate=gate)
        raise RuntimeError(_refusal(gate, reason)) from err


_gate_context = dict(plan_run_id=PLAN_RUN_ID, wave_id=WAVE_ID, group_key=wave_rows[0]["group_key"],
                     source=cov.SOURCE_CONVERT, operator=OPERATOR, job_run_id=JOB_RUN_ID)

with _required_evidence("PLAN_DRIFT"):
    _review = review.DispatchReview(dbutils, spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, wave_rows, targets)

if targets and not CONFIRM_VACUUM_WINDOW:
    with suppress(Exception):
        TM.trip("VACUUM_WINDOW")
    raise RuntimeError(_refusal(
        "VACUUM_WINDOW", f"confirm_vacuum_window is required. Verify no VACUUM ran in the last "
        f"{RECENT_VACUUM_MINUTES} minutes and none is running or scheduled through conversion. "
        "Other clients may not log VACUUM. This confirmation never authorizes cleanup."))

streaming_in_wave = {r["full_name"] for r in wave_rows if r["has_streaming"]}
streaming_in_wave.update(t["full_name"] for t in targets if t.asDict().get("has_streaming_writer"))
if streaming_in_wave and WAVE_BUCKET != lin.BUCKET_STREAMING:
    with suppress(Exception):
        TM.trip("STREAMING_LEAK")
    raise RuntimeError(_refusal(
        "STREAMING_LEAK", f"streaming table(s) in non-streaming wave: {sorted(streaming_in_wave)[:10]}"))

if len(targets) > MAX_TABLES:
    with suppress(Exception):
        TM.trip("MAX_TABLES")
    raise RuntimeError(_refusal(
        "MAX_TABLES", f"{len(targets)} remaining table(s) > max_tables={MAX_TABLES}. "
        "Raise convert_max_tables_per_wave (and the planner cap) so the whole wave fits — "
        "refusing to convert a partial wave."
    ))
print(f"Wave {WAVE_ID} [{WAVE_BUCKET}] plan={PLAN_RUN_ID}: {len(targets)} remaining table(s) "
      f"(cap={MAX_TABLES}); recommended_cores={WAVE_RECOMMENDED_CORES}.")


def _check_actions():
    # Do not filter phase, blocking or status in SQL: NULL would silently drop a blocker.
    rows = (spark.table(ax.actions_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA))
            .where(sc.wave_member_predicate(wave_member_names, wave_schemas))
            .select("action_key", "action_kind", "scope", "catalog", "schema", "full_name",
                    "target_id", "phase", "blocking", "status").collect())
    if not isinstance(rows, list):
        raise ValueError("Malformed migration_actions result")
    members, schemas = set(wave_member_names), set(wave_schemas)
    pre_kinds = {*ax.FREEZE_KIND_PAIRS, *ax.OWNERSHIP_KIND_PAIRS,
                 ax.KIND_FIX_PATH_ACCESS, ax.KIND_UPGRADE_CONSUMER_DBR}
    seen, blockers = set(), []
    for row in rows:
        key, kind, status = row["action_key"], row["action_kind"], row["status"]
        scope, name = row["scope"], row["full_name"]
        ref = ax.scope_ref(scope, full_name=name, catalog=row["catalog"], schema=row["schema"])
        in_scope = ((scope == ax.SCOPE_TABLE and name in members) or
                    (scope == ax.SCOPE_SCHEMA and name is None and (row["catalog"], row["schema"]) in schemas))
        if (not in_scope or key != ax.action_key(kind, ref, row["target_id"]) or key in seen
                or kind not in ax.ALL_KINDS or not isinstance(row["blocking"], bool)
                or row["phase"] not in (ax.PHASE_PRE_CONVERT, ax.PHASE_POST_CONVERT, ax.PHASE_POST_ROLLBACK)
                or (kind in pre_kinds) != (row["phase"] == ax.PHASE_PRE_CONVERT)
                or status not in (*ax.RUNBOOK_ACTION_STATUSES, ax.STATUS_DONE, ax.STATUS_OBSOLETE)
                or (status == ax.STATUS_DEFERRED and kind not in ax.DEFERRABLE_KINDS)):
            raise ValueError(f"Malformed or duplicate migration_actions evidence for {key!r}")
        seen.add(key)
        if (row["phase"] == ax.PHASE_PRE_CONVERT and row["blocking"]
                and status in (ax.STATUS_OPEN, ax.STATUS_IN_PROGRESS)):
            blockers.append(key)
    if blockers:
        raise RuntimeError(
            f"{len(blockers)} open BLOCKING PRE_CONVERT action(s). Follow each action's runbook "
            f"remediation before converting. Open: {', '.join(blockers[:10])}")


if targets:
    with _required_evidence("PRE_CONVERT_ACTIONS"):
        # The queue override never waives evidence of name-based access.
        for kind in (("access", "actions") if REQUIRE_ACTIONS_CLEARED else ("access",)):
            if pe.proven([r.asDict() for r in targets], [t["full_name"] for t in targets], kind) is not True:
                raise RuntimeError(f"Missing {kind} producer evidence. Re-profile the affected scope.")
        if REQUIRE_ACTIONS_CLEARED:
            _check_actions()


_workload_client = _actor_workspace_id = None
if targets:
    try:
        _workload_client = ex.workspace_client()
        _actor_workspace_id = wr.canonical_workspace_id(_workload_client.get_workspace_id())
    except Exception as err:
        print(f"Workload workspace UNKNOWN ({type(err).__name__}); cannot verify attributed workloads")
_pins = conversion_pins.ConversionPins(
    spark, _workload_client, MANIFEST_CATALOG, MANIFEST_SCHEMA, workspace_id=_actor_workspace_id)
if targets and _actor_workspace_id and _actor_workspace_id != _execution["workspace_id"]:
    raise RuntimeError(_refusal("OWNING_WORKSPACE", "Receipt identity differs from the execution workspace"))


def _deleted_jobs(ids, job_op):
    """Only probe already attributed Jobs. Neither a widget nor a 404 proves origin."""
    if not ids:
        return set()
    try:
        deleted = ex.deleted_job_ids(ex.probe_job_existence(_workload_client, sorted(ids)))
    except Exception as err:  # noqa: BLE001 — an uncertain probe cannot waive a job
        print(f"{job_op}: job existence probe unavailable ({str(err)[:100]}); keeping all requirements")
        return set()
    if deleted:
        print(f"{job_op}: skipping deleted jobs: {', '.join(sorted(deleted))}")
    return deleted


def _local_jobs(rows, unit_for, job_op):
    return {unit["target_id"] for row in rows
            if (unit := unit_for(row)) and unit["op_kind"] == job_op
            and wr.same_workspace(row.get("actor_workspace_id"), _actor_workspace_id)}


def _require_coverage(gate, row, gaps, reads_ok):
    """Publish the shared preview/execution verdict; empty gaps alone never clear a gate."""
    with _required_evidence(gate):
        verdict, reason = row["verdict"], row["reason"]
        if (row["gate_kind"] != gate or row["source"] != cov.SOURCE_CONVERT
                or not isinstance(reason, str) or not reason.strip()
                or verdict not in (ge.VERDICT_PASS, ge.VERDICT_FAIL, ge.VERDICT_UNKNOWN)
                or row["passed"] is not (verdict == ge.VERDICT_PASS)
                or (row["passed"] and (reads_ok is not True or gaps != []))):
            raise ValueError("Inconsistent coverage evidence; recheck discovery and the freeze ledger.")
    with suppress(Exception):
        ge.try_append_gate_eval_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [row])
    if verdict != ge.VERDICT_PASS:
        print(reason)  # includes the exact manual statements for known gaps
        remedy = " Run job_03c_freeze for the uncovered units." if gaps else ""
        with suppress(Exception):
            TM.trip(gate=gate)
        raise RuntimeError(_refusal(gate, f"{verdict}: {reason[:2000]}{remedy}"))


if REQUIRE_COMPACTION_FROZEN and targets:
    with _required_evidence(ge.GATE_COMPACTION_COVERAGE):
        compaction_source_rows, comp_ledger_rows, _comp_reads_ok = cov.read_compaction_inputs(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, wave_schemas, member_names=wave_member_names)
        _local_maintenance_ids = actor_origin.local_maintenance(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, compaction_source_rows, comp_ledger_rows,
            workspace_id=_actor_workspace_id, plan=PLAN_RUN_ID, wave=WAVE_ID) if _comp_reads_ok is True else set()
        _deleted = _deleted_jobs(_local_maintenance_ids, ex.OP_PAUSE_JOB)
        _comp_row, gaps = cov.build_compaction_coverage_row(
            evaluated_at=_now(), compaction_source_rows=compaction_source_rows,
            ledger_rows=comp_ledger_rows, reads_ok=_comp_reads_ok, **_gate_context,
            workspace_id=_actor_workspace_id, absent_target_ids=_deleted)
        if _comp_row["passed"] is True:
            _pins.require("compaction", compaction_source_rows, comp_ledger_rows, _deleted)
    _require_coverage(ge.GATE_COMPACTION_COVERAGE, _comp_row, gaps, _comp_reads_ok)

if REQUIRE_STREAMS_STOPPED and targets:
    with _required_evidence(ge.GATE_STREAM_STOP_COVERAGE):
        stream_rows, stream_ledger_rows, _stream_reads_ok = cov.read_stream_inputs(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, wave_member_names)
        _deleted = _deleted_jobs(_local_jobs(stream_rows, ex.required_stream_stop_unit, ex.OP_STOP_STREAM_JOB),
                                 ex.OP_STOP_STREAM_JOB) if _stream_reads_ok is True else set()
        _stream_row, stream_gaps, unattributed = cov.build_stream_coverage_row(
            evaluated_at=_now(), stream_rows=stream_rows, ledger_rows=stream_ledger_rows,
            reads_ok=_stream_reads_ok, **_gate_context,
            workspace_id=_actor_workspace_id, absent_target_ids=_deleted)
        if _stream_row["passed"] is True:
            _pins.require("stream", stream_rows, stream_ledger_rows, _deleted)
    _require_coverage(ge.GATE_STREAM_STOP_COVERAGE, _stream_row, stream_gaps, _stream_reads_ok)
    if unattributed:
        print(ge.unattributed_caution(unattributed))

if REQUIRE_WRITERS_STOPPED and targets:
    with _required_evidence(ge.GATE_WRITER_STOP_COVERAGE):
        writer_rows, writer_ledger_rows, _writer_reads_ok = cov.read_writer_inputs(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, wave_member_names)
        _deleted = _deleted_jobs(_local_jobs(writer_rows, ex.required_writer_stop_unit, ex.OP_PAUSE_WRITER_JOB),
                                 ex.OP_PAUSE_WRITER_JOB) if _writer_reads_ok is True else set()
        _writer_row, writer_gaps = cov.build_writer_coverage_row(
            evaluated_at=_now(), writer_rows=writer_rows, ledger_rows=writer_ledger_rows,
            reads_ok=_writer_reads_ok, **_gate_context,
            workspace_id=_actor_workspace_id, absent_target_ids=_deleted)
        if _writer_row["passed"] is True:
            _pins.require("writer", writer_rows, writer_ledger_rows, _deleted)
    _require_coverage(ge.GATE_WRITER_STOP_COVERAGE, _writer_row, writer_gaps, _writer_reads_ok)

# Convert permission — the hard gate (parity with the compaction/stream gates above). SET MANAGED
# runs AS this job's identity (RUN_AS), which needs USE CATALOG + USE SCHEMA, ownership or MANAGE,
# and SELECT + MODIFY unless it owns the table. Re-read LIVE for every remaining target (a stored
# verdict is never trusted here), persist it to convert_authority (source=04_convert), write the
# OWNERSHIP_COVERAGE gate row, and block every table that is not AUTHORIZED — printing each exact
# GRANT and who can run it. An unreadable table is UNKNOWN and blocks. We NEVER auto-grant (that is
# job_03d_lease_ownership, Authorize). Skippable via require_ownership_leased=false.
if REQUIRE_OWNERSHIP_LEASED and targets:
    with _required_evidence(ge.GATE_OWNERSHIP_COVERAGE):
        _authz_names = [t["full_name"] for t in targets]
        _authz_rows = authz.refresh_authority(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _authz_names, expected_actor=RUN_AS,
            source=authz.SOURCE_CONVERT, plan_run_id=PLAN_RUN_ID, wave_id=WAVE_ID, job_run_id=JOB_RUN_ID)
        _own_row, own_gaps = authz.build_gate_row(
            _authz_rows, evaluated_at=_now(), expected_names=_authz_names, expected_actor=RUN_AS,
            **_gate_context)
        _authorized = _own_row["verdict"] == ge.VERDICT_PASS and _own_row["passed"] is True and own_gaps == []
        _permission_reason = _own_row["reason"]
        _grant_script = authz.grant_script(_authz_rows) if own_gaps else ""
    with suppress(Exception):
        ge.try_append_gate_eval_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [_own_row])
    if not _authorized:
        print(_permission_reason)
        print(_grant_script)
        with suppress(Exception):
            TM.trip(ge.GATE_OWNERSHIP_COVERAGE)
        raise RuntimeError(_refusal(ge.GATE_OWNERSHIP_COVERAGE, _permission_reason))
    print(f"convert permission: all {len(_authz_rows)} remaining table(s) AUTHORIZED for `{RUN_AS}`.")

# Federation ownership guard (D4.2 — the double-conversion wall). A catalog bound to two
# workspaces lands in BOTH installs' manifests; without this, both could SET MANAGED the same
# table. discovered_in_workspace_id (WS1 provenance) is the owner signal; owning_workspace lets
# an operator assert THIS workspace owns the wave (e.g. after a deliberate handoff). Fail loud
# BEFORE any mutation and DO NOT touch manifest state — a foreign row must stay convertible for
# its true owner (stamping BLOCKED would strand it). Skippable via require_owning_workspace=false.
if REQUIRE_OWNING_WORKSPACE and targets:
    with _required_evidence("OWNING_WORKSPACE"):
        # The configured ID can pin the validated SDK identity, never supply it.
        if _actor_workspace_id is None:
            raise RuntimeError("Missing or invalid SDK workspace ID")
        if CURRENT_WORKSPACE_ID_PARAM and CURRENT_WORKSPACE_ID_PARAM != _actor_workspace_id:
            raise RuntimeError("Configured current_workspace_id does not match the SDK workspace ID")
        WORKSPACE_ID = _actor_workspace_id
        _federation_seen = rc.has_federation_evidence(
            rl.required_workspace_ids(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
        )
        _own_blockers = rc.foreign_ownership_blockers(
            [r.asDict() for r in targets], current_workspace_id=WORKSPACE_ID,
            owning_workspace=(OWNING_WORKSPACE or None), federation_seen=_federation_seen,
        )
        if _own_blockers:
            for _b in _own_blockers[:20]:
                print(f"  [{_b['blocker']}] {_b['full_name']} "
                      f"(discovered_in_workspace_id={_b['discovered_in_workspace_id']}, "
                      f"this workspace={WORKSPACE_ID})")
            _own_units = ", ".join(b["full_name"] for b in _own_blockers[:10])
            raise RuntimeError(
                f"{len(_own_blockers)} table(s) have foreign or unknown workspace ownership. "
                f"Run from the owning workspace or confirm a deliberate handoff with "
                f"owning_workspace. Affected: {_own_units}")

# Advisory cluster-sizing self-check (never blocks). Serverless autoscales -> INFO.
if IS_SERVERLESS:
    CLUSTER_SIZE_STATUS, CLUSTER_SIZE_NOTE = elig.CHECK_INFO, "serverless_managed_scaling"
else:
    CLUSTER_SIZE_STATUS, CLUSTER_SIZE_NOTE = elig.cluster_size_status(ACTUAL_CORES, WAVE_RECOMMENDED_CORES)
print(f"cluster sizing (advisory): {CLUSTER_SIZE_STATUS} — {CLUSTER_SIZE_NOTE} "
      f"(actual_cores={ACTUAL_CORES}, recommended={WAVE_RECOMMENDED_CORES})")

# Writer-schedule verdict (ADVISORY ONLY — the reactive gates above are the authority). Re-derives
# each stored verdict against a FRESH clock (F2): a SAFE_NOW stamped at profile time may now have a
# scheduled writer inside the switch window. One-directional (never upgrades to SAFE_NOW). Escalations
# are printed LOUDLY by table but do NOT raise — WRITER_STOP_COVERAGE above already blocks an
# uncovered writer. Reuses `targets` rows already in memory (no new read on the default path).
_now_gate = _now()
_wsv_counts: dict = {}
_escalated: list = []
_rechecked_by_table: dict = {}
for _r in targets:
    _d = _r.asDict()
    _fresh = _sched.recheck_verdict_freshness(
        stored_verdict=_d.get("writer_schedule_verdict"),
        next_scheduled_write_at=_d.get("next_scheduled_write_at"),
        now=_now_gate, est_downtime_min=float(_d.get("est_downtime_minutes") or 0.0),
        safety_margin_min=WRITER_SCHEDULE_SAFETY_MARGIN_MIN)
    _v = (_fresh["verdict"] or "UNKNOWN").upper()
    _wsv_counts[_v] = _wsv_counts.get(_v, 0) + 1
    _rechecked_by_table[_d.get("full_name")] = _v
    if _fresh["escalated"]:
        _escalated.append((_d.get("full_name"), _fresh["reason"]))
if _wsv_counts:
    _mix = ", ".join(f"{k}={v}" for k, v in sorted(_wsv_counts.items()))
    print(f"writer-schedule verdict (advisory, re-checked at gate time): {_mix} — MUST_STOP/"
          f"WARN_WINDOW corroborate the writer-stop gate; SAFE_NOW/UNKNOWN do not weaken any reactive gate.")
if _escalated:
    print(f"\n⚠️  WARNING: {len(_escalated)} table(s) read SAFE_NOW at profile time but a scheduled "
          f"writer now falls inside the conversion window — verify the writer-stop freeze covers them:")
    for _fn, _why in _escalated:
        print(f"    - {_fn}: {_why}")

# External readers (ADVISORY ONLY — gates nothing). Same rule set and wording as dry-run Check 15.
# A failed view read falls back to the manifest flags with no action decision (flagged -> warned).
_target_rows = [_r.asDict() for _r in targets]
try:
    _reader_by_fn = {
        _x["full_name"]: _x["reader_readiness"]
        for _x in spark.table(cm.external_reader_readiness_view_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA))
        .where(sc.full_name_in_predicate([_d["full_name"] for _d in _target_rows]))
        .select("full_name", "reader_readiness").collect()}
except Exception as _rex:  # noqa: BLE001 — advisory only; never abort a convert
    print(f"external_reader_readiness unavailable ({str(_rex)[:100]}); using the manifest flags")
    _reader_by_fn = {_d["full_name"]: cm.reader_readiness(
        _d.get("needs_compatibility_mode"), _d.get("access_notes"), None, None) for _d in _target_rows}
_reader_states = list(_reader_by_fn.values())
_reader_warning = cm.preconvert_reader_warning(
    _reader_states.count(cm.READER_UNDECIDED), _reader_states.count(cm.READER_FGAC_REQUIRED))
if _reader_warning:
    print(f"\n⚠️  EXTERNAL READERS (advisory, wave {WAVE_ID}): {_reader_warning}")
    for _fn, _st in sorted(_reader_by_fn.items()):
        if _st in cm.READER_ATTENTION:
            print(f"    - {_fn}: {_st}")

# Optional bounded LIVE re-read (default-off; RECHECK_LIVE). For the wave's attributed writer JOB
# ids only, re-read each job's schedule from the Jobs API and fold the fresh live verdict into the
# per-table advisory using the SAME one-directional rule (combine picks the MOST RESTRICTIVE, so a
# live SAFE_NOW can never upgrade a cautious verdict — never green). Fully failure-isolated: any
# error prints a note and leaves the default-path advisory untouched. This is the ONLY place this
# block may make an API read, and only under the operator's opt-in.
if RECHECK_LIVE:
    try:
        _w = _workload_client
        _writer_rows_live, _, _wr_ok = cov.read_writer_inputs(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, wave_member_names)
        if not _wr_ok:
            print("live re-read: writer_sources unavailable — skipping (default-path advisory stands)")
        else:
            _dt_by_table = {d.get("full_name"): float(d.get("est_downtime_minutes") or 0.0)
                            for d in (_r.asDict() for _r in targets)}
            _jobs_by_table: dict = {}
            for _wr in _writer_rows_live:
                _eid = wr.local_job_id(_wr, _actor_workspace_id)
                if _eid is not None:
                    _jobs_by_table.setdefault(_wr.get("full_name"), []).append(_eid)
            _live_escalated: list = []
            for _fn, _jids in _jobs_by_table.items():
                _vs = []
                for _jid in _jids:
                    _cfg = _sched.read_job_schedule(_w, _jid)
                    if _cfg is None:
                        continue
                    _vs.append(_sched.writer_verdict(
                        trigger_type=_cfg.get("trigger_type"), pause_status=_cfg.get("pause_status"),
                        quartz_cron=_cfg.get("quartz_cron"), timezone_id=_cfg.get("timezone_id"),
                        last_run_at=None, now=_now_gate,
                        est_downtime_min=_dt_by_table.get(_fn, 0.0),
                        safety_margin_min=WRITER_SCHEDULE_SAFETY_MARGIN_MIN))
                if not _vs:
                    continue
                _live = _sched.combine_writer_verdicts(_vs)
                _lv = (_live.get("verdict") or "UNKNOWN").upper()
                # One-directional: only surface when the LIVE read is MORE cautious than the stored,
                # gate-time-rechecked verdict (i.e. a schedule changed since profiling made a
                # SAFE_NOW no longer safe). Never green.
                if _lv in ("WARN_WINDOW", "MUST_STOP") and _rechecked_by_table.get(_fn) == "SAFE_NOW":
                    _live_escalated.append((_fn, _live.get("reason") or f"live verdict {_lv}"))
            if _live_escalated:
                print(f"\n⚠️  WARNING (live re-read): {len(_live_escalated)} table(s) whose attributed "
                      f"writer job schedule changed since profiling now fall inside the window:")
                for _fn, _why in _live_escalated:
                    print(f"    - {_fn}: {_why}")
            else:
                print("live re-read: no live schedule escalations beyond the stored re-check")
    except Exception as _live_ex:  # noqa: BLE001 — advisory only; never abort a convert
        print(f"live re-read unavailable ({str(_live_ex)[:120]}) — default-path advisory stands")

# Stopping streams and having a restart checklist are independent requirements. A
# stop override never waives restart instructions, even for an unattributed client.
plan_by_table = {}
_restart_names = {t["full_name"] for t in targets}
if targets and WAVE_BUCKET == lin.BUCKET_STREAMING:
    with _required_evidence("STREAMING_PLAN_UNAVAILABLE"):
        plan_by_table = pe.read_detail(
            spark, streaming_plan_fqn, [*st.STREAM_IDENTITY, "owner", "restart_action"],
            _restart_names)
        for _target in _target_rows:
            _name = _target["full_name"]
            _instructions = plan_by_table.get(_name)
            if (not _instructions or any(not isinstance(r["restart_action"], str)
                                         or not r["restart_action"].strip() for r in _instructions)
                    or (_target.get("has_streaming_writer") and not st.has_streaming_writer(_instructions))):
                raise RuntimeError(f"Missing streaming_plan restart instructions for {_name}. Re-profile first.")
            # With no stop read, the published relationships are the only
            # baseline for detecting a partially missing restart checklist.
            if not REQUIRE_STREAMS_STOPPED and pe.details_match(_target, "stream", _instructions) is not True:
                raise RuntimeError(f"streaming_plan changed or is unproven for {_name}. Re-profile first.")
        if REQUIRE_STREAMS_STOPPED:
            # One pipeline can both read and write a table. Compare the full
            # relationship multiset; Spark can reorder rows between reads.
            def _relationship(r):
                return r["full_name"], st.stream_identity(r)

            _checked = Counter(_relationship(r) for r in stream_rows if r["full_name"] in _restart_names)
            _restart = Counter(_relationship(r) for rows in plan_by_table.values() for r in rows)
            if _restart != _checked:
                raise RuntimeError("streaming_plan changed after the stop check. Recheck the wave.")
elif targets:
    if REQUIRE_STREAMS_STOPPED:
        _unexpected = {r["full_name"] for r in stream_rows} & _restart_names
    else:
        try:
            _unexpected = {r["full_name"] for r in spark.table(streaming_plan_fqn)
                           .where(sc.full_name_in_predicate(_restart_names)).select("full_name").collect()}
        except Exception as err:  # noqa: BLE001 — stop gate explicitly waived; no known streaming targets
            print(f"streaming_plan unavailable (no streaming tables in this wave): {err}")
            _unexpected = set()
    if _unexpected:
        with suppress(Exception):
            TM.trip("STREAMING_LEAK")
        raise RuntimeError(_refusal(
            "STREAMING_LEAK", f"New streams in a non-streaming wave. Replan: {sorted(_unexpected)[:10]}"))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Pre-flight re-assert + snapshot + audit STARTED, then mark CONVERTING

# COMMAND ----------

work = []
_convert_commands = {}  # bind the quoted target and exact intent to the manifest key
_attempts = {}
_ready_gates = {}  # preserve completed checks even if a sibling prevents dispatch
intents = []
skipped_state = []      # tables that fail re-assert -> BLOCKED
already_managed = []    # a live observation cannot establish conversion provenance


def _audit(**kw):
    """build_audit_row pre-filled with this run's plan/wave/compute context."""
    base = dict(
        action=audit.ACTION_CONVERT, operator=OPERATOR, runtime_version=RAW_VERSION,
        operation_id=claim.operation_id,
        plan_run_id=PLAN_RUN_ID, wave_id=WAVE_ID, actual_cores=ACTUAL_CORES,
        recommended_cores=WAVE_RECOMMENDED_CORES, cluster_size_status=CLUSTER_SIZE_STATUS,
    )
    if kw.get("sql_command"):
        base.update(_attempts[kw["full_name"]])
    detail = kw.get("detail")
    if kw["phase"] == audit.PHASE_SKIPPED:
        detail = dict(detail) if isinstance(detail, dict) else {"message": detail}
        attempt = _attempts.get(kw["full_name"])
        if attempt and not kw.get("sql_command"):
            # Pin or sibling refusal after snapshot, but before publishing a cycle.
            base["uc_table_id"] = attempt["uc_table_id"]
        blockers = detail.get("blockers", [])
        # No recovery proof for a MANAGED observation or an unbound identity failure.
        safe = "already_managed_at_dispatch" not in blockers and (
            attempt is not None or (bool(blockers) and "conversion_evidence_unavailable" not in blockers))
        detail["dispatched"] = False if safe else None
    if isinstance(detail, dict):
        kw["detail"] = json.dumps(detail)
    base.update(kw)
    return audit.build_audit_row(**base)


# Only the initial pass can share location lookups. Workers must re-resolve
# the entire hierarchy after waiting for their turn, including the metastore.
_METASTORE_ROW = loc.resolve_metastore(spark)
_ml_status_cache = {}


def _managed_location_status(catalog, schema, *, dispatch):
    if dispatch:
        return loc.effective_managed_location_live(spark, catalog, schema)["status"]
    key = (catalog, schema)
    if key not in _ml_status_cache:
        eff = loc.effective_managed_location_live(spark, catalog, schema, metastore_row=_METASTORE_ROW)
        _ml_status_cache[key] = eff["status"]
    return _ml_status_cache[key]


_selected = []
_prior_blockers = {}
for r in targets:
    d = r.asDict()
    full_name = d["full_name"]
    if full_name != mf.plain_full_name(d["catalog"], d["schema"], d["table_name"]):
        raise lc.ClaimConflict(f"Convert target does not match manifest key: {full_name}")
    _prior_blockers[full_name] = d.get("blockers")
    _selected.append(d)


def _current_blockers(name, active):
    return loc.replace_owned_blockers(_prior_blockers[name], cv.CONVERT_EVIDENCE_BLOCKERS, active)


def _maintenance_verified(d):
    """Read again after waiting; a previous wave verdict cannot prove a current pause."""
    if not REQUIRE_COMPACTION_FROZEN or not CONFIRM_COMPACTION_PAUSED:
        return False
    try:
        sources, ledger, ok = cov.read_compaction_inputs(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [(d["catalog"], d["schema"])],
            member_names=[d["full_name"]])
        if ok is not True:
            return False
        local = actor_origin.local_maintenance(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, sources, ledger,
            workspace_id=_actor_workspace_id, plan=PLAN_RUN_ID, wave=WAVE_ID)
        return maintenance.suspension_verified(
            spark, sources, ledger, workspace=_workload_client, local_job_ids=local,
            target_name=d["full_name"], wave_sources=compaction_source_rows) is True
    except Exception as err:  # a failed live probe must not hide an observed history hit
        print(f"Maintenance verification unavailable for {d['full_name']}: {type(err).__name__}")
        return False


def _window_detail(gate, message=None):
    detail = {"message": message}
    if "vacuum_window" in gate:
        detail["vacuum_window"] = gate["vacuum_window"]
    if gate.get("blockers"):
        detail["blockers"] = gate["blockers"]
    return detail


def _live_gate(d, full_name_bt, *, dispatch):
    """Only READY with a known command is positive evidence. Never coerce NULL to False."""
    try:
        status = _managed_location_status(d["catalog"], d["schema"], dispatch=dispatch)
        uniform, note = cv.resolve_uniform(
            d.get("uniform_iceberg_enabled"), cv.read_live_properties(spark, full_name_bt))
        if note:
            print(f"  {d['full_name']}: {note}")
        gate = cv.reassert_gating(
            spark, full_name_bt=full_name_bt, uniform_iceberg_enabled=uniform,
            has_path_based_access=d.get("has_path_based_access"), path_redirect_held=pa.native_hold(d),
            supports_truncate_uniform=SUPPORTS_TRUNCATE_UNIFORM, managed_location_status=status,
        )
        if gate["disposition"] == cv.DISPOSITION_ALREADY_MANAGED:
            return gate, None
        if dispatch:
            _pins.verify(d["full_name"])
        verified = _maintenance_verified(d) if RECENT_VACUUM_MINUTES else False
        # DETAIL and type lookups can wait. History must be the last table read
        # before the worker checks ownership and issues the audited command.
        evaluated_at = _now()
        activity = revidence.read_activity(
            spark, full_name_bt, now=evaluated_at, optimize_minutes=RECENT_OPTIMIZE_MINUTES,
            write_minutes=RECENT_WRITE_MINUTES, vacuum_minutes=RECENT_VACUUM_MINUTES)
        gate = cv.apply_activity(gate, **activity, window_minutes=RECENT_VACUUM_MINUTES,
                                 vacuum_confirmed=CONFIRM_VACUUM_WINDOW, maintenance_verified=verified)
        gate["vacuum_window"]["evaluated_at"] = evaluated_at.isoformat()
        if gate["disposition"] == cv.DISPOSITION_BLOCKED and gate["blockers"]:
            return gate, None
        if gate["disposition"] != cv.DISPOSITION_READY or gate["blockers"] != [] or type(uniform) is not bool:
            raise ValueError("Incomplete conversion verdict")
        return gate, cv.build_convert_command(full_name_bt, uniform)
    except Exception as err:  # noqa: BLE001 — no command has been issued
        return {"disposition": cv.DISPOSITION_BLOCKED, "blockers": ["conversion_evidence_unavailable"],
                "error": f"{type(err).__name__}: {str(err)[:500]}"}, None


for d in _selected:
    full_name = d["full_name"]
    full_name_bt = mf.make_full_name(d["catalog"], d["schema"], d["table_name"])
    from_state = d["state"]
    gate, command = _live_gate(d, full_name_bt, dispatch=False)

    if gate["disposition"] == cv.DISPOSITION_ALREADY_MANAGED:
        already_managed.append(full_name)
        continue

    if command:
        try:
            original_id = cycles.live_identity(_workload_client, full_name, "EXTERNAL")
            snap = cv.snapshot_pre_convert(spark, full_name_bt)
            attempt = cycles.new_cycle(_workload_client, full_name, snap)
            if original_id != attempt["uc_table_id"]:
                raise ValueError("UC identity changed during snapshot")
            _attempts[full_name] = attempt
        except Exception as err:
            gate = {**gate, "disposition": cv.DISPOSITION_BLOCKED,
                    "blockers": ["conversion_evidence_unavailable"],
                    "error": f"Original object or Delta snapshot unproven: {type(err).__name__}: {str(err)[:500]}"}

    if gate["disposition"] == cv.DISPOSITION_BLOCKED:
        skipped_state.append({
            "full_name": full_name, "state": elig.BLOCKED,
            "blockers": _current_blockers(full_name, gate["blockers"]),
        })
        intents.append(dict(
            full_name=full_name, phase=audit.PHASE_SKIPPED, from_state=from_state, to_state=elig.BLOCKED,
            detail=_window_detail(gate, "pre-flight re-assert failed: " + ",".join(gate["blockers"])),
            error_message=gate.get("error"),
        ))
        continue

    _convert_commands[full_name] = (full_name_bt, command)
    _ready_gates[full_name] = gate
    work.append(d)
    intents.append(dict(
        full_name=full_name, phase=audit.PHASE_STARTED, from_state=from_state, to_state=elig.STATE_CONVERTING,
        detail=_window_detail(gate),
        sql_command=command, pre_convert_version=snap["version"], pre_convert_num_files=snap["num_files"],
        pre_convert_size_bytes=snap["size_bytes"],
    ))

from threading import Event

_review_failed = Event()


def _check_review(name=None, owner=None):
    try:
        if owner is None:
            _review.before_claim()
        else:
            _review.before_dispatch(owner)
    except Exception as err:
        _review_failed.set()  # stop queued work even if the next read succeeds
        audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [
            audit.build_audit_row(
                full_name=name or "04_convert", action="REVIEWED_SCOPE_MISMATCH", phase=audit.PHASE_FAILED,
                operator=OPERATOR, plan_run_id=PLAN_RUN_ID, wave_id=WAVE_ID, operation_id=owner,
                created_at=_now(), detail="Scope unavailable or changed; inspect any active claims and review again.",
                error_class=type(err).__name__)])
        raise RuntimeError("Scope review invalid; inspect any active claims and review again") from err


# Claim the complete selected set, including pre-flight skips, before publishing
# any decision. Never adopt the owner of an interrupted conversion.
_check_review()
claim = lc.claim(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, targets, stage="convert", operator=OPERATOR,
                 workspace=_workload_client)
if work and not already_managed:
    try:
        _pins.acquire(claim.operation_id)
    except Exception as err:
        # No worker has been dispatched. Record refusal before releasing the
        # lifecycle claim. A lost pin acknowledgement remains inspectable.
        _refused = [
            _audit(full_name=d["full_name"], phase=audit.PHASE_SKIPPED, from_state=d["state"],
                   to_state=d["state"], created_at=_now(), detail=f"Workload claim refused: {err}")
            for d in _selected]
        audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _refused)
        claim.release()
        _operation.complete(receipts.conversion_items(_refused, refusal="workload_claim_refused"))
        raise
if already_managed:
    # Keep independent refusals. No sibling can start while a live MANAGED
    # member has ambiguous provenance; neither observation nor skip is success.
    intents = [row for row in intents if row["phase"] == audit.PHASE_SKIPPED]
    intents.extend(
        dict(full_name=name, phase=audit.PHASE_SKIPPED, from_state=elig.STATE_DRY_RUN_OK,
             to_state=elig.STATE_DRY_RUN_OK, detail="Already MANAGED; inspect live state and audit history before recovery.")
        for name in already_managed
    )
    intents.extend(
        dict(full_name=d["full_name"], phase=audit.PHASE_SKIPPED, from_state=d["state"], to_state=d["state"],
             detail=_window_detail(_ready_gates[d["full_name"]],
                                   "Wave refused: another member is already MANAGED. No conversions dispatched."))
        for d in work
    )

intent_time = _now()
_submitted = [
    _audit(**row, created_at=intent_time,
           start_time=intent_time if row["phase"] == audit.PHASE_STARTED else None)
    for row in intents
]
audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _submitted)
_starts = {r["full_name"]: r for r in _submitted if r["phase"] == audit.PHASE_STARTED}
if _starts:
    cycles.require_conversion_receipts(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _starts.values())
if skipped_state:
    claim.finish([{**row, "updated_at": _now()} for row in skipped_state], ["state", "blockers", "updated_at"])
if already_managed:
    claim.release()
    _operation.complete(receipts.conversion_items(_submitted, refusal="already_managed_in_wave"))
    raise RuntimeError(f"Wave {WAVE_ID}: already MANAGED; inspect live state and audit history "
                       f"for {already_managed[:10]}. No conversions dispatched.")
if work:
    claim.advance(
        [{"full_name": w["full_name"], "state": elig.STATE_CONVERTING, "updated_at": _now(),
          "conversion_cycle_id": _attempts[w["full_name"]]["conversion_cycle_id"]} for w in work],
        ["state", "updated_at", "conversion_cycle_id"],
    )
print(f"To convert: {len(work)}   skipped (BLOCKED on re-assert): {len(skipped_state)}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Convert (parallel across DIFFERENT tables) + verify Type==MANAGED

# COMMAND ----------

def _dispatch_permission(full_name):
    """Read as the current actor. Do not share refresh_authority's MERGE view between workers."""
    provenance = dict(source=authz.SOURCE_CONVERT, plan_run_id=PLAN_RUN_ID, wave_id=WAVE_ID, job_run_id=JOB_RUN_ID)
    try:
        facts = authz.read_authority_facts(
            spark, [full_name], expected_actor=RUN_AS, require_table_rows=True)[full_name]
        verdict = authz.evaluate(facts)
        row = authz.authority_row(verdict, facts=facts, evaluated_at=_now(), **provenance)
        permission, gaps = authz.build_gate_row(
            [row], evaluated_at=_now(), expected_names=[full_name], expected_actor=RUN_AS, **_gate_context)
        if permission["verdict"] == ge.VERDICT_PASS and permission["passed"] is True and gaps == []:
            return None
        if row["status"] == authz.STATUS_AUTHORIZED:
            raise ValueError("Inconsistent live authority verdict")
        if row["status"] != authz.STATUS_UNKNOWN and row["reads_ok"] is True:
            return {"blockers": ["convert_authority_denied"], "permission": permission,
                    "authority": row, "error": permission["reason"]}
        reason = permission["reason"]
    except Exception as err:  # noqa: BLE001 — invalid or missing live evidence
        reason = f"{full_name}: {type(err).__name__}: {str(err)[:500]}"
        row = authz.authority_row(
            dict(full_name=full_name, actor=RUN_AS, status=authz.STATUS_UNKNOWN, reason=reason),
            evaluated_at=_now(), **provenance)
    unknown = ge.build_gate_eval_row(
        gate_kind=ge.GATE_OWNERSHIP_COVERAGE, evaluated_at=_now(), verdict=ge.VERDICT_UNKNOWN,
        passed=False, reason=reason, **_gate_context)
    return {"blockers": ["convert_authority_unknown"], "permission": unknown, "authority": row, "error": reason}


def _convert_one(d) -> dict:
    """Runs in a worker thread. Never runs two SET MANAGED on the same table."""
    if _review_failed.is_set():
        raise RuntimeError("Scope review invalid; remaining dispatches stopped")
    full_name = d["full_name"]
    full_name_bt = mf.make_full_name(d["catalog"], d["schema"], d["table_name"])
    if full_name not in _convert_commands or _convert_commands[full_name][0] != full_name_bt:
        raise lc.ClaimConflict(f"Convert target differs from intent: {full_name}")
    command = _convert_commands[full_name][1]
    start = _now()
    claim.consume_dispatch(full_name)  # after the pool wait; never repeat an uncertain call
    refusal = _dispatch_permission(full_name) if REQUIRE_OWNERSHIP_LEASED else None
    if not refusal:
        gate, fresh_command = _live_gate(d, full_name_bt, dispatch=True)
        if gate["disposition"] == cv.DISPOSITION_ALREADY_MANAGED:
            refusal = {"blockers": ["already_managed_at_dispatch"],
                       "error": "Already MANAGED; inspect live state and audit history before recovery."}
        elif gate["disposition"] == cv.DISPOSITION_BLOCKED:
            refusal = gate
        elif fresh_command != command:
            # Never silently change a persisted intent, particularly to TRUNCATE UNIFORM HISTORY.
            refusal = {**gate, "blockers": ["uniform_changed_at_dispatch"]}
    if refusal:
        return {"full_name": full_name, "row": d, "ok": False, "command": command,
                "refusal": refusal, "start": start, "end": _now()}
    _check_review(full_name, claim.operation_id)
    intent = _starts[full_name]
    cycles.require_conversion_receipts(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [intent])
    try:
        cycles.require_live(_workload_client, full_name, _attempts[full_name], "EXTERNAL")
        if cv.snapshot_version(spark, full_name_bt) != intent["pre_convert_version"]:
            raise ValueError("Delta version changed after review; capture a fresh snapshot")
    except Exception as err:
        return {"full_name": full_name, "row": d, "ok": False, "command": command,
                "refusal": {**gate, "blockers": ["conversion_evidence_unavailable"],
                            "error": f"UC identity or snapshot unproven: {type(err).__name__}: {str(err)[:500]}"},
                "start": start, "end": _now()}
    claim.verify_targets([full_name])  # the evidence reads themselves can wait
    window = gate["vacuum_window"]
    if _review_failed.is_set():
        raise RuntimeError("Scope review invalid; remaining dispatches stopped")
    try:
        cv.execute_set_managed(spark, command)
        if cv.verify_managed(spark, full_name_bt):
            cycles.require_live(_workload_client, full_name, _attempts[full_name], "MANAGED")
            return {"full_name": full_name, "row": d, "ok": True, "command": command,
                    "vacuum_window": window, "start": start, "end": _now()}
        return {"full_name": full_name, "row": d, "ok": False, "command": command,
                "vacuum_window": window,
                "error_class": "VERIFICATION_FAILED",
                "guidance": "Could not verify MANAGED after SET MANAGED.",
                "disposition": cv.DISPOSITION_UNKNOWN, "message": "Type != MANAGED",
                "start": start, "end": _now()}
    except Exception as ex:  # noqa: BLE001
        info = cv.classify_convert_error(str(ex))
        # "User is not an owner" is misleading: translate permission errors into the actual rule.
        _why = authz.explain_failure(str(ex))
        if _why:
            print(f"{full_name}: {_why}")
        return {"full_name": full_name, "row": d, "ok": False, "command": command,
                "vacuum_window": window,
                "error_class": info["error_class"], "guidance": _why or info["guidance"],
                "disposition": info["disposition"], "message": str(ex),
                "exc_class": tm.error_class(ex),  # structured class for telemetry (never the message)
                "start": start, "end": _now()}


results = []
dispatch_error = None
if work:
    with ThreadPoolExecutor(max_workers=PARALLELISM) as pool:
        futures = [pool.submit(_convert_one, w) for w in work]
        for f in as_completed(futures):
            if f.cancelled():
                continue
            try:
                results.append(f.result())
            except Exception as err:  # keep evidence from workers that already acted
                dispatch_error = dispatch_error or err
                if _review_failed.is_set():
                    for pending in futures:
                        pending.cancel()

final_audit = []
checklists = {}
late_skips = []
permission_refusals = []

for res in results:
    d = res["row"]
    full_name = res["full_name"]
    if "refusal" in res:
        refusal = res["refusal"]
        late_skips.append({"full_name": full_name, "state": elig.BLOCKED, "updated_at": _now(),
                           "blockers": _current_blockers(full_name, refusal["blockers"])})
        final_audit.append(_audit(
            full_name=full_name, phase=audit.PHASE_SKIPPED,
            from_state=elig.STATE_CONVERTING, to_state=elig.BLOCKED,
            sql_command=res["command"], detail=_window_detail(refusal, "Not dispatched: " + ",".join(refusal["blockers"])),
            error_message=refusal.get("error"), start_time=res["start"], end_time=res["end"], created_at=_now(),
        ))
        if "permission" in refusal:
            permission_refusals.append(refusal)
    elif res["ok"]:
        final_audit.append(_audit(
            full_name=full_name, phase=audit.PHASE_SUCCESS,
            from_state=elig.STATE_CONVERTING, to_state=elig.STATE_CONVERTED,
            detail=_window_detail(res),
            sql_command=res["command"], start_time=res["start"], end_time=res["end"], created_at=_now(),
        ))
        checklists[full_name] = cv.post_conversion_checklist(
            full_name=full_name,
            needs_compatibility_mode=bool(d.get("needs_compatibility_mode")),
            compat_mode_sql=d.get("compat_mode_sql"),
            is_delta_shared=bool(d.get("is_delta_shared")),
            streaming_rows=plan_by_table.get(full_name, []),
        )
    else:
        # Neither an exception nor an unsuccessful read-back proves no effect.
        # Leave the original owner and intent in place until inspected.
        final_audit.append(_audit(
            full_name=full_name, phase=audit.PHASE_FAILED,
            from_state=elig.STATE_CONVERTING, to_state=elig.STATE_CONVERTING,
            sql_command=res["command"], error_class=res["error_class"], error_message=res["message"],
            detail=_window_detail(res, f"Inspect live state and audit before recovery. {res['disposition']}: {res['guidance']}"),
            start_time=res["start"], end_time=res["end"], created_at=_now(),
        ))

# Only the dispatch cell can report workers that actually ran before a sibling
# lost ownership. Never let the replayable publication cell repeat that evidence.
if dispatch_error:
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, final_audit)
    raise dispatch_error

# COMMAND ----------

# MAGIC %md
# MAGIC ## Record outcomes (state + audit) and emit post-conversion checklists

# COMMAND ----------

if dispatch_error:
    raise dispatch_error
if final_audit:
    if any(row["operation_id"] != claim.operation_id for row in final_audit):
        raise lc.ClaimConflict("Convert outcomes belong to a different operation")
    claim.consume_effect([row["full_name"] for row in final_audit], ("outcomes",))
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, final_audit)
    cycles.require_conversion_receipts(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _starts.values(), final_audit)
    if permission_refusals:
        # Publish only negative rechecks, once on the driver under the outcome
        # permit. A single-table PASS must never overwrite a wave refusal.
        try:
            authz.merge_authority_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA,
                                       [r["authority"] for r in permission_refusals])
        except Exception as err:  # noqa: BLE001 — durable audit still governs finalization
            print(f"WARN: convert_authority may be stale after dispatch refusal: {str(err)[:300]}")
        with suppress(Exception):
            ge.try_append_gate_eval_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA,
                                         [r["permission"] for r in permission_refusals])
        with suppress(Exception):
            TM.trip(ge.GATE_OWNERSHIP_COVERAGE)

if late_skips:
    claim.finish(late_skips, ["state", "blockers", "updated_at"])
    skipped_state.extend(late_skips)

success_states = [{"full_name": row["full_name"], "state": elig.STATE_CONVERTED,
                   "blockers": _current_blockers(row["full_name"], []), "updated_at": _now()}
                  for row in final_audit if row["phase"] == audit.PHASE_SUCCESS]

# Retire orphaned freeze/stop brackets on the tables we just converted. A bracket that was
# never executed (no FROZEN, non-dry-run freeze_ledger row for its target) is now moot — the
# table is MANAGED, so the PRE_CONVERT pause and its never-run POST_CONVERT partner have
# nothing to do. Left open, they keep the wave in AWAITING_ACTIONS and route the conductor to
# a stale "clear the open items before converting" step (the orphaned-bracket bug). A bracket
# that WAS frozen for real is skipped here — 05b_unfreeze owns its restore. Best-effort: this
# is queue hygiene, but must happen before releasing the table to a later rollback.
if success_states:
    converted_fns = [s["full_name"] for s in success_states]
    claim.verify_targets(converted_fns)
    try:
        _fn_pred = sc.full_name_in_predicate(converted_fns)
        _protected = ax.protected_bracket_keys(
            ex.read_frozen_ledger_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA,
                                       where_predicate=_fn_pred))
        _open_brackets = ax.read_open_bracket_actions(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, where_predicate=_fn_pred)
        _stale = ax.bracket_keys_to_obsolete(
            {fn: elig.STATE_CONVERTED for fn in converted_fns}, _open_brackets, protected_keys=_protected)
    except Exception as _br_ex:  # noqa: BLE001 — queue hygiene never aborts a completed convert
        _stale = []
        print(f"WARN: could not reconcile orphaned brackets (convert unaffected): {str(_br_ex)[:200]}")
    if _stale:
        _retiring, _stale_keys = set(), set(_stale)
        for bracket in _open_brackets:
            if bracket["action_key"] not in _stale_keys:
                continue
            fn = bracket["full_name"]
            expected_key = ax.action_key(bracket["action_kind"], fn, bracket.get("target_id"))
            if fn not in converted_fns or bracket["scope"] != ax.SCOPE_TABLE or bracket["action_key"] != expected_key:
                raise lc.ClaimConflict("Bracket key does not match converted table")
            _retiring.add(fn)
        # One batched write per operation. A claim read failure is never best-effort.
        claim.consume_effect(_retiring, ("retire",))
        try:
            ax.mark_obsolete(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _stale, updated_at=_now())
            print(f"Retired {len(_stale)} orphaned freeze/stop bracket action(s) on converted tables.")
        except Exception as _br_ex:  # noqa: BLE001
            print(f"WARN: could not retire orphaned brackets (convert unaffected): {str(_br_ex)[:200]}")
    claim.finish(success_states, ["state", "blockers", "updated_at"])

converted = len(success_states)
failed = sum(row["phase"] == audit.PHASE_FAILED for row in final_audit)
if work and not failed:
    _pins.release()
operation_outcome = _operation.complete(receipts.conversion_items([*_submitted, *final_audit]))
run_failed = operation_outcome not in ("SUCCEEDED", "NO_OP")
print(f"CONVERTED: {converted}   FAILED (inspection required): {failed}   skipped: {len(skipped_state)}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Record the run on the stage-run ledger
# MAGIC One best-effort summary per wave reaching this cell. Required refusals count as
# MAGIC skipped work and fail the task, not a no-op. Early exits can leave no summary.

# COMMAND ----------

try:
    sl.append_stage_run_ledger_row(
        spark, MANIFEST_CATALOG, MANIFEST_SCHEMA,
        sl.build_stage_run_row(
            ledger_id=sl.new_ledger_id(),
            stage=sl.STAGE_CONVERT,
            status=sl.STATUS_FAILED if run_failed else sl.STATUS_SUCCESS,
            job_id=JOB_ID,
            job_run_id=JOB_RUN_ID,
            plan_run_id=PLAN_RUN_ID,
            wave_id=WAVE_ID,
            selector=wave_rows[0]["group_key"],
            workspace_id=WORKSPACE_ID,
            principal=RUN_AS,
            tables_targeted=len(targets),
            tables_converted=converted,
            tables_failed=failed,
            tables_skipped=len(skipped_state),
            tables_reconciled=0,
            started_at=RUN_STARTED_AT,
            finished_at=_now(),
            notes=f"wave {WAVE_ID} [{WAVE_BUCKET}]",
        ),
    )
except Exception as _sl_ex:  # noqa: BLE001 — ledger is telemetry; never abort the convert
    print(f"WARN: could not append stage_run_ledger row (convert unaffected): {str(_sl_ex)[:200]}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Post-conversion checklist (operator actions — restart streaming, compat, re-share)
# MAGIC Auto-restart only fires when `allow_restart=true`; otherwise the list is for operators.

# COMMAND ----------

for full_name, items in checklists.items():
    print(f"\n=== {full_name} ===")
    for it in items:
        print(" - " + it)

if ALLOW_RESTART:
    print("\nNOTE: allow_restart=true — integrate Jobs API restart here for streaming_plan rows.")
    print("Left as an explicit operator step by default to avoid unintended job restarts.")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Audit tail for this run

# COMMAND ----------

display(
    spark.table(audit_fqn)
    .where((F.col("action") == audit.ACTION_CONVERT) & (F.col("operation_id") == claim.operation_id))
    .orderBy(F.desc("created_at"))
    .limit(200)
)

# COMMAND ----------

# MAGIC %md
# MAGIC ## Fail loud on conversion errors or required refusals
# MAGIC A refusal is a failed run even when no command was issued. Only dispatched,
# MAGIC unverified calls stay `CONVERTING` for inspection.

# COMMAND ----------

TM.finish(  # usage telemetry (opt-out: telemetry_enabled=false) — before the fail-loud raise
    tm.OUTCOME_FAILED if run_failed else (tm.OUTCOME_OK if converted else tm.OUTCOME_NOOP),
    mode=tm.MODE_EXECUTE,
    selector="wave",
    counts={"targets": tm.size(targets), "converted": converted, "failed": failed,
            "skipped": tm.size(skipped_state), "reconciled": 0},
    tokens={
        "err": tm.tally(results, fn=lambda r: r.get("exc_class") or r.get("error_class")),
        "blk": tm.blocker_histogram((s.get("blockers"), 1) for s in skipped_state),
        "rdr": tm.tally(_reader_states, fn=lambda v: v),
        "wsv": _wsv_counts,
    },
    extra={"bucket": WAVE_BUCKET, "streaming": WAVE_BUCKET == lin.BUCKET_STREAMING,
           "truncate_uniform": bool(SUPPORTS_TRUNCATE_UNIFORM)},
)

if run_failed:
    _uncertain = f" {failed} FAILED SET MANAGED (still CONVERTING)." if failed else ""
    raise RuntimeError(
        f"wave {WAVE_ID} [{WAVE_BUCKET}] plan={PLAN_RUN_ID}: {converted} converted, "
        f"{len(skipped_state)} refused before dispatch.{_uncertain} "
        f"Inspect live state and audit_log for operation {claim.operation_id} before recovery."
    )
