# Databricks notebook source
# MAGIC %md
# MAGIC # 08c — TURN ON LIQUID CLUSTERING (POST_CONVERT)
# MAGIC
# MAGIC The last finish step of a wave. Predictive Optimization (PO) is already on after `SET MANAGED`
# MAGIC unless someone turned it off, so the main work is **automatic liquid clustering**: a clean table
# MAGIC gets `CLUSTER BY AUTO`; a ZORDERed table keeps its ZORDER columns as the starting keys
# MAGIC (`CLUSTER BY (cols)` then `CLUSTER BY AUTO`, one verified action); a table with manual keys
# MAGIC switches to AUTO, which keeps them; a partitioned table stays MANUAL. `auto_liquid_policy=recommend`
# MAGIC records every statement as a runbook action and changes no table (the app's "Skip clustering for now").
# MAGIC
# MAGIC It is also the post-convert partner for `ENABLE_PREDICTIVE_OPTIMIZATION` actions. Predictive Optimization
# MAGIC (PO) lets Databricks automatically run maintenance (OPTIMIZE / VACUUM) on a MANAGED table. This
# MAGIC stage self-discovers converted (MANAGED) tables in scope, reads their **live** PO status, and —
# MAGIC **only when opted in** — turns PO ON where it is currently OFF via
# MAGIC `ALTER TABLE … ENABLE PREDICTIVE OPTIMIZATION`.
# MAGIC
# MAGIC PO enable is **opt-in**: `enable_po_on_convert=false` (default) is a discovery no-op — nothing is
# MAGIC executable, nothing is MANUAL, every candidate is skipped. With `enable_po_on_convert=true`, a
# MAGIC converted table whose PO is OFF becomes an executable op; a table whose PO status is **unreadable**
# MAGIC stays **MANUAL** (surfaced, never auto-operated — PO is never assumed ON); a table whose PO is
# MAGIC already ON is skipped.
# MAGIC
# MAGIC Safety: `confirm_execute=false` (default) is a **dry-run** — it prints AND persists the exact
# MAGIC `ALTER TABLE … ENABLE PREDICTIVE OPTIMIZATION` statement on each action's `evidence`, runs nothing,
# MAGIC and leaves actions untouched. With `confirm_execute=true` it runs the statement, RE-READS live PO,
# MAGIC VERIFIES via `po_verified`, and auto-closes the paired action against platform truth. Never
# MAGIC `SET MANAGED`s, deletes data, or VACUUMs.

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
dbutils.widgets.text("batch_id", "", "Bulk selector: every wave in this parallel batch (with plan_run_id)")
dbutils.widgets.text("target_schema", "", "catalog.schema to enable PO on (used when plan/wave blank)")
dbutils.widgets.dropdown("enable_po_on_convert", "false", ["true", "false"],
                         "Opt in to turning PO ON where it is OFF (default false = discovery no-op)")
dbutils.widgets.dropdown("confirm_execute", "false", ["true", "false"],
                         "Actually run ALTER … ENABLE PREDICTIVE OPTIMIZATION (true) — default false is a dry-run")
dbutils.widgets.dropdown("auto_liquid_policy", "enable_eligible",
                         ["enable_eligible", "recommend", "off"],
                         "Liquid clustering: enable_eligible (default) | recommend (record only, change nothing) | off")

MANIFEST_CATALOG = dbutils.widgets.get("manifest_catalog").strip()
MANIFEST_SCHEMA = dbutils.widgets.get("manifest_schema").strip()
PLAN_RUN_ID = dbutils.widgets.get("plan_run_id").strip()
WAVE_ID = dbutils.widgets.get("wave_id").strip()
BATCH_ID = dbutils.widgets.get("batch_id").strip()
TARGET_SCHEMA = dbutils.widgets.get("target_schema").strip()
ENABLE_PO = dbutils.widgets.get("enable_po_on_convert") == "true"
CONFIRM_EXECUTE = dbutils.widgets.get("confirm_execute") == "true"
AUTO_LIQUID_POLICY = dbutils.widgets.get("auto_liquid_policy").strip() or "enable_eligible"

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

from datetime import datetime, timezone

from migration import actions as ax
from migration import audit
from migration import compaction as cp
from migration import cycles
from migration import executor as ex
from migration import lifecycle as lc
from migration import maintenance
from migration import manifest as mf
from migration import optimization as opt
from migration import progress as pg
from migration import restore_scope as rs
from migration import scoping as sc
from migration import verifier as vf
import uc_ext2managed  # noqa: F401,E402  product marker (opt-out: telemetry_enabled=false)
from migration import telemetry as tm  # noqa: E402
TM = tm.start("08c_enable_optimization", dbutils)  # usage telemetry: closed vocabulary only, never raises

# Authoritative PO reads go through the UC Tables API (effective flag resolves inherited-on state);
# read_po_enabled_for_table falls back to DESCRIBE when the API is unreadable. Built once, best-effort.
try:
    W = ex.workspace_client()
except Exception as _wc_err:  # noqa: BLE001 — DESCRIBE fallback still works with w=None
    print(f"08c: WorkspaceClient unavailable ({str(_wc_err)[:120]}) — PO reads fall back to DESCRIBE")
    W = None

