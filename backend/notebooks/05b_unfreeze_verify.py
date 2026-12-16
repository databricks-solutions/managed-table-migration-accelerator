# Databricks notebook source
# MAGIC %md
# MAGIC # 05b — UNFREEZE + VERIFY: restore compaction/streaming/writer jobs after a convert
# MAGIC
# MAGIC Reverse a real freeze, including after an aborted conversion. Recover pending work by
# MAGIC verification, never by replay. A shared resource restores once for its original obligations.
# MAGIC Leave redundant maintenance paused only when all dependent tables are converted and
# MAGIC maintained by PO. Only verified restores close the paired actions and reach `UNFROZEN`.
# MAGIC
# MAGIC Safety: `confirm_execute=false` (default) is a **dry-run** (reads, preview audit and Jobs receipts only).
# MAGIC It NEVER deletes data, moves/deletes a checkpoint, full-refreshes a
# MAGIC pipeline, or VACUUMs. Fails loud on any error.

# COMMAND ----------

# MAGIC %md
# MAGIC ## Widgets

# COMMAND ----------

dbutils.widgets.text("manifest_catalog", "main", "Manifest catalog")
dbutils.widgets.text("job_id", "", "Databricks job id (provenance; set by the job)")
dbutils.widgets.text("job_run_id", "", "Databricks job run id (provenance; set by the job)")
dbutils.widgets.text("receipt_stage", "", "Operation receipt stage (set by the job)")
dbutils.widgets.text("manifest_schema", "migration", "Manifest schema")
dbutils.widgets.text("operator", "", "Operator (server-injected attribution; blank = current_user)")
dbutils.widgets.text("plan_run_id", "", "Plan generation id (with wave_id, the precise selector)")
dbutils.widgets.text("wave_id", "", "Wave id within the plan generation")
dbutils.widgets.text("target_schema", "", "catalog.schema to unfreeze (used when plan/wave blank)")
dbutils.widgets.dropdown("confirm_execute", "false", ["true", "false"],
                         "Actually restore/restart (true) — default false is a dry-run")
dbutils.widgets.dropdown("post_convert_maintenance_policy", "prefer_po",
                         ["prefer_po"],
                         "Forward-only (RB-M3): unfreeze always uses prefer_po. Exact restore "
                         "lives in rollback (06_rollback, restore_prior_state).")
dbutils.widgets.text("parallelism", "4", "Parallel restore ops (distinct targets only)")

MANIFEST_CATALOG = dbutils.widgets.get("manifest_catalog").strip()
MANIFEST_SCHEMA = dbutils.widgets.get("manifest_schema").strip()
PLAN_RUN_ID = dbutils.widgets.get("plan_run_id").strip()
WAVE_ID = dbutils.widgets.get("wave_id").strip()
TARGET_SCHEMA = dbutils.widgets.get("target_schema").strip()
CONFIRM_EXECUTE = dbutils.widgets.get("confirm_execute") == "true"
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

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone

from migration import actions as ax
from migration import audit
from migration import compaction as cp
from migration import executor as ex
from migration import operation_receipts as receipts
from migration import restore_scope as rs
from migration import scoping as sc
from migration import workload_recovery as wr
import uc_ext2managed  # noqa: F401,E402  product marker (opt-out: telemetry_enabled=false)
from migration import telemetry as tm  # noqa: E402
TM = tm.start("05b_unfreeze_verify", dbutils)  # usage telemetry: closed vocabulary only, never raises

actions_fqn = ax.ensure_actions_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
ledger_fqn = ex.ensure_freeze_ledger_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
audit_fqn = audit.ensure_audit_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
_op = (dbutils.widgets.get("operator") or "").strip()
OPERATOR = _op or spark.sql("SELECT current_user() AS u").collect()[0]["u"]
# Record this run's Jobs provenance once so every audit row carries a verifiable run link.
audit.set_run_context(
    job_id=dbutils.widgets.get("job_id").strip(),
    job_run_id=dbutils.widgets.get("job_run_id").strip(),
)
# Resolved here (not in the Widgets cell) because `ex` is imported in this bootstrap cell.
# RB-M3: unfreeze is forward-only. Exact restore now lives in rollback (06_rollback,
# restore_prior_state / POLICY_ROLLBACK_EXACT). Any requested policy is coerced to prefer_po;
# a legacy exact_restore/rollback_exact --params override is accepted with a deprecation note
# so old callers don't break.
POLICY, _policy_note = ex.resolve_unfreeze_policy(
    dbutils.widgets.get("post_convert_maintenance_policy"))
if _policy_note:
    print(f"NOTE: {_policy_note}")


def _now():
    return datetime.now(timezone.utc)


def _q(v: str) -> str:
    return v.replace("'", "''")


# COMMAND ----------

