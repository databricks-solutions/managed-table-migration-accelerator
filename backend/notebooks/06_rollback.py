# Databricks notebook source
# MAGIC %md
# MAGIC # 06 — Rollback: MANAGED → EXTERNAL (`UNSET MANAGED`)
# MAGIC
# MAGIC Rolls converted tables back to EXTERNAL. **Manual trigger only.** Enforces the
# MAGIC **14-day rollback window** from the earliest proven cycle boundary and the
# MAGIC DBR 17.3 LTS+/Serverless requirement for `UNSET MANAGED`.
# MAGIC
# MAGIC Preview with a blank digest, then review all members before submitting the digest and reason.
# MAGIC For an interrupted operation, also specify its exact ID on both single-table runs.

# COMMAND ----------

# MAGIC %md
# MAGIC ## Widgets — `reason` is required to execute

# COMMAND ----------

dbutils.widgets.text("manifest_catalog", "main", "Manifest catalog")
dbutils.widgets.text("job_id", "", "Databricks job id (provenance; set by the job)")
dbutils.widgets.text("job_run_id", "", "Databricks job run id (provenance; set by the job)")
dbutils.widgets.text("manifest_schema", "migration", "Manifest schema")
dbutils.widgets.text("operator", "", "Operator (server-injected attribution; blank = current_user)")
dbutils.widgets.text("full_name", "", "Single table full_name (cat.sch.tbl)")
dbutils.widgets.text("plan_run_id", "", "Plan generation id (required with wave_id)")
dbutils.widgets.text("wave_id", "", "Wave id (with plan_run_id; alternative to full_name)")
dbutils.widgets.text("reason", "", "Reason for execution")
dbutils.widgets.text("expected_recovery_digest", "", "Reviewed impact digest (blank = preview only)")
dbutils.widgets.text("recover_operation_id", "", "Interrupted operation ID (one table only)")
dbutils.widgets.text("parallelism", "2", "Parallel rollbacks (different tables only)")
dbutils.widgets.text("owning_workspace", "",
                     "Assert THIS workspace owns the targets' catalogs (federation override; D4.2)")
dbutils.widgets.dropdown("require_owning_workspace", "true", ["true", "false"],
                         "Block UNSET MANAGED on a table discovered by a DIFFERENT workspace (D4.2)")
dbutils.widgets.text("current_workspace_id", "",
                     "This workspace's numeric id (var.workspace_id; blank = runtime probe)")
dbutils.widgets.dropdown("restore_prior_state", "true", ["true", "false"],
                         "After UNSET MANAGED, restore the pre-migration steady state from the "
                         "freeze ledger (resume paused jobs, re-enable PO, restart streams). "
                         "false = legacy advisory checklist only.")
dbutils.widgets.dropdown("reconcile_finalize", "true", ["true", "false"],
                         "After UNSET MANAGED, reverse 08c's finalize deltas (DISABLE PREDICTIVE "
                         "OPTIMIZATION / CLUSTER BY NONE) back to the pre-migration state, fail-closed. "
                         "false = leave finalize deltas in place.")

MANIFEST_CATALOG = dbutils.widgets.get("manifest_catalog").strip()
MANIFEST_SCHEMA = dbutils.widgets.get("manifest_schema").strip()
FULL_NAME = dbutils.widgets.get("full_name")
PLAN_RUN_ID = dbutils.widgets.get("plan_run_id")
WAVE_ID = dbutils.widgets.get("wave_id")
EXPECTED_RECOVERY_DIGEST = dbutils.widgets.get("expected_recovery_digest").strip()
RECOVER_OPERATION_ID = dbutils.widgets.get("recover_operation_id")
REASON = dbutils.widgets.get("reason").strip()
PARALLELISM = max(1, int(dbutils.widgets.get("parallelism")))
OWNING_WORKSPACE = dbutils.widgets.get("owning_workspace").strip()
REQUIRE_OWNING_WORKSPACE = dbutils.widgets.get("require_owning_workspace") == "true"
CURRENT_WORKSPACE_ID_PARAM = dbutils.widgets.get("current_workspace_id").strip()
RESTORE_PRIOR_STATE = dbutils.widgets.get("restore_prior_state") == "true"
RECONCILE_FINALIZE = dbutils.widgets.get("reconcile_finalize") == "true"

if EXPECTED_RECOVERY_DIGEST and not REASON:
    raise ValueError("`reason` is required for rollback (audit trail). Provide a reason and re-run.")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Bootstrap + runtime gate (DBR 17.3 LTS+ / Serverless for UNSET MANAGED)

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

