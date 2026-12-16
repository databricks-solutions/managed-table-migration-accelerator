# Databricks notebook source
# MAGIC %md
# MAGIC # 09 — Migration Cockpit (the ONE notebook the operator uses)
# MAGIC
# MAGIC Advance the migration after profiling:
# MAGIC
# MAGIC 1. **Run all** to see the briefing — (A) what has been done, (B) where the estate is
# MAGIC    + any in-flight runs, (C) the recommended next step WITH its full implications, and
# MAGIC    (D) a reference legend of every action.
# MAGIC 2. For conversion, use `action=show` to review every member and the actionable
# MAGIC    subset in Cell 7. Copy `expected_plan_run_id` and `expected_scope_digest` from that
# MAGIC    review. Confirm the compaction pause (`confirm_convert`) and `confirm_vacuum_window`
# MAGIC    separately. If you agree, set `action=advance` and **Run all**.
# MAGIC 3. Only a current recommendation can launch a job. `REVIEW` and `UNKNOWN` do not launch
# MAGIC    anything. Inspect an interrupted conversion with its owner; never relaunch it as a resume.
# MAGIC    The ACT cell shows a clickable **Job RUNNING** link after a launch.
# MAGIC    Watch it in the Jobs UI, then clear the review fields, reset confirmations to false,
# MAGIC    set `action=show` and **Run all** to refresh.
# MAGIC
# MAGIC You approve the recommendation; you never pick a stage. This notebook **NEVER** runs
# MAGIC `SET MANAGED` / `UNSET MANAGED` — mutations happen only inside deployed jobs.
# MAGIC Under `action=advanced`, re-plan can launch a job; rollback and cleanup only show
# MAGIC instructions for Jobs 06 and 07. Neither option launches even a preview.

# COMMAND ----------

# MAGIC %md
# MAGIC ## Cell 0 — Widgets (minimal)

# COMMAND ----------

dbutils.widgets.text("manifest_catalog", "", "Manifest catalog (blank = auto-resolve)")
dbutils.widgets.text("manifest_schema", "", "Manifest schema (blank = auto-resolve)")
dbutils.widgets.text("bundle_target", "dev", "Bundle target (dev/prod) — used to resolve job names")

dbutils.widgets.dropdown("action", "show", ["show", "advance", "advanced"], "Action")
dbutils.widgets.text("expected_plan_run_id", "", "Convert: plan id from the wave review")
dbutils.widgets.text("expected_scope_digest", "", "Convert: digest from the wave review")
dbutils.widgets.dropdown("confirm_convert", "false", ["false", "true"], "Confirm conversion and compaction pause")
dbutils.widgets.dropdown("confirm_vacuum_window", "false", ["false", "true"],
                         "Confirm no VACUUM in the past 120 minutes or through conversion")
dbutils.widgets.text("target_schema", "", "Override selector (blank = follow recommendation)")
dbutils.widgets.dropdown("include_streaming", "false", ["true", "false"], "Include streaming waves")
dbutils.widgets.text("dashboard_id", "", "AI/BI dashboard id (blank = auto-resolve)")

# Executor gate (freeze / Authorize / unfreeze / re-share / Compat / optimize). All are
# reversible-metadata ops with their own dry-run gate: false = launch the stage in DRY-RUN (prints/persists the exact
# statements, runs nothing); true = execute + verify + auto-close. Compat also needs a human
# storage location — one EMPTY path per table: compat_location_map (JSON {full_name: path}), or
# compat_location for a single-table scope (08b refuses a location shared by >1 table as MANUAL).
dbutils.widgets.dropdown("confirm_execute", "false", ["false", "true"], "Execute reversible steps (false = dry-run)")
dbutils.widgets.text("compat_location", "", "Compat: default EMPTY path for a table with no map entry (one table only)")
dbutils.widgets.text("compat_location_map", "", "Compat: JSON {full_name: external_location_path} (optional)")

# Advanced-only inputs.
dbutils.widgets.dropdown("manual", "none", ["none", "replan", "rollback", "cleanup", "export_runbook", "digest"], "Advanced op")
dbutils.widgets.text("runbook_volume_path", "", "export_runbook: UC Volume dir (e.g. /Volumes/<cat>/<sch>/<vol>/runbook)")
dbutils.widgets.text("runbook_scope", "", "export_runbook: catalog.schema filter (blank = all in-scope)")
dbutils.widgets.dropdown("confirm_replan", "false", ["false", "true"], "Confirm re-plan (mid-flight guard)")

MANIFEST_CATALOG = dbutils.widgets.get("manifest_catalog").strip()
MANIFEST_SCHEMA = dbutils.widgets.get("manifest_schema").strip()
TARGET = dbutils.widgets.get("bundle_target").strip() or "dev"
ACTION = dbutils.widgets.get("action").strip()
COMPAT_LOCATION = dbutils.widgets.get("compat_location").strip()
COMPAT_LOCATION_MAP = dbutils.widgets.get("compat_location_map").strip()
TARGET_SCHEMA_OVERRIDE = dbutils.widgets.get("target_schema").strip() or None
DASHBOARD_ID = dbutils.widgets.get("dashboard_id").strip()
MANUAL = dbutils.widgets.get("manual").strip()
CONFIRM_REPLAN = dbutils.widgets.get("confirm_replan").strip().lower() == "true"
RUNBOOK_VOLUME_PATH = dbutils.widgets.get("runbook_volume_path").strip()
RUNBOOK_SCOPE = dbutils.widgets.get("runbook_scope").strip()

VACUUM_WINDOW_NOTICE = (
    "VACUUM logging may be incomplete. Only confirm the window (confirm_vacuum_window) after "
    "verifying for every selected table that no VACUUM ran in the preceding 120 minutes and none "
    "is running or scheduled through conversion. This does not authorize cleanup."
)

# COMMAND ----------

# MAGIC %md
# MAGIC ## Cell 1 — Bootstrap + clients + resolve job ids + read latest recommendation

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

import html
import json

from databricks.sdk import WorkspaceClient

from migration import audit as au
from migration import bootstrap as bs
from migration import compat as cm
from migration import conductor as cd
from migration import focus as fx
from migration import install as ins
from migration import progress as pg
from migration import reviewed_scope as review

w = WorkspaceClient()

# Resolve where the control tables actually live before computing any FQN.
#
# The manifest_catalog / manifest_schema widgets are OVERRIDE-ONLY: leave them BLANK to let
# the cockpit resolve automatically, or type a value to force a specific control schema.
# Databricks cannot reliably repaint a widget's input box mid-run, so we DON'T try to rewrite
# the widget — we resolve into Python vars and print the ACTIVE location. A blank box therefore
# honestly means "auto-resolve", never a stale "main".
#
# Layered resolution (in bootstrap.resolve_control_schema):
#   (1) config handshake  — read migration_control_config (written by the profiler) and adopt
#       the catalog.schema it records (deterministic, cross-catalog aware);
#   (2) auto-resolve      — else search information_schema for the schema holding the control
#       tables and adopt the single match;
#   (3) fail-fast         — else STOP with a clear guidance message.
_overridden = bool(MANIFEST_CATALOG or MANIFEST_SCHEMA)
_widget_cat = MANIFEST_CATALOG or bs.WIDGET_DEFAULT_CATALOG
_widget_sch = MANIFEST_SCHEMA or bs.WIDGET_DEFAULT_SCHEMA
MANIFEST_CATALOG, MANIFEST_SCHEMA, _resolve_source = bs.resolve_control_schema(
    spark, _widget_cat, _widget_sch
)
if _resolve_source == "config":
    _how = "auto-resolved from migration_control_config"
elif _resolve_source == "auto-resolve":
    _how = "auto-resolved by searching information_schema"
elif _overridden:
    _how = "using the manifest_catalog/manifest_schema widget value (clear the boxes to re-auto)"
else:
    _how = "from defaults"
print(f"CONTROL TABLES: {MANIFEST_CATALOG}.{MANIFEST_SCHEMA}  ({_how})")
if not _overridden:
    print("  widgets left blank = auto-resolve; type into manifest_catalog/manifest_schema "
          "only to force a different control schema.")

next_actions_fqn = cd.next_actions_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
migration_progress_fqn = pg.migration_progress_view_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
wave_status_fqn = pg.wave_status_view_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
audit_fqn = au.audit_log_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)

