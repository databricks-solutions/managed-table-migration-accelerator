# Databricks notebook source
# MAGIC %md
# MAGIC # 03c — FREEZE: pause compaction + stop streams + pause writer jobs (exactly reversible)
# MAGIC
# MAGIC The dedicated pre-convert papercut stage. It reads applicable **PRE_CONVERT**
# MAGIC freeze/stop actions from `migration_actions` for a selected scope (a wave or a
# MAGIC `catalog.schema`), and — for the ones that are safely auto-operable — pauses the
# MAGIC compaction job / disables Predictive Optimization / gracefully stops the streaming
# MAGIC job or pipeline / pauses the schedulable writer job (schedule/trigger/continuous) and
# MAGIC cancels active runs. The worker records intent and prior state in `freeze_ledger`
# MAGIC before dispatch. Pending operations are verification work, never a retry queue.
# MAGIC
# MAGIC Safety: `confirm_execute=false` (default) is a **dry-run** — it plans + captures prior
# MAGIC state and writes `PLANNED` ledger rows, but leaves workloads and actions untouched.
# MAGIC An ambiguous maintenance origin requires confirmation before even reading the job.
# MAGIC It only ever pauses/stops (reversible metadata); it NEVER deletes data,
# MAGIC moves a checkpoint, VACUUMs, or runs `SET MANAGED`. Unattributed streams / manual
# MAGIC compaction actors stay MANUAL (surfaced, never auto-operated). Fails loud on any error.

# COMMAND ----------

# MAGIC %md
# MAGIC ## Widgets

# COMMAND ----------

dbutils.widgets.text("manifest_catalog", "main", "Manifest catalog")
dbutils.widgets.text("job_id", "", "Databricks job id (provenance; set by the job)")
dbutils.widgets.text("job_run_id", "", "Databricks job run id (provenance; set by the job)")
dbutils.widgets.text("manifest_schema", "migration", "Manifest schema")
dbutils.widgets.text("operator", "", "Operator (server-injected attribution; blank = current_user)")
dbutils.widgets.text("plan_run_id", "", "Plan generation id (with wave_id, the precise selector)")
dbutils.widgets.text("wave_id", "", "Wave id within the plan generation")
dbutils.widgets.text("target_schema", "", "catalog.schema to freeze (used when plan/wave blank)")
dbutils.widgets.dropdown("confirm_execute", "false", ["true", "false"],
                         "Actually pause/stop (true) — default false is a dry-run")
dbutils.widgets.text("confirm_maintenance_workspace", "", "Maintenance workspace confirmation from preview")
dbutils.widgets.text("parallelism", "4", "Parallel freeze ops (distinct targets only)")

MANIFEST_CATALOG = dbutils.widgets.get("manifest_catalog").strip()
MANIFEST_SCHEMA = dbutils.widgets.get("manifest_schema").strip()
PLAN_RUN_ID = dbutils.widgets.get("plan_run_id").strip()
WAVE_ID = dbutils.widgets.get("wave_id").strip()
TARGET_SCHEMA = dbutils.widgets.get("target_schema").strip()
CONFIRM_EXECUTE = dbutils.widgets.get("confirm_execute") == "true"
CONFIRM_MAINTENANCE_WORKSPACE = dbutils.widgets.get("confirm_maintenance_workspace").strip()
PARALLELISM = max(1, int(dbutils.widgets.get("parallelism") or 4))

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

import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from uuid import uuid4

from pyspark.sql import functions as F

from migration import actions as ax
from migration import actor_origin
from migration import audit
from migration import coverage as cov
from migration import executor as ex
from migration import freeze_scope as fs
from migration import gate_eval as ge
from migration import job_schedule as js
from migration import resource_claims as rc
from migration import restore_scope
from migration import scoping as sc
from migration import workload_recovery
from migration import writers as wr
import uc_ext2managed  # noqa: F401,E402  product marker (opt-out: telemetry_enabled=false)
from migration import telemetry as tm  # noqa: E402
TM = tm.start("03c_freeze", dbutils)  # usage telemetry: closed vocabulary only, never raises