from pyspark.sql import functions as F

from migration import actions as ax
from migration import audit
from migration import authority as authz
from migration import convert as cv
from migration import cycles
from migration import eligibility as elig
from migration import optimization as opt
from migration import executor as ex
from migration import lifecycle as lc
from migration import manifest as mf
from migration import reconcile as rc
from migration import rollback_guard as rg
from migration import run_ledger as rl
from migration import scoping as sc
from migration import streaming as st
import uc_ext2managed  # noqa: F401,E402  product marker (opt-out: telemetry_enabled=false)
from migration import telemetry as tm  # noqa: E402
TM = tm.start("06_rollback", dbutils)  # usage telemetry: closed vocabulary only, never raises

manifest_fqn = mf.manifest_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
streaming_plan_fqn = st.streaming_plan_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)


def _now():
    return datetime.now(timezone.utc)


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
    try:
        if (spark.conf.get("spark.databricks.clusterUsageTags.computeType") or "").lower() == "serverless":
            is_serverless = True
    except Exception:
        pass
    return elig.parse_dbr_version(raw), is_serverless, raw


RUNTIME_VERSION, IS_SERVERLESS, RAW_VERSION = _detect_runtime()
if IS_SERVERLESS and not RUNTIME_VERSION:
    RAW_VERSION = "serverless"
_op = (dbutils.widgets.get("operator") or "").strip()
RUN_AS = authz.current_identity(spark)
OPERATOR = _op or RUN_AS
JOB_ID = dbutils.widgets.get("job_id").strip()
JOB_RUN_ID = dbutils.widgets.get("job_run_id").strip()
audit.set_run_context(job_id=JOB_ID, job_run_id=JOB_RUN_ID)
print(f"runtime raw={RAW_VERSION} parsed={RUNTIME_VERSION} serverless={IS_SERVERLESS} operator={OPERATOR}")

if not elig.runtime_supports_set_managed(RUNTIME_VERSION, IS_SERVERLESS):
    raise RuntimeError(
        f"Runtime gate FAILED: UNSET MANAGED requires DBR 17.3 LTS+ or Serverless. Detected {RAW_VERSION}."
    )

# COMMAND ----------

# MAGIC %md
# MAGIC ## Select targets from the exact historical review, never the current plan

# COMMAND ----------

from migration import rollback_impact

_selector = rg.selector(FULL_NAME, PLAN_RUN_ID, WAVE_ID, RECOVER_OPERATION_ID)
_impact = rollback_impact.read_impact(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, **_selector, now=_now())
if not EXPECTED_RECOVERY_DIGEST:
    print(rg.preview(_impact, _selector))
    TM.finish(tm.OUTCOME_OK if _impact["complete"] else tm.OUTCOME_REFUSED, mode=tm.MODE_DRY_RUN,
              counts={"targets": tm.size(_impact["members"])})
    dbutils.notebook.exit("preview only")

rg.require_review(_impact, _selector, EXPECTED_RECOVERY_DIGEST)
_rollback_guard = rg.RollbackGuard(
    spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, ex.workspace_client(),
    selector=_selector, impact=_impact, now=_now, actor=RUN_AS, operator=OPERATOR,
    job_id=JOB_ID, run_id=JOB_RUN_ID, workspace_id=CURRENT_WORKSPACE_ID_PARAM)