actions_fqn = ax.ensure_actions_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
audit_fqn = audit.ensure_audit_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
# An upgraded estate may lack optimize_run_at; the stamp MERGE below writes it.
mf.reconcile_manifest_columns(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
_op = (dbutils.widgets.get("operator") or "").strip()
OPERATOR = _op or spark.sql("SELECT current_user() AS u").collect()[0]["u"]
# Record this run's Jobs provenance once so every audit row carries a verifiable run link.
audit.set_run_context(
    job_id=dbutils.widgets.get("job_id").strip(),
    job_run_id=dbutils.widgets.get("job_run_id").strip(),
)


def _now():
    return datetime.now(timezone.utc)


def _q(v: str) -> str:
    return v.replace("'", "''")


# COMMAND ----------

# MAGIC %md
# MAGIC ## Discover converted tables in scope + read live PO + plan

# COMMAND ----------

# Scope predicate: batch membership, else precise wave membership, else a target_schema. The
# manifest has no `scope` column (that lives on the control tables), so scope it by full_name
# membership — every manifest row is a table, matched by full_name. read_batch_members /
# read_wave_members still provide the member names AND their drift/typo ValueError guard.
WAVE_BY_FN: dict = {}
if BATCH_ID:
    if not PLAN_RUN_ID:
        raise ValueError("batch_id requires plan_run_id (a batch is scoped to one plan generation).")
    _member_names, _, WAVE_BY_FN = sc.read_batch_members(
        spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, PLAN_RUN_ID, BATCH_ID)
    PRED = sc.full_name_in_predicate(_member_names)
    scope_desc = f"plan={PLAN_RUN_ID} batch={BATCH_ID} ({len(_member_names)} member table(s))"
elif PLAN_RUN_ID and WAVE_ID:
    _member_names, _ = sc.read_wave_members(
        spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, PLAN_RUN_ID, WAVE_ID)
    PRED = sc.full_name_in_predicate(_member_names)
    scope_desc = f"plan={PLAN_RUN_ID} wave={WAVE_ID} ({len(_member_names)} member table(s))"
elif TARGET_SCHEMA:
    parts = TARGET_SCHEMA.split(".")
    if len(parts) != 2 or not all(parts):
        raise ValueError(f"target_schema must be 'catalog.schema'; got {TARGET_SCHEMA!r}")
    PRED = f"catalog = '{_q(parts[0])}' AND schema = '{_q(parts[1])}'"
    scope_desc = f"schema={TARGET_SCHEMA}"
else:
    raise ValueError("Provide batch_id (+plan_run_id), plan_run_id + wave_id, or target_schema — "
                     "no implicit enable-all.")


def _wave_of(full_name):
    """The wave a table belongs to: its own under a batch selector, else the selected wave."""
    return WAVE_BY_FN.get(full_name, WAVE_ID or None)

# Only CONVERTED (MANAGED) tables are candidates — mirror progress._MIGRATED state set.
MIGRATED_STATES = pg.MIGRATED_STATES
mani_fqn = mf.manifest_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
converted = spark.sql(
    f"SELECT full_name, state, state_revision, operation_id, catalog, schema, table_name, data_source_format, "
    f"partition_columns, clustering_columns, cluster_by_auto, compaction_notes, "
    f"uniform_iceberg_enabled, optimize_run_at "
    f"FROM {mani_fqn} "
    f"WHERE state IN {MIGRATED_STATES} AND ({PRED})"
).collect()

# Read LIVE PO per converted table (M1 edge; None on any read error -> stays MANUAL).
scope_rows = []
for r in converted:
    fn = r["full_name"]
    row = ax.build_enable_po_action(
        full_name=fn, catalog=r["catalog"], schema=r["schema"], table_name=r["table_name"],
        plan_run_id=(PLAN_RUN_ID or None), wave_id=_wave_of(fn))
    scope_rows.append({
        "full_name": fn, "catalog": r["catalog"], "schema": r["schema"],
        "po_enabled": ex.read_po_enabled_for_table(spark, fn, w=W)
                      if (ENABLE_PO or AUTO_LIQUID_POLICY != "off") else None,
        "action_key": row["action_key"], "action_id": row.get("action_id"),
        "plan_run_id": (PLAN_RUN_ID or None), "wave_id": _wave_of(fn),
        "_row": row,
    })

ops, manual, skip = opt.plan_enable_po(scope_rows, enable_po=ENABLE_PO)
print(f"enable-PO scope: {scope_desc} :: {len(converted)} converted table(s) -> "
      f"{len(ops)} executable, {len(manual)} manual (PO unknown), {len(skip)} skip "
      f"(PO already on / opt-in off) [enable_po_on_convert={ENABLE_PO}]")
for ln in opt.dry_run_preview(ops):
    print(ln)
for r in manual:
    print(f"[MANUAL] {r.get('full_name')}: PO status unreadable — verify + ENABLE manually.")

# Track the executable ops (+ MANUAL unknowns) as ENABLE_PREDICTIVE_OPTIMIZATION actions so they
# surface in the runbook/action-queue. Idempotent MERGE on action_key. skip rows are no-ops.
_track = [r["_row"] for r in scope_rows
          if r["action_key"] in {o["action_key"] for o in ops}
          or r["action_key"] in {m["action_key"] for m in manual}]

# --- Auto-liquid (M3): read the LIVE layout (manifest per field when a read fails), compute
#     effective PO (on now, or being enabled in THIS run), and plan CLUSTER BY AUTO for the
#     eligible clean set (default-on). The manifest layout is profile-time (the table was still
#     EXTERNAL), so a table already on AUTO now is skipped instead of being re-planned.
_po_op_names = {o["full_name"] for o in ops}  # tables PO is being enabled for this run
_by_fn = {r["full_name"]: r for r in converted}
al_scope_rows = []
for sr in scope_rows:
    fn = sr["full_name"]
    # `converted` rows are pyspark Rows (no `.get`) — convert to a dict FIRST so NULL-absent
    # layout columns read as None instead of silently never reaching the planner.
    _m = _by_fn.get(fn)
    md = _m.asDict() if _m is not None else {}
    row = ax.build_enable_auto_liquid_action(
        full_name=fn, catalog=sr["catalog"], schema=sr["schema"],
        table_name=md.get("table_name"),
        plan_run_id=(PLAN_RUN_ID or None), wave_id=_wave_of(fn))
    _live = ex.read_layout_for_table(spark, fn) if AUTO_LIQUID_POLICY != "off" else None
    _eff, _src = opt.effective_layout(md, _live)
    # ZORDER hints (read-only): only for a table that would otherwise get plain AUTO — known
    # unpartitioned, no keys, not already on AUTO. Dry-run does the same reads, so Review plan
    # shows exactly what an executed run will send.
    _candidate = (AUTO_LIQUID_POLICY != "off" and _eff["partition_columns"] == []
                  and _eff["clustering_columns"] == [] and _eff["cluster_by_auto"] is not True)
    _hint_in = ex.read_hint_inputs(spark, fn) if _candidate else {}
    _hints, _dropped = opt.clustering_hints(
        _hint_in.get("zorder_columns"), _hint_in.get("columns"), _hint_in.get("table_properties"))
    al_scope_rows.append({
        "full_name": fn, "catalog": sr["catalog"], "schema": sr["schema"],
        "data_source_format": md.get("data_source_format"),
        "partition_columns": _eff["partition_columns"],
        "clustering_columns": _eff["clustering_columns"],
        "cluster_by_auto": _eff["cluster_by_auto"],
        "cluster_by_auto_live": (_live or {}).get("cluster_by_auto"),
        "pre_layout": opt.layout_state_json(_eff, _src),
        "uniform_iceberg_enabled": md.get("uniform_iceberg_enabled"),
        "zorder_hints": _hints,
        "zorder_found": bool(_hint_in.get("zorder_columns")),
        "hint_dropped": _dropped,
        # A planned PO enable must verify before we dispatch clustering.
        "po_effective": (sr["po_enabled"] is True) or (fn in _po_op_names),
        "action_key": row["action_key"], "action_id": row.get("action_id"),
        "plan_run_id": (PLAN_RUN_ID or None), "wave_id": _wave_of(fn),
    })

al_ops, al_manual, al_skip = opt.plan_enable_auto_liquid(al_scope_rows, policy=AUTO_LIQUID_POLICY)
print(f"auto-liquid [{AUTO_LIQUID_POLICY}]: {len(al_ops)} executable, {len(al_manual)} manual/advisory, "
      f"{len(al_skip)} skip")
for _o in al_ops:
    print(f"[AUTO-LIQUID] {_o['full_name']} :: {_o['statement']}")
for _m in al_manual:
    print(f"[AUTO-LIQUID/MANUAL:{_m['reason']}] {_m['full_name']} :: {_m['statement']}")
for _r in al_scope_rows:
    if _r.get("hint_dropped"):
        print(f"[AUTO-LIQUID/HINTS] {_r['full_name']} :: ZORDER columns not used as keys: {_r['hint_dropped']}")

# Track executable + manual/advisory auto-liquid rows so they surface in the runbook/action-queue
# (reason-specific statement on remediation_sql). skip rows are no-ops. Idempotent MERGE on key.
_al_track = []
for _o in [*al_ops, *al_manual]:
    # layout_unknown ops have statement=None; build_enable_auto_liquid_action would otherwise
    # DEFAULT remediation_sql back to `CLUSTER BY AUTO`, misleadingly advertising it for an
    # unread-layout table. Pass an explicit advisory so the action still surfaces honestly.
    _al_rem = _o["statement"] or "-- verify table layout manually before enabling CLUSTER BY AUTO"
    _al_track.append(ax.build_enable_auto_liquid_action(
        full_name=_o["full_name"], catalog=_o.get("catalog"), schema=_o.get("schema"),
        table_name=None, plan_run_id=(PLAN_RUN_ID or None), wave_id=_wave_of(_o["full_name"]),
        remediation_sql=_al_rem, reason=_o.get("reason")))

# A pure preview needs no claim. A dry-run that publishes queue evidence owns
# just those rows; execution also owns skipped tables for stamping and retirement.
_tracked_names = {r["full_name"] for r in [*_track, *_al_track]}
_publish = converted if CONFIRM_EXECUTE else [r for r in converted if r["full_name"] in _tracked_names]
_opt_control = (spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
_opt_proofs = {}
if CONFIRM_EXECUTE and converted:
    # Bind the plan before claiming. A historical wave or a matching name alone
    # cannot authorize adoption of a legacy conversion or a recreated table.
    try:
        _opt_proofs = cycles.read_cycles(*_opt_control, list(_by_fn))
        for fn in _by_fn:
            opt.cycle_identity(_opt_proofs.get(fn))
            cycles.require_live(W, fn, _opt_proofs[fn], "MANAGED")
    except Exception as exc:
        raise opt.FinalizeInspection(f"Inspect conversion proof before optimization: {exc}") from exc
    for op in ops:
        fn = op["full_name"]
        _prior_po = opt.read_table_po(W, fn, _opt_proofs[fn])
        if not _prior_po or _prior_po["po_enabled"] is not False:
            raise opt.FinalizeInspection(f"{fn}: explicit PO setting unknown or changed since planning")
        op["pre_po"] = opt.po_state_json(_prior_po["po_setting"], False)

optimize_claim = None
if _publish:
    optimize_claim = lc.claim(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _publish,
                              stage="optimize", operator=OPERATOR)
operation_id = optimize_claim.operation_id if optimize_claim else None
if _track:
    optimize_claim.verify_targets({r["full_name"] for r in _track})
    ax.merge_action_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, ax.dedupe_by_key(_track))
if _al_track:
    optimize_claim.verify_targets({r["full_name"] for r in _al_track})
    ax.merge_action_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, ax.dedupe_by_key(_al_track))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Dry-run — persist exact statements, run nothing