# MAGIC %md
# MAGIC ## Select real freeze and pending obligations for the scope

# COMMAND ----------

try:
    _execution = receipts.execution(dbutils)
    _stage = dbutils.widgets.get("receipt_stage") or ""
    if _execution is None:
        if _stage:
            raise ValueError("Missing Jobs identity for receipt stage")
    elif _stage != "unfreeze" or _execution["task_key"] not in ("unfreeze_verify", "unfreeze_one_wave"):
        raise ValueError("Unexpected unfreeze task or stage")
except ValueError as exc:
    TM.finish(tm.OUTCOME_FAILED)
    raise RuntimeError(f"Invalid unfreeze Jobs identity: {exc}") from exc

_member_names = []
if bool(PLAN_RUN_ID) != bool(WAVE_ID):
    raise ValueError("Provide both plan_run_id and wave_id; refusing a partial wave selector.")
if PLAN_RUN_ID and WAVE_ID:
    # Scope by wave MEMBERSHIP, not by the ledger's plan/wave.
    # The freeze bracket keys ledger rows by op_kind|scope_ref|target (a schema-scoped PO
    # freeze is shared across every wave in the schema), so restoring by member identity
    # (full_name for stops, catalog/schema for PO) is the correct, plan/wave-independent scope.
    _member_names, _wave_schemas = sc.read_wave_members(
        spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, PLAN_RUN_ID, WAVE_ID)
    PRED = sc.wave_member_predicate(_member_names, _wave_schemas)
    scope_desc = f"plan={PLAN_RUN_ID} wave={WAVE_ID} ({len(_member_names)} member table(s))"
elif TARGET_SCHEMA:
    parts = TARGET_SCHEMA.split(".")
    if len(parts) != 2 or not all(parts):
        raise ValueError(f"target_schema must be 'catalog.schema'; got {TARGET_SCHEMA!r}")
    PRED = f"catalog = '{_q(parts[0])}' AND schema = '{_q(parts[1])}'"
    scope_desc = f"schema={TARGET_SCHEMA}"
else:
    raise ValueError("Provide plan_run_id + wave_id (precise) or target_schema — no implicit unfreeze-all.")