W = ex.workspace_client()
WORKSPACE_ID = W.get_workspace_id()
JOB_ID = dbutils.widgets.get("job_id").strip()
JOB_RUN_ID = dbutils.widgets.get("job_run_id").strip()
restore_scope.check_identity(WORKSPACE_ID, JOB_ID, JOB_RUN_ID, execute=CONFIRM_EXECUTE)
ax.ensure_actions_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
ex.ensure_freeze_ledger_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
rc.ensure_resource_claims_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
audit.ensure_audit_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
_op = (dbutils.widgets.get("operator") or "").strip()
OPERATOR = _op or spark.sql("SELECT current_user() AS u").collect()[0]["u"]
# Record this run's Jobs provenance once so every audit row carries a verifiable run link.
audit.set_run_context(job_id=JOB_ID, job_run_id=JOB_RUN_ID)


def _now():
    return datetime.now(timezone.utc)


def _job_run_id():
    """Prefer the injected Jobs run id, as on the audit rows."""
    injected = dbutils.widgets.get("job_run_id").strip()
    if injected:
        return injected
    try:
        ctx = dbutils.notebook.entry_point.getDbutils().notebook().getContext()
        opt = ctx.tags().get("jobRunId")
        return opt.get() if opt.isDefined() else None
    except Exception:  # noqa: BLE001
        return None


