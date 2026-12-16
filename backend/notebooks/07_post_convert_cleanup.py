# Databricks notebook source
# MAGIC %md
# MAGIC # 07 — Post-conversion cleanup (VACUUM after day 14)
# MAGIC
# MAGIC Run-now requires one exact `full_name`. Estate cleanup requires an actual scheduled
# MAGIC run and `allow_estate_cleanup=true`; the daily schedule is paused by default.
# MAGIC `confirm_vacuum=true` authorizes only VACUUM. `confirm_execute=true` authorizes only
# MAGIC permission revoke. Legacy ownership leases require manual review. Both flags default to false.
# MAGIC
# MAGIC Only a proven current MANAGED conversion strictly past 336 hours, still `VALIDATED`,
# MAGIC with effective Predictive Optimization disabled outside a freeze can be cleaned.
# MAGIC Requires DBR 17.3 LTS+ / Serverless. Inspect uncertain outcomes manually; do not retry.

# COMMAND ----------

# MAGIC %md
# MAGIC ## Widgets

# COMMAND ----------

dbutils.widgets.text("manifest_catalog", "main", "Manifest catalog")
dbutils.widgets.text("job_id", "", "Databricks job id (provenance; set by the job)")
dbutils.widgets.text("job_run_id", "", "Databricks job run id (provenance; set by the job)")
dbutils.widgets.text("manifest_schema", "migration", "Manifest schema")
dbutils.widgets.text("operator", "", "Operator (server-injected attribution; blank = current_user)")
dbutils.widgets.dropdown("confirm_vacuum", "false", ["false", "true"],
                         "Execute irreversible post-window VACUUM (false = preview)")
dbutils.widgets.dropdown("allow_estate_cleanup", "false", ["false", "true"],
                         "Permit estate scope only for a verified scheduled run")
dbutils.widgets.dropdown("confirm_execute", "false", ["true", "false"],
                         "Revoke added convert privileges (false = dry-run; legacy leases are manual)")
dbutils.widgets.text("table_owner_group", "", "Deprecated (ignored): legacy lease provenance only")
dbutils.widgets.text("full_name", "", "Exact catalog.schema.table (required for run-now)")
dbutils.widgets.text("max_tables", "50", "Shared cap on tables for all cleanup work")
dbutils.widgets.text("parallelism", "4", "Parallel VACUUMs (different tables only)")

MANIFEST_CATALOG = dbutils.widgets.get("manifest_catalog").strip()
MANIFEST_SCHEMA = dbutils.widgets.get("manifest_schema").strip()
CONFIRM_VACUUM = dbutils.widgets.get("confirm_vacuum") == "true"
CONFIRM_EXECUTE = dbutils.widgets.get("confirm_execute") == "true"
ALLOW_ESTATE_CLEANUP = dbutils.widgets.get("allow_estate_cleanup") == "true"
RAW_FULL_NAME = dbutils.widgets.get("full_name")
MAX_TABLES = int(dbutils.widgets.get("max_tables"))
if MAX_TABLES < 1:
    raise ValueError("max_tables must be a positive integer")
PARALLELISM = max(1, int(dbutils.widgets.get("parallelism")))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Bootstrap + runtime gate (DBR 17.3 LTS+ / Serverless for VACUUM)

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
from migration import cleanup as cl
from migration import cleanup_guard as cg
from migration import cycles
from migration import eligibility as elig
from migration import executor as ex
from migration import lifecycle as lc
from migration import manifest as mf
from migration import ownership as own
from migration import provision as pv
from migration import recovery
from migration import resource_claims as rc
import uc_ext2managed  # noqa: F401,E402  product marker (opt-out: telemetry_enabled=false)
from migration import telemetry as tm  # noqa: E402
TM = tm.start("07_post_convert_cleanup", dbutils)  # usage telemetry: closed vocabulary only, never raises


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
    # Databricks sets IS_SERVERLESS=TRUE on serverless compute (cluster-usage tags are absent there).
    is_serverless = os.environ.get("IS_SERVERLESS", "").strip().lower() == "true"
    try:
        compute_type = spark.conf.get("spark.databricks.clusterUsageTags.computeType")
        is_serverless = is_serverless or (compute_type or "").lower() == "serverless"
    except Exception:
        pass  # A user-chosen cluster name is not evidence of serverless compute.
    return elig.parse_dbr_version(raw), is_serverless, raw