_control = spark, MANIFEST_CATALOG, MANIFEST_SCHEMA
_selected = rs.obligations(*_control, PRED)
print(f"Scope {scope_desc}: {len(_selected)} selected obligation(s). "
      f"confirm_execute={CONFIRM_EXECUTE} operator={OPERATOR}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Restore (resume / re-enable / restart) + verify — never full-refresh a checkpoint

# COMMAND ----------

def _unresolved(rows, exc, *, refused=False):
    """A refusal is not a completed restore. Preserve the original claim and evidence."""
    message = f"{type(exc).__name__}: {exc}"
    audit.append_audit_rows(*_control, [
        audit.build_audit_row(
            full_name=r["full_name"] or f"{r['catalog']}.{r['schema']}",
            action=(audit.ACTION_RESTART_STREAM if r["op_kind"] in (ex.OP_STOP_STREAM_JOB, ex.OP_STOP_PIPELINE)
                    else audit.ACTION_UNFREEZE),
            phase=audit.PHASE_FAILED if CONFIRM_EXECUTE else audit.PHASE_SKIPPED,
            operator=OPERATOR, plan_run_id=r["plan_run_id"], wave_id=r["wave_id"],
            detail=f"Inspect restore obligation {r['ledger_key']} ({r['status']})",
            error_message=message, created_at=_now(), end_time=_now())
        for r in rows
    ])
    return [dict(status="FAILED", verified=False, ledger_row=r, restore=None, error=message,
                 refused=refused) for r in rows]


def _unfreeze_group(group):
    entered_worker = False
    try:
        snapshot = rs.table_snapshot(*_control, group, members=_member_names)
        proofs = rs.forward_proofs(*_control, W, group, snapshot)
        retire = None

        def effective_po(_row):
            nonlocal retire
            if retire is None:
                retire = (all(state in ax.MIGRATED_STATES for state, _ in snapshot.values())
                          and all(ex.read_effective_po_for_table(W, n) is True for n in snapshot)
                          and rs.retirement_isolated(*_control, group, _workspace_id))
            return retire

        def check_tables(selected):
            if rs.table_snapshot(*_control, selected, members=_member_names) != snapshot:
                raise RuntimeError("Dependent table changed after restore intent")
            if rs.forward_proofs(*_control, W, selected, snapshot) != proofs:
                raise RuntimeError("Conversion changed after restore intent")

        verify_pending = None

        def guard(selected):
            nonlocal verify_pending
            check_tables(selected)
            verify_pending = rs.pending_guard(worker, selected)

        def before_write():
            if verify_pending is None:
                raise RuntimeError("Missing restore intent")
            verify_pending()
            check_tables(group)

        def before_complete(selected):
            if retire and (not rs.retirement_isolated(*_control, selected, _workspace_id)
                           or not all(ex.read_effective_po_for_table(W, n) is True for n in snapshot)):
                raise RuntimeError("Maintenance duties or effective PO changed after retirement intent")
            if verify_pending is None:
                # Verification-only reentry never invokes before_effect.
                worker._check_selection(worker.store.read(selected[0]["resource_key"]), selected)
            else:
                verify_pending()
            check_tables(selected)

        if CONFIRM_EXECUTE and group[0]["op_kind"] != ex.OP_DISABLE_PO and getattr(W, "api_client", None) is None:
            raise RuntimeError("Cannot guard workload writes without the SDK transport")
        worker = wr.Workloads(rs.RollbackSpark(spark, before_write), rs.RollbackWorkspace(W, before_write),
                              MANIFEST_CATALOG, MANIFEST_SCHEMA,
                              workspace_id=_workspace_id, operator=OPERATOR, job_run_id=_job_run_id)
        entered_worker = True
        outcomes = worker.restore(group, policy=POLICY, effective_po=effective_po,
                                  execute=CONFIRM_EXECUTE, proofs=proofs,
                                  before_effect=guard, before_complete=before_complete)
        if sorted(r["ledger_row"]["ledger_key"] for r in outcomes) != sorted(r["ledger_key"] for r in group):
            raise RuntimeError("Restore worker did not return the exact selected obligations")
        return outcomes
    except Exception as exc:  # ambiguous ownership or control-plane interruption
        return _unresolved(group, exc, refused=not entered_worker)


_groups = []
_selection_error = None
if _execution or _selected:
    try:
        W = ex.workspace_client()
        _workspace_id = W.get_workspace_id()
        if _execution and _execution["workspace_id"] != str(_workspace_id):
            raise RuntimeError("Receipt workspace differs from the workload workspace")
    except Exception as exc:
        TM.finish(tm.OUTCOME_FAILED)
        raise RuntimeError("Cannot confirm unfreeze workspace identity; inspect this run.") from exc

if _selected:
    try:
        _job_run_id = _execution["job_run_id"] if _execution else None
        rs.check_identity(_workspace_id, _execution["job_id"] if _execution else None,
                          _job_run_id, execute=CONFIRM_EXECUTE)
        _groups = rs.groups(*_control, _selected, _workspace_id, exact=False)
    except Exception as exc:
        _selection_error = exc

# A replan can leave the same physical job responsible for more than one member.
# Seal all original keys before the first restore, including verification-only reentry.
_handle = None
if _execution:
    _single = _execution["task_key"] == "unfreeze_verify"
    _child = "single" if _single else receipts.wave(PLAN_RUN_ID, WAVE_ID)
    _targets = _selected if _selection_error else [row for group in _groups for row in group]
    _handle = receipts.begin(*_control, _execution, "unfreeze", _child,
                             [r["ledger_key"] for r in _targets], single=_single)

results = []
if _selection_error:
    results = _unresolved(_selected, _selection_error, refused=True)
elif _groups:
    with ThreadPoolExecutor(max_workers=PARALLELISM) as pool:
        for schema_first in (True, False):
            futures = [pool.submit(_unfreeze_group, group) for group in _groups
                       if (group[0]["op_kind"] == ex.OP_DISABLE_PO) == schema_first]
            for future in as_completed(futures):
                results.extend(future.result())


def _receipt_item(result):
    import json

    row = result["ledger_row"]
    item = dict(key=row["ledger_key"], full_name=row["full_name"], target_id=row["target_id"])
    if not CONFIRM_EXECUTE and result["status"] == "DRY_RUN" and not result["error"]:
        return dict(item, outcome="NO_OP", reason="dry_run")
    if result.get("refused"):
        return dict(item, outcome="REFUSED", reason="restore_refused")
    # The owner may be an earlier Jobs run. Never substitute this attempt, the
    # freeze owner, or a current manifest cycle for the original restore evidence.
    if CONFIRM_EXECUTE and result["restore"] and row["restore_operation_id"]:
        bindings = json.loads(row["evidence"])["conversion_cycles"]
        item["operation_id"] = row["restore_operation_id"]
        item["conversion_cycle_id"] = bindings.get(row["full_name"], {}).get("conversion_cycle_id")
        if (result["status"] == "RESTORED" and result["verified"] is True and not result["error"]
                and row["status"] == ex.LEDGER_UNFROZEN):
            return dict(item, outcome="SUCCEEDED", conversion_cycles=bindings, restart_id=row["restart_id"])
    return dict(item, outcome="FAILED", reason="restore_unverified")


_items = [_receipt_item(result) for result in results]
if _handle is not None:
    _outcome = _handle.complete(_items)  # re-read stored ledger proof before granting credit
    if _outcome != receipts.combine(item["outcome"] for item in _items):
        TM.finish(tm.OUTCOME_FAILED)
        raise RuntimeError("Inconsistent unfreeze receipts; inspect this run. Do not replay work.")
failed = [r for r, item in zip(results, _items) if item["outcome"] in ("FAILED", "REFUSED")]
restored = [r for r, item in zip(results, _items) if item["outcome"] == "SUCCEEDED"]
pending = rs.pending_keys(*_control, [r["ledger_row"] for r in failed])
for res in results:
    lr, ro = res["ledger_row"], res["restore"]
    if res["error"]:
        state = "pending verification" if lr["ledger_key"] in pending else f"selected {lr['status']}"
        print(f"[INSPECT] {lr['ledger_key']} ({state}): {res['error']}")
    elif not CONFIRM_EXECUTE:
        if lr["status"] in (ex.LEDGER_RESTORE_PENDING, ex.LEDGER_UNFROZEN):
            pending.add(lr["ledger_key"])
            print(f"[DRY-RUN] {lr['ledger_key']}: verification only; inspect original restore "
                  f"{lr['restore_operation_id']}. No repeat dispatch.")
            continue
        if lr["status"] == ex.LEDGER_FREEZE_PENDING:
            pending.add(lr["ledger_key"])
            print(f"[DRY-RUN] Verify the original freeze {lr['operation_id']} before restoring.")
        stmt = ex.statement_text(ex.restore_statement(ro)) if ro["should_act"] else ""
        print(f"[DRY-RUN] {lr['ledger_key']} ({lr['status']}): {ro['reason']} {stmt or ''}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Recommend retirement only after a verified forward restore

# COMMAND ----------

# Emit the POST_CONVERT retire recommendation for any maintenance (OPTIMIZE/VACUUM) job we
# deliberately left paused (prefer_po + PO-managed table). Idempotent MERGE on action_key; the job
# stays PAUSED (never deleted). Dry-run emits nothing (plan only), matching every other executor.
retire_rows = []
if CONFIRM_EXECUTE:
    _retire_lrs = [res["ledger_row"] for res in restored if res["restore"]["retire_job"]]
    _classes = ax.maintenance_classes_by_job(sc.read_detail_by_full_name(
        spark, cp.compaction_sources_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA),
        ["actor_kind", "actor_id", "operation_class"],
        [lr.get("full_name") for lr in _retire_lrs])) if _retire_lrs else {}
    now = _now()
    for lr in _retire_lrs:
        retire_rows.append(ax.build_retire_maintenance_job_action(
            full_name=lr.get("full_name"), catalog=lr.get("catalog"), schema=lr.get("schema"),
            table_name=lr.get("table_name"), job_id=lr.get("target_id"),
            plan_run_id=lr.get("plan_run_id"), wave_id=lr.get("wave_id"),
            detected_at=now, updated_at=now,
            operation_classes=_classes.get((lr.get("full_name"), str(lr.get("target_id"))))))
if retire_rows:
    ax.merge_action_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, ax.dedupe_by_key(retire_rows))
    print(f"prefer_po: raised {len(retire_rows)} RETIRE_MAINTENANCE_JOB recommendation(s)")