FREEZE_RUN_ID = uuid4().hex
print(f"freeze_run_id={FREEZE_RUN_ID} confirm_execute={CONFIRM_EXECUTE} operator={OPERATOR}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Select current brackets by exact table membership and schema-wide PO

# COMMAND ----------

scope = fs.FreezeScope(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, workspace_id=WORKSPACE_ID,
                       plan=PLAN_RUN_ID, wave=WAVE_ID, target_schema=TARGET_SCHEMA)
ops, manual = scope.ops, scope.manual
scope_desc = f"plan={PLAN_RUN_ID} wave={WAVE_ID}" if WAVE_ID else f"schema={TARGET_SCHEMA}"

# --- F3: loud, named pause warning ------------------------------------------------------
# Print exactly which production writer jobs this freeze WILL pause (WOULD, on a dry-run)
# BEFORE any API call, so the operator sees the blast radius + the no-auto-resume caveat up
# front. Presentation only: it enriches the already-planned OP_PAUSE_WRITER_JOB ops for the
# banner — it never changes what is paused and never raises. Each read is guarded so a
# missing writer_sources table/column degrades to a less-detailed banner (job ids / "schedule
# unknown") rather than crashing the freeze.
_writer_ops = [op for op in ops if op["op_kind"] == ex.OP_PAUSE_WRITER_JOB]
if _writer_ops:
    _wp_names = [op.get("full_name") for op in _writer_ops if op.get("full_name")]
    _class_by_id: dict = {}
    _fire_by_fn: dict = {}
    try:
        _ws_map = sc.read_detail_by_full_name(
            spark, wr.writer_sources_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA),
            ["entity_id", "writer_class"], _wp_names)
        _class_by_id = {str(r["entity_id"]): r["writer_class"]
                        for rows in _ws_map.values() for r in rows
                        if r.get("entity_id") is not None}
    except Exception as _wc_ex:  # noqa: BLE001
        print(f"  pause-warning: writer_sources unavailable ({str(_wc_ex)[:100]}) — "
              "banner will omit writer class")
    try:
        _fire_rows = (spark.table(f"{MANIFEST_CATALOG}.{MANIFEST_SCHEMA}.table_manifest")
                      .where(F.col("full_name").isin(_wp_names))
                      .select("full_name", "next_scheduled_write_at").collect())
        _fire_by_fn = {r["full_name"]: r["next_scheduled_write_at"] for r in _fire_rows}
    except Exception as _ff_ex:  # noqa: BLE001
        print(f"  pause-warning: next_scheduled_write_at unavailable ({str(_ff_ex)[:100]}) — "
              "banner will show 'schedule unknown'")
    _wp_rows = [{"entity_id": op.get("target_id"),
                 "writer_class": _class_by_id.get(str(op.get("target_id"))),
                 "full_name": op.get("full_name"),
                 "next_scheduled_write_at": _fire_by_fn.get(op.get("full_name"))}
                for op in _writer_ops]
    _banner = js.format_pause_warning(_wp_rows, dry_run=not CONFIRM_EXECUTE)
    for _line in _banner:
        print(_line)
    # Fallback so the warning NEVER goes silent: format_pause_warning filters to rows whose
    # writer_class resolves to a schedulable class, so if enrichment could not resolve a class
    # for ANY writer-pause op (e.g. writer_sources missing — sc.read_detail_by_full_name
    # swallows that to {}), the rich banner has no "BE PAUSED" line even though these jobs WILL
    # be paused. The job id + full_name always come straight from the ops, so name them anyway.
    if not any("BE PAUSED" in _l for _l in _banner):
        _verb = "WOULD BE PAUSED (dry-run)" if not CONFIRM_EXECUTE else "WILL BE PAUSED"
        print(f"⚠️  {len(_writer_ops)} production writer job(s) {_verb} (details unavailable — "
              "writer_sources/manifest read returned no class/schedule) and will NOT auto-resume "
              "until 05b unfreeze:")
        for op in _writer_ops:
            print(f"    - job {op.get('target_id')} · {op.get('full_name')}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Verify origins, capture prior state and optionally freeze

# COMMAND ----------

def _origins():
    return actor_origin.freeze_origins(
        spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, ops, workspace_id=WORKSPACE_ID,
        confirmation=CONFIRM_MAINTENANCE_WORKSPACE, execute=CONFIRM_EXECUTE, logger=print)


# Authorize the complete set before any Jobs lookup, including a typed deletion probe.
# An ambiguous role prevents snapshotting any role on that same physical job.
origins = _origins()
pending = [op for group in scope.groups.values()
           if any(origins[o["ledger_key"]]["requires_confirmation"] is not False for o in group)
           for op in group]
if pending and CONFIRM_EXECUTE:
    raise rc.ResourceConflict("Maintenance workspace confirmation is required before execution")
for op in pending:
    print(f"  PENDING workspace confirmation: {op['ledger_key']} (no workload lookup)")

print(f"Scope {scope_desc}: {len(ops)} operation(s), {len(pending)} pending confirmation, "
      f"{len(manual)} MANUAL (surfaced, not auto-operated).")
for m in manual:
    print(f"  MANUAL {m.get('action_kind')} {m.get('full_name') or ''} :: {m.get('title')}")
if not CONFIRM_EXECUTE:
    print("\n-- DRY-RUN plan (no workload changes) --")
    for line in ex.dry_run_preview([op for op in ops if op not in pending]):
        print(" " + line)


def _check_origin():
    if _origins() != origins:
        raise rc.ResourceConflict("Actor origin or receipt changed; preview this scope again")


def _audit_bracket(op, action, **extra):
    detail = dict(ledger_key=op["ledger_key"], origin=origins[op["ledger_key"]],
                  target_id=op["target_id"], **extra)
    return audit.build_audit_row(
        full_name=op["full_name"] or f"{op['catalog']}.{op['schema']}",
        action=action, phase=audit.PHASE_SUCCESS, operator=OPERATOR, created_at=_now(),
        plan_run_id=op["plan_run_id"], wave_id=op["wave_id"], detail=json.dumps(detail))


def _close_deleted(group):
    scope.check(group)
    scope.check_deleted(group)
    _check_origin()
    keys = ax.deleted_job_bracket_keys(
        [scope.actions[op["action_key"]] for op in group], {group[0]["target_id"]})
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA,
                            [_audit_bracket(op, audit.ACTION_SKIP_DELETED_JOB) for op in group])
    _check_origin()
    scope.check(group)
    scope.check_deleted(group)
    ax.mark_obsolete(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, keys, updated_at=_now())
    scope.check(group, obsolete=True)
    print(f"  freeze: skipped deleted job {group[0]['target_id']}; {len(group)} bracket(s)")


