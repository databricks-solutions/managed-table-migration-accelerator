"""Genie space payload builder — the serialized space, in code (not a bundle resource).

The Genie space used to be a DABs ``genie_spaces`` resource, but ``bundle deploy``
validated that its source tables existed and failed on a fresh workspace (the control
tables are created by later job runs). The space is now created/updated by the install-time
setup job (``job_99_setup`` / ``notebooks/99_setup.py``) via the SDK AFTER
``bootstrap.ensure_control_plane`` has created those tables empty, so there is no
deploy-time ordering problem.

This module is PURE (no Spark, no SDK): it builds the ``serialized_space`` JSON string,
matches an existing space by title, and builds the ``(method, path, body/query)`` tuples
for the space list/create/update REST calls. The setup job (stage 99) performs the thin
edge via the version-robust low-level ``w.api_client.do(...)`` primitive rather than the
SDK convenience methods (``w.genie.create_space`` / ``update_space``): those methods only
exist on newer ``databricks-sdk`` builds, and the serverless runtime ships an OLDER SDK
whose ``GenieAPI`` has no ``update_space`` — calling it raised ``AttributeError`` and the
whole best-effort Genie block was skipped, so ``genie_space_id`` never got persisted.
``api_client.do`` (already used here for the permissions PATCH) is present on every SDK
version and hits the same server-side endpoints, so it is version-independent.
"""

from __future__ import annotations

import hashlib
import json
import os
from typing import Optional

from . import authority as _authority
from . import compat as _compat
from . import metric_view as _mv

GENIE_TITLE = "External \u2192 Managed \u2014 Migration Scope"
GENIE_DESCRIPTION = "Ask about migration scope, eligibility, risks, waves, and audit history."

# ---------------------------------------------------------------------------
# Knowledge-doc registry (single source of truth for WHICH docs ship).
#
# The Genie space is grounded by a library of operator-facing Markdown docs uploaded to a UC
# volume and read by the Genie Agent (Agent mode, content search). Each topic is written once,
# in its home doc. This registry is the ONE place that lists them, with what each answers (the
# space instruction and the volume description are built from it). ``00_setup`` is
# intentionally EXCLUDED (it exists on disk but is not uploaded).
# ---------------------------------------------------------------------------
KNOWLEDGE_VOLUME = "genie_knowledge"
KNOWLEDGE_FORMAT = "md"

KNOWLEDGE_DOC_PURPOSES = (
    ("overview_and_glossary", "what the tool does, every term, the lifecycle states"),
    ("stages_and_gates", "stage order, the dry-run checks, managed location, Authorize, validation"),
    ("job_commands", "job parameters, preparation and review requirements"),
    ("planning_and_eligibility", "waves, buckets, eligibility, blockers, signals, path-based access"),
    ("freeze_streams_and_writers", "the freeze bracket, OPTIMIZE/VACUUM gates, streams, checkpoints"),
    ("finish_steps", "unfreeze, re-share, external readers, Turn on liquid clustering"),
    ("rollback_and_cleanup", "the 14-day window, rollback, day-14 cleanup"),
    ("next_step_and_operations", "what to do next, conductor, cockpits, pins, actions, the app"),
    ("reading_the_control_tables", "which control table or view answers which question"),
    ("platform_reference", "managed tables, SET MANAGED, runtime floors, known platform issues"),
    ("troubleshooting", "symptom, cause and fix"),
)
KNOWLEDGE_DOCS = tuple(name for name, _ in KNOWLEDGE_DOC_PURPOSES)

# Doc names from the earlier 30-doc library. Setup removes these files from the volume so the
# old copies never sit next to the consolidated docs (see knowledge_prune_plan).
RETIRED_KNOWLEDGE_DOCS = (
    "overview", "glossary", "lifecycle_states", "signals_reference", "architecture",
    "process_and_sequence", "waves_and_planning", "notebooks_vs_app", "estate_migration_playbook",
    "eligibility_and_blockers", "dry_run_checks", "managed_location_gate", "runtime_requirements",
    "validation_checks", "actions_and_runbook", "compaction_and_freeze", "streaming",
    "delta_sharing_and_compat", "post_convert_optimization", "external_access_and_buckets",
    "what_to_do_next", "app_navigation", "cockpit_and_conductor",
    "platform_managed_tables", "platform_set_managed", "platform_known_issues",
)
# A one-off probe file used to check that the Agent reads Markdown.
_PROBE_FILE = "zz_markdown_probe.md"
_KNOWN_FORMATS = ("md", "pdf")


def volume_fqn(manifest_catalog: str, manifest_schema: str) -> str:
    """Return the fully-qualified UC volume name for the knowledge library."""
    return f"{manifest_catalog}.{manifest_schema}.{KNOWLEDGE_VOLUME}"


def knowledge_volume_path(manifest_catalog: str, manifest_schema: str) -> str:
    """The volume path as the space's ``data_sources.volumes`` entry holds it (trailing slash)."""
    return f"/Volumes/{manifest_catalog}/{manifest_schema}/{KNOWLEDGE_VOLUME}/"


def _genie_docs_dir(repo_root: str) -> str:
    return os.path.join(repo_root, "docs", "genie")


def knowledge_doc_md_paths(repo_root: str) -> list:
    """Absolute paths to every registered knowledge doc's Markdown source."""
    d = _genie_docs_dir(repo_root)
    return [os.path.join(d, f"{name}.md") for name in KNOWLEDGE_DOCS]


def knowledge_upload_plan(repo_root: str, manifest_catalog: str, manifest_schema: str) -> list:
    """Pairs of ``(local_md_path, volume_target_path)`` for the setup-job upload edge.

    The target is the UC Volume file path ``/Volumes/<cat>/<sch>/genie_knowledge/<name>.md``.
    Pure (no SDK/IO); the actual ``w.files.upload`` is a thin edge in ``job_99_setup``.
    """
    base = knowledge_volume_path(manifest_catalog, manifest_schema)
    return [
        (local, f"{base}{name}.{KNOWLEDGE_FORMAT}")
        for name, local in zip(KNOWLEDGE_DOCS, knowledge_doc_md_paths(repo_root))
    ]


def knowledge_prune_plan(root_entries, manifest_catalog: str, manifest_schema: str) -> list:
    """Volume paths to remove so the volume root holds only the current library.

    ``root_entries`` is ``(name, is_directory)`` for each entry directly in the volume root. A
    file is removed only when its exact name is a retired doc (any known format), a current doc
    in a format no longer shipped, or the Markdown probe. Directories, names with a path, and
    every other file are never touched. Pure; the delete is a thin edge in ``job_99_setup``.
    """
    removable = {f"{n}.{ext}" for n in RETIRED_KNOWLEDGE_DOCS for ext in _KNOWN_FORMATS}
    removable |= {f"{n}.{ext}" for n in KNOWLEDGE_DOCS for ext in _KNOWN_FORMATS
                  if ext != KNOWLEDGE_FORMAT}
    removable.add(_PROBE_FILE)
    base = knowledge_volume_path(manifest_catalog, manifest_schema)
    return [f"{base}{name}" for name, is_dir in root_entries
            if not is_dir and "/" not in name and name in removable]


def should_retry_without_volume(ex: BaseException) -> bool:
    """True when a space create/update error is a 400 (a workspace without the volumes Beta).

    Only a bad-request rejection is retried without ``data_sources.volumes``; any other error
    (permissions, timeouts, not found) is reported as before, so a retry can never duplicate a
    space.
    """
    name = type(ex).__name__
    code = str(getattr(ex, "error_code", "") or "")
    return name in ("BadRequest", "InvalidParameterValue") or code in (
        "INVALID_PARAMETER_VALUE", "BAD_REQUEST", "MALFORMED_REQUEST")