RUNTIME_VERSION, IS_SERVERLESS, RAW_VERSION = _detect_runtime()
_op = (dbutils.widgets.get("operator") or "").strip()
OPERATOR = _op or spark.sql("SELECT current_user() AS u").collect()[0]["u"]
# Record this run's Jobs provenance once so every audit row carries a verifiable run link.
JOB_ID = dbutils.widgets.get("job_id").strip()
JOB_RUN_ID = dbutils.widgets.get("job_run_id").strip()
audit.set_run_context(job_id=JOB_ID, job_run_id=JOB_RUN_ID)
print(f"runtime raw={RAW_VERSION} parsed={RUNTIME_VERSION} serverless={IS_SERVERLESS} "
      f"operator={OPERATOR} confirm_vacuum={CONFIRM_VACUUM} confirm_execute={CONFIRM_EXECUTE}")

if not elig.runtime_supports_set_managed(RUNTIME_VERSION, IS_SERVERLESS):
    raise RuntimeError(
        f"Runtime gate FAILED: VACUUM requires DBR 17.3 LTS+ or Serverless. Detected {RAW_VERSION}."
    )

_workspace = ex.workspace_client()
FULL_NAME = cg.selector(
    RAW_FULL_NAME, allow_estate=ALLOW_ESTATE_CLEANUP,
    scheduled=(RAW_FULL_NAME == "" and ALLOW_ESTATE_CLEANUP
               and cg.is_scheduled(dbutils, _workspace, JOB_ID, JOB_RUN_ID)),
)
manifest_fqn = mf.manifest_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
mf.reconcile_manifest_columns(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
audit_fqn = audit.ensure_audit_table(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)

# COMMAND ----------

# MAGIC %md
# MAGIC ## Select VALIDATED tables using current conversion proof, effective PO and prior intent

# COMMAND ----------

def _complete(frame):
    rows = [r.asDict() for r in frame.collect()]
    if not pv.complete_rows(rows):
        raise ValueError("incomplete cleanup dependency read")
    for row in rows:
        del row["scope_rows"]
    return rows


def _handback():
    # Never create a missing dependency table and then interpret it as proof of no siblings.
    fqn = own.ownership_ledger_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
    ledger = _complete(spark.sql(f"SELECT *, count(*) OVER () AS scope_rows FROM {fqn}"))
    stored = _complete(spark.sql(pv.stored_scopes_sql(MANIFEST_CATALOG, MANIFEST_SCHEMA)))
    manifest = own.read_handback_manifest(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
    if not pv.complete_rows(manifest) or (manifest and not pv.handback_members(manifest)):
        raise ValueError("incomplete cleanup dependency read")
    return cg.Handback(manifest, ledger, [r["scope"] for r in stored])


_po_store = rc.ResourceStore(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
ledger_fqn = ex.freeze_ledger_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)


def _vacuum_check(row, proof, operation_id=None):
    name, cat, sch = row["full_name"], row["catalog"], row["schema"]
    history = spark.sql(
        "SELECT full_name, action, operation_id, phase, conversion_cycle_id, uc_table_id, "
        f"from_state, to_state, sql_command, count(*) OVER () AS scope_rows FROM {audit_fqn} "
        "WHERE lower(full_name) = lower(:name) AND (upper(trim(action)) IN ('CLEANUP', 'ROLLBACK') "
        "OR (upper(trim(action)) = 'RECONCILE' AND (conversion_cycle_id IS NOT NULL "
        "OR from_state = 'ROLLING_BACK' OR to_state = 'ROLLED_BACK')))", args={"name": name})
    cg.require_history_clear(_complete(history), proof, operation_id)
    po_key = ex.ledger_key(ex.OP_DISABLE_PO, f"{cat}.{sch}", None)
    freezes = spark.sql(
        f"SELECT *, count(*) OVER () AS scope_rows FROM {ledger_fqn} WHERE lower(ledger_key) = lower(:key) OR "
        "((upper(op_kind) = 'DISABLE_PO' OR scope = 'SCHEMA') AND "
        "(catalog IS NULL OR lower(catalog) = lower(:cat)) AND (schema IS NULL OR lower(schema) = lower(:sch)))",
        args={"key": po_key, "cat": cat, "sch": sch})
    ledger = _complete(freezes)
    if operation_id is not None:
        current = cycles.read_cycles(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [name]).get(name)
        if current != proof:
            raise ValueError("conversion proof changed or is no longer current")
    resource = _po_store.read(rc.resource_key(dict(op_kind=ex.OP_DISABLE_PO, catalog=cat, schema=sch,
                                                   scope="SCHEMA", target_kind="NONE"), None))
    effective = cg.managed_effective_po(_workspace.tables.get(full_name=name), name, proof)
    cg.require_po_off(effective, ledger, resource)
    return cl.vacuum_decision(effective)


_initial = _handback()
_targets = {}
# An explicit handback-only run does not need conversion proofs or UC PO visibility.
if CONFIRM_VACUUM or not CONFIRM_EXECUTE:
    _snapshots = spark.table(manifest_fqn).select(
        "full_name", "catalog", "schema", "table_name", "state", "state_revision", "operation_id",
        "conversion_cycle_id", "table_size_bytes")
    for _row in _snapshots.collect():
        d = _row.asDict()
        name = d["full_name"]
        if d["state"] == audit.STATE_VALIDATED and (not FULL_NAME or name == FULL_NAME):
            if name in _targets or name not in _initial.tables:
                raise ValueError("Ambiguous or changed manifest membership")
            _targets[name] = d
candidates = sorted(_targets)
_cleanup_proofs = cycles.read_cycles(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, candidates) if candidates else {}
_eligible, skipped = [], []
for name in candidates:
    d = _targets[name]
    proof = _cleanup_proofs.get(name)
    try:
        if (d["operation_id"] is not None or not proof
                or d["conversion_cycle_id"] != proof["conversion_cycle_id"]):
            raise ValueError("outstanding owner or no proven current conversion")
        now = _now()
        if recovery.age_permissions(proof["start_time"], proof["end_time"], now)["cleanup"] is not True:
            raise ValueError("not provably past the rollback window")
        decision = _vacuum_check(d, proof)
    except Exception as err:  # Unavailable evidence never falls back to the manifest PO flag.
        skipped.append(name)
        print(f"[SKIP] {name}: {err}")
        continue
    age = cl.cleanup_age_status(proof["end_time"], now=now)
    _eligible.append((d, age, decision))
    if len(_eligible) == MAX_TABLES:
        break

to_vacuum = _eligible if CONFIRM_VACUUM else []
if not CONFIRM_VACUUM:
    for d, _, _ in _eligible:
        print(f"[DRY-RUN] {cl.build_vacuum_command(mf.make_full_name(d['catalog'], d['schema'], d['table_name']))}")
# Only outstanding installer actions may reserve slots; completed grants otherwise
# keep consuming the scheduled budget forever. The update rechecks both records.
_pending_actions = []
if pv.revoked_handbacks(_initial.ledger.values()):
    _pending_actions = [r["action_key"] for r in _complete(spark.sql(
        f"SELECT action_key, count(*) OVER () AS scope_rows FROM {ax.actions_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)} "
        "WHERE source = '07_post_convert_cleanup' AND action_kind = 'RESTORE_OWNERSHIP' "
        "AND scope = 'SCHEMA' AND full_name IS NULL AND status IN ('OPEN', 'IN_PROGRESS')"))]
_cleanup_scope = _initial.capped_scope(FULL_NAME, MAX_TABLES, [d["full_name"] for d, _, _ in to_vacuum],
                                      pending_action_keys=_pending_actions)
_scoped_handbacks = {k: members for k, members in _initial.reconciliation_candidates(_pending_actions).items()
                     if members <= _cleanup_scope}
print(f"Scoped tables: {len(_cleanup_scope)} (cap={MAX_TABLES}); VACUUM attempts: {len(to_vacuum)}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## VACUUM (parallel) — with a re-asserted age guard per table

# COMMAND ----------

# Claim only the capped, eligible set, using the rows that informed the age
# and PO decisions. VALIDATED stays unchanged while cleanup holds the owner.
def _vacuum_target(d):
    parts = d["catalog"], d["schema"], d["table_name"]
    if (CONFIRM_VACUUM is not True or d["full_name"] not in _cleanup_scope
            or d.get("conversion_cycle_id") != _cleanup_proofs.get(d["full_name"], {}).get("conversion_cycle_id")
            or d["full_name"] != mf.plain_full_name(*parts)):
        raise lc.ClaimConflict(f"Cleanup target does not match manifest key: {d['full_name']}")
    return mf.make_full_name(*parts)


def _cycle_fields(name):
    proof = _cleanup_proofs[name]
    return {key: proof[key] for key in ("conversion_cycle_id", "uc_table_id", "plan_run_id", "wave_id")}


_vacuum_targets = {d["full_name"]: _vacuum_target(d) for d, _, _ in to_vacuum}
if to_vacuum:
    claim = lc.claim(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [d for d, _, _ in to_vacuum],
                     stage="cleanup", operator=OPERATOR)
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [
        audit.build_audit_row(
            full_name=d["full_name"], action=audit.ACTION_CLEANUP, phase=audit.PHASE_STARTED,
            from_state=audit.STATE_VALIDATED, to_state=audit.STATE_VALIDATED, operator=OPERATOR,
            runtime_version=RAW_VERSION, operation_id=claim.operation_id,
            sql_command=cl.build_vacuum_command(_vacuum_targets[d["full_name"]]),
            detail=f"{decision['code']}: {decision['reason']} | days_elapsed={age['days_elapsed']}",
            start_time=_now(), created_at=_now(), **_cycle_fields(d["full_name"]),
        ) for d, age, decision in to_vacuum
    ])


def _vacuum_one(item):
    d, _age, decision = item
    bt = _vacuum_target(d)
    if bt != _vacuum_targets.get(d["full_name"]):
        raise lc.ClaimConflict("Cleanup target differs from intent")
    start = _now()
    claim.consume_dispatch(d["full_name"])  # a lost claim is not a VACUUM error
    proof = _cleanup_proofs[d["full_name"]]
    try:
        _vacuum_check(d, proof, claim.operation_id)
        if recovery.age_permissions(proof["start_time"], proof["end_time"], _now())["cleanup"] is not True:
            raise ValueError("not provably past the rollback window")
    except Exception as err:  # No SQL dispatched: audit SKIPPED before releasing the unused owner.
        return {"row": d, "ok": False, "unused": True, "decision": decision, "message": str(err),
                "start": start, "end": _now()}
    claim.verify_targets([d["full_name"]])
    try:
        cl.execute_vacuum(spark, bt)
        freed = cl.freed_space_estimate(proof.get("pre_convert_size_bytes"), d.get("table_size_bytes"))
        return {"row": d, "ok": True, "decision": decision, "freed": freed,
                "start": start, "end": _now()}
    except Exception as err:  # noqa: BLE001
        return {"row": d, "ok": False, "decision": decision, "message": str(err),
                "start": start, "end": _now()}


results = []
dispatch_error = None
if to_vacuum:
    with ThreadPoolExecutor(max_workers=PARALLELISM) as pool:
        futures = [pool.submit(_vacuum_one, it) for it in to_vacuum]
        for f in as_completed(futures):
            try:
                results.append(f.result())
            except Exception as err:  # persist any completed workers' evidence before refusing
                dispatch_error = err

final_audit = []
total_freed = 0

for res in results:
    d = res["row"]
    full_name = d["full_name"]
    bt = _vacuum_targets[full_name]
    if res["ok"]:
        freed = res["freed"] or 0
        total_freed += freed
        final_audit.append(audit.build_audit_row(
            full_name=full_name, action=audit.ACTION_CLEANUP, phase=audit.PHASE_SUCCESS,
            from_state=audit.STATE_VALIDATED, to_state=audit.STATE_CLEANED, operator=OPERATOR,
            operation_id=claim.operation_id,
            runtime_version=RAW_VERSION, sql_command=cl.build_vacuum_command(bt),
            pre_convert_size_bytes=_cleanup_proofs[full_name].get("pre_convert_size_bytes"),
            **_cycle_fields(full_name),
            detail=f"{res['decision']['code']} | vacuum_at={res['end'].isoformat()} | "
                   f"freed_estimate={cl.humanize_bytes(res['freed'])}",
            start_time=res["start"], end_time=res["end"], created_at=_now(),
        ))
    else:
        final_audit.append(audit.build_audit_row(
            full_name=full_name, action=audit.ACTION_CLEANUP, operation_id=claim.operation_id,
            phase=audit.PHASE_SKIPPED if res.get("unused") else audit.PHASE_FAILED,
            **_cycle_fields(full_name),
            from_state=audit.STATE_VALIDATED, to_state=audit.STATE_VALIDATED, operator=OPERATOR,
            runtime_version=RAW_VERSION, sql_command=cl.build_vacuum_command(bt),
            error_class=None if res.get("unused") else "VACUUM_FAILED", error_message=res["message"],
            detail=res["decision"]["code"], start_time=res["start"], end_time=res["end"], created_at=_now(),
        ))

# Report any workers that acted before a sibling was refused exactly here,
# never on a replay of the outcome cell.
if dispatch_error:
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, final_audit)
    raise dispatch_error

# COMMAND ----------

# MAGIC %md
# MAGIC ## Record outcomes — set state=CLEANED + audit vacuum_at + freed-space estimate

# COMMAND ----------

if dispatch_error:
    raise dispatch_error
if final_audit:
    if any(row["operation_id"] != claim.operation_id for row in final_audit):
        raise lc.ClaimConflict("Cleanup outcomes belong to a different operation")
    claim.consume_effect([row["full_name"] for row in final_audit], ("outcomes",))
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, final_audit)