WORKSPACE_ID = _rollback_guard.workspace_id
mf.reconcile_manifest_columns(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
audit_fqn = audit.ensure_audit_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
_names = list(_rollback_guard.members)
targets = spark.table(manifest_fqn).where(F.col("full_name").isin(_names)).collect()
print(f"Approved targets: {len(_names)} of {len(_impact['members'])} reviewed members")

# Federation ownership guard (D4.2): an UNSET MANAGED from a non-owning workspace is as
# dangerous as the convert — the owning workspace must run the rollback. discovered_in_workspace_id
# (WS1 provenance) rides on the manifest rows selected above; owning_workspace lets an operator
# assert ownership here. Fail loud BEFORE any mutation; never touch manifest state. Skippable via
# require_owning_workspace=false.
if REQUIRE_OWNING_WORKSPACE:
    # RollbackGuard validated the SDK workspace and its configured pin. Like 04,
    # require both reads before treating blank provenance as single-workspace.
    _federation_seen = rc.has_federation_evidence(
        rl.required_workspace_ids(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
    )
    _own_blockers = rc.foreign_ownership_blockers(
        [r.asDict() for r in targets], current_workspace_id=WORKSPACE_ID,
        owning_workspace=(OWNING_WORKSPACE or None), federation_seen=_federation_seen,
    )
    if _own_blockers:
        print(f"ownership guard: federation_seen={_federation_seen} "
              f"(current_workspace={WORKSPACE_ID})")
        for _b in _own_blockers[:20]:
            print(f"  [{_b['blocker']}] {_b['full_name']} "
                  f"(discovered_in_workspace_id={_b['discovered_in_workspace_id']}, "
                  f"this workspace={WORKSPACE_ID})")
        _own_units = ", ".join(b["full_name"] for b in _own_blockers[:10])
        raise RuntimeError(
            f"{len(_own_blockers)} rollback target(s) are owned by a DIFFERENT workspace (or have "
            f"unknown ownership) — refusing UNSET MANAGED from workspace {WORKSPACE_ID}. Run the "
            f"rollback from the owning workspace, set owning_workspace={WORKSPACE_ID} to assert "
            f"ownership here, or require_owning_workspace=false to skip. Affected: {_own_units}"
        )

end_by_table = _rollback_guard.converted_at

# Streaming plan grouped per table.
plan_by_table = {}
try:
    for r in spark.table(streaming_plan_fqn).where(F.col("full_name").isin(_names)).collect():
        plan_by_table.setdefault(r["full_name"], []).append(r.asDict())
except Exception as _sp_err:  # noqa: BLE001
    print(f"streaming_plan unavailable: {_sp_err}")

# Expired, already rolled back and superseded members stay in the digest, never the claim.
to_rollback = [(r.asDict(), _rollback_guard.members[r["full_name"]]) for r in targets]
refused = []

# COMMAND ----------

# MAGIC %md
# MAGIC ## Roll back (UNSET MANAGED) + verify Type==EXTERNAL

# COMMAND ----------

from threading import Event
from migration import operation_recovery as recovery_ops
from migration import rollback_receipts


def _rollback_target(d):
    parts = d["catalog"], d["schema"], d["table_name"]
    if d["full_name"] != mf.plain_full_name(*parts):
        raise lc.ClaimConflict(f"Rollback target does not match manifest key: {d['full_name']}")
    return mf.make_full_name(*parts)


# Use the selection that informed the window check. A concurrent cleanup or
# validation must invalidate this attempt, not become its new starting state.
_candidates = [d for d, _ in to_rollback]
_rollback_targets = {d["full_name"]: _rollback_target(d) for d in _candidates}
_proofs = _rollback_guard.proofs
_prior_owner = getattr(_rollback_guard, "operation_id", None)
if not _prior_owner:
    _receipts = rollback_receipts.Receipts(
        spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _rollback_guard.workspace, _candidates, _proofs, now=_now())
_mode = _rollback_guard.before_claim(_candidates)
if bool(_prior_owner) != (_mode is not None):
    raise lc.ClaimConflict("Recovery selector and prepared operation disagree")
if _mode is None:
    claim = lc.claim(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _candidates + [d for d, _ in refused], stage="rollback",
                     operator=OPERATOR, workspace=_rollback_guard.workspace)
else:
    _interrupted, = _candidates
    claim = recovery_ops.acquire(
        spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, row=_interrupted, proof=_proofs[_interrupted["full_name"]],
        operation_id=_rollback_guard.operation_id, mode=_mode, operator=OPERATOR)
    _receipts = claim.receipts


def _rollback_audit(*, full_name, action=audit.ACTION_ROLLBACK, **kwargs):
    proof = _proofs[full_name]
    kwargs.update(opt.cycle_identity(proof), plan_run_id=proof["plan_run_id"], wave_id=proof["wave_id"])
    return audit.build_audit_row(full_name=full_name, action=action, operator=OPERATOR,
                                 runtime_version=RAW_VERSION, operation_id=claim.operation_id,
                                 created_at=_now(), **kwargs)


if refused:
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [
        _rollback_audit(
            full_name=d["full_name"], phase=audit.PHASE_SKIPPED,
            from_state=d["state"], to_state=d["state"],
            detail=f"REFUSED: {win['reason']} | reason='{REASON}'",
        ) for d, win in refused
    ])
    claim.finish([{"full_name": d["full_name"]} for d, _ in refused], [])

# Only a fresh rollback or an explicitly approved MANAGED retry can issue UNSET.
# Recovery CAS already advanced the manifest, even in the intent-before-advance gap.
_dispatch = _mode in (None, recovery_ops.RETRY_ROLLBACK)
if _dispatch:
    _intents = [
        _rollback_audit(
            full_name=d["full_name"], phase=audit.PHASE_STARTED,
            from_state=d["state"] if _mode is None else audit.STATE_ROLLING_BACK,
            to_state=audit.STATE_ROLLING_BACK,
            sql_command=cv.build_unset_command(_rollback_targets[d["full_name"]]),
            detail=f"reason='{REASON}'", start_time=_now(),
        ) for d in _candidates
    ]
    _receipts.expect(_intents)
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _intents)
if _mode is None:
    # Do not advance even one member on a partial or duplicated intent append.
    _receipts.verify_many(_rollback_targets, claim.operation_id, "dispatch")
    claim.advance(
        [{"full_name": d["full_name"], "state": audit.STATE_ROLLING_BACK, "updated_at": _now()} for d, _ in to_rollback],
        ["state", "updated_at"],
    )