# Sample questions surfaced in the space (id must be 32-char lowercase hex).
_SAMPLE_QUESTIONS = [
    ("a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
     "How many external tables are ELIGIBLE vs BLOCKED vs NEEDS_REVIEW?"),
    ("b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
     "Which tables are blocked and what are their blockers?"),
    ("c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3",
     "What is the total estimated data-copy time by size band?"),
    ("d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4",
     "How many tables are in each migration wave?"),
    ("e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5",
     "Which tables were converted in the last 7 days?"),
    ("e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6",
     "What is the migration progress (migrated vs remaining) by schema?"),
    ("e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7",
     "Which waves are still READY or IN_PROGRESS and what cluster size do they recommend?"),
    ("f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
     "What should I do next for schema cat.sch?"),
    ("f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
     "What are the open blockers for cat.sch and how do I clear each one?"),
    ("f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
     "Show the manual runbook (exact statements) for table cat.sch.tbl."),
    ("f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
     "Which waves are AWAITING_ACTIONS and what are they waiting on?"),
    ("f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5",
     "Which freezes are previews, verified or still need inspection?"),
    ("f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7",
     "Which tables can't be converted yet and what grant is missing?"),
    ("f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8",
     "Who do I need to ask for grants for wave_03?"),
    ("f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9",
     "What is the next step for each schema, and which wave does it work on?"),
    ("fafafafafafafafafafafafafafafafa",
     "Which schemas has the team pinned, and why was a pinned schema skipped?"),
]

# The two publications carry the same decision. Keep commands out of Genie, including
# commands on historical rows that predate the reviewed-launch contract.
_DECISION_COLUMNS = [
    "as_of", "snapshot_id", "plan_run_id", "scope_key", "disposition", "evidence_complete",
    "plan_finished", "remaining_reasons", "next_step_kind", "next_step_title", "next_wave_id",
    "next_bucket", "next_group_key", "next_selector", "mutates", "reversible", "directive",
    "estate_discovered_tables", "estate_ineligible_tables", "estate_remaining_tables",
    "estate_blocked_tables", "estate_converted", "resume_needed",
]

# Per-table column allow-list Genie reads. Keyed by table/view name (relative to the
# resolved catalog.schema).
_TABLE_COLUMNS = [
    ("table_manifest", [
        "full_name", "catalog", "schema", "eligibility", "blockers", "state",
        "size_band", "table_size_bytes", "est_data_copy_minutes", "est_downtime_minutes",
        "uniform_iceberg_enabled", "is_delta_shared",
        "has_external_non_databricks_writer", "needs_compatibility_mode", "has_streaming_writer",
        "has_path_based_access", "downstream_consumer_count", "has_below_floor_consumer",
        "min_consumer_dbr", "last_write_at", "last_read_at", "last_compaction_at",
        "has_recurring_compaction", "convert_window_ready", "convert_window_slack_min",
        "validation_failed", "updated_at", "operation_id", "optimize_run_at",
    ]),
    ("wave_plan", [
        "full_name", "plan_run_id", "wave_id", "wave_label", "group_key", "bucket",
        "blast_radius", "recommended_cores", "recommended_warehouse", "max_size_band",
        "planned_table_count", "planned_total_bytes", "planned_window",
    ]),
    ("comms_feed", [
        "plan_run_id", "wave_id", "full_name", "owners", "downstream_consumers",
        "est_downtime_minutes", "recommended_cores", "recommended_warehouse",
        "max_size_band", "planned_window",
    ]),
    ("migration_progress", [
        "catalog", "schema", "total_tables", "migrated_tables", "remaining_tables",
        "blocked", "pct_migrated", "pct_validated",
    ]),
    ("wave_status", [
        "plan_run_id", "wave_id", "wave_order", "bucket", "wave_label", "wave_state",
        "total_tables", "dry_run_ok", "converting", "converted", "validated", "cleaned",
        "blocked", "rolled_back", "converted_external", "dropped", "remaining_tables", "open_actions",
        "open_blocking", "open_pre_convert", "open_post_convert", "open_post_convert_holding",
        "deferred_post_convert", "open_reshare", "open_compat", "fully_migrated", "optimize_pending", "po_declined_tables", "ready_now_count",
        "recommended_cores", "recommended_warehouse", "plan_stale", "flags_outranking",
        "readers_undecided", "readers_fgac_required",
    ]),
    (_compat.EXTERNAL_READER_READINESS_VIEW, [
        "full_name", "catalog", "schema", "state", "reader_readiness", "action_key",
        "action_status", "resolution",
    ]),
    ("audit_log", [
        "full_name", "action", "phase", "from_state", "to_state", "operator", "created_at", "start_time", "end_time",
    ]),
    # A closed or re-opened row can disappear from the open views. Only read the change clocks here.
    ("migration_actions", ["updated_at"]),
    ("freeze_ledger", ["updated_at"]),
    ("action_queue_open", [
        "action_key", "action_kind", "full_name", "catalog", "schema", "table_name",
        "scope", "phase", "blocking", "status", "title", "detail", "remediation_sql",
        "remediation_api", "owner", "assignee", "plan_run_id", "wave_id",
    ]),
    ("action_summary", [
        "catalog", "schema", "action_kind", "total", "open", "in_progress", "done",
        "obsolete", "deferred", "open_blocking",
    ]),
    ("freeze_ledger_open", [
        "ledger_key", "op_kind", "full_name", "catalog", "schema", "table_name",
        "target_kind", "target_id", "prior_pause_status", "prior_po_enabled",
        "trigger_type", "checkpoint_location", "plan_run_id", "wave_id", "dry_run",
        "status", "frozen_at", "verified_at", "restore_started_at", "restore_verified_at", "restart_id",
    ]),
    ("migration_runbook", [
        "phase", "phase_rank", "blocking", "scope", "catalog", "schema", "full_name",
        "source_kind", "item_kind", "title", "statement", "status", "plan_run_id", "wave_id",
    ]),
    ("migration_next_actions", [
        *_DECISION_COLUMNS, "prev_summary", "next_selector_kind", "next_job_alias",
        "readiness_evaluated", "eta_copy_min", "max_downtime_min", "recommended_warehouse",
        "recommended_cores", "remaining_tables", "ready_now_tables", "min_slack_min",
        "downstream_count", "owners", "needs_streaming_restart", "needs_reshare",
        "needs_compat", "below_floor_consumers", "blockers_summary",
        "next_next_preview", "focus_pins", "pin_applied_scope",
    ]),
    ("migration_next_actions_by_scope", [
        *_DECISION_COLUMNS, "scope_status", "wave_index", "wave_count", "held_streaming_waves",
        "rolled_back_waves", "held_review_tables", "held_blocked_tables", "unplanned_tables",
        "plan_stale_waves", "pin_rank", "estate_total_tables", "estate_migrated_tables",
        "estate_validated_tables",
    ]),
    # --- Correctness gates (item 1) ------------------------------------------
    ("validation_results", [
        "full_name", "catalog", "schema", "check_num", "check_name", "status",
        "detail", "overall_state", "validated_at",
    ]),
    ("location_map", [
        "scope_type", "scope_name", "managed_location", "region", "cloud",
        "resolution_status", "resolution_note", "updated_at",
    ]),
    ("wave_gate_latest", [
        "evaluated_at", "gate_kind", "plan_run_id", "wave_id", "catalog", "schema",
        "verdict", "passed", "reason", "item_count", "selector", "source",
    ]),
    # --- Operational surfaces (item 4) ---------------------------------------
    ("ownership_ledger", [
        "full_name", "catalog", "schema", "table_name", "op_kind", "scope",
        "prior_owner", "new_owner", "dry_run", "status", "leased_at", "restored_at",
        "plan_run_id", "wave_id", "notes",
        "securable_type", "securable_name", "privilege", "grantee", "prior_held", "added",
        "granted_at", "revoked_at",
    ]),
    (_authority.CONVERT_AUTHORITY_TABLE, [
        "full_name", "catalog", "schema", "table_name", "actor", "status", "basis", "basis_via",
        "missing", "grant_sql", "grant_requests", "self_grantable", "metastore_admin",
        "table_owner", "schema_owner", "catalog_owner", "reason", "reads_ok", "source",
        "plan_run_id", "wave_id", "evaluated_at",
    ]),
    ("compaction_sources", [
        "full_name", "catalog", "schema", "actor_kind", "actor_name", "operation_class",
        "last_compaction_at", "compaction_count", "is_recurring", "confidence", "notes",
    ]),
    ("wave_parallel_groups", [
        "plan_run_id", "wave_id", "wave_order", "bucket", "batch_id", "batch_order",
        "parallel_degree", "blocked_from_parallel", "conflict_reason", "table_count",
        "recommended_warehouse",
    ]),
    ("stage_run_ledger", [
        "stage", "status", "plan_run_id", "wave_id", "selector", "principal",
        "tables_targeted", "tables_converted", "tables_failed", "tables_skipped",
        "no_op", "started_at", "finished_at",
    ]),
    ("coverage_report", [
        "workspace_id", "latest_run_id", "started_at", "finished_at", "discovery_source",
        "catalogs_visible", "catalogs_scanned", "catalogs_unscanned",
        "tables_discovered_latest_run", "manifest_tables", "manifest_blocked",
        "coverage_disclaimer",
    ]),
]