# Only a pre-dispatch refusal proves there was no effect. A lost VACUUM
# acknowledgement must keep its owner even though state remains VALIDATED.
unused = [{"full_name": row["full_name"]} for row in final_audit if row["phase"] == audit.PHASE_SKIPPED]
cleaned_states = [{"full_name": row["full_name"], "state": audit.STATE_CLEANED, "updated_at": _now()}
                  for row in final_audit if row["phase"] == audit.PHASE_SUCCESS]
if unused:
    claim.finish(unused, [])
if cleaned_states:
    claim.finish(cleaned_states, ["state", "updated_at"])

cleaned = len(cleaned_states)
vacuum_failed = len(results) - cleaned - len(unused)
skipped_count = len(skipped) + len(unused)
print(f"CLEANED: {cleaned}   FAILED (inspection required): {vacuum_failed}   "
      f"Skipped: {skipped_count}")
print(f"Estimated space reclaimed this run: {cl.humanize_bytes(total_freed)}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Audit tail for this cleanup run

# COMMAND ----------

display(
    spark.table(audit_fqn)
    .where(F.col("action") == audit.ACTION_CLEANUP)
    .orderBy(F.desc("created_at"))
    .limit(200)
)

# COMMAND ----------

# MAGIC %md
# MAGIC ## Convert permission revoke — undo only the grants Authorize (03d) added
# MAGIC
# MAGIC The convert identity keeps its privileges through convert -> validate -> the 14-day rollback
# MAGIC window (`UNSET MANAGED` needs the same ones). Once a table is `CLEANED` or `ROLLED_BACK`
# MAGIC (`cleanup.revoke_eligible`), each real `GRANTED` ledger row with `added=true` is revoked —
# MAGIC a privilege the identity held before Authorize ran (`prior_held`), or whose prior state could
# MAGIC not be read, is never revoked. A schema/catalog grant shared with a table that still needs it
# MAGIC is held back until that table is done too (`ownership.revoke_plan`). Undo order: table data
# MAGIC privileges, table MANAGE, schema, catalog. Audit first; the ledger flips to `REVOKED` only
# MAGIC after `SHOW GRANTS` confirms the privilege is gone. `confirm_execute=false` prints the exact
# MAGIC statements and changes nothing.

# COMMAND ----------

# Keep the full ledger for grouping and action closure. A table-scoped call or
# budget boundary must not make a shared privilege look like a single-table one.
def _revoke_plan():
    rights = _handback()
    _terminal = rights.tables.values()  # complete evidence, including nonterminal and unknown members
    _granted = [r for r in rights.ledger.values() if r.get("status") == own.LEDGER_GRANTED
                and not pv.is_installer_ledger_row(r)]
    plan = own.revoke_plan(_granted, _terminal)
    plan["revokes"] = [g for g in plan["revokes"] if rights.allows_revoke(g, _cleanup_scope)]
    return rights, _granted, plan


_rights, _granted, _rplan = _revoke_plan()
for g in _rplan["held_back"]:
    if any(fn in _cleanup_scope and cl.revoke_eligible(_rights.tables[fn]["state"]) for fn in g["full_names"]):
        print(f"[HELD] {g['statement']} — insufficient grant or dependency evidence")

revoke_audit, revoked_keys, unverified = [], [], []
if _rplan["revokes"] and not CONFIRM_EXECUTE:
    for g in _rplan["revokes"]:
        print(f"[DRY-RUN] REVOKE for {len(g['full_names'])} table(s)  ->  {g['statement']};")
elif _rplan["revokes"]:
    _start = _now()
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, [audit.build_audit_row(
        full_name=fn, action=audit.ACTION_REVOKE_PRIVILEGE, phase=audit.PHASE_STARTED, operator=OPERATOR,
        runtime_version=RAW_VERSION, sql_command=g["statement"],
        detail=f"revoke {g['privilege']} on {g['securable_type'].lower()} {g['securable_name']} added by Authorize",
        start_time=_start, created_at=_start,
    ) for g in _rplan["revokes"] for fn in g["full_names"]])
    for g in _rplan["revokes"]:
        err, gone = None, False
        try:
            _, _, current_plan = _revoke_plan()
            if g not in current_plan["revokes"]:
                raise ValueError("Grant dependencies changed; inspect before revoking")
            spark.sql(g["statement"])
            gone = not own.held_directly(
                own.read_direct_grants(spark, g["securable_type"], g["securable_name"], g["grantee"]),
                g["securable_type"], g["privilege"], g["grantee"])
        except Exception as e:  # noqa: BLE001 — persist, keep GRANTED, fail loud below
            err = str(e)[:800]
        for fn in g["full_names"]:
            revoke_audit.append(audit.build_audit_row(
                full_name=fn, action=audit.ACTION_REVOKE_PRIVILEGE,
                phase=(audit.PHASE_SUCCESS if gone else audit.PHASE_FAILED), operator=OPERATOR,
                runtime_version=RAW_VERSION, sql_command=g["statement"],
                detail=f"revoke verified={gone}", error_message=err,
                error_class=(None if gone else ("REVOKE_FAILED" if err else "REVOKE_UNVERIFIED")),
                start_time=_start, end_time=_now(), created_at=_now(),
            ))
        (revoked_keys.extend(g["ledger_keys"]) if gone else unverified.append(g["statement"]))
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, revoke_audit)
    if revoked_keys:
        own.mark_revoked(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, revoked_keys, revoked_by=OPERATOR)
    _close = own.restore_actions_to_close(_granted, revoked_keys)
    if _close:
        pending = _handback().pending_lease_actions()
        _close = [key for key in _close if key not in pending]
    if _close:
        ax.set_action_progress(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _close,
                               status=ax.STATUS_DONE, resolution="added convert privileges revoked (verified)",
                               completed_by=OPERATOR, completed_at=_now(), updated_at=_now())