_gate_refused = Event()


def _rollback_one(item):
    d, _win = item
    bt = _rollback_target(d)
    if not _dispatch or bt != _rollback_targets.get(d["full_name"]):
        raise lc.ClaimConflict("Rollback target differs from intent")
    if _gate_refused.is_set():
        raise lc.ClaimConflict("Rollback gate previously refused; inspect the claim")
    try:
        _rollback_guard.before_dispatch(d["full_name"])
        claim.consume_dispatch(d["full_name"])
        if _mode is None:  # the recovery claim verifies both workers inside consume_dispatch
            _receipts.verify(d["full_name"], claim.operation_id, "dispatch")
            claim.verify_targets([d["full_name"]])
        _rollback_guard.check_age(d["full_name"])
    except Exception:
        _gate_refused.set()  # a later passing read cannot revive queued workers
        raise
    if _gate_refused.is_set():
        raise lc.ClaimConflict("Rollback gate refused during dispatch; inspect the claim")
    start = _now()
    try:
        cv.execute_unset_managed(spark, bt)
        if cv.verify_external(spark, bt):
            _rollback_guard.external(d["full_name"])
            return {"row": d, "ok": True, "start": start, "end": _now()}
        return {"row": d, "ok": False, "message": "Type != EXTERNAL after UNSET MANAGED",
                "start": start, "end": _now()}
    except Exception as _rb_err:  # noqa: BLE001
        return {"row": d, "ok": False, "message": str(_rb_err), "start": start, "end": _now()}


results = []
dispatch_error = None
if _dispatch:
    with ThreadPoolExecutor(max_workers=PARALLELISM) as pool:
        futures = [pool.submit(_rollback_one, it) for it in to_rollback]
        for f in as_completed(futures):
            try:
                results.append(f.result())
            except Exception as err:  # retain evidence for other workers before refusing
                dispatch_error = err

# Persist the actual UNSET outcome before any further platform work. Keep the
# claim through optional restores; an uncertain effect stays owned for inspection.
final_audit = []
for res in results:
    d = res["row"]
    bt = _rollback_targets[d["full_name"]]
    final_audit.append(_rollback_audit(
        full_name=d["full_name"], phase=audit.PHASE_SUCCESS if res["ok"] else audit.PHASE_FAILED,
        from_state=audit.STATE_ROLLING_BACK,
        to_state=audit.STATE_ROLLED_BACK if res["ok"] else audit.STATE_ROLLING_BACK,
        sql_command=cv.build_unset_command(bt),
        error_class=None if res["ok"] else "ROLLBACK_FAILED", error_message=res.get("message"),
        detail=f"reason='{REASON}'", start_time=res["start"], end_time=res["end"],
    ))
if final_audit:
    _receipts.expect(final_audit)
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, final_audit)
if dispatch_error:
    raise dispatch_error

# The recovery claim independently corroborated type and UC identity after CAS.
# Record only what was observed. Do not create a second command outcome or deadline.
if not _dispatch:
    _name = _interrupted["full_name"]
    _converted = _mode == recovery_ops.RECONCILE_CONVERT
    _terminal = audit.STATE_CONVERTED if _converted else audit.STATE_ROLLED_BACK
    claim.verify_targets([_name])
    _observations = [
        _rollback_audit(full_name=_name, action=audit.ACTION_RECONCILE, phase=audit.PHASE_SUCCESS,
                        from_state=audit.STATE_CONVERTING if _converted else audit.STATE_ROLLING_BACK,
                        to_state=_terminal, end_time=_now(),
                        detail=f"{_mode}: observed {'MANAGED' if _converted else 'EXTERNAL'}; "
                               f"prior operation={_rollback_guard.operation_id}; reason='{REASON}'")
    ]
    _receipts.expect(_observations)
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _observations)
    if _converted:
        claim.finish([dict(full_name=_name, state=_terminal, updated_at=_now())], ["state", "updated_at"])
        print(f"{_name}: reconciled proven conversion only; no rollback requested by this recovery.")