_INSTRUCTION_ID = "f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6"


def _instruction_content(include_metric_view: bool = True) -> list:
    content = [
        "This space answers questions about a Unity Catalog EXTERNAL \u2192 MANAGED table migration. ",
        "It is READ-ONLY: explain status and what to do; a human runs conversions from the deployed jobs.\n",
        "table_manifest is the control table: eligibility is one of ELIGIBLE, BLOCKED, NEEDS_REVIEW; ",
        "state tracks lifecycle (DISCOVERED, ASSESSED, DRY_RUN_OK, CONVERTING, CONVERTED, VALIDATED, ",
        "ROLLED_BACK, CLEANED). blockers is a text list of blocker codes.\n",
        "wave_plan holds ONLY the CURRENT plan generation, identified by plan_run_id (a re-plan overwrites it). ",
        "It sequences tables into waves and stamps per-wave sizing (recommended_cores, recommended_warehouse, ",
        "max_size_band, planned_table_count, planned_total_bytes). Require one nonblank plan_run_id across ",
        "ALL plan rows; mixed or missing ids are invalid. An empty plan has NULL identity.\n",
        "migration_progress is a view with one row per catalog.schema. wave_status is a view with one row per ",
        "(plan_run_id, wave_id); its wave_state is one of PLANNED, READY, AWAITING_ACTIONS, IN_PROGRESS, BLOCKED, ",
        "DONE, ROLLED_BACK. AWAITING_ACTIONS means the tables are data-ready but open PRE/POST_CONVERT actions ",
        "remain; a fully-migrated wave (fully_migrated = true) also reads AWAITING_ACTIONS, not DONE, while ",
        "open_post_convert_holding > 0 (restarts / re-share / Compat still owed) or optimize_pending is true. ",
        "Use these views for plan progress, never to infer completion or select a next step.\n",
        "wave_status.plan_stale (boolean) with flags_outranking (count) is a PLAN-DRIFT signal: true when a ",
        "member's live manifest flag (streaming / compatibility / delta-shared) now outranks the wave's planned ",
        "bucket. Treat this recommendation as UNKNOWN; inspect the drift and refresh the evidence.\n",
        "action_queue_open is the OPEN work queue (papercuts/blockers): action_kind, phase (PRE_CONVERT or ",
        "POST_CONVERT), blocking (true = it gates the convert), status, and owner/assignee. action_summary rolls ",
        "actions up per catalog.schema.action_kind.\n",
        "migration_runbook is the one place that gives the EXACT manual statement to run for each open item, ",
        "phase-ordered (phase_rank 0 pre, 1 convert, 2 post) and blocking-first. Quote a verified manual remedy ",
        "VERBATIM as read-only guidance, never as a substitute for a missing recommendation or recovery review.\n",
        "freeze_ledger_open shows recorded workload obligations. PLANNED is not a pause. FREEZE_PENDING, ",
        "RESTORE_PENDING, FAILED or unverified effects need inspection, not a retry.\n",
        "For next steps and completion use ONLY the conductor disposition. Use the example queries: first take ",
        "the unique latest as_of of migration_next_actions (scope_key='*'), require snapshot_id, ",
        "evidence_complete=true and the current plan_run_id (NULL only without a plan). Never fall back. ",
        "For focus, require exactly one migration_next_actions_by_scope row for that scope_key with the same ",
        "snapshot_id, as_of and null-safe plan_run_id and its own complete evidence. Missing, tied, unreadable, ",
        "legacy, inconsistent or stale evidence, including later assessments, action or ledger updates, ",
        "material audits, changed optimization obligations or a missing requested result, ",
        "means UNKNOWN: refresh Conductor (08). No directive, command, completion claim or inferred step.\n",
        "Report snapshot_id, plan_run_id, as_of, scope, disposition and ALL remaining_reasons (JSON). ",
        "NOT_ASSESSED: profile first. ",
        "EMPTY: assessed, no active tables. NEEDS_PLAN: eligible unplanned work. ACTIVE: explain only the ",
        "selected directive and wave. REVIEW: explain held/blocked, rolled-back, streaming or other work; ",
        "no launch. Only FINISHED means complete for that scope; plan_finished alone, done, 100%, a green run ",
        "or an empty queue never proves it. Keep legitimate advisory deferrals visible but non-holding.\n",
        "RECOVERY or legacy resume: inspect the operation owner, live state and audit; no automatic resume ",
        "or relaunch command. Streaming opt-in controls starting conversion, never owed VALIDATION or ",
        "PENDING_RESTART. Never supply a conversion command or infer approval. A human must review the exact ",
        "wave and digest, check deployment support and independently confirm maintenance and the VACUUM window. ",
        "Conversion (including UniForm), rollback and post-window VACUUM require DBR 17.3 LTS+ or Serverless.\n",
        "migration_next_actions.next_job_alias names the app-facing operator job the recommendation targets; a NULL ",
        "alias means navigate-only (there is no job to fire \u2014 e.g. actions/blocked/done), NOT 'unknown'. enable_compat ",
        "is the EXTERNAL READERS step (ENABLE_COMPAT = decide how external readers connect): recommend the UC open ",
        "APIs FIRST (Delta clients via the Unity REST API, Iceberg clients via the Iceberg REST catalog \u2014 one managed ",
        "copy, no second copy), recorded as finish_action=defer with defer_reason ",
        f"'{_compat.OPEN_APIS_REASON}'. Compatibility Mode is the fallback only for a reader that cannot use them, ",
        "and it needs a human-supplied compat_location, so treat that path as dry-run-only until a location is ",
        "given. A DEFERRED ENABLE_COMPAT whose resolution is 'deferred: <that reason>' means NOT NEEDED (readers use ",
        "the open APIs), never pending work. readiness_evaluated is advisory; job_04_convert checks live gates.\n",
        "For focus, scope_key is normally catalog.schema. The estate_* totals in that table are scope totals. ",
        "scope_status, wave_index and wave_count are context, not a disposition.\n",
        "Team priorities: migration_next_actions.focus_pins (JSON array on the latest row) is the team's ordered pin ",
        "list, each {scope_key, rank, status, operator, reason, pinned_at}; status applied = this pin chose the ",
        "recommendation, waiting = work already in flight (or a higher pin) goes first, in_flight = the work in ",
        "flight is this pinned schema's own wave, skipped_blocked / ",
        "skipped_held / needs_replan / not_in_plan = skipped and why, done = cleared automatically because the schema ",
        "finished. pin_applied_scope names the pinned schema that chose the latest recommendation (NULL = none). ",
        "Pins only reorder the recommendation after in-flight work; they never skip or change a gate.\n",
        f"{_compat.EXTERNAL_READER_READINESS_VIEW} gives each table's PRE-CONVERT external-reader state ",
        f"(reader_readiness: {_compat.READER_UNDECIDED}, {_compat.READER_FGAC_REQUIRED}, ",
        f"{_compat.READER_OPEN_APIS}, {_compat.READER_COMPAT_ON}); wave_status.readers_undecided and ",
        "readers_fgac_required count the not-yet-migrated members in each. BEFORE you describe or recommend a ",
        "convert for a wave, schema, or batch where either count is > 0, WARN the user first and ask them to ",
        "confirm the reader teams were told: readers that use a storage path stop at convert. ",
        f"{_compat.READER_UNDECIDED} means no decision is recorded: move those readers to the UC open APIs ",
        "before the window (Unity REST reads external tables too), or plan Compatibility Mode. ",
        f"{_compat.READER_FGAC_REQUIRED} means the table has row filters or column masks: Compatibility Mode and ",
        "credential vending cannot serve it, and those readers stop at convert. Their exit is cross-engine ABAC ",
        f"AFTER convert, on a managed table with catalog commits (DBR {_compat.CATALOG_COMMITS_MIN_DBR}+). Never ",
        "say these readers have no remedy, and never say Compatibility Mode fixes them. The warning is advisory: ",
        "it never holds a wave and no job gates on it.\n",
        "audit_log is the append-only history of CONVERT/ROLLBACK/CLEANUP/VALIDATE actions and carries plan_run_id ",
        "and wave_id for conversions. A historical SUCCESS is not proof of current state, validation or restart.\n",
        "Sizes are in bytes; times are in minutes. EPISTEMIC RULE: a NULL or absent signal is never 'safe' or ",
        "'inactive' \u2014 say 'no evidence', never 'no streaming'/'no compaction'/'safe to convert'.\n",
        "validation_results is the per-check POST-CONVERT validation detail (check_num, check_name, status ",
        "PASS/FAIL/WARN, detail, overall_state) \u2014 use it to answer 'why did validation fail for table X'.\n",
        "location_map resolves the effective MANAGED location per scope (scope_type CATALOG/SCHEMA/METASTORE). ",
        "resolution_status='OK' with a NULL managed_location is a CONFIRMED absence (the convert gate blocks with ",
        "no_managed_location); resolution_status='ERROR' means 'could not resolve' \u2014 never read ERROR as 'no location'.\n",
        "wave_gate_latest is the LATEST convert-gate verdict per (plan_run_id, wave_id, gate_kind): passed, verdict, ",
        "and reason explain WHY a wave is gated. It is advisory context; job_04_convert re-checks at mutation time.\n",
        f"{_authority.CONVERT_AUTHORITY_TABLE} says whether the convert identity (actor, the convert job's run_as) ",
        "may SET MANAGED each table. To convert, it needs USE CATALOG and USE SCHEMA, ownership or MANAGE on the ",
        "table, its schema or its catalog (direct, inherited, or through a group), and SELECT and MODIFY unless it ",
        "owns the table. Ownership never changes: Authorize (job_03d_lease_ownership) grants only what is missing ",
        "and cleanup revokes it. Read only the row with the latest evaluated_at per full_name. status is ",
        f"{_authority.STATUS_AUTHORIZED} (can convert), {_authority.STATUS_SELF_AUTHORIZABLE} (Authorize can grant ",
        f"the rest itself), {_authority.STATUS_NEEDS_GRANT} (someone else must grant it) or ",
        f"{_authority.STATUS_UNKNOWN} (the facts could not be read). A table still to convert with no row is ",
        "not checked yet and blocks the convert, like any status other than AUTHORIZED. basis names what already ",
        "satisfies ownership-or-MANAGE (basis_via is the group it comes through); missing lists what is not held; ",
        "grant_sql is the exact GRANT list. Relay reason and each grant_requests[].ask_text VERBATIM: they already ",
        "name who can grant it (grant_requests[].grantors) \u2014 never name a grantor yourself. job_04_convert ",
        "re-checks live and stops before any change.\n",
        "ownership_ledger records each Authorize grant (op_kind GRANT, status PLANNED/GRANTED/REVOKED/FAILED). Only ",
        "a row with added=true is revoked at cleanup; prior_held=true means the privilege was already held. A ",
        "dry_run=true row is a PREVIEW. Rows with op_kind LEASE (status LEASED/RESTORED) are legacy ownership ",
        "changes from before convert authority, restored at cleanup.\n",
        "compaction_sources attributes OPTIMIZE/VACUUM to an actor (actor_kind JOB/PIPELINE/NOTEBOOK/USER/",
        "PREDICTIVE_OPTIMIZATION, operation_class COMPACTION/VACUUM, is_recurring); it feeds freeze decisions. ",
        "Absence of a row is 'no evidence', never 'no compaction'.\n",
        "wave_parallel_groups colors the current plan's waves into parallel-safe batches (batch_id, batch_order, ",
        "parallel_degree, blocked_from_parallel, conflict_reason) for the bulk campaign.\n",
        "stage_run_ledger is the append-only history of convert/campaign RUNS (stage, status, tables_targeted, ",
        "tables_converted, tables_failed, no_op). Use it for recent runs, not proof every target passed. ",
        "Check the original operation receipts; if unavailable say the outcome is unknown.\n",
        "coverage_report is the profiler self-diagnostic: catalogs_visible vs catalogs_scanned (catalogs_unscanned) ",
        "plus coverage_disclaimer \u2014 'no evidence' of coverage is never 'the whole estate was scanned'.\n",
        "For deeper 'what does this mean' / 'what do I do next' / 'why is this stuck' questions, consult the ",
        "attached knowledge documents and cite them; combine that guidance with the live tables above. ",
        "Each topic is written once, in its home doc: ",
        "; ".join(f"{name}.md ({purpose})" for name, purpose in KNOWLEDGE_DOC_PURPOSES) + ".",
    ]
    if include_metric_view:
        content.append(
            "\nFor estate-wide totals and rollups (counts by eligibility/state, total bytes, estimated copy "
            "minutes), prefer the migration_metrics METRIC VIEW: query measures with MEASURE(`<measure>`) grouped "
            "by dimensions (e.g. `Eligibility`, `Schema`, `Lifecycle State`), never SELECT * from it. Measures: "
            "Table Count, Eligible Tables, Blocked Tables, Needs Review Tables, Converted Tables, Validated "
            "Tables, Total Size Bytes, Estimated Copy Minutes."
        )
    return content