def _reactivate(group):
    events, keys = [], []
    for op in group:
        reopening = [k for k in (op["action_key"], ex.paired_action_key(op)) if k in scope.reopen]
        if reopening:
            events.append(_audit_bracket(op, audit.ACTION_REOPEN_ACTION, action_keys=reopening,
                                         prior_restore=scope.prior[op["ledger_key"]]["restore_operation_id"]))
            keys.extend(reopening)
    if keys:
        audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, events)
        _check_origin()
        scope.check(group)
        ax.set_action_progress(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, keys,
                               status=ax.STATUS_IN_PROGRESS, updated_at=_now(),
                               resolution="new freeze bracket after verified restore",
                               # Only keys FreezeScope reopened; OBSOLETE only after a verified rollback.
                               reopen_obsolete=any(scope.actions[k]["status"] == ax.STATUS_OBSOLETE for k in keys))
        for key in keys:
            scope.actions[key]["status"] = ax.STATUS_IN_PROGRESS
        scope.check(group)


def _freeze_group(group):
    def before_effect():
        _check_origin()
        scope.check(group, before_effect=True)

    if CONFIRM_EXECUTE:
        _check_origin()
        scope.check(group)
        _reactivate(group)
    worker = workload_recovery.Workloads(
        fs.GuardedSchemaSQL(spark, before_effect), restore_scope.RollbackWorkspace(W, before_effect),
        MANIFEST_CATALOG, MANIFEST_SCHEMA, workspace_id=WORKSPACE_ID, operator=OPERATOR,
        job_run_id=JOB_RUN_ID)
    return worker.freeze(group, freeze_run_id=FREEZE_RUN_ID, origin_evidence=origins, execute=CONFIRM_EXECUTE)


# One strict observation per distinct job, after authorizing every logical obligation.
_job_ids = [op["target_id"] for op in ops if op["target_kind"] == ax.TARGET_JOB]
_deleted_ids = ex.deleted_job_ids(ex.probe_job_existence(W, _job_ids)) if CONFIRM_EXECUTE and _job_ids else set()
skipped, groups = [], []
for group in scope.groups.values():
    first = group[0]
    if first in pending:
        continue
    if first["target_kind"] == ax.TARGET_JOB and first["target_id"] in _deleted_ids:
        _close_deleted(group)
        skipped.extend(group)
    else:
        groups.append(group)

results = []
if groups:
    with ThreadPoolExecutor(max_workers=PARALLELISM) as pool:
        futures = [(group, pool.submit(_freeze_group, group)) for group in groups]
        for group, future in futures:
            try:
                completed = future.result()
                if [r["op"] for r in completed] != group:
                    raise rc.ResourceConflict("Missing or inconsistent physical group result")
                results.extend(completed)
            except Exception as exc:  # Preserve sibling results; never replay a failed group.
                results.extend(dict(op=op, status=ex.LEDGER_FAILED, error=str(exc)) for op in group)

failed, frozen, planned = [], [], []
for result in results:
    if CONFIRM_EXECUTE and result["status"] == ex.LEDGER_FROZEN and result.get("verified") is True:
        frozen.append(result)
    elif not CONFIRM_EXECUTE and result["status"] == ex.LEDGER_PLANNED:
        planned.append(result)
    else:
        failed.append(result)
for result in failed:
    print(f"  FAILED {result['op']['ledger_key']}: {result.get('error') or 'unverified result'}")