# Freeze the successful subset here, not from mutable results on a later cell
# replay. An uncertain sibling still has an owner but cannot authorize a restore.
_rollback_operation = claim.operation_id
_ok_rows = [dict(res["row"]) for res in results if res["ok"]]
if _mode == recovery_ops.FINISH_ROLLBACK:
    _ok_rows = [dict(_interrupted)]
for _row in _ok_rows:
    _row.update(opt.cycle_identity(_proofs[_row["full_name"]]))
_successful = {d["full_name"]: (d["catalog"], d["schema"]) for d in _ok_rows}
if _successful:
    _receipts.verify_many(_successful, claim.operation_id, "terminal")
_restore_plan, _reverse_plan = {}, {}


def _verify_rollback_scope():
    if (claim.operation_id != _rollback_operation
            or {d["full_name"]: (d["catalog"], d["schema"]) for d in _ok_rows} != _successful):
        raise lc.ClaimConflict("Rollback scope differs from successful dispatches")
    claim.verify_targets(set(_successful))


# COMMAND ----------

# MAGIC %md
# MAGIC ## Restore pre-migration steady state from the freeze ledger (exact restore)

# COMMAND ----------

from migration import restore_scope as rs
from migration import workload_recovery as wr

restored_targets_by_table = {}  # only verified stream restarts suppress a checklist item
restore_results = []


def _exact_restore():
    _verify_rollback_scope()
    if _restore_plan:
        raise lc.ClaimConflict("Exact restore already attempted under this rollback claim")
    control = spark, MANIFEST_CATALOG, MANIFEST_SCHEMA
    pred = sc.wave_member_predicate(_successful, sorted(set(_successful.values())))
    rows = rs.obligations(*control, pred, successful=_successful, converted_at=end_by_table)
    if not rows:
        return []

    W = ex.workspace_client()
    workspace_id = W.get_workspace_id()
    run_id = dbutils.widgets.get("job_run_id").strip()
    rs.check_identity(workspace_id, dbutils.widgets.get("job_id").strip(), run_id, execute=True)
    groups = rs.groups(*control, rows, workspace_id, exact=True)
    planned = {r["ledger_key"]: dict(r) for r in rows}
    names = set().union(*(rs.rollback_targets(r, _successful) for r in rows))

    def snapshot(group):
        return rs.table_snapshot(*control, group, members=_successful, successful=_successful,
                                 owner=_rollback_operation)

    # Check every physical group before the first effect. A failed sibling in a
    # schema cannot authorize a PO restore just because this worker still owns it.
    snapshots = {group[0]["resource_key"]: snapshot(group) for group in groups}
    claim.consume_effect(names, ("restore_intent",))
    _restore_plan.update(planned)

    def check_selection(group):
        _verify_rollback_scope()
        if (any(_restore_plan.get(r["ledger_key"]) != r for r in group)
                or snapshots.get(group[0]["resource_key"]) != snapshot(group)):
            raise lc.ClaimConflict("Restore differs from original exact-restore selection")

    def restore_group(group):
        check_selection(group)
        verify_pending = None

        def guard(selected):
            nonlocal verify_pending
            check_selection(selected)
            targets = set().union(*(rs.rollback_targets(r, _successful) for r in selected))
            claim.consume_effect(targets, ("restore", selected[0]["resource_key"]))
            verify_pending = rs.pending_guard(worker, selected)

        def before_write():
            if verify_pending is None:
                raise lc.ClaimConflict("Missing exact-restore intent")
            check_selection(group)
            verify_pending()

        def before_complete(selected):
            check_selection(selected)
            if verify_pending is not None:
                verify_pending()

        if group[0]["op_kind"] != ex.OP_DISABLE_PO and getattr(W, "api_client", None) is None:
            raise lc.ClaimConflict("Cannot guard workload writes without the SDK transport")
        worker = wr.Workloads(rs.RollbackSpark(spark, before_write), rs.RollbackWorkspace(W, before_write),
                              MANIFEST_CATALOG, MANIFEST_SCHEMA, workspace_id=workspace_id,
                              operator=OPERATOR, job_run_id=run_id)
        return worker.restore(group, policy=ex.POLICY_ROLLBACK_EXACT,
                              effective_po=lambda _: False, execute=True, before_effect=guard,
                              before_complete=before_complete)

    # Workloads owns the operation-specific intent, audit, verification, action
    # progress and conditional ledger publication. H1 still owns each table.
    outcomes = []
    for group in groups:
        outcomes.extend(restore_group(group))
        _verify_rollback_scope()
    return outcomes