def _plan_sql(t):
    """An empty plan has one NULL identity. A malformed generation returns no row."""
    return (f"SELECT MIN(plan_run_id) AS plan_run_id FROM {t('wave_plan')}\n"
            "  HAVING COUNT(*) = 0 OR (COUNT(*) = COUNT(plan_run_id) AND COUNT(DISTINCT plan_run_id) = 1\n"
            "    AND MIN(plan_run_id) <> '' AND MIN(plan_run_id) = TRIM(MIN(plan_run_id)))")


def _decision_filter(alias):
    """Only relay supported decisions. No row means unknown, not an invitation to infer one."""
    return f"""{alias}.evidence_complete = TRUE AND {alias}.plan_finished IS NOT NULL
    AND ({alias}.plan_finished = FALSE OR {alias}.plan_run_id IS NOT NULL)
    AND {alias}.resume_needed = FALSE AND TRIM({alias}.directive) <> ''
    AND instr({alias}.remaining_reasons, '"INCOMPLETE_EVIDENCE"') = 0
    AND instr({alias}.remaining_reasons, '"STALE_MEMBERSHIP"') = 0
    AND ({alias}.next_wave_id IS NULL OR EXISTS (
      SELECT 1 FROM plan_waves w WHERE w.wave_id = {alias}.next_wave_id AND w.bucket = {alias}.next_bucket
        AND w.group_key = {alias}.next_group_key AND w.group_key = {alias}.next_selector))
    AND ({alias}.next_step_kind <> 'optimize' OR EXISTS (
      SELECT 1 FROM finish f WHERE f.wave_id = {alias}.next_wave_id AND f.group_key = {alias}.next_group_key
        AND f.pending AND f.unstamped > 0))
    AND ({alias}.disposition NOT IN ('FINISHED','EMPTY') OR (
      ({alias}.scope_key = '*' OR EXISTS (SELECT 1 FROM finish f WHERE f.group_key = {alias}.scope_key))
      AND NOT EXISTS (SELECT 1 FROM finish f WHERE ({alias}.scope_key = '*' OR f.group_key = {alias}.scope_key)
        AND (NOT f.complete OR f.unstamped > 0))))
    AND (
      ({alias}.disposition = 'REVIEW' AND {alias}.next_step_kind IN ('blocked','actions')
          AND json_array_length({alias}.remaining_reasons) > 0)
      OR ({alias}.next_step_kind = 'replan' AND {alias}.next_wave_id IS NULL AND (
          ({alias}.disposition = 'NOT_ASSESSED' AND {alias}.plan_run_id IS NULL
              AND {alias}.estate_discovered_tables = 0 AND {alias}.remaining_reasons = '["NOT_ASSESSED"]')
          OR ({alias}.disposition = 'NEEDS_PLAN' AND json_array_length({alias}.remaining_reasons) > 0
              AND instr({alias}.remaining_reasons, '"UNPLANNED"') > 0)))
      OR ({alias}.disposition = 'ACTIVE' AND {alias}.plan_finished = FALSE AND TRIM({alias}.next_wave_id) <> ''
          AND {alias}.next_step_kind IN ('prep','freeze','lease','convert','validate','unfreeze','reshare','compat','optimize')
          AND json_array_length({alias}.remaining_reasons) > 0
          AND instr({alias}.remaining_reasons, '"' || CASE {alias}.next_step_kind
              WHEN 'validate' THEN 'VALIDATION' WHEN 'unfreeze' THEN 'PENDING_RESTART'
              WHEN 'lease' THEN 'AUTHORIZE' ELSE upper({alias}.next_step_kind) END || '"') > 0)
      OR ({alias}.next_step_kind = 'done' AND {alias}.next_wave_id IS NULL AND {alias}.remaining_reasons = '[]'
          AND {alias}.estate_remaining_tables = 0 AND {alias}.estate_converted = 0
          AND {alias}.estate_blocked_tables = 0 AND {alias}.estate_ineligible_tables = 0
          AND (({alias}.disposition = 'EMPTY' AND {alias}.estate_discovered_tables = 0)
               OR ({alias}.disposition = 'FINISHED' AND {alias}.estate_discovered_tables > 0
                   AND {alias}.plan_finished = TRUE))))"""