print(f"REVOKE: eligible grants={len(_rplan['revokes'])}  held back={len(_rplan['held_back'])}  "
      f"revoked={len(revoked_keys)} ledger row(s)  unverified={len(unverified)}  confirm_execute={CONFIRM_EXECUTE}")


# COMMAND ----------

# MAGIC %md
# MAGIC ## Installer convert rights — ready to hand back
# MAGIC
# MAGIC The installer's schema / catalog `MANAGE` (`INSTALL|…` ledger rows) is not revoked here: the
# MAGIC jobs' identity cannot give up its own `MANAGE`. Once every table in a granted schema is
# MAGIC `CLEANED` or `ROLLED_BACK`, the row is marked `HANDBACK_READY` and a schema-scoped
# MAGIC `RESTORE_OWNERSHIP` action opens with the exact `REVOKE` (reopened when an earlier grant
# MAGIC cycle on the same schema closed it). A person runs it: the installer's
# MAGIC `action=revoke_convert`, or Hand back in the app. After the installer records the revoke,
# MAGIC the next in-scope cleanup closes the action. This bookkeeping changes no grant, so it also
# MAGIC runs when `confirm_execute=false`.

# COMMAND ----------

def _installer_scope():
    rights = _handback()
    # Never hide a conflicting grant or a missing schema by prefiltering the ledger.
    rows = [r for r in rights.ledger.values() if pv.is_installer_ledger_row(r)]
    allowed = {r["ledger_key"] for r in rows if rights.allowed(r, _cleanup_scope)}
    return rows, pv.schema_states(rights.tables.values(), rights.stored_scopes), allowed