# Resolve each stage job by its UNIQUE stage-specific NAME TAIL. The deployed name is
# `[<target>] <bundle.name> :: 0X ...` (and DABs *development* mode further prepends a
# `[dev <user>]` prefix), e.g. `[dev alice] [e2e] managed-table-migration :: 04 convert`.
# We match only the stage tail (`:: 0X ...`) precisely because the bundle-name prefix varies
# (it is a bundle variable), so keying off the full `<bundle.name> :: ...` string is brittle.
# Each tail is unique across the stage jobs.
STAGE_SUFFIXES = {
    "00_profiler": ":: 00 profiler",
    "02_wave_planner": ":: 02 wave planner",
    "03_dry_run": ":: 03 dry run",
    "03c_freeze": ":: 03c freeze",
    "03d_lease_ownership": ":: 03d lease ownership",
    "04_convert": ":: 04 convert",
    "05_validate": ":: 05 validate",
    "05b_unfreeze_verify": ":: 05b unfreeze + verify",
    "06_rollback": ":: 06 rollback (manual)",
    "07_cleanup": ":: 07 post-convert cleanup",
    "08_conductor": ":: 08 conductor",
    "08_reshare": ":: 08 re-share (D2D)",
    "08b_enable_compat": ":: 08b enable compatibility mode",
    "08c_enable_optimization": ":: 08c enable predictive optimization",
    "10_campaign": ":: 10 campaign (gated)",
}


def _resolve_job_ids() -> dict:
    ids = {k: None for k in STAGE_SUFFIXES}
    try:
        all_jobs = [(j.settings.name if j.settings else "", j.job_id) for j in w.jobs.list()]
    except Exception as e:
        print(f"could not list jobs: {type(e).__name__}")
        return ids
    try:
        _nb_path = dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get()
    except Exception:  # noqa: BLE001
        _nb_path = ""
    # Never guess between deployments, or fall back from a known deployment to a different one.
    deployment = ins.deployment_of_path(_nb_path)
    for key, suffix in STAGE_SUFFIXES.items():
        matches = [job_id for name, job_id in all_jobs if ins.name_matches(name, suffix, deployment)]
        if len(matches) == 1:
            ids[key] = matches[0]
        elif matches:
            print(f"Ambiguous deployment for {key}; cannot launch it.")
    return ids


JOB_IDS = _resolve_job_ids()
print("Resolved job ids:")
for k, v in JOB_IDS.items():
    print(f"  {k:14s} -> {v}")

# Auto-resolve the AI/BI dashboard id when the widget is blank. Match on the display-name
# SUFFIX (DABs dev mode prefixes `[dev <user>]`), same tactic as the job resolver. The
# dashboard is deployed from resources/dashboard_scope.yml with display_name ending in this.
DASHBOARD_NAME_SUFFIX = "External -> Managed -- Migration Scope"


def _resolve_dashboard_id() -> str:
    try:
        for d in w.lakeview.list():
            name = getattr(d, "display_name", "") or ""
            if name.endswith(DASHBOARD_NAME_SUFFIX):
                return getattr(d, "dashboard_id", "") or ""
    except Exception as e:  # noqa: BLE001
        print(f"could not list dashboards to auto-resolve id ({type(e).__name__}).")
    return ""


if not DASHBOARD_ID:
    DASHBOARD_ID = _resolve_dashboard_id()
    if DASHBOARD_ID:
        print(f"DASHBOARD: {DASHBOARD_ID}  (auto-resolved; leave the dashboard_id widget blank to keep auto)")
    else:
        print("DASHBOARD: none matched — set the dashboard_id widget to embed it (optional).")
else:
    print(f"using dashboard_id from widget -> {DASHBOARD_ID}")


def _read_latest_next_action():
    """Read the estate first. A scope is part of that publication, never a separate latest row."""
    db = f"{MANIFEST_CATALOG}.{MANIFEST_SCHEMA}"
    rows = [r.asDict(recursive=True) for r in spark.sql(f"""
        SELECT n.*, m.claims, m.last_changed, m.last_optimization, p.last_profile, a.last_action, f.last_freeze,
               h.last_audit, h.last_started, h.last_ended
        FROM {next_actions_fqn} n
        CROSS JOIN (SELECT COUNT(operation_id) AS claims, MAX(updated_at) AS last_changed,
                           MAX(optimize_run_at) AS last_optimization
                    FROM {db}.table_manifest) m
        CROSS JOIN (SELECT MAX(finished_at) AS last_profile FROM {db}.profiler_run_ledger) p
        CROSS JOIN (SELECT MAX(updated_at) AS last_action FROM {db}.migration_actions) a
        CROSS JOIN (SELECT MAX(updated_at) AS last_freeze FROM {db}.freeze_ledger) f
        CROSS JOIN (
          SELECT MAX(created_at) AS last_audit, MAX(start_time) AS last_started, MAX(end_time) AS last_ended
          FROM {db}.audit_log
          WHERE action IN ('LIFECYCLE_CLAIM','CONVERT','VALIDATE','ROLLBACK','CLEANUP','RECONCILE',
            'FREEZE','UNFREEZE','STOP_STREAM','RESTART_STREAM','SKIP_DELETED_JOB','RESHARE','ENABLE_COMPAT',
            'DEFER_ACTION','REOPEN_ACTION','ENABLE_PREDICTIVE_OPTIMIZATION','ENABLE_AUTO_LIQUID','RETIRE_MAINTENANCE_JOB',
            'PATH_ACCESS_CLEAN','PATH_REDIRECT_OPT_IN','PATH_REDIRECT_REVOKE','PATH_REDIRECT_OPT_IN_LAPSED',
            'GRANT_PRIVILEGE','REVOKE_PRIVILEGE','LEASE_OWNERSHIP','RESTORE_OWNERSHIP','PIN_SCOPE','UNPIN_SCOPE','MOVE_PIN','CLEAR_PINS')
        ) h
        ORDER BY n.as_of DESC NULLS FIRST LIMIT 2
    """).collect()]
    if not rows or not rows[0]["as_of"] or (len(rows) > 1 and rows[0]["as_of"] == rows[1]["as_of"]):
        raise ValueError("No unique latest estate snapshot")
    estate = rows[0]
    # 08 records as_of before its reads. Its own automatic pin cleanup is not a workload change.
    clocks = ("last_changed", "last_optimization", "last_profile", "last_action", "last_freeze",
              "last_audit", "last_started", "last_ended")
    if any(estate[k] is not None and estate[k] > estate["as_of"] for k in clocks):
        raise ValueError("Migration evidence newer than the recommendation")
    if estate["disposition"] in ("FINISHED", "EMPTY") and estate["claims"] != 0:
        raise ValueError("Active operation claim contradicts completion")
    if not TARGET_SCHEMA_OVERRIDE:
        return estate, estate
    by_scope = fx.by_scope_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
    rows = spark.sql(
        f"SELECT * FROM {by_scope} WHERE scope_key = ? AND as_of = ? LIMIT 2",
        args=[TARGET_SCHEMA_OVERRIDE, estate["as_of"]]).collect()
    if len(rows) != 1:
        raise ValueError("No unique scope in this publication")
    scope = rows[0].asDict(recursive=True)
    if any(scope[k] != estate[k] for k in ("as_of", "snapshot_id", "plan_run_id")):
        raise ValueError("Scope and estate snapshots differ")
    return estate, scope


def _matches_decision(row, key, decision, totals):
    """Only compare with the engine. Never substitute a new step for the one published."""
    wave = decision["wave"] or {}
    alias = (cd.FIRST_PROFILE_JOB_ALIAS if decision["disposition"] == "NOT_ASSESSED"
             else cd.job_alias_for_step(decision["kind"]))
    return (
        row["scope_key"] == key and row["evidence_complete"] is True and decision["evidence_complete"] is True
        and row["disposition"] == decision["disposition"] and row["plan_finished"] is decision["plan_finished"]
        and isinstance(row["directive"], str) and row["directive"].strip()
        and json.loads(row["remaining_reasons"]) == decision["remaining_reasons"]
        and row["next_step_kind"] == decision["kind"] and row["next_job_alias"] == alias
        and row["next_selector"] == row["next_group_key"] == wave.get("group_key")
        and row["next_bucket"] == wave.get("bucket")
        and row["next_wave_id"] == wave.get("wave_id") and row["resume_needed"] is False
        and all(row["estate_" + k] == totals[k] for k in (
            "total_tables", "migrated_tables", "remaining_tables", "blocked_tables", "converted",
            "discovered_tables", "ineligible_tables", "open_pre_convert"))
        and row["estate_validated_tables"] == totals["validated"]
    )