def _publication_sql(t):
    # Filter AFTER choosing the newest observation. No stepping back across a failed run.
    return f"""WITH generation AS (
  {_plan_sql(t)}
), plan_waves AS (
  SELECT p.plan_run_id, p.wave_id, p.group_key, p.bucket, COUNT(*) AS member_count,
    COUNT(CASE WHEN m.state = 'DROPPED' THEN 1 END) AS dropped_count,
    COUNT(CASE WHEN m.state IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL') THEN 1 END) AS planned_terminal,
    COUNT(m.state) = COUNT(*) AND COUNT(p.planned_table_count) = COUNT(*)
      AND MIN(p.planned_table_count) = COUNT(*) AND MAX(p.planned_table_count) = COUNT(*)
      -- The plan's own catalog/schema must match byte-for-byte; group_key is the catalog or catalog.schema.
      AND COUNT(CASE WHEN HEX(p.catalog) = HEX(m.catalog) AND HEX(p.`schema`) = HEX(m.`schema`)
        AND (HEX(p.group_key) = HEX(m.catalog) OR HEX(p.group_key) = HEX(m.catalog || '.' || m.`schema`))
        THEN 1 END) = COUNT(*) AS intact,
    COUNT(CASE WHEN m.state <> 'DROPPED' AND m.optimize_run_at IS NULL THEN 1 END) AS unstamped,
    COUNT(CASE WHEN m.state IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL','DROPPED')
      AND m.operation_id IS NULL THEN 1 END) = COUNT(*) AS settled
  FROM {t('wave_plan')} p LEFT JOIN {t('table_manifest')} m ON p.full_name = m.full_name
    AND HEX(p.full_name) = HEX(m.full_name)
  GROUP BY p.plan_run_id, p.wave_id, p.group_key, p.bucket
), finish AS (
  SELECT w.wave_id, w.group_key, w.unstamped, v.wave_id AS matched_wave,
    CASE WHEN w.settled AND v.open_post_convert_holding = 0 AND v.open_reshare = 0 AND v.open_compat = 0
      AND v.wave_state = 'DONE' AND v.optimize_pending = FALSE THEN TRUE ELSE FALSE END AS complete,
    w.settled AND v.open_post_convert_holding = 0 AND v.open_reshare = 0 AND v.open_compat = 0
      AND v.wave_state = 'AWAITING_ACTIONS' AND v.fully_migrated AND v.optimize_pending AS pending
  FROM plan_waves w LEFT JOIN {t('wave_status')} v
    ON v.plan_run_id = w.plan_run_id AND v.wave_id = w.wave_id AND v.bucket = w.bucket AND v.plan_stale = FALSE
    AND w.intact AND w.dropped_count = v.dropped AND w.member_count = v.total_tables + v.dropped
    AND TRIM(w.wave_id) <> '' AND TRIM(w.group_key) <> '' AND TRIM(w.bucket) <> ''
), latest AS (
  SELECT * FROM {t('migration_next_actions')}
  WHERE as_of IS NULL OR as_of = (SELECT MAX(as_of) FROM {t('migration_next_actions')})
), manifest_names AS (
  -- UTF-8 hex of Python strip characters, delimited for exact component-edge checks.
  SELECT full_name, catalog, `schema`, table_name, state, updated_at, operation_id, optimize_run_at,
    ' 09 0A 0B 0C 0D 1C 1D 1E 1F 20 C285 C2A0 E19A80 E28080 E28081 E28082 E28083 E28084 E28085 '
      || 'E28086 E28087 E28088 E28089 E2808A E280A8 E280A9 E280AF E2819F E38080 ' AS whitespace
  FROM {t('table_manifest')}
), inventory AS (
  SELECT COUNT(CASE WHEN state <> 'DROPPED' THEN 1 END) AS active_count, MAX(updated_at) AS last_changed,
    COUNT(operation_id) AS claims, MAX(optimize_run_at) AS last_optimization,
    COUNT(CASE WHEN state IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL') THEN 1 END) AS terminal_count,
    COUNT(CASE WHEN state IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL') AND optimize_run_at IS NOT NULL THEN 1 END) AS finished_count
  FROM manifest_names
  -- Check even dropped and unplanned identities. Fold case only to detect collisions.
  HAVING COUNT(state) = COUNT(*) AND COUNT(DISTINCT CASE
    WHEN HEX(full_name) = HEX(catalog || '.' || `schema` || '.' || table_name)
      AND catalog <> '' AND `schema` <> '' AND table_name <> ''
      AND INSTR(catalog, '.') = 0 AND INSTR(`schema`, '.') = 0 AND INSTR(table_name, '.') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(catalog, 1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(catalog, -1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(`schema`, 1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(`schema`, -1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(table_name, 1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(table_name, -1, 1)) || ' ') = 0
    THEN LOWER(full_name) END) = COUNT(*)
), profiles AS (
  SELECT MAX(finished_at) AS last_profile FROM {t('coverage_report')}
), changes AS (
  SELECT (SELECT MAX(updated_at) FROM {t('migration_actions')}) AS last_action,
         (SELECT MAX(updated_at) FROM {t('freeze_ledger')}) AS last_freeze,
         MAX(created_at) AS last_audit, MAX(start_time) AS last_started, MAX(end_time) AS last_ended
  FROM {t('audit_log')}
  WHERE action IN ('LIFECYCLE_CLAIM','CONVERT','VALIDATE','ROLLBACK','CLEANUP','RECONCILE',
    'FREEZE','UNFREEZE','STOP_STREAM','RESTART_STREAM','SKIP_DELETED_JOB','RESHARE','ENABLE_COMPAT',
    'DEFER_ACTION','REOPEN_ACTION','ENABLE_PREDICTIVE_OPTIMIZATION','ENABLE_AUTO_LIQUID','RETIRE_MAINTENANCE_JOB',
    'PATH_ACCESS_CLEAN','PATH_REDIRECT_OPT_IN','PATH_REDIRECT_REVOKE','PATH_REDIRECT_OPT_IN_LAPSED',
    'GRANT_PRIVILEGE','REVOKE_PRIVILEGE','LEASE_OWNERSHIP','RESTORE_OWNERSHIP','PIN_SCOPE','UNPIN_SCOPE','MOVE_PIN','CLEAR_PINS')
), estate AS (
  SELECT n.* FROM latest n JOIN generation g ON n.plan_run_id <=> g.plan_run_id
  CROSS JOIN inventory CROSS JOIN profiles CROSS JOIN changes
  WHERE (SELECT COUNT(*) FROM latest) = 1 AND n.as_of IS NOT NULL
    AND n.scope_key = '*' AND TRIM(n.snapshot_id) <> ''
    AND n.estate_discovered_tables = active_count
    AND (last_changed IS NULL OR last_changed <= n.as_of)
    AND (last_profile IS NULL OR last_profile <= n.as_of)
    AND (last_action IS NULL OR last_action <= n.as_of) AND (last_freeze IS NULL OR last_freeze <= n.as_of)
    AND (last_optimization IS NULL OR last_optimization <= n.as_of)
    AND (last_audit IS NULL OR last_audit <= n.as_of) AND (last_started IS NULL OR last_started <= n.as_of)
    AND (last_ended IS NULL OR last_ended <= n.as_of)
    AND (n.disposition NOT IN ('FINISHED','EMPTY') OR (claims = 0 AND active_count = finished_count))
    AND NOT EXISTS (SELECT full_name FROM {t('wave_plan')} GROUP BY full_name HAVING COUNT(*) <> 1)
    AND (g.plan_run_id IS NULL OR terminal_count = (SELECT SUM(planned_terminal) FROM plan_waves))
    AND (SELECT COUNT(*) FROM plan_waves) = (SELECT COUNT(*) FROM {t('wave_status')})
    AND NOT EXISTS (SELECT wave_id FROM finish GROUP BY wave_id HAVING COUNT(*) <> 1 OR COUNT(matched_wave) <> 1)
    AND {_decision_filter('n')}
)"""