# COMMAND ----------

now = _now()
if not CONFIRM_EXECUTE:
    audit_rows = []
    for op in ops:
        optimize_claim.verify_targets([op["full_name"]])
        status, resolution = vf.dry_run_resolution()
        ax.set_action_progress(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [op["action_key"]],
            status=status, resolution=resolution, evidence=op["statement"], updated_at=now)
        audit_rows.append(audit.build_audit_row(
            operation_id=operation_id,
            full_name=op["full_name"], action=audit.ACTION_ENABLE_PREDICTIVE_OPTIMIZATION,
            phase=audit.PHASE_SKIPPED, operator=OPERATOR, sql_command=op["statement"],
            detail="dry-run: planned ENABLE PREDICTIVE OPTIMIZATION (no ALTER run)",
            created_at=now, plan_run_id=op.get("plan_run_id"), wave_id=op.get("wave_id")))
    for op in [*al_ops, *al_manual]:
        if not op.get("statement"):
            continue  # layout_unknown -> nothing to persist; stays MANUAL
        optimize_claim.verify_targets([op["full_name"]])
        status, resolution = vf.dry_run_resolution()
        ax.set_action_progress(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [op["action_key"]],
            status=status, resolution=resolution, evidence=op["statement"], updated_at=now)
        audit_rows.append(audit.build_audit_row(
            operation_id=operation_id,
            full_name=op["full_name"], action=audit.ACTION_ENABLE_AUTO_LIQUID,
            phase=audit.PHASE_SKIPPED, operator=OPERATOR, sql_command=op["statement"],
            from_state=op.get("pre_layout"),
            detail=f"dry-run: planned CLUSTER BY AUTO ({op.get('reason')}) — no ALTER run",
            created_at=now, plan_run_id=op.get("plan_run_id"), wave_id=op.get("wave_id")))
    # Legibility: record the already-effectively-on skip set so "08c enabled PO on 0" is explained
    # in the audit trail (PO inherited-on needs no ALTER). SKIPPED phase, no action row, no side effect.
    for _sr in skip:
        if _sr.get("po_enabled") is True:
            audit_rows.append(audit.build_audit_row(
                operation_id=operation_id,
                full_name=_sr["full_name"], action=audit.ACTION_ENABLE_PREDICTIVE_OPTIMIZATION,
                phase=audit.PHASE_SKIPPED, operator=OPERATOR,
                detail="already PO-managed (effective ENABLE) — no ALTER needed",
                created_at=now, plan_run_id=_sr.get("plan_run_id"), wave_id=_sr.get("wave_id")))
    if optimize_claim:
        optimize_claim.verify_targets(_tracked_names)
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, audit_rows)
    if optimize_claim:
        optimize_claim.release()
    print(f"DRY-RUN complete: persisted {len(audit_rows)} planned statement(s) (enable-PO + "
          f"auto-liquid). Set confirm_execute=true to run + verify.")
    TM.finish(tm.OUTCOME_OK if (ops or al_ops or manual or al_manual) else tm.OUTCOME_NOOP,
              mode=tm.MODE_DRY_RUN, selector=("batch" if BATCH_ID else "wave" if WAVE_ID else "schema" if TARGET_SCHEMA else "none"),
              counts={"ops": tm.size(ops), "manual": tm.size(manual), "skipped": tm.size(skip),
                      "planned": tm.size(al_ops)},
              extra={"enable_po": bool(ENABLE_PO)})  # usage telemetry
    dbutils.notebook.exit("dry-run")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Execute (confirm_execute=true) — ENABLE PREDICTIVE OPTIMIZATION, then RE-READ PO + VERIFY