_installer_rows, _schema_states, _allowed = _installer_scope()
_ready = [k for k in pv.handback_ready_keys(_installer_rows, _schema_states) if k in _allowed]
if _ready:
    spark.sql(pv.ledger_status_sql(MANIFEST_CATALOG, MANIFEST_SCHEMA, _ready,
                                   status=pv.LEDGER_STATUS_HANDBACK_READY, now=_now()))
    _installer_rows, _schema_states, _allowed = _installer_scope()
_reopenable = set(pv.handback_reopen_keys(_installer_rows, [], _schema_states))
_verified_ready = {r["ledger_key"]: pv.handback_action_key(r) for r in _installer_rows
                   if r["ledger_key"] in _allowed and r["status"] == pv.LEDGER_STATUS_HANDBACK_READY
                   and pv.handback_action_key(r) in _reopenable}
if not set(_ready) <= _verified_ready.keys():
    raise RuntimeError("Installer handback changed during publication; inspect the ledger and dependencies")
if _ready:
    ax.merge_action_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA,
                         pv.handback_action_rows(_installer_rows, _ready, now=_now()))
_reopen = sorted(_verified_ready.values())
if _reopen:
    spark.sql(pv.handback_reopen_sql(MANIFEST_CATALOG, MANIFEST_SCHEMA, _reopen, now=_now()))