def _example_sqls(t) -> list:
    """Curated example question -> SQL, with identifiers bound to ``t(name)``."""
    publication = _publication_sql(t)
    decision = ", ".join(_DECISION_COLUMNS)
    return [
        {
            "id": "07070707070707070707070707070707",
            "question": ["What is the total estimated data-copy time by size band?"],
            "sql": [
                "SELECT COALESCE(size_band, 'unknown') AS size_band,\n",
                "  COUNT(*) AS tables,\n",
                "  ROUND(SUM(COALESCE(est_data_copy_minutes, 0)), 1) AS total_copy_minutes\n",
                f"FROM {t('table_manifest')}\n",
                "GROUP BY COALESCE(size_band, 'unknown')\n",
                "ORDER BY total_copy_minutes DESC",
            ],
        },
        {
            "id": "08080808080808080808080808080808",
            "question": ["Which tables were converted in the last 7 days?"],
            "sql": [
                "SELECT full_name, end_time\n",
                f"FROM {t('audit_log')}\n",
                "WHERE action = 'CONVERT' AND phase = 'SUCCESS'\n",
                "  AND end_time >= date_sub(current_timestamp(), 7)\n",
                "ORDER BY end_time DESC",
            ],
        },
        {
            "id": "09090909090909090909090909090909",
            "question": ["What is the migration progress (migrated vs remaining) by schema?"],
            "sql": [
                "SELECT catalog, schema, total_tables, migrated_tables, remaining_tables,\n",
                "  blocked, pct_migrated, pct_validated\n",
                f"FROM {t('migration_progress')}\n",
                "ORDER BY remaining_tables DESC",
            ],
        },
        {
            "id": "10101010101010101010101010101010",
            "question": ["Which waves are still READY or IN_PROGRESS and what cluster size do they recommend?"],
            "sql": [
                "SELECT plan_run_id, wave_id, wave_state, total_tables, remaining_tables,\n",
                "  recommended_cores, recommended_warehouse\n",
                f"FROM {t('wave_status')}\n",
                "WHERE wave_state IN ('READY', 'IN_PROGRESS')\n",
                "ORDER BY wave_order",
            ],
        },
        {
            "id": "11111111111111111111111111111111",
            "question": ["What are the open blockers for a schema and how do I clear each one?"],
            "sql": [
                "SELECT full_name, phase, action_kind, blocking, title, ",
                "COALESCE(remediation_sql, remediation_api) AS remediation\n",
                f"FROM {t('action_queue_open')}\n",
                "WHERE catalog = :catalog AND schema = :schema\n",
                "ORDER BY blocking DESC, phase, full_name",
            ],
        },
        {
            "id": "12121212121212121212121212121212",
            "question": ["Show the manual runbook (exact statements) for a table."],
            "sql": [
                "SELECT phase, blocking, source_kind, item_kind, title, statement\n",
                f"FROM {t('migration_runbook')}\n",
                "WHERE full_name = :full_name\n",
                "ORDER BY phase_rank, blocking DESC",
            ],
        },
        {
            "id": "13131313131313131313131313131313",
            "question": ["Which waves are AWAITING_ACTIONS and what are they waiting on?"],
            "sql": [
                "SELECT plan_run_id, wave_id, wave_order, fully_migrated, open_pre_convert, open_post_convert, ",
                "open_post_convert_holding, optimize_pending, open_blocking, remaining_tables\n",
                f"FROM {t('wave_status')}\n",
                "WHERE wave_state = 'AWAITING_ACTIONS'\n",
                "ORDER BY wave_order",
            ],
        },
        {
            "id": "14141414141414141414141414141414",
            "question": ["Which freezes are previews, verified or still need inspection?"],
            "sql": [
                "SELECT full_name, op_kind, status, dry_run, trigger_type, frozen_at, verified_at, restore_started_at\n",
                f"FROM {t('freeze_ledger_open')}\n",
                "ORDER BY status, full_name",
            ],
        },
        {
            "id": "15151515151515151515151515151515",
            "question": ["What is the recommended next step right now?"],
            "sql": [
                publication, f"\nSELECT {decision} FROM estate",
            ],
        },
        {
            "id": "3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a",
            "question": ["What is the next step for each schema, and which wave does it work on?"],
            "sql": [
                publication, ", scoped AS (\n",
                "  SELECT s.*, e.snapshot_id AS estate_snapshot, e.plan_run_id AS estate_plan,\n",
                "         COUNT(*) OVER (PARTITION BY s.scope_key) AS copies\n",
                f"  FROM {t('migration_next_actions_by_scope')} s JOIN estate e ON s.as_of = e.as_of\n",
                ")\n",
                f"SELECT {decision}, scope_status, wave_index, wave_count, pin_rank, unplanned_tables, held_streaming_waves\n",
                "FROM scoped r WHERE copies = 1 AND TRIM(scope_key) NOT IN ('', '*')\n",
                "  AND plan_stale_waves = 0\n",
                "  AND snapshot_id = estate_snapshot AND (plan_run_id <=> estate_plan)\n",
                "  AND (next_wave_id IS NULL OR (next_selector = scope_key AND next_group_key = scope_key))\n",
                f"  AND {_decision_filter('r')}\n",
                "ORDER BY pin_rank NULLS LAST, scope_key",
            ],
        },
        {
            "id": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b",
            "question": ["Which schemas has the team pinned, and what is each pin's status?"],
            "sql": [
                publication, "\n",
                "SELECT p.rank, p.scope_key, p.status, p.operator, p.reason, n.pin_applied_scope\n",
                "FROM estate n\n",
                "LATERAL VIEW explode(from_json(n.focus_pins, ",
                "'array<struct<scope_key:string,rank:int,status:string,operator:string,reason:string,pinned_at:string>>'",
                ")) x AS p\n",
                "ORDER BY p.rank",
            ],
        },
        {
            "id": "16161616161616161616161616161616",
            "question": ["Which tables failed post-convert validation and on which check?"],
            "sql": [
                "SELECT full_name, check_num, check_name, status, detail, overall_state\n",
                f"FROM {t('validation_results')}\n",
                "WHERE status = 'FAIL'\n",
                "ORDER BY full_name, check_num",
            ],
        },
        {
            "id": "17171717171717171717171717171717",
            "question": ["Which scopes are missing a managed location (the convert hard gate)?"],
            "sql": [
                "SELECT scope_type, scope_name, managed_location, resolution_status, resolution_note\n",
                f"FROM {t('location_map')}\n",
                "WHERE resolution_status = 'OK' AND managed_location IS NULL\n",
                "ORDER BY scope_type, scope_name",
            ],
        },
        {
            "id": "18181818181818181818181818181818",
            "question": ["Why is the convert gate blocking my waves (latest verdicts)?"],
            "sql": [
                "SELECT plan_run_id, wave_id, gate_kind, passed, verdict, reason\n",
                f"FROM {t('wave_gate_latest')}\n",
                "WHERE passed = false\n",
                "ORDER BY evaluated_at DESC",
            ],
        },
        {
            "id": "19191919191919191919191919191919",
            "question": ["Which tables can't be converted yet and what grant is missing?"],
            "sql": [
                "SELECT m.full_name, m.state, COALESCE(au.status, 'NOT_CHECKED') AS status, ",
                "au.actor, au.missing, au.grant_sql, au.reason\n",
                f"FROM {t('table_manifest')} m\n",
                "LEFT JOIN (\n",
                "  SELECT *, ROW_NUMBER() OVER (PARTITION BY full_name ORDER BY evaluated_at DESC) AS rn\n",
                f"  FROM {t(_authority.CONVERT_AUTHORITY_TABLE)}\n",
                ") au ON au.full_name = m.full_name AND au.rn = 1\n",
                "WHERE m.state NOT IN ('DROPPED', 'CONVERTED', 'CONVERTED_EXTERNAL', 'VALIDATED', 'CLEANED')\n",
                f"  AND COALESCE(au.status, 'NOT_CHECKED') <> '{_authority.STATUS_AUTHORIZED}'\n",
                "ORDER BY status, m.full_name",
            ],
        },
        {
            "id": "20202020202020202020202020202020",
            "question": ["Who do I need to ask for grants for a wave?"],
            "sql": [
                "SELECT g AS grantor, COUNT(DISTINCT au.full_name) AS tables, ",
                "COLLECT_SET(r.ask_text) AS asks\n",
                f"FROM {t('wave_plan')} wp\n",
                "JOIN (\n",
                "  SELECT *, ROW_NUMBER() OVER (PARTITION BY full_name ORDER BY evaluated_at DESC) AS rn\n",
                f"  FROM {t(_authority.CONVERT_AUTHORITY_TABLE)}\n",
                ") au ON au.full_name = wp.full_name AND au.rn = 1\n",
                "LATERAL VIEW explode(au.grant_requests) req AS r\n",
                "LATERAL VIEW explode(r.grantors) gr AS g\n",
                f"WHERE wp.wave_id = :wave_id AND au.status <> '{_authority.STATUS_AUTHORIZED}' ",
                "AND NOT r.self_grantable\n",
                "GROUP BY g\n",
                "ORDER BY tables DESC",
            ],
        },
    ]