# COMMAND ----------

# A claim request alone does not identify which SQL or pre-layout to inspect
# if a driver dies after dispatch but before terminal evidence is durable.
if not CONFIRM_EXECUTE:
    raise lc.ClaimConflict("A preview cannot dispatch optimization changes")


def _require_managed(fn):
    proof = _opt_proofs[fn]
    if cycles.read_cycles(*_opt_control, [fn]).get(fn) != proof:
        raise opt.FinalizeInspection(f"{fn}: conversion changed after optimization intent")
    cycles.require_live(W, fn, proof, "MANAGED")
    return proof


if ops or al_ops:
    optimize_claim.consume_effect({op["full_name"] for op in [*ops, *al_ops]}, ("intent",))
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [
        audit.build_audit_row(
            full_name=op["full_name"], action=action, phase=audit.PHASE_STARTED,
            operation_id=operation_id, operator=OPERATOR, sql_command=op["statement"],
            **opt.cycle_identity(_opt_proofs[op["full_name"]]),
            from_state=op.get("pre_po") or op.get("pre_layout"), start_time=now, created_at=now,
            plan_run_id=op.get("plan_run_id"), wave_id=op.get("wave_id"))
        for action, planned in ((audit.ACTION_ENABLE_PREDICTIVE_OPTIMIZATION, ops),
                                (audit.ACTION_ENABLE_AUTO_LIQUID, al_ops))
        for op in planned
    ])


def _enable_one(op: dict) -> dict:
    res = {"op": op, "status": "ENABLED", "verified": False, "error": None,
           "post_po": None, "applied": False}
    fn = op["full_name"]
    optimize_claim.consume_effect([fn], ("po", fn))
    try:
        proof = _require_managed(fn)
        current = opt.read_table_po(W, fn, proof)
        if (not current or current["po_enabled"] is not False
                or opt.po_state_json(current["po_setting"], False) != op["pre_po"]
                or op["statement"] != opt.build_enable_po_sql(fn)):
            raise opt.FinalizeInspection(f"{fn}: unknown or changed PO setting or statement")
        optimize_claim.verify_targets([fn])
        spark.sql(op["statement"])
        res["applied"] = True
        post = opt.read_table_po(W, fn, proof)
        cycles.require_live(W, fn, proof, "MANAGED")
        if post:
            res["verified"] = post["po_setting"] == "ENABLE" and opt.po_verified(post["po_enabled"])
            res["post_po"] = opt.po_state_json(post["po_setting"], post["po_enabled"], verified=res["verified"])
        if not res["verified"]:
            raise opt.FinalizeInspection(f"{fn}: PO ENABLE readback unverified")
    except lc.ClaimConflict:
        raise
    except Exception as e:  # noqa: BLE001
        res["status"] = "FAILED"
        res["error"] = str(e)[:400]
    return res