if RESTORE_PRIOR_STATE and _ok_rows:
    try:
        restore_results = _exact_restore()
    except lc.ClaimConflict:
        raise
    except Exception as exc:
        _verify_rollback_scope()
        audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [
            audit.build_audit_row(
                full_name=d["full_name"], action=audit.ACTION_UNFREEZE, phase=audit.PHASE_FAILED,
                conversion_cycle_id=d.get("conversion_cycle_id"), uc_table_id=d.get("uc_table_id"),
                operator=OPERATOR, operation_id=_rollback_operation, end_time=_now(), created_at=_now(),
                detail="EXTERNAL observed; exact-restore incomplete. Inspect the original workload claim.",
                error_message=str(exc)) for d in _ok_rows
        ])
        raise RuntimeError("UNSET succeeded but exact-restore is unresolved; inspect freeze_ledger, "
                           "migration_resource_claims and audit_log before recovery.") from exc

    for res in restore_results:
        lr = res["ledger_row"]
        if not res["verified"]:
            print(f"[INSPECT] {lr['ledger_key']} ({lr['status']}): {res['error']}")
        elif lr["op_kind"] in (ex.OP_STOP_STREAM_JOB, ex.OP_STOP_PIPELINE):
            restored_targets_by_table.setdefault(lr["full_name"], set()).add(lr["resource_key"])
    _unresolved = [r for r in restore_results if not r["verified"]]
    print(f"exact-restore: verified={len(restore_results) - len(_unresolved)} pending={len(_unresolved)}")
    if _unresolved:
        TM.finish(tm.OUTCOME_FAILED, mode=tm.MODE_EXECUTE,
                  counts={"ops": tm.size(restore_results), "pending": tm.size(_unresolved)})
        raise RuntimeError("UNSET succeeded but workload verification is pending. Inspect the original Jobs "
                           "run, freeze_ledger and audit_log before recovery; do not repeat UNSET.")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Reconcile finalize deltas (08c PO / auto-liquid) back to pre-migration state (RB-M2)

# COMMAND ----------