def _join_specs(t) -> list:
    """Cross-table joins for reliable wave/estate questions.

    Per the v2 serialized_space schema, ``left``/``right`` are OBJECTS
    (``{"identifier", "alias"}``) — NOT bare identifier strings — and each ``sql``
    array holds exactly two elements: the backtick-quoted alias condition and the
    required ``--rt=FROM_RELATIONSHIP_TYPE_<CARDINALITY>--`` annotation.
    """
    specs = [
        {
            "id": "1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a",
            "left": {"identifier": t("wave_plan"), "alias": "wave_plan"},
            "right": {"identifier": t("table_manifest"), "alias": "table_manifest"},
            "sql": [
                "`wave_plan`.`full_name` = `table_manifest`.`full_name`",
                "--rt=FROM_RELATIONSHIP_TYPE_MANY_TO_ONE--",
            ],
        },
        {
            "id": "2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b",
            "left": {"identifier": t("action_queue_open"), "alias": "action_queue_open"},
            "right": {"identifier": t("table_manifest"), "alias": "table_manifest"},
            "sql": [
                "`action_queue_open`.`full_name` = `table_manifest`.`full_name`",
                "--rt=FROM_RELATIONSHIP_TYPE_MANY_TO_ONE--",
            ],
        },
        {
            "id": "3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c",
            "left": {"identifier": t("migration_runbook"), "alias": "migration_runbook"},
            "right": {"identifier": t("table_manifest"), "alias": "table_manifest"},
            "sql": [
                "`migration_runbook`.`full_name` = `table_manifest`.`full_name`",
                "--rt=FROM_RELATIONSHIP_TYPE_MANY_TO_ONE--",
            ],
        },
        {
            "id": "4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a",
            "left": {"identifier": t("validation_results"), "alias": "validation_results"},
            "right": {"identifier": t("table_manifest"), "alias": "table_manifest"},
            "sql": [
                "`validation_results`.`full_name` = `table_manifest`.`full_name`",
                "--rt=FROM_RELATIONSHIP_TYPE_MANY_TO_ONE--",
            ],
        },
        {
            "id": "5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b",
            "left": {"identifier": t("ownership_ledger"), "alias": "ownership_ledger"},
            "right": {"identifier": t("table_manifest"), "alias": "table_manifest"},
            "sql": [
                "`ownership_ledger`.`full_name` = `table_manifest`.`full_name`",
                "--rt=FROM_RELATIONSHIP_TYPE_MANY_TO_ONE--",
            ],
        },
        {
            "id": "7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d",
            "left": {"identifier": t(_authority.CONVERT_AUTHORITY_TABLE), "alias": "convert_authority"},
            "right": {"identifier": t("table_manifest"), "alias": "table_manifest"},
            "sql": [
                "`convert_authority`.`full_name` = `table_manifest`.`full_name`",
                "--rt=FROM_RELATIONSHIP_TYPE_MANY_TO_ONE--",
            ],
        },
        {
            "id": "6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c",
            "left": {"identifier": t("compaction_sources"), "alias": "compaction_sources"},
            "right": {"identifier": t("table_manifest"), "alias": "table_manifest"},
            "sql": [
                "`compaction_sources`.`full_name` = `table_manifest`.`full_name`",
                "--rt=FROM_RELATIONSHIP_TYPE_MANY_TO_ONE--",
            ],
        },
    ]
    return sorted(specs, key=lambda s: s["id"])


def _sql_snippets(t) -> object:
    """Reusable filters Genie can apply. Sorted by id."""
    filters = [
        {
            "id": "4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d",
            "display_name": "blocking pre-convert actions only",
            "sql": ["blocking = true AND phase = 'PRE_CONVERT' AND status IN ('OPEN','IN_PROGRESS')"],
        },
        {
            "id": "5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e",
            "display_name": "current singleton plan only",
            "sql": [f"plan_run_id = ({_plan_sql(t)})"],
        },
    ]
    return {"filters": sorted(filters, key=lambda s: s["id"])}


def _benchmarks(t) -> dict:
    """Evaluation Q&A pairs seeded from the curated example SQLs (answer == the SQL).

    Benchmarks let the Agent's answer quality be measured/regression-tested as the
    schema evolves. Each benchmark id is the md5 of the question text (32-hex
    lowercase) so it is deterministic, unique per question, and cannot collide with
    the patterned ``sample_questions`` / ``example_question_sqls`` ids. Per the v2
    schema, ``benchmarks`` is a TOP-LEVEL key (not nested under ``instructions``) and
    each answer must be non-empty.
    """
    questions = []
    for ex in _example_sqls(t):
        q = ex["question"][0]
        bid = hashlib.md5(q.encode("utf-8")).hexdigest()
        questions.append({
            "id": bid,
            "question": [q],
            "answer": [{"format": "SQL", "content": list(ex["sql"])}],
        })
    return {"questions": sorted(questions, key=lambda s: s["id"])}


def build_space_dict(
    manifest_catalog: str,
    manifest_schema: str,
    *,
    include_metric_view: bool = True,
    include_knowledge_volume: bool = False,
) -> dict:
    """Return the Genie space payload as a Python dict (identifiers bound to cat.sch).

    ``include_metric_view`` registers the ``migration_metrics`` metric view as a
    ``data_sources.metric_views`` source. The setup job passes ``False`` when the
    metric-view create failed (e.g. an older runtime) so the referenced-source
    validation on create-space never fails; everything else is unaffected.

    ``include_knowledge_volume`` attaches the knowledge volume as ``data_sources.volumes``.
    An update replaces the whole space config, so without it a setup run would drop a volume
    attached in the UI. The setup job retries once without it when a workspace rejects it
    (:func:`should_retry_without_volume`).
    """
    def t(name: str) -> str:
        return f"{manifest_catalog}.{manifest_schema}.{name}"

    data_sources: dict = {
        # The v2 schema requires data_sources.tables pre-sorted by identifier.
        "tables": sorted(
            (
                {
                    "identifier": t(name),
                    "column_configs": [
                        {"column_name": c} for c in sorted(cols)
                    ],
                }
                for name, cols in _TABLE_COLUMNS
            ),
            key=lambda tbl: tbl["identifier"],
        ),
    }
    if include_metric_view:
        # metric_views must be sorted by identifier (one entry here). No column_configs:
        # the metric view exposes measures/dimensions by display name, queried via MEASURE().
        data_sources["metric_views"] = [
            {"identifier": _mv.metric_view_fqn(manifest_catalog, manifest_schema)},
        ]
    if include_knowledge_volume:
        data_sources["volumes"] = [{"path": knowledge_volume_path(manifest_catalog, manifest_schema)}]

    return {
        "version": 2,
        "config": {
            "sample_questions": [
                {"id": qid, "question": [q]} for qid, q in sorted(_SAMPLE_QUESTIONS)
            ],
        },
        "data_sources": data_sources,
        "instructions": {
            "text_instructions": [
                {"id": _INSTRUCTION_ID, "content": _instruction_content(include_metric_view)},
            ],
            "example_question_sqls": sorted(_example_sqls(t), key=lambda s: s["id"]),
            "join_specs": _join_specs(t),
            "sql_snippets": _sql_snippets(t),
        },
        "benchmarks": _benchmarks(t),
    }