# Independent of newly ready grants: a retry after installer hand-back can have
# an empty plan. Do not let a disappeared sibling shrink a shared grant into scope.
_reconcile_keys = []
if _scoped_handbacks:
    _current = _handback().reconciliation_candidates(_pending_actions)
    _reconcile_keys = [k for k, members in _scoped_handbacks.items() if _current.get(k) == members]
    if _reconcile_keys:
        spark.sql(pv.reconcile_handback_actions_sql(MANIFEST_CATALOG, MANIFEST_SCHEMA, _reconcile_keys,
                                                   now=_now(), by=OPERATOR))
for _r in _installer_rows:
    if _r["ledger_key"] in _ready:
        print(f"[HAND BACK] {pv.revoke_sql(_r['privilege'], _r['securable_type'], _r['securable_name'], _r['grantee'])};")
print(f"HAND BACK: installer MANAGE rows ready={len(_ready)}")


# COMMAND ----------

# MAGIC %md
# MAGIC ## Legacy ownership restore — manual inspection only
# MAGIC
# MAGIC Legacy leases record the prior and temporary owners but no immutable UC table ID.
# MAGIC A replacement can have the same name and owner. A later conversion cannot establish
# MAGIC which object was leased. Leave the lease and restore action open for manual review.

# COMMAND ----------