print(f"freeze: FROZEN(verified)={len(frozen)} PLANNED(dry-run)={len(planned)} "
      f"FAILED={len(failed)} MANUAL={len(manual)}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Re-evaluate freeze-bracket coverage for this scope (advisory; closes the operator loop)
# MAGIC
# MAGIC Re-evaluate compaction, stream and writer coverage over each full wave. `PLANNED` is
# MAGIC not coverage. Unavailable discovery or ledger evidence cannot yield PASS. These rows
# MAGIC are advisory (`source=03c_freeze`); `job_04_convert` checks again before mutation.

# COMMAND ----------

try:
    ge.ensure_gate_eval_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
    wave_plan_fqn = f"{MANIFEST_CATALOG}.{MANIFEST_SCHEMA}.wave_plan"
    _wave_plan_rows = [r.asDict() for r in spark.table(wave_plan_fqn).collect()]
except Exception as _wp_ex:  # noqa: BLE001
    _wave_plan_rows = []
    print(f"coverage re-eval skipped: wave_plan/gate table unavailable ({str(_wp_ex)[:120]}).")

if _wave_plan_rows:
    from collections import defaultdict

    _waves = defaultdict(list)
    for _wr in _wave_plan_rows:
        _waves[(_wr.get("plan_run_id"), _wr.get("wave_id"))].append(_wr)

    # Select the wave(s) this freeze scope covers — the precise (plan, wave) when given, else
    # every wave in the current plan that contains a member in the target schema. Each selected
    # wave is evaluated over its FULL membership (a partial set would fake a PASS).
    if PLAN_RUN_ID and WAVE_ID:
        _selected = [k for k in _waves if k == (PLAN_RUN_ID, WAVE_ID)]
    elif TARGET_SCHEMA and "." in TARGET_SCHEMA:
        _cat, _sch = TARGET_SCHEMA.split(".", 1)
        _selected = [
            k for k, rows in _waves.items()
            if any(r.get("catalog") == _cat and r.get("schema") == _sch for r in rows)
        ]
    else:
        _selected = []

    _cov_rows = []
    _cov_eval_at = _now()
    _cov_run_id = _job_run_id()
    for _wkey in sorted(_selected, key=lambda k: (str(k[0]), str(k[1]))):
        _cov_rows += cov.evaluate_wave_coverage(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _waves[_wkey],
            evaluated_at=_cov_eval_at, source=cov.SOURCE_FREEZE,
            operator=OPERATOR, job_run_id=_cov_run_id, workspace_id=WORKSPACE_ID,
            absent_target_ids=fs.waived_ids(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _waves[_wkey], skipped))
    if ge.try_append_gate_eval_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _cov_rows):
        print(f"coverage re-eval: wrote {len(_cov_rows)} gate row(s) for {len(_selected)} wave(s) "
              f"(source={cov.SOURCE_FREEZE}; job_04_convert re-checks at mutation).")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Frozen ledger (this scope) + fail loud on errors

# COMMAND ----------

try:
    display(spark.table(ex.freeze_ledger_open_view_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA))
            .where(F.col("freeze_run_id") == FREEZE_RUN_ID))
except Exception as ex_disp:  # noqa: BLE001
    print(f"freeze_ledger_open unavailable ({str(ex_disp)[:120]})")

TM.finish(  # usage telemetry (opt-out: telemetry_enabled=false) — before the fail-loud raise
    tm.OUTCOME_FAILED if failed else (tm.OUTCOME_OK if results or skipped else tm.OUTCOME_NOOP),
    mode=tm.MODE_EXECUTE if CONFIRM_EXECUTE else tm.MODE_DRY_RUN,
    selector="wave" if (PLAN_RUN_ID and WAVE_ID) else ("schema" if TARGET_SCHEMA else "none"),
    counts={"ops": tm.size(ops), "frozen": tm.size(frozen), "planned": tm.size(planned),
            "failed": tm.size(failed), "manual": tm.size(manual), "verified": tm.size(frozen)},
    tokens={"op": tm.tally(failed, fn=lambda r: r["op"]["op_kind"])},
)

if failed:
    raise RuntimeError(
        f"{len(failed)} freeze op(s) FAILED. Inspect freeze_ledger, migration_resource_claims and audit_log. "
        "Pending operations require verification; re-entry does not repeat the workload change."
    )