def build_serialized_space(
    manifest_catalog: str,
    manifest_schema: str,
    *,
    include_metric_view: bool = True,
    include_knowledge_volume: bool = False,
) -> str:
    """Serialize :func:`build_space_dict` to the JSON string the Genie API expects."""
    return json.dumps(
        build_space_dict(manifest_catalog, manifest_schema, include_metric_view=include_metric_view,
                         include_knowledge_volume=include_knowledge_volume)
    )


def _space_title(space) -> Optional[str]:
    if space is None:
        return None
    if isinstance(space, dict):
        return space.get("title")
    return getattr(space, "title", None)


def _space_id(space):
    if isinstance(space, dict):
        return space.get("space_id") or space.get("id")
    return getattr(space, "space_id", None) or getattr(space, "id", None)


def match_space_id(spaces, title: str = GENIE_TITLE) -> Optional[str]:
    """Return the space_id of the first space whose title matches, else None.

    Accepts SDK ``GenieSpace`` objects or plain dicts, so it unit-tests without the SDK.
    """
    for sp in (spaces or []):
        if _space_title(sp) == title:
            return _space_id(sp)
    return None


def spaces_from_list_response(resp) -> list:
    """Normalize a list-spaces result into a list of space objects.

    Handles three shapes so the edge is transport- and version-robust:
      - a raw REST dict from ``w.api_client.do("GET", ...)`` -> ``resp["spaces"]``,
      - a newer SDK ``GenieListSpacesResponse`` (not directly iterable; spaces on ``.spaces``),
      - a legacy iterable of spaces.
    Pure (no SDK import); unit-tested with stub shapes.
    """
    if resp is None:
        return []
    if isinstance(resp, dict):
        return list(resp.get("spaces") or [])
    spaces = getattr(resp, "spaces", None)
    if spaces is not None:
        return list(spaces)
    try:
        return list(resp)
    except TypeError:
        return []


def next_page_token(resp):
    """Extract ``next_page_token`` from a list-spaces response (dict or SDK object)."""
    if resp is None:
        return None
    if isinstance(resp, dict):
        return resp.get("next_page_token")
    return getattr(resp, "next_page_token", None)


# --------------------------------------------------------------------------- #
# Space CRUD via the low-level REST API (version-robust) — see module docstring.
#
# These builders emit the SAME ``(method, path, body/query)`` the SDK's
# ``create_space`` / ``update_space`` / ``list_spaces`` produce, so the notebook can
# drive them through ``w.api_client.do(...)`` on ANY databricks-sdk version. The bodies
# omit ``None`` fields exactly like the SDK does (the update endpoint is a full
# ``serialized_space`` replacement, but title/description/warehouse are patch-optional).
# --------------------------------------------------------------------------- #
GENIE_SPACES_PATH = "/api/2.0/genie/spaces"


def create_space_request(
    warehouse_id: str,
    serialized_space: str,
    *,
    title: Optional[str] = None,
    description: Optional[str] = None,
    parent_path: Optional[str] = None,
) -> tuple:
    """Return ``("POST", path, body)`` for creating a Genie space."""
    body = {"warehouse_id": warehouse_id, "serialized_space": serialized_space}
    if title is not None:
        body["title"] = title
    if description is not None:
        body["description"] = description
    if parent_path is not None:
        body["parent_path"] = parent_path
    return ("POST", GENIE_SPACES_PATH, body)


def update_space_request(
    space_id: str,
    *,
    serialized_space: Optional[str] = None,
    title: Optional[str] = None,
    description: Optional[str] = None,
    warehouse_id: Optional[str] = None,
) -> tuple:
    """Return ``("PATCH", path, body)`` for updating an existing Genie space in place."""
    body = {}
    if serialized_space is not None:
        body["serialized_space"] = serialized_space
    if title is not None:
        body["title"] = title
    if description is not None:
        body["description"] = description
    if warehouse_id is not None:
        body["warehouse_id"] = warehouse_id
    return ("PATCH", f"{GENIE_SPACES_PATH}/{space_id}", body)


def list_spaces_request(page_token: Optional[str] = None) -> tuple:
    """Return ``("GET", path, query)`` for one page of the space list."""
    query = {"page_token": page_token} if page_token else None
    return ("GET", GENIE_SPACES_PATH, query)


# --------------------------------------------------------------------------- #
# Permissions API helpers (pure) — grant + VERIFY the App SP can run the space
# --------------------------------------------------------------------------- #
# The Genie object permissions live under the `genie` object type. A PATCH is
# ADDITIVE (it merges the supplied entries into the existing ACL), so it grants the
# App SP CAN_RUN without clobbering the `users`-group grant a PUT would replace.
GENIE_PERMISSIONS_PATH = "/api/2.0/permissions/genie"


def genie_permissions_path(space_id: str) -> str:
    """REST path for the Genie space object ACL (PATCH = additive, GET = read-back)."""
    return f"{GENIE_PERMISSIONS_PATH}/{space_id}"


def sp_permission_patch_body(principal_client_id: str, level: str = "CAN_RUN") -> dict:
    """Additive PATCH body granting a service principal ``level`` on the space.

    The ACL entry keys the SP by ``service_principal_name`` whose VALUE must be the
    SP's application/client-ID UUID. A human-readable display name is accepted by the
    API and returns 200 while granting NOTHING — hence the caller must pass the UUID
    and verify the read-back (see ``sp_has_permission``).
    """
    return {
        "access_control_list": [
            {"service_principal_name": principal_client_id, "permission_level": level}
        ]
    }


def _acl_entries(acl_response) -> list:
    """Normalize a permissions GET/PATCH response into a list of ACL entry mappings.

    Accepts a dict (``{"access_control_list": [...]}``), an SDK object exposing
    ``access_control_list``, or a bare list. Unknown shapes yield ``[]``.
    """
    if acl_response is None:
        return []
    acl = None
    if isinstance(acl_response, dict):
        acl = acl_response.get("access_control_list")
    else:
        acl = getattr(acl_response, "access_control_list", None)
    if acl is None:
        if isinstance(acl_response, list):
            return list(acl_response)
        return []
    return list(acl)


def _entry_get(entry, key):
    """Read ``key`` from an ACL entry that may be a dict or an SDK object."""
    if isinstance(entry, dict):
        return entry.get(key)
    return getattr(entry, key, None)


def sp_has_permission(acl_response, principal_client_id: str, level: str = "CAN_RUN") -> bool:
    """True iff the SP (by client-ID UUID) holds ``level`` in the read-back ACL.

    Verifies BOTH shapes the platform returns: a GET nests grants under
    ``all_permissions[*].permission_level``; a PATCH echo may flatten to a top-level
    ``permission_level``. Matching is on ``service_principal_name`` == the UUID, so an
    entry that carries only a display name (the silent-failure mode) is NOT a match.
    """
    if not principal_client_id:
        return False
    for entry in _acl_entries(acl_response):
        if _entry_get(entry, "service_principal_name") != principal_client_id:
            continue
        if _entry_get(entry, "permission_level") == level:
            return True
        for perm in (_entry_get(entry, "all_permissions") or []):
            if _entry_get(perm, "permission_level") == level:
                return True
    return False