print(f"unfreeze: verified={len(restored)} failed={len(failed)} "
      f"known pending={len(pending)} previewed={len(results) - len(restored) - len(failed)}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Ledger tail (this scope) + fail loud on errors

# COMMAND ----------

try:
    display(spark.table(ex.freeze_ledger_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)).where(PRED))
except Exception as ex_disp:  # noqa: BLE001
    print(f"freeze_ledger unavailable ({str(ex_disp)[:120]})")

TM.finish(  # usage telemetry (opt-out: telemetry_enabled=false) — before the fail-loud raise
    tm.OUTCOME_FAILED if failed else (tm.OUTCOME_OK if results else tm.OUTCOME_NOOP),
    mode=tm.MODE_EXECUTE if CONFIRM_EXECUTE else tm.MODE_DRY_RUN,
    selector="wave" if (PLAN_RUN_ID and WAVE_ID) else ("schema" if TARGET_SCHEMA else "none"),
    counts={"ops": tm.size(results), "restored": tm.size(restored), "failed": tm.size(failed),
            "verified": tm.size(restored), "pending": tm.size(pending)},
    tokens={"op": tm.tally(failed, fn=lambda r: r["ledger_row"]["op_kind"])},
)

if failed:
    raise RuntimeError(
        f"{len(failed)} restore obligation(s) unresolved; inspect freeze_ledger, migration_resource_claims "
        "and audit_log. Check the original Jobs run and live workload before rechecking pending work "
        "with 05b. Do not replay an uncertain effect or clear a claim manually."
    )