# The successful UNSET subset remains owned through the last verified reversal.
# Neither a previous cycle nor a successful ALTER without a readback is authority.
if RECONCILE_FINALIZE and _ok_rows:
    _verify_rollback_scope()
    claim.consume_effect(set(_successful), ("reverse_intent",))
    _rc_control = (spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
    _rc_targets = {d["full_name"]: d for d in _ok_rows}

    def _reversal_proofs(names):
        proofs = cycles.read_cycles(*_rc_control, names)
        for fn in names:
            identity = opt.cycle_identity(proofs.get(fn))
            target = _rc_targets[fn]
            if (identity["conversion_cycle_id"] != target.get("conversion_cycle_id")
                    or target.get("uc_table_id", identity["uc_table_id"]) != identity["uc_table_id"]):
                raise opt.FinalizeInspection(f"{fn}: rollback cycle or table changed")
        return proofs

    try:
        _rc_proofs = _reversal_proofs(list(_rc_targets))
        _audit_ev = [r.asDict() for r in (
            spark.table(audit_fqn)
            .where(F.col("action").isin(
                audit.ACTION_ENABLE_PREDICTIVE_OPTIMIZATION, audit.ACTION_ENABLE_AUTO_LIQUID, audit.ACTION_ROLLBACK))
            .where(F.col("full_name").isin(list(_rc_targets)))
            .select("full_name", "action", "phase", "operation_id", "conversion_cycle_id", "uc_table_id",
                    "from_state", "to_state", "sql_command", "error_class", "error_message").collect())]
        _rc_facts = opt.finalize_facts(_audit_ev, _rc_proofs)
        _rc_workspace = ex.workspace_client() if _rc_facts else None
        _rc_scope = []
        for fn, facts in _rc_facts.items():
            cycles.require_live(_rc_workspace, fn, _rc_proofs[fn], "EXTERNAL")
            row = dict(facts, full_name=fn, catalog=_successful[fn][0], schema=_successful[fn][1])
            if opt.REVERSE_PO in facts:
                row["po_live"] = opt.read_table_po(_rc_workspace, fn, _rc_proofs[fn])
            if opt.REVERSE_AUTO_LIQUID in facts:
                row["layout_live"] = ex.read_layout_for_table(spark, fn)
            _rc_scope.append(row)
        po_ops, po_manual, _ = opt.plan_reverse_po(_rc_scope, reconcile=True)
        al_ops, al_manual, _ = opt.plan_reverse_auto_liquid(_rc_scope, reconcile=True)
        if po_manual or al_manual:
            raise opt.FinalizeInspection("; ".join(
                f"{m['full_name']} {m['kind']}: {m['reason']}" for m in [*po_manual, *al_manual]))
    except lc.ClaimConflict:
        raise
    except Exception as exc:
        _verify_rollback_scope()
        audit.append_audit_rows(*_rc_control, [
            _rollback_audit(full_name=fn, phase=audit.PHASE_SKIPPED, end_time=_now(),
                            conversion_cycle_id=d.get("conversion_cycle_id"), uc_table_id=d.get("uc_table_id"),
                            error_class=opt.INSPECTION_REQUIRED, error_message=str(exc),
                            detail="finalize-reconcile: inspect 08c history and live state before recovery")
            for fn, d in _rc_targets.items()])
        raise opt.FinalizeInspection(f"UNSET succeeded; inspect finalize evidence: {exc}") from exc

    # Undo clustering before PO, its dependency. Validate every target and statement
    # against the source evidence before recording any intent or consuming a permit.
    reverse_ops = [*al_ops, *po_ops]
    _planned_reversals = {}
    for op in reverse_ops:
        fn, kind = op["full_name"], op["kind"]
        fact = _rc_facts.get(fn, {}).get(kind)
        if (_successful.get(fn) != (op["catalog"], op["schema"]) or not fact or (kind, fn) in _planned_reversals
                or op["statement"] != opt.reversal_statement(fn, kind, fact["before"])
                or (kind == opt.REVERSE_AUTO_LIQUID and tuple(fact["before"]["clustering_columns"]) != op["expected_keys"])):
            raise lc.ClaimConflict("Reversal does not match a successful rollback")
        _planned_reversals[kind, fn] = dict(op)

    def _reverse_apply(op):
        kind, fn = op["kind"], op["full_name"]
        key = (kind, fn)
        if claim.operation_id != _rollback_operation or _reverse_plan.get(key) != op:
            raise lc.ClaimConflict("Reversal differs from audited intent")
        op = _reverse_plan[key]
        proof, fact = _rc_proofs[fn], _rc_facts[fn][kind]
        claim.consume_effect([fn], ("reverse", *key))
        # Per-op intent: after an interruption untouched siblings must remain
        # distinguishable from statements that may already have dispatched.
        audit.append_audit_rows(*_rc_control, [_rollback_audit(
            full_name=fn, **opt.cycle_identity(proof), phase=audit.PHASE_STARTED, start_time=_now(),
            sql_command=op["statement"], detail=f"finalize-reconcile {kind} reason='{REASON}'")])
        try:
            if _reversal_proofs([fn])[fn] != proof:
                raise opt.FinalizeInspection("Conversion proof changed after reversal intent")
            cycles.require_live(_rc_workspace, fn, proof, "EXTERNAL")
            if kind == opt.REVERSE_PO:
                current = {"po_live": opt.read_table_po(_rc_workspace, fn, proof), kind: fact}
                decision = opt.reverse_po_decision(current)
            else:
                current = {"layout_live": ex.read_layout_for_table(spark, fn), kind: fact}
                decision = opt.reverse_auto_liquid_decision(current)
            if decision != (opt.REVERT, op["reason"]):
                raise opt.FinalizeInspection(f"Live state changed after reversal intent: {decision[1]}")
            claim.verify_targets([fn])
            spark.sql(op["statement"])
            if kind == opt.REVERSE_PO:
                post = opt.read_table_po(_rc_workspace, fn, proof)
                verified = post == fact["before"] and opt.po_reversal_verified(post["po_enabled"])
            else:
                post = ex.read_layout_for_table(spark, fn)
                verified = opt.auto_liquid_reversal_verified_layout(op, post)
            cycles.require_live(_rc_workspace, fn, proof, "EXTERNAL")
            if not verified:
                raise opt.FinalizeInspection(f"Unverified reversal readback: {post!r}")
        except lc.ClaimConflict:
            raise
        except Exception as exc:
            claim.verify_targets([fn])
            audit.append_audit_rows(*_rc_control, [_rollback_audit(
                full_name=fn, **opt.cycle_identity(proof), phase=audit.PHASE_FAILED, end_time=_now(),
                sql_command=op["statement"], error_class=opt.INSPECTION_REQUIRED, error_message=str(exc),
                detail=f"finalize-reconcile {kind} verified=False; inspect before recovery")])
            raise opt.FinalizeInspection(f"UNSET succeeded; inspect {fn} {kind}: {exc}") from exc
        claim.verify_targets([fn])
        audit.append_audit_rows(*_rc_control, [_rollback_audit(
            full_name=fn, **opt.cycle_identity(proof), phase=audit.PHASE_SUCCESS, end_time=_now(),
            sql_command=op["statement"], detail=f"finalize-reconcile {kind} verified=True :: {post!r}")])
        build = ax.build_enable_po_action if kind == opt.REVERSE_PO else ax.build_enable_auto_liquid_action
        return build(full_name=fn, catalog=op["catalog"], schema=op["schema"], table_name=None)["action_key"]

    if reverse_ops:
        _verify_rollback_scope()
        _reverse_plan = _planned_reversals
        obsolete_keys = [_reverse_apply(op) for op in reverse_ops]
        claim.consume_effect({op["full_name"] for op in reverse_ops}, ("reverse_actions",))
        ax.mark_obsolete(*_rc_control, obsolete_keys, updated_at=_now())
    print(f"finalize-reconcile: verified {len(reverse_ops)} reversal(s).")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Record outcomes + post-rollback checklists

# COMMAND ----------

if _ok_rows:
    _verify_rollback_scope()
    for _name in _successful:
        _rollback_guard.external(_name)
    if _mode is None:  # recovery rechecks in finish, after the drain and live-type checks
        _receipts.verify_many(_successful, claim.operation_id, "terminal")
    claim.finish([
        {"full_name": d["full_name"], "state": audit.STATE_ROLLED_BACK,
         "optimize_run_at": None, "optimize_po_declined": None, "updated_at": _now()}
        for d in _ok_rows
    ], ["state", "optimize_run_at", "optimize_po_declined", "updated_at"])

rolled = len(_ok_rows)
failed = sum(not res["ok"] for res in results)
print(f"ROLLED_BACK: {rolled}   FAILED (inspection required): {failed}   REFUSED: {len(refused)}")

for d in _ok_rows:
    full_name = d["full_name"]
    items = cv.post_rollback_checklist(
        full_name=full_name,
        is_delta_shared=bool(d.get("is_delta_shared")),
        streaming_rows=plan_by_table.get(full_name, []),
        restored_stream_targets=restored_targets_by_table.get(full_name, set()),
    )
    print(f"\n=== {full_name} (post-rollback) ===")
    for it in items:
        print(" - " + it)

# COMMAND ----------

# MAGIC %md
# MAGIC ## Audit tail for this rollback run

# COMMAND ----------

display(
    spark.table(audit_fqn)
    .where(F.col("operation_id") == claim.operation_id)
    .orderBy(F.desc("created_at"))
    .limit(200)
)

# COMMAND ----------

# MAGIC %md
# MAGIC ## Fail loud on rollback errors / unsatisfiable requests

# COMMAND ----------

# An explicit single-table request that matched nothing is almost always an operator
# error (typo, or the table is not CONVERTED/VALIDATED) — surface it rather than exiting
# green. (A wave selection resolving to zero can be a legitimate idempotent no-op.)
TM.finish(  # usage telemetry (opt-out: telemetry_enabled=false) — before the fail-loud raises
    (tm.OUTCOME_FAILED if failed else tm.OUTCOME_REFUSED if (FULL_NAME and not targets)
     else tm.OUTCOME_OK if rolled or _mode == recovery_ops.RECONCILE_CONVERT else tm.OUTCOME_NOOP),
    mode=tm.MODE_EXECUTE,
    selector="table" if FULL_NAME else ("wave" if WAVE_ID else "none"),
    counts={"targets": tm.size(targets), "rolled_back": rolled, "failed": failed,
            "refused": tm.size(refused)},
    extra={"restore_prior_state": bool(RESTORE_PRIOR_STATE)},
)
if FULL_NAME and not targets:
    raise RuntimeError(
        f"rollback target {FULL_NAME!r} matched no CONVERTED/VALIDATED table — nothing rolled back. "
        "Check the name and the table's current state."
    )
if failed:
    raise RuntimeError(
        f"{failed} table(s) FAILED UNSET MANAGED (still ROLLING_BACK). Rolled back {rolled}. "
        f"Inspect live state and audit_log for operation {claim.operation_id} before recovery."
    )