def _read_recommendations():
    try:
        # Reuse 08's read-only evidence path. In particular a later profile can change a
        # no-plan disposition without publishing a new conductor row or creating any tables.
        live = pg.read_recommendation_snapshot(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
        estate, selected = _read_latest_next_action()
        if (not estate["snapshot_id"].strip() or live["estate"]["evidence_complete"] is not True
                or live["plan_run_id"] != estate["plan_run_id"]):
            raise ValueError("Incomplete evidence or changed plan")
        pins = json.loads(estate["focus_pins"] or "[]")
        if not isinstance(pins, list):
            raise ValueError("Invalid published pins")
        # 08 does not persist its streaming preference. Match the entire published decision
        # under one policy, never infer the operator's opt-in from that match.
        for include in (False, True):
            options = dict(has_plan=bool(live["plan_run_id"]), include_streaming=include)
            scopes = fx.resolve_scoped_steps(live["waves"], extras=live["extras"], evidence_complete=True, **options)
            current = fx.resolve_with_pins(live["estate"], live["waves"], pins, scoped=scopes, **options)
            if (estate["pin_applied_scope"] != current["pin_applied_scope"]
                    or not _matches_decision(estate, "*", current, live["estate"])):
                continue
            if not TARGET_SCHEMA_OVERRIDE:
                return estate, selected
            scoped = scopes.get(TARGET_SCHEMA_OVERRIDE)
            if (scoped and selected["scope_status"] == scoped["status"] and selected["plan_stale_waves"] == 0
                    and all(selected[k] == scoped[k] for k in (
                        "wave_index", "wave_count", "held_streaming_waves", "rolled_back_waves", "unplanned_tables"))
                    and _matches_decision(selected, TARGET_SCHEMA_OVERRIDE, scoped, scoped["estate"])):
                return estate, selected
    except Exception as e:
        print(f"Cannot verify the recommendation ({type(e).__name__}).")
    print("UNKNOWN — missing, incomplete or stale recommendation. Check the deployment and refresh Conductor (08).")
    return None, None


def _fresh_decision(row):
    return bool(row) and _read_recommendations() == (ESTATE_NXT, row)


ESTATE_NXT, NXT = _read_recommendations()
FOCUS_ROW = bool(TARGET_SCHEMA_OVERRIDE and NXT)
if FOCUS_ROW:
    print(f"FOCUS: {TARGET_SCHEMA_OVERRIDE} — status {NXT['scope_status']}, "
          f"wave {NXT.get('wave_index') or '—'} of {NXT['wave_count']}.")

# The team's ordered pins live on the estate row (focus_pins JSON).
TEAM_PINS = json.loads((ESTATE_NXT or {}).get("focus_pins") or "[]")
if TEAM_PINS:
    print("TEAM PINS (recommendation order only, after in-flight work): " + "; ".join(
        f"{p.get('rank')}. {p.get('scope_key')} [{p.get('status')}]" for p in TEAM_PINS))

# Repaint the location widgets with the RESOLVED values so the boxes match reality.
# Databricks requires the widget `remove` and its re-`text` to live in DIFFERENT cells
# (docs: "If you add a command to remove a widget, you cannot add a subsequent command to
# create a widget in the same cell"), so we remove here and recreate in the next cell.
# Every run re-resolves fresh, so the boxes never show a stale location.
for _wname in ("manifest_catalog", "manifest_schema", "dashboard_id"):
    try:
        dbutils.widgets.remove(_wname)
    except Exception:  # noqa: BLE001
        pass

# COMMAND ----------

# MAGIC %md
# MAGIC ## Cell 1b — Repaint widgets with resolved values (separate cell so the box refreshes)

# COMMAND ----------

# Recreate the location widgets showing the RESOLVED values (must be a separate cell from the
# remove above). Typing a new value overrides on the next run; clearing a box re-triggers auto.
dbutils.widgets.text("manifest_catalog", MANIFEST_CATALOG, "Manifest catalog (blank = auto-resolve)")
dbutils.widgets.text("manifest_schema", MANIFEST_SCHEMA, "Manifest schema (blank = auto-resolve)")
dbutils.widgets.text("dashboard_id", DASHBOARD_ID, "AI/BI dashboard id (blank = auto-resolve)")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Cell 2 — Section A: What's been done

# COMMAND ----------

if NXT and NXT.get("prev_summary"):
    displayHTML(
        f"<div style='font:14px sans-serif;padding:10px;border-left:4px solid #5C9BD6;"
        f"background:#F5F7FA;color:#11171C'><b>What's been done</b><br>"
        f"{html.escape(str(NXT['prev_summary']))}</div>"
    )
else:
    print("No current activity summary. Check the evidence and refresh Conductor (08).")

try:
    display(spark.sql(f"""
        SELECT action, phase, from_state, to_state, full_name, plan_run_id, wave_id, end_time
        FROM {audit_fqn}
        WHERE action IN ('CONVERT','VALIDATE','ROLLBACK','CLEANUP')
        ORDER BY COALESCE(end_time, created_at) DESC
        LIMIT 100
    """))
except Exception as e:
    print(f"Conversion history UNKNOWN: audit_log unavailable ({type(e).__name__}).")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Cell 3 — Section B: Where we are + ACTIVE RUNS

# COMMAND ----------

# Native in-notebook progress dashboard — built with displayHTML from the same views, so it
# ALWAYS renders (no iframe, no "RPC host per window" collision that breaks embedded dashboards).
def _state_badge(state) -> str:
    colors = {
        "DONE": "#66BB6A", "IN_PROGRESS": "#5C9BD6", "READY": "#26A69A",
        "BLOCKED": "#EF5350", "ROLLED_BACK": "#9E9E9E", "PLANNED": "#B0BEC5",
    }
    c = colors.get(str(state), "#B0BEC5")
    return (f"<span style='background:{c};color:#fff;padding:2px 8px;border-radius:10px;"
            f"font-size:12px'>{html.escape(str(state))}</span>")


def _bar(pct, color: str = "#66BB6A") -> str:
    pct = max(0.0, min(100.0, float(pct or 0)))
    return (f"<div style='background:#E0E0E0;border-radius:6px;width:160px;height:12px;"
            f"display:inline-block;vertical-align:middle;overflow:hidden'>"
            f"<div style='background:{color};height:12px;width:{pct:.1f}%'></div></div> "
            f"<span style='font-size:12px'>{pct:.1f}%</span>")


def _kpi(label: str, value, color: str = "#11171C") -> str:
    return (f"<div style='display:inline-block;min-width:96px;padding:8px 14px;margin:4px;"
            f"border:1px solid #E0E0E0;border-radius:8px;text-align:center'>"
            f"<div style='font-size:22px;font-weight:700;color:{color}'>{value}</div>"
            f"<div style='font-size:11px;color:#666'>{html.escape(label)}</div></div>")


def _progress_dashboard_html() -> str:
    try:
        prog = spark.sql(f"SELECT * FROM {migration_progress_fqn}").collect()
    except Exception as e:  # noqa: BLE001
        return (f"<div style='font:14px sans-serif;padding:10px;background:#FFF8E1;color:#11171C'>"
                f"Progress UNKNOWN ({type(e).__name__}) — check the control views.</div>")
    tot = sum(int(r["total_tables"] or 0) for r in prog)
    mig = sum(int(r["migrated_tables"] or 0) for r in prog)
    val = sum(int(r["validated"] or 0) + int(r["cleaned"] or 0) for r in prog)
    conv = sum(int(r["converting"] or 0) for r in prog)
    blk = sum(int(r["blocked"] or 0) for r in prog)
    rem = tot - mig
    pct = (100.0 * mig / tot) if tot else 0.0
    header = (
        f"<div style='font:14px sans-serif;color:#11171C'>"
        f"<div style='font-size:16px;font-weight:700;margin-bottom:6px'>Plan progress (not estate completion)</div>"
        f"<div style='margin:6px 0'>{_bar(pct)}</div>"
        + _kpi("in scope", tot)
        + _kpi("migrated", mig, "#66BB6A")
        + _kpi("validated", val, "#26A69A")
        + _kpi("converting", conv, "#5C9BD6")
        + _kpi("remaining", rem, "#EF9A06" if rem else "#66BB6A")
        + _kpi("blocked", blk, "#EF5350" if blk else "#11171C")
        + "</div>"
    )
    try:
        waves = spark.sql(f"SELECT * FROM {wave_status_fqn} ORDER BY wave_order").collect()
    except Exception as e:  # noqa: BLE001
        return header + f"Wave status UNKNOWN ({type(e).__name__})."
    if not waves:
        return header + ("<div style='font:13px sans-serif;color:#666;padding:6px'>"
                         "No waves in the plan. See the conductor disposition below.</div>")
    rows = []
    for r in waves:
        d = r.asDict()
        t = int(d.get("total_tables") or 0)
        done = t - int(d["remaining_tables"])
        wpct = (100.0 * done / t) if t else 0.0
        rows.append(
            f"<tr><td>{d.get('wave_order')}</td>"
            f"<td>{html.escape(str(d.get('wave_label') or d.get('wave_id')))}</td>"
            f"<td>{html.escape(str(d.get('bucket') or '—'))}</td>"
            f"<td>{_state_badge(d.get('wave_state'))}</td>"
            f"<td>{_bar(wpct, '#5C9BD6')}</td>"
            f"<td>{done}/{t}</td>"
            f"<td>{int(d.get('blocked') or 0)}</td>"
            f"<td>{int(d.get('remaining_tables') or 0)}</td></tr>"
        )
    table = (
        "<div style='font:13px sans-serif;color:#11171C;margin-top:10px'>"
        "<table style='border-collapse:collapse' border='1' cellpadding='6'>"
        "<tr><th>#</th><th>Wave</th><th>Bucket</th><th>State</th><th>Progress</th>"
        "<th>Migrated</th><th>Blocked</th><th>Remaining</th></tr>"
        + "".join(rows) + "</table></div>"
    )
    return header + table


displayHTML(_progress_dashboard_html())
displayHTML("<div style='font:12px sans-serif;color:#666;padding:4px'>Tip: use "
            "<b>View → + New dashboard</b> to pin these panels into a native notebook "
            "dashboard layout (renders in Databricks, no iframe).</div>")

# COMMAND ----------

# Drill-down: the raw views (sortable/filterable) behind the scorecard above.
try:
    display(spark.sql(f"SELECT * FROM {migration_progress_fqn} ORDER BY pct_migrated ASC, remaining_tables DESC"))
except Exception as e:
    print(f"migration_progress unavailable ({type(e).__name__}) — check the control views.")

try:
    display(spark.sql(f"SELECT * FROM {wave_status_fqn} ORDER BY wave_order"))
except Exception as e:
    print(f"wave_status unavailable ({type(e).__name__}) — check the control views.")

# COMMAND ----------

# Active runs panel — live from the Jobs API (not the periodic conductor snapshot).
def _run_link(url: str, label: str) -> str:
    return f"<a href='{html.escape(url or '#')}' target='_blank'>{html.escape(label)}</a>"


def _active_runs_html() -> str:
    id_to_key = {v: k for k, v in JOB_IDS.items() if v}
    rows = []
    for job_id, key in id_to_key.items():
        try:
            for r in w.jobs.list_runs(job_id=job_id, active_only=True):
                state = r.state.life_cycle_state.value if (r.state and r.state.life_cycle_state) else "?"
                rows.append(
                    f"<tr><td>{html.escape(key)}</td><td>{r.run_id}</td>"
                    f"<td>{html.escape(str(state))}</td>"
                    f"<td>{_run_link(r.run_page_url, 'Open run')}</td></tr>"
                )
        except Exception:
            pass
    if not rows:
        return ("<div style='font:14px sans-serif;padding:10px;background:#F5F7FA;color:#11171C'>"
                "<b>Active runs</b><br>No migration job currently running.</div>")
    return (
        "<div style='font:14px sans-serif;padding:10px;background:#F5F7FA;color:#11171C'>"
        "<b>Active runs</b>"
        "<table style='border-collapse:collapse' border='1' cellpadding='6'>"
        "<tr><th>Stage</th><th>Run id</th><th>State</th><th>Link</th></tr>"
        + "".join(rows) + "</table></div>"
    )


displayHTML(_active_runs_html())

# COMMAND ----------

# Read-only queue and ledger counts. Each freeze is a recorded obligation, not a live Jobs probe.
from datetime import datetime, timezone  # noqa: E402

from pyspark.sql import functions as F  # noqa: E402

from migration import actions as ax  # noqa: E402
from migration import digest as _dg  # noqa: E402
from migration import executor as ex  # noqa: E402

MAX_FREEZE_AGE_HOURS = _dg.DEFAULT_MAX_FREEZE_AGE_HOURS


def _workload_scope(row):
    return row.get("full_name") or f"{row.get('catalog')}.{row.get('schema')}"


def _papercut_panel_html() -> str:
    actions_fqn = ax.actions_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
    try:
        arow = spark.sql(f"""
            SELECT
              COUNT_IF(status IN ('OPEN','IN_PROGRESS') AND phase='PRE_CONVERT') AS open_pre,
              COUNT_IF(status IN ('OPEN','IN_PROGRESS') AND phase='POST_CONVERT') AS open_post,
              COUNT_IF(status IN ('OPEN','IN_PROGRESS') AND blocking) AS open_blocking
            FROM {actions_fqn}
        """).collect()
        open_pre = int(arow[0]["open_pre"])
        open_post = int(arow[0]["open_post"])
        open_blocking = int(arow[0]["open_blocking"])
        kpis = (
            _kpi("pre-convert open", open_pre, "#EF9A06" if open_pre else "#66BB6A")
            + _kpi("post-convert open", open_post, "#EF9A06" if open_post else "#66BB6A")
            + _kpi("blocking open", open_blocking, "#EF5350" if open_blocking else "#66BB6A")
        )
    except Exception as e:  # noqa: BLE001
        kpis = f"Action queue UNKNOWN: migration_actions unavailable ({html.escape(type(e).__name__)}). "
    try:
        ledger = ex.read_frozen_ledger_rows(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA)
        digest = _dg.build_digest([], ledger, now=datetime.now(timezone.utc), max_freeze_age_hours=MAX_FREEZE_AGE_HOURS)
        stale, inspect = digest["stale_freezes"], digest["workload_inspection"]
        kpis += _kpi("verified freezes", sum(ex.verified_freeze(r) for r in ledger), "#5C9BD6")
        kpis += _kpi("workloads to inspect", len(inspect), "#EF9A06" if inspect else "#66BB6A")
    except Exception as e:  # noqa: BLE001
        stale, inspect = [], []
        kpis += f"Freeze status UNKNOWN: freeze_ledger unavailable ({html.escape(type(e).__name__)})."
    inspection_html = ""
    if inspect:
        items = "".join(
            f"<li>{html.escape(_workload_scope(d))} — {html.escape(d['title'])}</li>"
            for d in inspect[:10]
        )
        inspection_html = (
            "<div style='margin-top:8px;padding:8px;background:#FFF3E0;border-left:4px solid #EF9A06'>"
            "<b>Unverified workload changes</b> — inspect the ledger and live workload before retrying."
            f"<ul style='margin:4px 0'>{items}</ul></div>"
        )
    stale_html = ""
    if stale:
        items = "".join(
            f"<li>{html.escape(_workload_scope(d))} — {html.escape(d['op_kind'])}: {html.escape(d['reason'])}</li>"
            for d in stale[:10]
        )
        stale_html = (
            f"<div style='margin-top:8px;padding:8px;background:#FFF3E0;border-left:4px solid #EF5350'>"
            f"<b>{len(stale)} STALE freeze(s)</b> (≥{MAX_FREEZE_AGE_HOURS:.0f}h)"
            f"<ul style='margin:4px 0'>{items}</ul></div>"
        )
    return (
        "<div style='font:14px sans-serif;padding:10px;background:#F5F7FA;color:#11171C'>"
        "<b>Papercut queue &amp; freeze ledger</b><div style='margin-top:6px'>" + kpis + "</div>"
        + inspection_html + stale_html + "</div>"
    )


try:
    displayHTML(_papercut_panel_html())
except Exception as _e:  # noqa: BLE001
    print(f"papercut panel unavailable ({type(_e).__name__})")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Cell 4 — Section C: Recommended next step + implications (the heart)

# COMMAND ----------

def _yn(v) -> str:
    return "yes" if v else "no"


def _reco_card_html(nxt: dict) -> str:
    if not nxt or nxt.get("evidence_complete") is not True or nxt.get("next_step_kind") == cd.STEP_RESUME:
        return ("<div style='font:14px sans-serif;padding:16px;border:2px solid #FFA726;"
                "background:#FFF8E1;color:#11171C'><b>UNKNOWN</b> — check for missing or stale evidence "
                "and refresh Conductor (08). Inspect any interrupted operation before recovery.</div>")
    kind = nxt.get("next_step_kind")
    reasons = json.loads(nxt["remaining_reasons"])
    summary = html.escape(
        f"{nxt['disposition']} · Scope: {nxt['scope_key']} · Plan finished: {_yn(nxt['plan_finished'])} · "
        f"Remaining: {', '.join(reasons) or 'none'} · Snapshot: {nxt['snapshot_id']} at {nxt['as_of']} · "
        f"Plan: {nxt['plan_run_id'] or 'none'}")
    if nxt["disposition"] in ("REVIEW", "EMPTY", "FINISHED"):
        return (f"<div><b>{summary}</b><br>{html.escape(nxt['directive'])}<br>"
                "No job launch for this disposition.</div>")
    mutates = kind == cd.STEP_CONVERT
    command = nxt["next_job_alias"]
    border = "#EF5350" if mutates else "#66BB6A"
    if mutates:
        # An older conductor command can select an entire schema without a review.
        command = "Use the exact wave review in Cell 7."
        advance_hint = ("Review the complete wave in Cell 7 with action=show. Copy expected_plan_run_id "
                        f"and expected_scope_digest. {VACUUM_WINDOW_NOTICE} Separately confirm the compaction "
                        "pause and conversion with <code>confirm_convert=true</code>, then advance and Run all.")
    elif kind in (cd.STEP_FREEZE, cd.STEP_LEASE, cd.STEP_UNFREEZE, cd.STEP_RESHARE):
        advance_hint = ("Set <code>confirm_execute=true</code> to execute (or leave false for a "
                        "dry-run), then <code>action=advance</code> and Run all.")
    elif kind == cd.STEP_COMPAT:
        advance_hint = ("Supply <code>compat_location_map</code> (one empty path per table; "
                        "<code>compat_location</code> only when one table needs Compat) and set "
                        "<code>confirm_execute=true</code> to execute (leave false for a dry-run), then "
                        "<code>action=advance</code> and Run all.")
    elif kind == cd.STEP_OPTIMIZE:
        advance_hint = ("Set <code>confirm_execute=true</code> to execute (or leave false for a "
                        "dry-run that prints the exact ALTER statements), then "
                        "<code>action=advance</code> and Run all.")
    else:
        advance_hint = "Set <code>action=advance</code> and Run all."
    posts = []
    if nxt.get("needs_streaming_restart"):
        posts.append("restart streaming readers/writers")
    if nxt.get("needs_reshare"):
        posts.append("re-share Delta shares (D2D)")
    if nxt.get("needs_compat"):
        posts.append("external readers: UC open APIs first, Compatibility Mode only if they cannot")
    if int(nxt.get("below_floor_consumers") or 0) > 0:
        posts.append(f"{nxt['below_floor_consumers']} consumer(s) below the DBR 15.4 floor")
    posts_html = ("<li>" + "</li><li>".join(html.escape(p) for p in posts) + "</li>") if posts else "<li>none</li>"
    return f"""
    <div style='font:14px sans-serif;padding:16px;border:2px solid {border};border-radius:8px;color:#11171C'>
      <div>{summary}</div>
      <div style='font-size:18px'><b>{html.escape(str(nxt.get('next_step_title')))}</b>
        &nbsp;<span style='color:#666'>({html.escape(str(kind))})</span></div>
      <div style='margin:6px 0'><b>Directive:</b> {html.escape(str(nxt.get('directive')))}</div>
      <table style='border-collapse:collapse;margin-top:8px' cellpadding='4'>
        <tr><td><b>Scope</b></td><td>{html.escape(str(nxt.get('next_selector') or '—'))}
            &nbsp; wave: {html.escape(str(nxt.get('next_wave_id') or '—'))}</td></tr>
        <tr><td><b>Mutates</b></td><td>{_yn(mutates)} &nbsp;|&nbsp; <b>Reversible</b>: {_yn(nxt.get('reversible'))}
            {' (UNSET MANAGED within 14 days)' if mutates else ''}</td></tr>
        <tr><td><b>Scale / time</b></td><td>~{nxt.get('eta_copy_min')} min copy (parallelised) +
            {nxt.get('max_downtime_min')} min max downtime on {html.escape(str(nxt.get('recommended_warehouse') or '—'))}</td></tr>
        <tr><td><b>Blast radius</b></td><td>{nxt.get('downstream_count')} downstream consumer(s);
            owners: {html.escape(str(nxt.get('owners') or '—'))}</td></tr>
        <tr><td><b>Remaining to convert</b></td><td>{nxt.get('remaining_tables')} in this wave</td></tr>
        <tr><td><b>Prerequisites</b></td><td>{'verify maintenance suspension and the VACUUM window' if mutates else 'see the stage checks'}</td></tr>
        <tr><td><b>Post-actions</b></td><td><ul style='margin:0'>{posts_html}</ul></td></tr>
        <tr><td><b>Then</b></td><td>{html.escape(str(nxt.get('next_next_preview') or '—'))}</td></tr>
        <tr><td><b>Launch</b></td><td><code>{html.escape(str(command))}</code></td></tr>
      </table>
      <div style='margin-top:10px;padding:8px;background:#EEF3F8'><b>To advance:</b> {advance_hint}</div>
    </div>
    """


displayHTML(_reco_card_html(NXT))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Cell 5 — Section D: Full action reference (static legend)

# COMMAND ----------

displayHTML("""
<div style='font:14px sans-serif;padding:10px;color:#11171C'>
<b>Full action reference</b> — every step kind and its effect (you approve; you don't choose):
<table style='border-collapse:collapse;margin-top:6px' border='1' cellpadding='6'>
<tr><th>Step</th><th>Runs</th><th>Mutates?</th><th>Effect</th></tr>
<tr><td>replan</td><td>02 wave_planner</td><td>No</td><td>Rewrites the wave plan (new plan_run_id)</td></tr>
<tr><td>replan (nothing profiled yet)</td><td>00 profiler</td><td>No</td><td>Discovers and assesses the tables; plan the waves after it</td></tr>
<tr><td>prep</td><td>10 campaign (dry-run + gate)</td><td>No</td><td>Advances eligible tables to DRY_RUN_OK / BLOCKED</td></tr>
<tr><td>freeze</td><td>03c freeze (gated)</td><td>Reversible metadata</td><td>OPTIONAL: pause compaction / stop streams before convert (skippable)</td></tr>
<tr><td>convert</td><td>04 convert</td><td><b>YES — SET MANAGED</b></td><td>Converts a wave; rollback requires age &lt;14 days</td></tr>
<tr><td>resume (legacy)</td><td>Inspection only</td><td>No</td><td>Check the owner, audit and live state. No automatic resume.</td></tr>
<tr><td>validate</td><td>05 validate</td><td>No</td><td>Advances CONVERTED tables to VALIDATED</td></tr>
<tr><td>unfreeze</td><td>05b unfreeze + verify (gated)</td><td>Reversible metadata</td><td>Restart streams and verify restores before closing actions</td></tr>
<tr><td>rollback</td><td>Guidance only</td><td>No</td><td>Review Job 06 before reverting a table or wave</td></tr>
<tr><td>cleanup</td><td>Guidance only</td><td>No</td><td>Use Job 07 for one table; VACUUM requires separate approval</td></tr>
</table>
</div>
""")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Cell 6 — Open the AI/BI dashboard (new tab)

# COMMAND ----------

# The AI/BI dashboard is opened in its own tab, NOT iframe-embedded: the Databricks web app
# allows only one RPC host per browser window, so embedding a dashboard inside this notebook
# fails with "This dashboard is unavailable / RPC has already been initialized". The native
# scorecard in Cell 3 is the in-notebook view; this button is the full drill-down dashboard.
if DASHBOARD_ID:
    host = w.config.host.rstrip("/")
    url = f"{host}/dashboardsv3/{html.escape(DASHBOARD_ID)}/published"
    displayHTML(
        f"<div style='font:14px sans-serif;padding:14px;color:#11171C'>"
        f"<a href='{url}' target='_blank' style='display:inline-block;padding:10px 18px;"
        f"background:#1B3139;color:#fff;border-radius:8px;text-decoration:none;font-weight:600'>"
        f"Open the Migration Scope dashboard ↗</a>"
        f"<div style='margin-top:8px;color:#666;font-size:12px'>Opens in a new tab "
        f"(<code>{html.escape(DASHBOARD_ID)}</code>). In-notebook progress is the native "
        f"scorecard in Section B above.</div></div>"
    )
else:
    print("No dashboard resolved. Set the dashboard_id widget to add an 'Open dashboard' button (optional).")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Cell 7 — ACT (the only privileged cell) — launches deployed jobs, never SET MANAGED

# COMMAND ----------

from uuid import uuid4  # noqa: E402


def _launch(stage_key: str, job_parameters: dict | None = None) -> None:
    """Launch a deployed stage job via run_now, with a duplicate-trigger guard and a
    prominent clickable RUNNING status. NEVER runs SET MANAGED inline."""
    job_id = JOB_IDS.get(stage_key)
    if not job_id:
        displayHTML(f"<div style='color:#EF5350;font:14px sans-serif'>Job <b>{html.escape(stage_key)}</b> "
                    f"is not deployed for target <b>{html.escape(TARGET)}</b>. Deploy the bundle first.</div>")
        return

    # Duplicate-trigger guard.
    try:
        active = list(w.jobs.list_runs(job_id=job_id, active_only=True))
    except Exception as e:
        print(f"Cannot verify active runs for {stage_key} ({type(e).__name__}). Nothing launched.")
        return
    if active:
        r = active[0]
        state = r.state.life_cycle_state.value if (r.state and r.state.life_cycle_state) else "?"
        displayHTML(
            f"<div style='font:15px sans-serif;padding:12px;border:2px solid #FFA726;background:#FFF8E1;color:#11171C'>"
            f"<b>Already running:</b> {html.escape(stage_key)} (run {r.run_id}) — state {html.escape(str(state))}. "
            f"{_run_link(r.run_page_url, 'Open run')}. Not starting a second run.</div>"
        )
        return

    if stage_key == "04_convert":
        conductor_id = JOB_IDS.get("08_conductor")
        if not conductor_id:
            print("Cannot resolve this deployment's conductor. Nothing launched.")
            return
        try:
            review.require_capability(w, job_id, conductor_id=conductor_id,
                                      manifest_catalog=MANIFEST_CATALOG, manifest_schema=MANIFEST_SCHEMA)
        except Exception as e:
            print(f"Cannot verify reviewed conversion support ({type(e).__name__}). Check deployment. Nothing launched.")
            return
    # ACT can be rerun alone, and the Jobs reads can race a newer conductor publication.
    if (not _fresh_decision(NXT) or dbutils.widgets.get("action") != ACTION
            or (dbutils.widgets.get("target_schema").strip() or None) != TARGET_SCHEMA_OVERRIDE
            or ((job_parameters or {}).get("confirm_execute") == "true"
                and dbutils.widgets.get("confirm_execute") != "true")):
        print("Recommendation or approval changed. Refresh and review again. Nothing launched.")
        return
    if stage_key == "04_convert":
        echo = ("expected_plan_run_id", "expected_scope_digest", "confirm_vacuum_window", "include_streaming")
        if (dbutils.widgets.get("confirm_convert") != "true"
                or any(dbutils.widgets.get(k) != job_parameters[k] for k in echo)):
            print("Conversion approval changed. Review again. Nothing launched.")
            return
    # One token per deliberate launch, reused by the SDK on transport retries.
    resp = w.jobs.run_now(job_id=job_id, job_parameters=(job_parameters or None), idempotency_token=uuid4().hex)
    run = w.jobs.get_run(run_id=resp.run_id)
    state = run.state.life_cycle_state.value if (run.state and run.state.life_cycle_state) else "PENDING"
    displayHTML(
        f"<div style='font:16px sans-serif;padding:14px;border:2px solid #66BB6A;border-radius:8px;color:#11171C'>"
        f"<b>Job RUNNING:</b> {html.escape(stage_key)} (run {run.run_id}) — state {html.escape(str(state))} — "
        f"{_run_link(run.run_page_url, 'Open run in Jobs UI')}"
        f"<div style='margin-top:6px;color:#555'>When it finishes, set <code>action=show</code> and Run all to refresh.</div></div>"
    )


def _wave_review():
    """Use a single complete read for display and comparison. Only show offers a new echo."""
    plan, wave = NXT.get("plan_run_id"), NXT.get("next_wave_id")
    if (not plan or not wave or "," in wave
            or (TARGET_SCHEMA_OVERRIDE and (not FOCUS_ROW or NXT.get("next_selector") != TARGET_SCHEMA_OVERRIDE))):
        print("No exact recommended wave. Refresh the Conductor and review again. Nothing launched.")
        return None
    try:
        scope = review.read_wave(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, plan, wave)
    except Exception as e:
        print(f"Wave review unavailable ({type(e).__name__}). Refresh the plan and review again. Nothing launched.")
        return None
    if (scope["plan_run_id"] != plan or scope["wave_id"] != wave
            or scope["bucket"] != NXT.get("next_bucket") or not scope["members"] or not scope["scope_digest"]):
        print("Wave review does not match the recommendation. Refresh the Conductor. Nothing launched.")
        return None
    if ACTION == "advance" and (dbutils.widgets.get("expected_plan_run_id") != plan
                                or dbutils.widgets.get("expected_scope_digest") != scope["scope_digest"]):
        print("Missing or changed wave review. Run action=show, review and copy both values. Nothing launched.")
        return None
    text = json.dumps(scope, ensure_ascii=False, indent=2)
    if len(text.encode("utf-8")) > 1_000_000:
        print("Wave too large to display completely. Use a smaller wave. Nothing launched.")
        return None
    print("Wave review — all members and actionable tables:\n" + text)
    if review.needs_inspection([scope]):
        print("Interrupted operation: inspect the prior run and claims before conversion. Nothing launched.")
        return None
    if not scope["actionable"]:
        print("No actionable tables. Refresh the Conductor. Nothing launched.")
        return None
    if ACTION == "show":
        print(f"wave_ids={wave}\nexpected_plan_run_id={plan}\nexpected_scope_digest={scope['scope_digest']}")
    return scope


def _reader_warning_for_next() -> str:
    """The pre-convert external-reader warning for the recommended wave (advisory; "" if none)."""
    if not NXT or not NXT.get("next_wave_id"):
        return ""
    try:
        rows = (spark.table(wave_status_fqn)
                .where((F.col("plan_run_id") == NXT.get("plan_run_id"))
                       & (F.col("wave_id") == NXT.get("next_wave_id")))
                .select("readers_undecided", "readers_fgac_required").collect())
    except Exception as e:  # noqa: BLE001 — advisory only
        return f"(external-reader counts unavailable: {type(e).__name__})"
    if not rows:
        return ""
    return cm.preconvert_reader_warning(rows[0]["readers_undecided"], rows[0]["readers_fgac_required"])


def _replan():
    # The planner rewrites the estate even when the briefing is focused on one schema.
    if not all(r and r.get("disposition") in ("ACTIVE", "NEEDS_PLAN", "FINISHED") for r in (ESTATE_NXT, NXT)):
        print("Cannot re-plan from this disposition. Inspect the current evidence. Nothing launched.")
        return
    try:
        rows = spark.sql(
            f"SELECT 1 FROM {wave_status_fqn} WHERE wave_state = 'IN_PROGRESS' OR converting > 0 LIMIT 1"
        ).collect()
    except Exception as e:
        print(f"Wave status UNKNOWN ({type(e).__name__}). Nothing launched.")
        return
    if rows and not CONFIRM_REPLAN:
        print("REFUSING re-plan: a wave is IN_PROGRESS/CONVERTING. Set confirm_replan=true to override.")
    else:
        _launch("02_wave_planner")


def _validation_filters(selector):
    # 05 applies SQL LIKE after replacing every '*' with '%'. Preserve literal names;
    # a literal '*' cannot be represented by that job's filter contract.
    parts = selector.split(".")
    if len(parts) > 2 or "*" in selector or any(not p or p != p.strip() for p in parts):
        return None
    return {key: part.replace("\\", "\\\\").replace("_", r"\_").replace("%", r"\%")
            for key, part in zip(("catalog_filter", "schema_filter"), parts)}


def _can_advance(row):
    if (not row or row.get("evidence_complete") is not True or not row.get("as_of")
            or not row.get("snapshot_id") or row.get("scope_key") != (TARGET_SCHEMA_OVERRIDE or "*")):
        return False
    kind = row.get("next_step_kind")
    if kind == cd.STEP_REPLAN:
        return row.get("disposition") in ("NOT_ASSESSED", "NEEDS_PLAN")
    return (row.get("disposition") == "ACTIVE" and kind != cd.STEP_RESUME
            and cd.job_alias_for_step(kind) and row.get("plan_run_id") and row.get("next_wave_id")
            and row.get("next_selector") and (not TARGET_SCHEMA_OVERRIDE or row["next_selector"] == TARGET_SCHEMA_OVERRIDE))


if ACTION == "show" and dbutils.widgets.get("confirm_vacuum_window") == "false":
    _vacuum_window_used = False

if ACTION == "show":
    if _can_advance(NXT) and NXT.get("next_step_kind") == cd.STEP_CONVERT:
        _wave_review()
    print("action=show — briefing re-rendered above. Nothing launched.")

elif ACTION == "advance":
    CONFIRM_EXECUTE = dbutils.widgets.get("confirm_execute") == "true"
    INCLUDE_STREAMING = dbutils.widgets.get("include_streaming") == "true"
    if (dbutils.widgets.get("action") != ACTION
            or (dbutils.widgets.get("target_schema").strip() or None) != TARGET_SCHEMA_OVERRIDE
            or (TARGET_SCHEMA_OVERRIDE and not FOCUS_ROW)):
        print("Changed or unresolved scope. Run action=show and review again. Nothing launched.")
    elif not _can_advance(NXT):
        print("No actionable recommendation. Check the briefing and refresh Conductor (08). Nothing launched.")
    elif (NXT.get("next_step_kind") != cd.STEP_CONVERT
          and (dbutils.widgets.get("expected_plan_run_id") or dbutils.widgets.get("expected_scope_digest")
               or dbutils.widgets.get("confirm_convert") == "true")):
        print("This is not a conversion step. Clear the previous review and confirmations. Nothing launched.")
    else:
        kind = NXT.get("next_step_kind")
        sel = NXT.get("next_selector")
        _wave_pin = {"plan_run_id": NXT.get("plan_run_id"), "wave_id": NXT.get("next_wave_id")}
        if kind in (cd.STEP_PREP, cd.STEP_CONVERT):
            _readers = _reader_warning_for_next()
            if _readers:
                print(f"EXTERNAL READERS (advisory, tell the reader teams before the window): {_readers}")
        if kind == cd.STEP_REPLAN and cd.row_needs_profile(NXT):
            print("Nothing profiled yet. After profiling, refresh Conductor (08).")
            _launch("00_profiler")
        elif kind == cd.STEP_REPLAN:
            _replan()
        elif kind == cd.STEP_PREP:
            if "." not in sel:
                print("Campaign needs one exact catalog.schema. Review the catalog-grain scope. Nothing launched.")
            else:
                _launch("10_campaign", {"target_schema": sel, "include_streaming": str(INCLUDE_STREAMING).lower()})
        elif kind == cd.STEP_CONVERT:
            # Never combine cached conversion approval with a fresh window confirmation.
            _scope = _wave_review()
            _vacuum_window = dbutils.widgets.get("confirm_vacuum_window")
            if not _scope:
                print("REFUSING convert without a complete matching review.")
            elif _scope["bucket"] == "streaming" and not INCLUDE_STREAMING:
                print("Streaming wave: set include_streaming=true explicitly. Nothing launched.")
            elif dbutils.widgets.get("confirm_convert") != "true":
                print("This step MUTATES (SET MANAGED). It requires confirm_convert and a separate "
                      f"window confirmation. {VACUUM_WINDOW_NOTICE} Nothing launched.")
            elif _vacuum_window != "true":
                print(f"REFUSING convert: {VACUUM_WINDOW_NOTICE} Nothing launched.")
            elif globals().get("_vacuum_window_used"):
                print("Confirmation already used. Check the prior run, run show with confirm_vacuum_window=false, "
                      "then review the scope and confirm again. Nothing launched.")
            else:
                _vacuum_window_used = True  # consume before even an ambiguous Jobs response
                _launch("04_convert", {
                    "wave_ids": _scope["wave_id"],
                    "expected_plan_run_id": _scope["plan_run_id"],
                    "expected_scope_digest": _scope["scope_digest"],
                    "confirm_compaction_paused": "true",
                    "confirm_vacuum_window": _vacuum_window,
                    "include_streaming": str(INCLUDE_STREAMING).lower(),
                })
        elif kind in (cd.STEP_FREEZE, cd.STEP_LEASE, cd.STEP_UNFREEZE):
            stage = {cd.STEP_FREEZE: "03c_freeze", cd.STEP_LEASE: "03d_lease_ownership",
                     cd.STEP_UNFREEZE: "05b_unfreeze_verify"}[kind]
            if not CONFIRM_EXECUTE:
                print(f"{stage} will run in DRY-RUN. Set confirm_execute=true to execute.")
            _launch(stage, {**_wave_pin, "confirm_execute": str(CONFIRM_EXECUTE).lower()})
        elif kind == cd.STEP_VALIDATE:
            filters = _validation_filters(sel)
            if filters:
                _launch("05_validate", filters)
            else:
                print("Cannot express the recommended validation scope exactly. Nothing launched.")
        elif kind == cd.STEP_RESHARE:
            # POST_CONVERT, reversible: re-add converted tables to their D2D shares. Respects the
            # confirm_execute gate — unconfirmed launches a DRY-RUN (prints/persists the exact
            # ALTER SHARE statements); confirmed executes + verifies + auto-closes the actions.
            if not CONFIRM_EXECUTE:
                print("Re-share will run in DRY-RUN (confirm_execute=false): it prints/persists the "
                      "exact ALTER SHARE statements and runs nothing. Set confirm_execute=true to "
                      "execute + verify + auto-close.")
            _launch("08_reshare", {
                **_wave_pin,
                "confirm_execute": str(CONFIRM_EXECUTE).lower(),
            })
        elif kind == cd.STEP_COMPAT:
            # POST_CONVERT, reversible: enable Compatibility Mode for external readers. Compat needs
            # a human storage location (empty external path) — never invented. Without one we refuse
            # to launch. With a location, respects the confirm_execute dry-run gate like re-share.
            if not (COMPAT_LOCATION or COMPAT_LOCATION_MAP):
                print("If the external readers use the UC open APIs (preferred, no second copy), mark "
                      "the items not needed: run job_08b_enable_compat with finish_action=defer, "
                      f"defer_reason=\"{cm.OPEN_APIS_REASON}\". Otherwise Compatibility Mode needs a "
                      "human storage location (an EMPTY external-location path) per table — it is "
                      "never invented. Supply compat_location_map (JSON {full_name: path}, one path "
                      "per table), or compat_location when only one table needs Compat, then "
                      "advance. Nothing launched.")
            else:
                if not CONFIRM_EXECUTE:
                    print("Enable-compat will run in DRY-RUN (confirm_execute=false): it prints/persists "
                          "the exact SET TBLPROPERTIES statement and runs nothing. Set "
                          "confirm_execute=true to execute + verify + auto-close.")
                _launch("08b_enable_compat", {
                    **_wave_pin,
                    "confirm_execute": str(CONFIRM_EXECUTE).lower(),
                    "compat_location": COMPAT_LOCATION,
                    "compat_location_map": COMPAT_LOCATION_MAP,
                })
        elif kind == cd.STEP_OPTIMIZE:
            # POST_CONVERT: turn on Predictive Optimization + automatic liquid clustering for the
            # converted wave. The guided path sends enable_po_on_convert=true (the job default stays
            # false for plain CLI runs). Respects the confirm_execute dry-run gate like re-share.
            if not CONFIRM_EXECUTE:
                print("Enable-optimization will run in DRY-RUN (confirm_execute=false): it prints/"
                      "persists the exact ALTER statements and runs nothing. Set "
                      "confirm_execute=true to execute + verify + auto-close.")
            _launch("08c_enable_optimization", {
                **_wave_pin,
                "enable_po_on_convert": "true",
                "auto_liquid_policy": "enable_eligible",
                "confirm_execute": str(CONFIRM_EXECUTE).lower(),
            })
        else:
            print(f"Unknown next_step_kind={kind!r}; nothing launched.")

elif ACTION == "advanced":
    def _manual_ledger():
        fqn = ex.freeze_ledger_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA)
        if RUNBOOK_SCOPE and "." in RUNBOOK_SCOPE:
            return ex.select_ledger_rows(spark, fqn, "catalog = ? AND schema = ?", RUNBOOK_SCOPE.split(".", 1))
        return ex.select_ledger_rows(spark, fqn, "TRUE")

    if MANUAL == "none":
        print("action=advanced but manual=none — choose a manual op "
              "(replan/rollback/cleanup/export_runbook/digest).")
    elif MANUAL == "replan":
        _replan()
    elif MANUAL in ("rollback", "cleanup"):
        # An older deployment can mutate even on what looks like a preview.
        job = "job_06_rollback" if MANUAL == "rollback" else "job_07_post_convert_cleanup"
        print(f"Nothing launched. Open {job} in Jobs and verify its mtm_recovery=cycle-v1 tag "
              "before any run. If missing, different or unverifiable, stop.")
        if MANUAL == "rollback":
            print("Provide a nonblank reason and either one exact full_name or the historical "
                  "plan_run_id and wave_id. Set recover_operation_id only for a single table "
                  "and only to the exact ID of its interrupted owner operation.\n"
                  "On the verified job, blank expected_recovery_digest means preview only. "
                  "Review the complete impact, then rerun with the same inputs and copy the "
                  "exact displayed digest into expected_recovery_digest to execute.")
        else:
            print("Use one exact full_name (catalog.schema.table), never blank. Only set "
                  "confirm_vacuum=true after the 14-day rollback window has passed. "
                  "Neither confirm_execute (grant/ownership handback) nor confirm_vacuum_window "
                  "(conversion) authorizes VACUUM.")
    elif MANUAL == "export_runbook":
        # READ-ONLY export: build the ordered runbook from the control tables and write a
        # commented .sql + .md to a UC Volume so an operator can run it outside the tool.
        # Never executes any statement; never touches user tables.
        from migration import runbook as _rb  # noqa: E402

        if not RUNBOOK_VOLUME_PATH:
            print("export_runbook requires runbook_volume_path (a UC Volume dir, e.g. "
                  "/Volumes/<cat>/<sch>/<vol>/runbook).")
        else:
            _scope_pred = ""
            if RUNBOOK_SCOPE and "." in RUNBOOK_SCOPE:
                _c, _s = RUNBOOK_SCOPE.split(".", 1)
                _scope_pred = (f" WHERE catalog = '{_c}' AND schema = '{_s}'")

            def _rows(fqn: str, pred: str = "") -> list:
                try:
                    return [r.asDict() for r in spark.sql(f"SELECT * FROM {fqn}{pred}").collect()]
                except Exception as _e:  # noqa: BLE001
                    print(f"  {fqn} unavailable ({str(_e)[:100]})")
                    return []

            _act_statuses = ", ".join(f"'{s}'" for s in ax.RUNBOOK_ACTION_STATUSES)
            _act = _rows(
                ax.actions_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA),
                (_scope_pred + (" AND" if _scope_pred else " WHERE") + f" status IN ({_act_statuses})"),
            )
            try:
                _led = _manual_ledger()
            except Exception as _e:  # noqa: BLE001
                print(f"  freeze_ledger unavailable ({str(_e)[:100]})")
                _led = []
            _blk = _rows(
                f"{MANIFEST_CATALOG}.{MANIFEST_SCHEMA}.table_manifest",
                (_scope_pred + (" AND" if _scope_pred else " WHERE") + " blockers IS NOT NULL"),
            )
            _rdr = _rows(
                f"{MANIFEST_CATALOG}.{MANIFEST_SCHEMA}.table_manifest",
                (_scope_pred + (" AND" if _scope_pred else " WHERE")
                 + f" {_rb.REDIRECT_ROWS_PREDICATE}"),
            )
            book = _rb.build_runbook(_act, _led, _blk, redirect_rows=_rdr)
            _hdr = f"Migration runbook — scope={RUNBOOK_SCOPE or 'ALL'} generated by cockpit export"
            sql_text = _rb.to_sql_script(book, header=_hdr)
            md_text = _rb.to_markdown(book, title=_hdr)

            base = RUNBOOK_VOLUME_PATH.rstrip("/")
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            tag = (RUNBOOK_SCOPE or "all").replace(".", "_")
            sql_path = f"{base}/runbook_{tag}_{stamp}.sql"
            md_path = f"{base}/runbook_{tag}_{stamp}.md"
            try:
                dbutils.fs.put(sql_path.replace("/Volumes", "dbfs:/Volumes"), sql_text, True)
                dbutils.fs.put(md_path.replace("/Volumes", "dbfs:/Volumes"), md_text, True)
            except Exception:  # noqa: BLE001
                # Volumes are POSIX-accessible on serverless/DBR; fall back to open().
                import os as _os
                _os.makedirs(base, exist_ok=True)
                with open(sql_path, "w") as _f:
                    _f.write(sql_text)
                with open(md_path, "w") as _f:
                    _f.write(md_text)
            print(f"Runbook exported ({len(book)} statement(s), read-only): {sql_path} + {md_path}")
    elif MANUAL == "digest":
        # Report missing evidence in the exported text as well as the notebook output.
        _unavailable = []
        _scope_pred = ""
        if RUNBOOK_SCOPE and "." in RUNBOOK_SCOPE:
            _c, _s = RUNBOOK_SCOPE.split(".", 1)
            _scope_pred = f" WHERE catalog = '{_c}' AND schema = '{_s}'"

        def _rows(fqn: str, pred: str = "") -> list | None:
            try:
                return [r.asDict() for r in spark.sql(f"SELECT * FROM {fqn}{pred}").collect()]
            except Exception as _e:  # noqa: BLE001
                _unavailable.append(f"{fqn} ({type(_e).__name__})")
                return None

        _act = _rows(ax.action_queue_open_view_fqn(MANIFEST_CATALOG, MANIFEST_SCHEMA), _scope_pred)
        try:
            _led = _manual_ledger()
        except Exception as _e:  # noqa: BLE001
            _unavailable.append(f"freeze_ledger ({type(_e).__name__})")
            _led = None
        _blk = _rows(
            f"{MANIFEST_CATALOG}.{MANIFEST_SCHEMA}.table_manifest",
            (_scope_pred + (" AND" if _scope_pred else " WHERE") + " blockers IS NOT NULL"),
        )
        _digest = _dg.build_digest(_act or [], _led, _blk, now=datetime.now(timezone.utc),
                                   max_freeze_age_hours=MAX_FREEZE_AGE_HOURS)
        _title = f"Migration digest — scope={RUNBOOK_SCOPE or 'ALL'}"
        if _led is not None:
            _title += f"\n  verified freezes: {sum(ex.verified_freeze(r) for r in _led)}"
        if _unavailable:
            # Keep known findings, but never present partial totals or an all-clear.
            _text = _title + "\n  UNKNOWN — incomplete digest. Unavailable: " + ", ".join(_unavailable)
            for _entry in _digest["blocking_entries"] + _digest["workload_inspection"]:
                _text += f"\n  - {_workload_scope(_entry)}: {_entry['title']}"
            for _stale in _digest["stale_freezes"]:
                _text += f"\n  - {_workload_scope(_stale)}: {_stale['op_kind']} — {_stale['reason']}"
        else:
            _text = _dg.to_text(_digest, title=_title)
        print(_text)
        if RUNBOOK_VOLUME_PATH:
            base = RUNBOOK_VOLUME_PATH.rstrip("/")
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            tag = (RUNBOOK_SCOPE or "all").replace(".", "_")
            digest_path = f"{base}/digest_{tag}_{stamp}.txt"
            try:
                dbutils.fs.put(digest_path.replace("/Volumes", "dbfs:/Volumes"), _text, True)
            except Exception:  # noqa: BLE001
                import os as _os
                _os.makedirs(base, exist_ok=True)
                with open(digest_path, "w") as _f:
                    _f.write(_text)
            print(f"Digest written (read-only): {digest_path}")