_rights = _handback()
_leased = [
    r for r in own.read_leased_ledger_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
    if _rights.allowed(r, _cleanup_scope)
]

_manual_reason = "Legacy lease has no immutable UC table ID; verify original object and owner manually"
restore_audit = []
for lr in _leased:
    fn = lr["full_name"]
    print(f"[MANUAL] {fn}: {_manual_reason}")
    if CONFIRM_EXECUTE:
        restore_audit.append(audit.build_audit_row(
            full_name=fn, action=audit.ACTION_RESTORE_OWNERSHIP, phase=audit.PHASE_SKIPPED,
            from_state=audit.STATE_CLEANED, to_state=audit.STATE_CLEANED, operator=OPERATOR,
            runtime_version=RAW_VERSION, detail=f"MANUAL: {_manual_reason}", created_at=_now(),
        ))

if restore_audit:
    audit.append_audit_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, restore_audit)
print(f"RESTORE: legacy leases requiring manual review={len(_leased)}  restored=0")

# Fail loud after persisting evidence. Never recommend replaying an uncertain VACUUM.
_problems = []
if CONFIRM_VACUUM and FULL_NAME and not to_vacuum and _initial.tables[FULL_NAME]["state"] != audit.STATE_CLEANED:
    _problems.append(f"VACUUM refused for {FULL_NAME}: inspect state, cycle, age and effective PO evidence")
if unused:
    _problems.append(f"{len(unused)} cleanup check(s) changed before dispatch; inspect SKIPPED audit rows")
if vacuum_failed:
    _problems.append(f"{vacuum_failed} VACUUM outcome(s) uncertain; inspect live state and audit_log "
                     f"for operation {claim.operation_id} before recovery")
if CONFIRM_EXECUTE and unverified:
    _problems.append(f"{len(unverified)} revoke(s) failed or did NOT verify (ledger kept GRANTED): {unverified[:5]}")

TM.finish(
    (tm.OUTCOME_FAILED if _problems else tm.OUTCOME_OK if (results or revoked_keys or _ready or _reconcile_keys)
     else tm.OUTCOME_NOOP),
    mode=tm.MODE_EXECUTE if CONFIRM_EXECUTE or CONFIRM_VACUUM else tm.MODE_DRY_RUN,
    selector="table" if FULL_NAME else "none",
    counts={"targets": tm.size(to_vacuum), "skipped": skipped_count,
            "failed": vacuum_failed,
            "restored": 0, "verified": tm.size(revoked_keys)},
)
if _problems:
    raise RuntimeError("; ".join(_problems))