results = [_enable_one(op) for op in ops]
_po_unverified = {r["op"]["full_name"] for r in results if not r["verified"]}


def _enable_auto_liquid_one(op: dict) -> dict:
    # One permit covers the whole logical operation, including a hint/AUTO pair.
    fn = op["full_name"]
    optimize_claim.consume_effect([fn], ("auto", fn))
    # The executor catches SQL errors to try a fallback or undo. A failed
    # ownership check must stop *all* remaining statements, including those.
    refusal = None

    def _read_managed_layout():
        # Read layout last: even a fallback or compensation must not overwrite
        # changes made while reading the cycle or resolving PO inheritance.
        proof = _require_managed(fn)
        po = opt.read_table_po(W, fn, proof)
        if (fn in _po_unverified or not po or po["po_enabled"] is not True
                or (fn in _po_op_names and po["po_setting"] != "ENABLE")):
            raise opt.FinalizeInspection(f"{fn}: PO enablement unknown or changed")
        return ex.read_layout_for_table(spark, op["full_name"])

    def _run_owned_sql(statement):
        nonlocal refusal
        if refusal is not None:
            raise refusal
        try:
            optimize_claim.verify_targets([fn])
        except Exception as err:
            refusal = err
            raise
        return spark.sql(statement)

    result = opt.execute_auto_liquid_op(
        op, run_sql=_run_owned_sql, read_layout=_read_managed_layout)
    if refusal is not None:
        raise refusal
    if result["verified"]:
        try:
            cycles.require_live(W, fn, _opt_proofs[fn], "MANAGED")
        except Exception as exc:
            result.update(status="FAILED", verified=False, error=str(exc)[:400])
    return result


def _post_json(res: dict):
    """The re-read layout as audit JSON (``None`` when it could not be read)."""
    return (opt.layout_state_json(res["post_layout"], "live", verified=res["verified"])
            if res.get("post_layout") else None)


al_results = [_enable_auto_liquid_one(op) for op in al_ops]

# COMMAND ----------

# MAGIC %md
# MAGIC ## Persist audit -> close verified actions (DONE) / pending-verify (IN_PROGRESS)

# COMMAND ----------

audit_rows = []
done_keys, inprogress_keys = [], []
now = _now()

for res in results:
    op = res["op"]
    key = op["action_key"]
    if res["status"] == "FAILED":
        if key and res["applied"]:
            inprogress_keys.append(key)
        audit_rows.append(audit.build_audit_row(
            operation_id=operation_id,
            full_name=op["full_name"], action=audit.ACTION_ENABLE_PREDICTIVE_OPTIMIZATION,
            **opt.cycle_identity(_opt_proofs[op["full_name"]]),
            phase=audit.PHASE_FAILED, error_class=opt.INSPECTION_REQUIRED,
            from_state=op["pre_po"], to_state=res["post_po"],
            operator=OPERATOR, sql_command=op["statement"], error_message=res["error"],
            detail="enable Predictive Optimization failed", end_time=now, created_at=now,
            plan_run_id=op.get("plan_run_id"), wave_id=op.get("wave_id")))
        continue  # leave open for inspection
    audit_rows.append(audit.build_audit_row(
        operation_id=operation_id,
        full_name=op["full_name"], action=audit.ACTION_ENABLE_PREDICTIVE_OPTIMIZATION,
        **opt.cycle_identity(_opt_proofs[op["full_name"]]),
        phase=audit.PHASE_SUCCESS, operator=OPERATOR, sql_command=op["statement"],
        from_state=op["pre_po"], to_state=res["post_po"],
        detail="Predictive Optimization enabled verified=True",
        end_time=now, created_at=now, plan_run_id=op.get("plan_run_id"), wave_id=op.get("wave_id")))
    if key:
        done_keys.append(key)

# Legibility: record the already-effectively-on skip set so "08c enabled PO on 0" is explained in
# the audit trail (PO inherited-on needs no ALTER). SKIPPED phase, no action row, no side effect.
for _sr in skip:
    if _sr.get("po_enabled") is True:
        audit_rows.append(audit.build_audit_row(
            operation_id=operation_id,
            full_name=_sr["full_name"], action=audit.ACTION_ENABLE_PREDICTIVE_OPTIMIZATION,
            **opt.cycle_identity(_opt_proofs[_sr["full_name"]]),
            phase=audit.PHASE_SKIPPED, operator=OPERATOR,
            detail="already PO-managed (effective ENABLE) — no ALTER needed",
            created_at=now, plan_run_id=_sr.get("plan_run_id"), wave_id=_sr.get("wave_id")))

# Audit first, then close actions (verified -> DONE, applied-but-unverified -> IN_PROGRESS).
if audit_rows:
    _po_targets = {r["full_name"] for r in audit_rows}
    optimize_claim.consume_effect(_po_targets, ("po_results",))
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, audit_rows)

if done_keys:
    optimize_claim.verify_targets(_po_targets)
    status, resolution, _ = vf.resolve_action(ax.KIND_ENABLE_PREDICTIVE_OPTIMIZATION, True)
    ax.set_action_progress(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, done_keys,
                           status=status, resolution=resolution, completed_by=OPERATOR,
                           completed_at=now, updated_at=now)
if inprogress_keys:
    optimize_claim.verify_targets(_po_targets)
    status, resolution, _ = vf.resolve_action(ax.KIND_ENABLE_PREDICTIVE_OPTIMIZATION, False)
    ax.set_action_progress(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, inprogress_keys,
                           status=status, resolution=resolution, updated_at=now)

al_audit_rows = []
al_done, al_inprogress = [], []
for res in al_results:
    op = res["op"]
    key = op["action_key"]
    if res["status"] == "FAILED":
        if key and res["statements_run"]:
            al_inprogress.append(key)
        al_audit_rows.append(audit.build_audit_row(
            operation_id=operation_id,
            full_name=op["full_name"], action=audit.ACTION_ENABLE_AUTO_LIQUID,
            **opt.cycle_identity(_opt_proofs[op["full_name"]]), error_class=opt.INSPECTION_REQUIRED,
            phase=audit.PHASE_FAILED, operator=OPERATOR,
            sql_command="\n".join(res["statements_run"]) or op["statement"],
            from_state=op.get("pre_layout"), to_state=_post_json(res),
            error_message=res["error"],
            detail=(f"enable auto-liquid failed ({op.get('reason')})"
                    + ("" if res.get("compensated") is None
                       else f"; keys undone={res['compensated']}")), end_time=now,
            created_at=now, plan_run_id=op.get("plan_run_id"), wave_id=op.get("wave_id")))
        continue  # leave open for inspection
    al_audit_rows.append(audit.build_audit_row(
        operation_id=operation_id,
        full_name=op["full_name"], action=audit.ACTION_ENABLE_AUTO_LIQUID,
        **opt.cycle_identity(_opt_proofs[op["full_name"]]),
        phase=audit.PHASE_SUCCESS, operator=OPERATOR,
        sql_command="\n".join(res["statements_run"]) or op["statement"],
        from_state=op.get("pre_layout"), to_state=_post_json(res),
        detail=(f"automatic liquid clustering enabled ({op.get('reason')}"
                + (", hints rejected, plain AUTO" if res.get("fallback") else "")
                + f") verified={res['verified']} :: {res['evidence']}"),
        end_time=now, created_at=now, plan_run_id=op.get("plan_run_id"), wave_id=op.get("wave_id")))
    if key:
        al_done.append(key)

if al_audit_rows:
    _al_targets = {r["full_name"] for r in al_audit_rows}
    optimize_claim.consume_effect(_al_targets, ("auto_results",))
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, al_audit_rows)
if al_done:
    optimize_claim.verify_targets(_al_targets)
    status, resolution, _ = vf.resolve_action(ax.KIND_ENABLE_AUTO_LIQUID, True)
    ax.set_action_progress(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, al_done,
                           status=status, resolution=resolution, completed_by=OPERATOR,
                           completed_at=now, updated_at=now)
if al_inprogress:
    optimize_claim.verify_targets(_al_targets)
    status, resolution, _ = vf.resolve_action(ax.KIND_ENABLE_AUTO_LIQUID, False)
    ax.set_action_progress(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, al_inprogress,
                           status=status, resolution=resolution, updated_at=now)
# Already on AUTO (live): close any OPEN / IN_PROGRESS ENABLE_AUTO_LIQUID action for a table whose
# live clusterByAuto is true (e.g. enabled by an earlier run whose re-read could not confirm it).
# Audit first (SKIPPED: this run changed nothing, so rollback never treats it as 08c's change).
try:
    _al_open = ax.read_actions_of_kind(
        spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, ax.KIND_ENABLE_AUTO_LIQUID,
        statuses=(ax.STATUS_OPEN, ax.STATUS_IN_PROGRESS),
        where_predicate=sc.full_name_in_predicate([r["full_name"] for r in al_scope_rows]))
except Exception as _e:  # noqa: BLE001
    _al_open = []
    print(f"auto-liquid: could not read open actions ({type(_e).__name__}); none closed")
_al_close = opt.already_auto_close_keys(al_scope_rows, open_keys={a["action_key"] for a in _al_open})
if _al_close:
    _fn_by_key = {r["action_key"]: r for r in al_scope_rows}
    _close_targets = {_fn_by_key[k]["full_name"] for k in _al_close}
    optimize_claim.consume_effect(_close_targets, ("already_auto",))
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [
        audit.build_audit_row(
            operation_id=operation_id,
            full_name=_fn_by_key[k]["full_name"], action=audit.ACTION_ENABLE_AUTO_LIQUID,
            **opt.cycle_identity(_opt_proofs[_fn_by_key[k]["full_name"]]),
            phase=audit.PHASE_SKIPPED, operator=OPERATOR, from_state=_fn_by_key[k]["pre_layout"],
            detail="automatic liquid clustering already on (live clusterByAuto=true) — action closed",
            created_at=now, plan_run_id=_fn_by_key[k].get("plan_run_id"),
            wave_id=_fn_by_key[k].get("wave_id"))
        for k in _al_close])
    optimize_claim.verify_targets(_close_targets)
    status, resolution, _ = vf.resolve_action(ax.KIND_ENABLE_AUTO_LIQUID, True)
    ax.set_action_progress(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _al_close,
                           status=status, resolution=resolution, completed_by=OPERATOR,
                           completed_at=now, updated_at=now)
    print(f"auto-liquid: closed {len(_al_close)} action(s) already on AUTO")

print(f"auto-liquid: CLUSTERED={len([r for r in al_results if r['status'] == 'CLUSTERED'])} "
      f"(closed {len(al_done)}, pending-verify {len(al_inprogress)}) "
      f"FAILED={len([r for r in al_results if r['status'] == 'FAILED'])} manual={len(al_manual)}")

failed = [r for r in results if r["status"] == "FAILED"]
print(f"enable-PO: ENABLED={len([r for r in results if r['status'] == 'ENABLED'])} "
      f"(actions closed {len(done_keys)}, pending-verify {len(inprogress_keys)}) "
      f"FAILED={len(failed)} manual={len(manual)}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Prepare `table_manifest.optimize_run_at` stamps (executed run only)
# MAGIC
# MAGIC The per-table signal `wave_status.optimize_pending` reads. A PO pass
# MAGIC (`enable_po_on_convert=true`) stamps every in-scope converted table with no FAILED op —
# MAGIC including PO-unreadable and manual auto-liquid tables, whose ENABLE_* actions stay OPEN as
# MAGIC runbook work. A declined run (`enable_po_on_convert=false`) stamps the not-yet-stamped tables
# MAGIC and records `optimize_po_declined` ("operator declined PO"; audit row first). A dry-run exited
# MAGIC above and stamps nothing; a FAILED table stays unstamped pending inspection.

# COMMAND ----------

_failed_fns = [r["op"]["full_name"] for r in [*results, *al_results] if r["status"] == "FAILED"]
_po_known_on = [s["full_name"] for s in scope_rows if s.get("po_enabled") is True]
stamp_rows = opt.optimize_stamp_rows([r.asDict() for r in converted], enable_po=ENABLE_PO,
                                     failed_full_names=_failed_fns,
                                     po_on_full_names=_po_known_on)
_declined = [r for r in stamp_rows if r["optimize_po_declined"]]
if _declined:
    optimize_claim.consume_effect({r["full_name"] for r in _declined}, ("decline",))
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [
        audit.build_audit_row(
            operation_id=operation_id,
            full_name=r["full_name"], action=audit.ACTION_ENABLE_PREDICTIVE_OPTIMIZATION,
            **opt.cycle_identity(_opt_proofs[r["full_name"]]),
            phase=audit.PHASE_SKIPPED, operator=OPERATOR,
            detail=opt.PO_DECLINED_DETAIL,
            created_at=now, plan_run_id=(PLAN_RUN_ID or None), wave_id=_wave_of(r["full_name"]))
        for r in _declined])

# COMMAND ----------

# MAGIC %md
# MAGIC ## Raise RETIRE_MAINTENANCE_JOB for maintenance (OPTIMIZE/VACUUM) jobs made redundant by PO (executed run only)
# MAGIC
# MAGIC 05b resumed any maintenance (OPTIMIZE/VACUUM) job whose table was not PO-managed at unfreeze. Where this run
# MAGIC verified PO on (or PO was already on), that job is now redundant: raise the same advisory
# MAGIC recommendation 05b raises. Idempotent MERGE on action_key; the job is never paused or deleted.

# COMMAND ----------

_po_on = ([r["op"]["full_name"] for r in results if r["status"] == "ENABLED" and r["verified"]]
          + [s["full_name"] for s in skip if s.get("po_enabled") is True])
retire_rows = []
_local_retire = {}
if converted:
    optimize_claim.verify_targets({r["full_name"] for r in converted})
    try:
        _workspace_id = W.get_workspace_id()
        _ledger = ex.read_restorable_ledger_rows(
            spark, MANIFEST_CATALOG, MANIFEST_SCHEMA,
            where_predicate=sc.full_name_in_predicate([r["full_name"] for r in converted]))
        # A job can maintain several tables or still be a writer in another
        # wave. PO on a single table is not permission to retire that job.
        _local = ax.local_retirement_ledger(_ledger, _workspace_id)
        _groups = {}
        for _lr in _local.values():
            _groups.setdefault(_lr["resource_key"], []).append(_lr)
        _isolated = {key for key, group in _groups.items()
                     if all(row["full_name"] in _po_on for row in group)
                     and rs.retirement_isolated(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, group, _workspace_id)}
        _local_retire = {key: row for key, row in _local.items() if row["resource_key"] in _isolated}
    except Exception as e:  # noqa: BLE001
        print(f"Retirement evidence unavailable ({type(e).__name__}: {str(e)[:160]}); "
              "no recommendation will be raised or closed.")
    _retire_lrs = ex.retire_candidates_after_po(_local_retire.values(), _po_on)
    _classes = ax.maintenance_classes_by_job(sc.read_detail_by_full_name(
        spark, cp.compaction_sources_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA),
        ["actor_kind", "actor_id", "operation_class"],
        [lr.get("full_name") for lr in _retire_lrs])) if _retire_lrs else {}
    for lr in _retire_lrs:
        retire_rows.append(ax.build_retire_maintenance_job_action(
            full_name=lr.get("full_name"), catalog=lr.get("catalog"), schema=lr.get("schema"),
            table_name=lr.get("table_name"), job_id=lr.get("target_id"),
            plan_run_id=lr.get("plan_run_id"), wave_id=lr.get("wave_id"),
            source="08c_enable_optimization", detected_at=now, updated_at=now,
            operation_classes=_classes.get((lr.get("full_name"), str(lr.get("target_id"))))))
if retire_rows:
    optimize_claim.consume_effect({r["full_name"] for r in retire_rows}, ("retire",))
    ax.merge_action_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, ax.dedupe_by_key(retire_rows))
print(f"raised {len(retire_rows)} RETIRE_MAINTENANCE_JOB recommendation(s)")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Verify RETIRE_MAINTENANCE_JOB recommendations (executed run only)
# MAGIC
# MAGIC Only probe jobs with a verified restore in this workspace for this exact table. DONE when
# MAGIC the job is deleted or has no active runs and every launch trigger is paused or absent.
# MAGIC Unknown evidence stays OPEN. The job is never paused or deleted.

# COMMAND ----------

_open_retire = ax.read_open_actions_of_kind(
    spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, ax.KIND_RETIRE_MAINTENANCE_JOB,
    where_predicate=sc.full_name_in_predicate([r["full_name"] for r in converted]))
if _open_retire:
    optimize_claim.verify_targets({a["full_name"] for a in _open_retire})
if W is None:
    print(f"retire verification skipped — WorkspaceClient unavailable; {len(_open_retire)} "
          "RETIRE_MAINTENANCE_JOB row(s) stay OPEN.")
elif _open_retire and _local_retire:
    # This cell can be re-run independently with a different client. A local
    # not-found is meaningful only in the workspace that owns the restore.
    try:
        if W.get_workspace_id() != _workspace_id:
            _local_retire = {}
    except Exception as err:  # noqa: BLE001
        _local_retire = {}
        print(f"Cannot verify retirement workspace ({type(err).__name__}); keeping recommendations OPEN.")
_retired, _still_open = [], []
for _a in _open_retire:
    _proof = _local_retire.get(_a["action_key"])
    _state = ex.RETIRE_JOB_UNKNOWN
    if (W is not None and _proof and _a.get("scope") == ax.SCOPE_TABLE and _a.get("target_kind") == ax.TARGET_JOB
            and _proof["target_id"] == _a.get("target_id") and _proof["full_name"] == _a["full_name"]):
        _state = ex.read_job_retire_state(W, _a["target_id"])
        # The generated Jobs model may silently omit unsupported launch blocks.
        if _state in (ex.RETIRE_JOB_ACTIVE, ex.RETIRE_JOB_PAUSED, ex.RETIRE_JOB_UNSCHEDULED):
            _observed = maintenance.observe_job(W, _a["target_id"])
            if _observed.active_run_ids or any(
                    status == ex.PAUSE_UNPAUSED for _, status in _observed.pause_statuses or ()):
                _state = ex.RETIRE_JOB_ACTIVE
            elif not _observed.suspended:
                _state = ex.RETIRE_JOB_UNKNOWN
    (_retired if ex.retire_verified(_state) else _still_open).append((_a, _state))
if _retired:
    _retired_targets = {a["full_name"] for a, _ in _retired}
    optimize_claim.consume_effect(_retired_targets, ("retire_verified",))
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [
        audit.build_audit_row(
            operation_id=operation_id,
            full_name=_a.get("full_name"), action=audit.ACTION_RETIRE_MAINTENANCE_JOB,
            phase=audit.PHASE_SUCCESS, operator=OPERATOR,
            detail=f"{_a['action_key']}: job {_a.get('target_id')} is {_s} — retire verified",
            end_time=now, created_at=now, plan_run_id=_a.get("plan_run_id"), wave_id=_a.get("wave_id"))
        for _a, _s in _retired])
    _keys_by_state = {}
    for _a, _s in _retired:
        _keys_by_state.setdefault(_s, []).append(_a["action_key"])
    status, resolution, _ = vf.resolve_action(ax.KIND_RETIRE_MAINTENANCE_JOB, True)
    for _s, _keys in _keys_by_state.items():
        optimize_claim.verify_targets(_retired_targets)
        ax.set_action_progress(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _keys,
                               status=status, resolution=resolution, evidence=f"job_state={_s}",
                               completed_by=OPERATOR, completed_at=now, updated_at=now)
for _a, _s in _still_open:
    print(f"[RETIRE OPEN] {_a['action_key']}: job {_a.get('target_id')} is {_s} — verify the "
          "origin workspace, restore and current schedule before acting.")
print(f"retire verification: {len(_retired)} closed DONE, {len(_still_open)} still open")

# Keep ownership through the last queue write. A failed call might have
# reached the platform: never release those rows merely because it raised.
if optimize_claim:
    optimize_claim.verify_targets(set(_by_fn))
    optimize_claim.finish([{**r, "optimize_run_at": now} for r in stamp_rows],
                          ["optimize_run_at", "optimize_po_declined"])
    if _failed_fns:
        unused = set(_by_fn) - set(_failed_fns) - {r["full_name"] for r in stamp_rows}
        optimize_claim.finish([{"full_name": fn} for fn in unused], [])
    else:
        optimize_claim.release()  # e.g. a declined run preserving a prior stamp
print(f"optimize_run_at stamped on {len(stamp_rows)} table(s)"
      + ("" if ENABLE_PO else f" — enable_po_on_convert=false: PO declined on {len(_declined)}"))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Fail loud on errors (inspect uncertain changes before recovering)

# COMMAND ----------

failed = [r for r in results if r["status"] == "FAILED"]
al_failed = [r for r in al_results if r["status"] == "FAILED"]
_al_counts = opt.auto_liquid_counts(al_results)  # counted here: never inside TM.finish(...) args
TM.finish(  # usage telemetry (opt-out: telemetry_enabled=false) — before the fail-loud raise
    tm.OUTCOME_FAILED if (failed or al_failed) else (
        tm.OUTCOME_OK if (results or al_results) else tm.OUTCOME_NOOP),
    mode=tm.MODE_EXECUTE,
    selector=("batch" if BATCH_ID else "wave" if WAVE_ID else "schema" if TARGET_SCHEMA else "none"),
    counts={"ops": tm.size(results), "planned": tm.size(al_results),
            "failed": (tm.size(failed) or 0) + (tm.size(al_failed) or 0),
            "manual": (tm.size(manual) or 0) + (tm.size(al_manual) or 0),
            "skipped": tm.size(skip), "verified": tm.size(_retired), "pending": tm.size(_still_open),
            **_al_counts},
    extra={"enable_po": bool(ENABLE_PO)},
)
if failed or al_failed:
    raise RuntimeError(
        f"{len(failed)} enable-PO + {len(al_failed)} auto-liquid op(s) FAILED (see audit_log). "
        f"Failed tables remain claimed by {operation_id}. Inspect the audit and live table "
        "state before deliberately recovering the operation.")
