# Control-plane tables and views

These Delta tables and SQL views are the **data contract** an external control plane
integrates against. The app's HTTP and MCP preflight responses also contain derived
review fields; they do not add columns to the underlying tables.

Every object is addressed as `<manifest_catalog>.<manifest_schema>.<name>`: bundle
variables, defaults `main` and `migration`. Never hardcode a workspace catalog.

`src/migration/bootstrap.py::ensure_control_plane()` is the authoritative index: it
idempotently creates each object below (empty) and returns their fully-qualified names, so
dashboards and Genie never fail on a fresh deploy.

> **Authoritative contract:** the fully-maintained column contract lives in
> [`../contracts/control-tables.md`](../contracts/control-tables.md). This page is an older
> integration-oriented snapshot; the counts below may lag. When they disagree, the
> `contracts/` file wins. Notably it includes the newer `wave_parallel_groups` table (the
> parallel-safe bulk-convert batches) documented in the row below.

## Inventory

### Created by `ensure_control_plane()`

| Object | Kind | Cols | Owner module | Primary writer |
|---|---|---|---|---|
| [`table_manifest`](#table_manifest) | table | 109 | `manifest.py`, `lifecycle.py`, `producer_evidence.py` | `00_profiler` and lifecycle writers |
| [`location_map`](#location_map) | table | 8 | `locations.py` | `00_profiler` |
| [`wave_plan`](#wave_plan) | table | 31 | `lineage.py` | `02_wave_planner` |
| [`comms_feed`](#comms_feed) | table | 15 | `lineage.py` | `02_wave_planner` |
| `wave_parallel_groups` | table | 16 | `parallelism.py` | `02_wave_planner` (member schemas and jobs across roles; streaming and unverified attribution isolated; `bulk_max_parallel` cap) |
| [`audit_log`](#audit_log) | table | 28 | `audit.py` | lifecycle claims, checks and stage actions |
| [`validation_results`](#validation_results) | table | 9 | `validate.py`, `check_publication.py` | `05_validate` |
| [`operation_receipts`](#operation_receipts) | table | 25 | `operation_receipts.py` | `04`/`11`, `05`/`11c`, `05b`/`11d` |
| [`migration_next_actions`](#migration_next_actions) | table | 55 | `conductor.py` | `08_conductor` |
| [`migration_next_actions_by_scope`](#migration_next_actions_by_scope) | table | 65 | `focus.py` | `08_conductor` |
| [`migration_actions`](#migration_actions) | table | 30 | `actions.py` | `00_profiler`, `03b`; operator columns by executors + humans |
| [`compaction_sources`](#compaction_sources) | table | 16 | `compaction.py` | `00_profiler`, `03b_compaction_scan` |
| [`streaming_plan`](#streaming_plan) | table | 11 | `streaming.py` | `00_profiler` |
| [`writer_sources`](#writer_sources) | table | 11 | `writers.py` | `00_profiler` |
| [`freeze_ledger`](#freeze_ledger) | table | 36 | `executor.py` | `03c_freeze`, `05b_unfreeze_verify`, `06_rollback` |
| [`migration_resource_claims`](#migration_resource_claims) | table | 9 | `resource_claims.py` | bootstrap and `ResourceStore` |
| [`ownership_ledger`](#ownership_ledger) | table | 30 | `ownership.py` | `03d_lease_ownership`, `07_post_convert_cleanup`, installer |
| [`wave_gate_evaluation`](#wave_gate_evaluation) | table | 19 | `gate_eval.py` | `03_dry_run`, `03c_freeze`, `04_convert`, `04_select_waves`, `08_campaign_gate` |
| [`migration_control_config`](#migration_control_config) | table | 6 | `bootstrap.py` | `00_profiler` |
| [`migration_progress`](#migration_progress-view) | view | 14 | `progress.py` | (none) |
| [`wave_status`](#wave_status-view) | view | 45 | `progress.py` | (none) |
| [`bulk_decisions`](#bulk_decisions-view) | view | 59 | `bulk_decisions.py` | (none) |
| [`action_queue_open`](#action_queue_open-view) | view | 26 | `actions.py` | (none) |
| [`action_summary`](#action_summary-view) | view | 10 | `actions.py` | (none) |
| [`wave_action_status`](#wave_action_status-view) | view | 8 | `actions.py` | (none) |
| [`freeze_ledger_open`](#freeze_ledger_open-view) | view | 33 | `executor.py` | (none) |
| [`wave_gate_latest`](#wave_gate_latest-view) | view | 19 | `gate_eval.py` | (none) |
| [`migration_runbook`](#migration_runbook-view) | view | 14 | `runbook.py` | (none) |

### Created lazily by their producing stage

These are **not** in `ensure_control_plane()`; they appear the first time their stage runs.
An integration must tolerate their absence.

| Object | Kind | Cols | Owner module | Primary writer |
|---|---|---|---|---|
| [`consumer_runtime_plan`](#consumer_runtime_plan) | table | 13 | `consumer_runtime.py` | `00_profiler` (consumer-runtime pass) |
| [`path_access_locations`](#path_access_locations) | table | 11 | `source_scan.py` | `01_source_scan` |
| [`dry_run_results`](#dry_run_results) | table | 10 | `check_publication.py` | `03_dry_run` |

## Cross-cutting rules for any integrator

- **Every column is nullable.** The manifest and most control tables auto-evolve via
  `ALTER TABLE ADD COLUMNS`; existing rows backfill `NULL`. Select columns by name; never
  rely on ordinal position or `SELECT *`.
- **`NULL` is not "safe".** Lineage- and history-derived signals are sampled and
  retention-bounded. A `NULL` `has_streaming_writer` or `last_compaction_at` means *no
  evidence found*, not *no streaming* / *no compaction*.
- **Read the views, not the raw aggregates.** `migration_progress`, `wave_status`,
  `action_summary`, and `wave_action_status` already encode the definitions the dashboard,
  conductor, and gates use. Re-deriving them by hand will drift.
- **Write almost nothing.** The only externally-writable surface is the operator-owned
  column set on `migration_actions`. See
  [external-control-plane.md](./external-control-plane.md#3-the-safe-write-contract).

---

## `table_manifest`

`<manifest_catalog>.<manifest_schema>.table_manifest`: **the** control table. One row per
discovered table.

**Merge key:** `full_name` (dotted `catalog.schema.table`, no backticks, built by
`manifest.plain_full_name`).

**Idempotency:** `manifest.merge_manifest_rows` inserts unseen names only.
Every key of `manifest._DEFERRED_DEFAULTS` has an initial value for discovery; a
matching row is not reset. Existing rows are reassessed under a separate claim.
Lifecycle updates compare `state`, `state_revision` and `operation_id` in Delta.
Never use an observed ID to take over work. Before upgrading, drain old writers;
the single-wave and bulk selectors reconcile manifest and audit columns before fan-out.
Re-profile the affected scope after upgrading. Bootstrapping empty detail tables or
adding nullable columns does not establish [discovery receipts](../contracts/control-tables.md#discovery-receipts).

| Column | Type | Meaning |
|---|---|---|
| `catalog` | STRING | Catalog name. |
| `schema` | STRING | Schema name. |
| `table_name` | STRING | Table name. |
| `full_name` | STRING | **Merge key.** `catalog.schema.table_name`. |
| `table_type` | STRING | UC table type as reported (e.g. `EXTERNAL`, `MANAGED`). |
| `data_source_format` | STRING | Only Delta formats are convertible. |
| `storage_location` | STRING | Current external location URI. |
| `storage_sub_directory` | STRING | Sub-directory under the external location, if any. |
| `table_size_bytes` | BIGINT | Size from `DESCRIBE DETAIL`. |
| `num_files` | BIGINT | File count from `DESCRIBE DETAIL`. |
| `created` | TIMESTAMP | Table creation time. |
| `last_altered` | TIMESTAMP | Last DDL/alter time. |
| `uniform_iceberg_enabled` | BOOLEAN | UniForm/Iceberg reads on → convert needs `TRUNCATE UNIFORM HISTORY` (DBR 17.3 LTS+/serverless). |
| `min_reader_version` | INT | Delta protocol reader version. |
| `min_writer_version` | INT | Delta protocol writer version. |
| `table_features` | STRING | Delta table features. |
| `is_delta_shared` | BOOLEAN | Shared via Delta Sharing → needs re-share after conversion. |
| `has_streaming_writer` | BOOLEAN | *Deferred.* Streaming writer detected. |
| `has_external_non_databricks_writer` | BOOLEAN | *Deferred.* Non-Databricks writer detected. |
| `has_path_based_access` | BOOLEAN | *Deferred.* Path-based (not name-based) access detected. |
| `needs_compatibility_mode` | BOOLEAN | *Deferred.* Needs Compatibility Mode after conversion. |
| `downstream_consumer_count` | INT | *Deferred.* Distinct downstream consumers from lineage. |
| `eligibility` | STRING | `ELIGIBLE` \| `BLOCKED` \| `NEEDS_REVIEW`. Profiler verdict, **not** the lifecycle state. |
| `blockers` | STRING | CSV of blocker codes. |
| `size_band` | STRING | Canonical production domain, in ascending order: `<=100GB` \| `~1TB` \| `~10TB` \| `>10TB`; `unknown` when `table_size_bytes` is `NULL`. Written by `00_profiler` from `eligibility.SIZE_BANDS`. The development-only fixture seeder derives this from generated byte counts via the same `eligibility.size_band` classifier, so it emits only these canonical bands (its acceptance cell asserts the fx_ slice contains no other value). |
| `est_data_copy_minutes` | DOUBLE | Estimated data-copy time. |
| `est_data_copy_seconds` | DOUBLE | Same estimate in seconds. |
| `est_downtime_minutes` | DOUBLE | Estimated downtime. |
| `compat_mode_sql` | STRING | *Deferred.* Suggested Compatibility Mode statement. |
| `access_notes` | STRING | *Deferred.* Human-readable access findings. |
| `access_confidence` | STRING | *Deferred.* `high` \| `medium` \| `low`. |
| `path_access_entities` | STRING | *Deferred.* JSON array of objects with `created_by`, `entity_id`, `entity_type`, and `role` (`READ` \| `WRITE`); object keys are sorted, list order is preserved, duplicates are removed, and the list is capped at 25. `NULL` when empty. Example: `[{"created_by": "svc-flink@example.com", "entity_id": "f1", "entity_type": "FLINK", "role": "WRITE"}, {"created_by": "analyst@example.com", "entity_id": "t2", "entity_type": "TRINO", "role": "READ"}]`. The development-only fixture seeder emits this exact shape via the shared `external_writes.serialize_path_access_entities` serializer (sorted keys, `entity_type` drawn from the real lineage vocabulary). |
| `path_access_last_seen_at` | TIMESTAMP | *Deferred.* Latest path event that still needs a fix (non-Databricks/unknown accessor, or a Databricks job not covered by a valid redirect opt-in). |
| `path_access_scan_status` | STRING | *Deferred.* Source-scan Verify verdict: `STILL_FOUND` \| `CLEAN` \| `NOT_COVERABLE` \| `CONTRADICTED`. NULL = never scanned while held. |
| `path_access_clean_at` | TIMESTAMP | *Deferred.* Watermark stamped by the first `CLEAN` verdict; only path events after it re-flag the table. |
| `path_access_located_sources` | STRING | *Deferred.* JSON array of source paths a scan located the path literal in. |
| `path_access_scan_notes` | STRING | *Deferred.* Why the verdict is not `CLEAN` (`never_located_in_scanned_source`, `not_rescanned:<path>`, `external_engine:<TYPE>:<id>`, `path_access_seen_after_clean:<iso>`). |
| `path_redirect_verdict` | STRING | *Deferred.* Path-based redirect verdict for Databricks-native path consumers: `NONE` \| `REDIRECT_OK` \| `BELOW_FLOOR` \| `UNKNOWN_RUNTIME`. Every verdict but `NONE` holds the table until the code is name-based or a valid opt-in covers it. |
| `path_redirect_consumers` | STRING | *Deferred.* JSON array of native path consumers with `dbr_version`, `entity_id`, `entity_type`, `floor`, `last_event_time`, `role`, `serverless`, `status` (`OK` \| `BELOW_FLOOR` \| `SERVERLESS` \| `UNKNOWN`). |
| `path_redirect_eligible` | BOOLEAN | *Deferred.* True when every native path consumer is at its floor or serverless and no engine outside Databricks uses the path: the only tables that may opt in. |
| `path_redirect_optin_status` | STRING | *Deferred.* `ACTIVE` \| `LAPSED` \| `REVOKED`; the customer's explicit path-based redirect opt-in (written by the `job_00_profiler` opt-in task; the profiler flips `ACTIVE` → `LAPSED`). |
| `path_redirect_optin_at` | TIMESTAMP | *Deferred.* When the latest accept or revoke was recorded. |
| `path_redirect_optin_by` | STRING | *Deferred.* Who recorded the latest accept or revoke. |
| `path_redirect_optin_reason` | STRING | *Deferred.* The customer's reason the code cannot use the table name. |
| `path_redirect_optin_fingerprint` | STRING | *Deferred.* Digest of the consumer set at accept time; a change lapses the opt-in. |
| `min_consumer_dbr` | STRING | *Deferred.* Lowest consumer DBR seen (JOB lineage only, best-effort). |
| `has_below_floor_consumer` | BOOLEAN | *Deferred.* A consumer is below the DBR 15.4 LTS floor. |
| `consumer_dbr_confidence` | STRING | *Deferred.* Confidence in the runtime verdict. |
| `consumer_runtime_notes` | STRING | *Deferred.* Notes / degraded-scan reason. |
| `last_write_at` | TIMESTAMP | *Deferred.* Last write in the recency window. `NULL` ≠ "never". |
| `last_read_at` | TIMESTAMP | *Deferred.* Last read in the recency window. |
| `write_count` | BIGINT | *Deferred.* Writes in the window. |
| `read_count` | BIGINT | *Deferred.* Reads in the window. |
| `recency_scanned_at` | TIMESTAMP | *Deferred.* When the recency pass ran. |
| `recency_notes` | STRING | *Deferred.* Degraded-scan reason if the pass failed. |
| `last_compaction_at` | TIMESTAMP | *Deferred.* Last OPTIMIZE/compaction commit. `NULL` ≠ "no compaction". |
| `compaction_actor_count` | INT | *Deferred.* Distinct attributed compaction actors. |
| `has_recurring_compaction` | BOOLEAN | *Deferred.* Recurring compaction detected. |
| `compaction_scanned_at` | TIMESTAMP | *Deferred.* When the compaction pass ran. |
| `compaction_notes` | STRING | *Deferred.* Published summary notes, not evidence of the latest scan outcome. |
| `write_interval_p50_s` | DOUBLE | *Deferred.* Median gap between writes (`windowing.py`, from `DESCRIBE HISTORY`). |
| `write_interval_p90_s` | DOUBLE | *Deferred.* 90th-percentile gap between writes, the cadence the window prediction leans on. |
| `predicted_next_write_at` | TIMESTAMP | *Deferred.* Estimated next write (`last_write_at + p90 interval`). Advisory. |
| `convert_window_ready` | BOOLEAN | *Deferred.* Advisory: predicted idle gap exceeds estimated downtime + safety margin, so a convert *could* start now. `NULL`/low-confidence ≠ "safe". The reactive convert-time gates stay authoritative. |
| `convert_window_slack_min` | DOUBLE | *Deferred.* Minutes of predicted headroom (idle gap − downtime − margin). |
| `convert_window_confidence` | STRING | *Deferred.* `high` \| `medium` \| `low`: trust in the cadence estimate (write count + regularity). |
| `window_scanned_at` | TIMESTAMP | *Deferred.* When the windowing pass ran. |
| `convert_window_notes` | STRING | *Deferred.* `idle_window_open` \| `recent_write_or_short_gap` \| `continuous_writer` \| `irregular_write_cadence` \| `insufficient_write_history`. |
| `po_enabled` | BOOLEAN | *Deferred.* Predictive Optimization state (set by validate). |
| `optimize_run_at` | TIMESTAMP | *Deferred.* When an executed `08c` run last covered this table; drives `wave_status.optimize_pending`. Stamped by an executed `08c` (`confirm_execute=true`) on in-scope converted tables that have no FAILED PO or auto-liquid op: with `enable_po_on_convert=true` on every such table (PO-unreadable and manual auto-liquid tables included), with `enable_po_on_convert=false` only on the not-yet-stamped ones (recorded in `optimize_po_declined`). A dry-run stamps nothing, and a FAILED table stays `NULL`. `06_rollback` sets it back to `NULL` on rolled-back tables. |
| `optimize_po_declined` | BOOLEAN | *Deferred.* `true` = an executed `08c` with `enable_po_on_convert=false` closed the optimize step and PO was not known ON ("operator declined PO"; one `ENABLE_PREDICTIVE_OPTIMIZATION` `SKIPPED` audit row per table, written before the stamp). `false` = stamped by a PO pass, or read as already PO-on. `NULL` = never stamped. A declined run never overwrites an existing stamp; a later PO pass re-stamps `false`. `06_rollback` sets it back to `NULL`. Counted (display-only) as `wave_status.po_declined_tables`. |
| `validation_failed` | BOOLEAN | *Deferred.* A validation check FAILed. |
| `history_scanned_at` | TIMESTAMP | *Deferred.* Resume marker only with valid stream and enabled compaction receipts. |
| `state` | STRING | [Lifecycle state](../state-machine.md). Discovery preserves it. Reconciliation skips claimed rows and both intermediate states. |
| `assessed_at` | TIMESTAMP | When assessment last ran. |
| `updated_at` | TIMESTAMP | Freshness watermark, including claim and release statements. Not a revision, accepted-check time or claim expiry. |
| `state_revision` | BIGINT | Increments on every accepted lifecycle write, including same-state changes and releases. Legacy NULL compares as zero. |
| `operation_id` | STRING | Current non-expiring claim, not a principal or permission. Even with NULL, `CONVERTING` and `ROLLING_BACK` require inspection. |
| `conversion_cycle_id` | STRING | *Deferred.* Per-table conversion pointer set when `04` advances to `CONVERTING`, retained through rollback until another conversion. Nullable; not itself evidence that a command ran. |
| `last_operation_id` | STRING | Nullable ID written only on terminal publication or release for conditional readback. Neither authority nor proof of an effect. |
| `dry_run_operation_id` | STRING | Last accepted dry-run verdict and checks, including `BLOCKED`. |
| `validation_operation_id` | STRING | Last accepted validation verdict and checks, including failures. Not stream-restart evidence. |
| `producer_access` | STRING | *Deferred.* Access assessment: requires a location and both general and native path-lineage reads. Required for every convert target even with the queue gate off. |
| `producer_stream` | STRING | *Deferred.* Streaming publication from history and streaming lineage. |
| `producer_compaction` | STRING | *Deferred.* Maintenance attribution from `00` or `03b`, including a digest of excluded maintenance job IDs on success. |
| `producer_writer` | STRING | *Deferred.* WRITE classification by `00`; the digest must match `producer_compaction`. A changed exclusion set after `03b` requires re-profiling. |
| `producer_actions` | STRING | *Deferred.* Queue regeneration by `00` or `03b` after all four inputs, including a successful empty generation. Not evidence that all actions are closed. |

*Deferred* = in `_DEFERRED_DEFAULTS`; owned by a later stage, preserved by the discovery MERGE.

The five receipts describe the latest publication, not activity or freshness.
Access and actions use `OK:<id>`. Match the complete detail multiset for
`OK:<id>:stream:v2:<detail_digest>`, `OK:<id>:writer:v2:<detail_digest>:<exclusion_digest>`
and `OK:<id>:compaction:<detail_digest>:<exclusion_digest>`. The last two must agree
on excluded maintenance IDs. See [digest inputs](../contracts/control-tables.md#discovery-receipts).
Re-profile legacy rows, including empty pre-v2 publications, before relying on them.
`PENDING`, `FAILED`, `DISABLED`, `MISSING`, NULL or an active profile claim cannot.
Older detail can remain visible after a failed read. `refresh_actions=false` leaves the
queue in place but disables its proof; disabling history or compaction also prevents
complete action proof.

**Readers:** every stage; `migration_progress` / `wave_status` views; the dashboard; Genie.

---

## `location_map`

`<manifest_catalog>.<manifest_schema>.location_map`: resolved managed locations per scope,
backing the fail-closed managed-location gate.

**Key:** `(scope_type, scope_name)`. Written by `00_profiler`.

| Column | Type | Meaning |
|---|---|---|
| `scope_type` | STRING | `CATALOG` \| `SCHEMA` \| `METASTORE`. |
| `scope_name` | STRING | `cat`, `cat.sch`, or the metastore id. |
| `managed_location` | STRING | Resolved managed/storage location, or `NULL`. |
| `region` | STRING | Region, when derivable. |
| `cloud` | STRING | Cloud, when derivable. |
| `resolution_status` | STRING | `OK` \| `ERROR`. **Distinguishes a proven absence (`OK` + `NULL` location) from a failed lookup (`ERROR`).** |
| `resolution_note` | STRING | Error kind or note. |
| `updated_at` | TIMESTAMP | Last resolution time. |

`locations.effective_managed_location` walks **schema → catalog → metastore** and returns a
gate status:

| Status | Condition | Blocker code stamped |
|---|---|---|
| `CONFIGURED` | a location found at some scope | (none) |
| `NOT_CONFIGURED` | every scope resolved `OK` and none has a location | `no_managed_location` |
| `UNRESOLVED` | a lookup returned `ERROR`, absence unprovable | `managed_location_unresolved` |

Enforced as dry-run check 12 and re-asserted in `04_convert` before every mutation.

---

## `wave_plan`

`<manifest_catalog>.<manifest_schema>.wave_plan`: the current conversion plan, one row per
planned table.

**Key:** `(plan_run_id, wave_id, full_name)`. **Idempotency:** every planner run stamps a new
`plan_run_id` and **fully rewrites** the table. Conversion requires exactly one nonblank
generation across all rows. An empty, mixed or partially unstamped plan cannot supply
a review. Never pick the latest timestamp or a maximum ID. A wave ordinal can recur
in a different generation. Rollback uses historical conversion evidence, not this
replaceable snapshot.

| Column | Type | Meaning |
|---|---|---|
| `full_name` | STRING | Table identity. |
| `catalog` | STRING | Catalog. |
| `schema` | STRING | Schema. |
| `plan_run_id` | STRING | Plan generation id. **Pin conversions to this.** |
| `planned_at` | TIMESTAMP | When the plan was generated. |
| `wave_id` | STRING | Wave identity within the plan. |
| `wave_order` | INT | Execution order of the wave. |
| `wave_label` | STRING | Human label. |
| `group_key` | STRING | Grain the wave was sliced from (`catalog_schema` or `catalog`). |
| `wave_seq_in_group` | INT | Chunk index within the group. |
| `wave_count_in_group` | INT | Total chunks in the group. |
| `bucket` | STRING | `pilot` \| `normal` \| `streaming` \| `compat` \| `share` \| `final_large`. |
| `blast_radius` | DOUBLE | Impact score. |
| `downstream_consumer_count` | INT | Downstream consumers. |
| `size_band` | STRING | Table size band. |
| `table_size_bytes` | BIGINT | Table size. |
| `est_data_copy_minutes` | DOUBLE | Per-table copy estimate. |
| `est_downtime_minutes` | DOUBLE | Per-table downtime estimate. |
| `planned_table_count` | INT | Tables in this wave. |
| `planned_total_bytes` | BIGINT | Total bytes in this wave. |
| `recommended_cores` | INT | Advisory core count. |
| `recommended_warehouse` | STRING | Advisory warehouse size. |
| `max_size_band` | STRING | Largest band in the wave. |
| `exceeds_wave_byte_cap` | BOOLEAN | Oversized singleton that could not be split. |
| `has_streaming` | BOOLEAN | Wave contains streaming tables (streaming waves are always isolated). |
| `has_external_consumer` | BOOLEAN | Non-Databricks consumer present. |
| `is_delta_shared` | BOOLEAN | Delta-shared table present. |
| `needs_compatibility_mode` | BOOLEAN | Compatibility Mode needed post-convert. |
| `cross_region_risk` | BOOLEAN | Source and managed location differ by region. |
| `planned_window` | STRING | Suggested change window. |
| `updated_at` | TIMESTAMP | Row write time. |

Bucket order is fixed and first-match-wins in `lineage.assign_bucket`:
`streaming` → `compat` → `share` → `final_large` → `pilot` → `normal`. Wave order mirrors it.

### Conversion review reads

The server builds the displayed review and digest from **the same membership result**.
`scope_digest` covers all wave members; `batch_digest` covers every wave in the batch,
even if some have finished. See the [canonical UTF-8 arrays](../contracts/control-tables.md#reviewed-conversion-scope)
(`scope-v1` and `batch-v1`). These are comparisons, not approvals. Do not reconstruct
them from `wave_status`, a later `wave_members` display, or separately fetched pages.

- **Single wave.** `preflight_scope` returns `current_plan_run_id`, the row's
  `plan_run_id`, `wave_id`, `bucket`, `full_name`, `eligibility`, `state`,
  `state_revision` as decimal text or NULL, `operation_id` and `producer_evidence_ok`.
  For one exact wave both `scope_count` (requested rows) and `wave_member_count`
  (planned rows before the target filter and joins) must match the returned length.
  Reject blank, duplicate, missing, claimed or inconsistent members. A partial
  table/schema target is advisory only. Request `wave:<id>` explicitly for streaming
  or when the target does not prove exactly one whole wave.
- **Batch.** Check `wave_parallel_groups` against the current plan: `group_count`
  and `plan_wave_count` must match the returned number of distinct waves. Verify
  group sizes, state and counts against the selected batch's members. One scoped
  `preflight_scope` result supplies all its waves and `batch_member_count`; validate
  that total and each `wave_member_count`. Include completed waves in the hash,
  check readiness of each remaining wave and require one consistent permission
  identity. A wave preview for bulk is not a batch review.
- **Bounds.** Ordinary MCP reads retain the **500 row** cap. Pinned review
  statements accept at most **10,000 rows**, probing for one extra. Truncation,
  missing chunks, unverifiable completion or a count mismatch disqualifies the review. Pin
  gate and detail queries before the cap. For scoped action, writer and blocker
  reads and the bulk open-ledger read, compare `review_count` with the returned
  length. Match actions to table names or member schemas, not historical action
  wave IDs. The Spark review reader also accepts at most **10,000 rows** per
  wave or entire batch, requesting one extra to detect overflow.

A reviewed wave response includes `members` and `actionable_members` (the subset
`ELIGIBLE` in `DRY_RUN_OK` or `CONVERTING`), plus plan, wave, bucket and digest.
The batch response carries `plan_run_id`, `batch_id`, `waves` and `batch_digest`.
Cockpits show the Python subset as `actionable` names. None of these lists permits
reclaiming an interrupted operation. Missing review fields, unavailable columns or
unverified [job capability](../contracts/jobs.md#reviewed-conversion-launches) mean
no reviewed launch. Do not fall back to an older selector.

---

## `comms_feed`

`<manifest_catalog>.<manifest_schema>.comms_feed`: a stakeholder-notification feed derived
from the plan. Rewritten with `wave_plan` on every planner run.

| Column | Type | Meaning |
|---|---|---|
| `plan_run_id` | STRING | Plan generation. |
| `wave_id` | STRING | Wave. |
| `wave_order` | INT | Wave order. |
| `wave_label` | STRING | Human label. |
| `full_name` | STRING | Table. |
| `owners` | STRING | Plain comma+space-delimited display string (not JSON and not escaped CSV), sorted and deduplicated by the planner; `NULL` when empty. Example: `a@example.com, b@example.com`. |
| `downstream_consumers` | STRING | Plain comma+space-delimited display string (not JSON and not escaped CSV), capped at 50 labels; entity labels are sorted `kind:id`, followed by sorted `table:<full_name>` labels. `NULL` when empty. Example: `dashboard:d1, job:j1, table:main.gold.orders`. |
| `downstream_consumer_count` | INT | Count. |
| `blast_radius` | DOUBLE | Impact score. |
| `est_downtime_minutes` | DOUBLE | Downtime estimate. |
| `recommended_cores` | INT | Advisory cores. |
| `recommended_warehouse` | STRING | Advisory warehouse. |
| `max_size_band` | STRING | Largest band. |
| `planned_window` | STRING | Suggested window. |
| `updated_at` | TIMESTAMP | Row write time. |

---

## `audit_log`

`<manifest_catalog>.<manifest_schema>.audit_log`: **append-only**. Every action taken by
every stage.

**Key:** `audit_id` (generated). Never updated, never deleted.

| Column | Type | Meaning |
|---|---|---|
| `audit_id` | STRING | Unique row id. |
| `operation_id` | STRING | Nullable lifecycle attempt or workload owner: freeze `operation_id` on freeze events, `restore_operation_id` on restores. Distinct from Jobs identity and conversion cycle. |
| `conversion_cycle_id` | STRING | Nullable conversion identity. Match the manifest pointer and table across attempts; do not select the latest success by name. |
| `uc_table_id` | STRING | Nullable UC object identity bound to the original snapshot. A same-name replacement is not the converted object. |
| `full_name` | STRING | Table, `catalog.schema` for schema-scoped ops, or stage marker on a scope refusal (see below). |
| `action` | STRING | `LIFECYCLE_CLAIM` (control intent or refusal, never a table effect) \| `REVIEWED_SCOPE_MISMATCH` \| `WAVE_SELECTION_REFUSED` \| `BULK_SELECTION_REFUSED` (review refusals below) \| `CONVERT` \| `ROLLBACK` \| `CLEANUP` \| `VALIDATE` \| `FREEZE` \| `UNFREEZE` \| `STOP_STREAM` \| `RESTART_STREAM` \| `SKIP_DELETED_JOB` (`03c` closed a freeze/stop bracket whose target job the Jobs API proves deleted; `SUCCESS`, written before the action goes `OBSOLETE`) \| `RESHARE` \| `ENABLE_COMPAT` \| `GRANT_PRIVILEGE` (`03d` Authorize: `STARTED` before any `GRANT`, then `SUCCESS` / `FAILED`; `SKIPPED` on a dry-run) \| `REVOKE_PRIVILEGE` (`07` revoked a privilege Authorize added, `STARTED` before the `REVOKE`) \| `LEASE_OWNERSHIP` \| `RESTORE_OWNERSHIP` (legacy history; `07` records `SKIPPED` for manual review, never transfers ownership) \| `DEFER_ACTION` \| `REOPEN_ACTION` (an `08`/`08b` `finish_action=defer`/`reopen`, written before the action's status flips) \| `RETIRE_MAINTENANCE_JOB` (an executed `08c` verified the redundant OPTIMIZE or VACUUM job retired, written before the action closes `DONE`) \| `ENABLE_PREDICTIVE_OPTIMIZATION` (`08c` enabled PO on a converted table or schema; a dry-run plan, an already-on skip, or an operator-declined PO (`optimize_po_declined`) is phase `SKIPPED`) \| `ENABLE_AUTO_LIQUID` (`08c` set `CLUSTER BY AUTO`; a dry-run plan is phase `SKIPPED`) \| `RECONCILE` (profiler out-of-band observation or `06` recovery observation, never a new command success) \| `PATH_ACCESS_CLEAN` (the source scan verified a path-access fix, written before the path holds lift) \| `PATH_REDIRECT_OPT_IN` / `PATH_REDIRECT_REVOKE` (the `job_00_profiler` opt-in task recorded or revoked a customer's path-based redirect opt-in, written before the manifest flips) \| `PATH_REDIRECT_OPT_IN_LAPSED` (the profiler found an active opt-in no longer valid, written before it flips to `LAPSED`) \| `PIN_SCOPE` / `UNPIN_SCOPE` / `MOVE_PIN` / `CLEAR_PINS` (the `job_08_conductor` pin task recorded a team pin change, written before the `migration_focus_pins` event; `full_name` is the pinned `group_key`, `*` for `CLEAR_PINS`) \| `PIN_AUTO_CLEARED` (the conductor cleared a pin whose scope is fully `DONE`, written before the `AUTO_CLEAR` event) \| `INSTALL_GRANT` / `INSTALL_GRANT_SKIPPED` / `INSTALL_REVOKE` (the installer — notebook, CLI or app — `STARTED` before each `GRANT` / `REVOKE`, then `SUCCESS` / `FAILED`; `SKIPPED` = already held; `full_name` is the securable; `detail` JSON carries `front_door`, `plan_id`, set, grantee, privilege, `added`, `prior_held`). |
| `phase` | STRING | `STARTED` \| `SUCCESS` \| `FAILED` \| `SKIPPED`. |
| `from_state` | STRING | Lifecycle state before, or `08c`'s serialized prior layout / configured and effective PO. |
| `to_state` | STRING | Proposed or observed outcome, including `08c` readback JSON where applicable. Does not prove manifest publication. |
| `operator` | STRING | Who/what ran it. |
| `runtime_version` | STRING | Runtime that executed it. |
| `sql_command` | STRING | Statement when supplied. Intent does not prove dispatch. |
| `pre_convert_version` | BIGINT | Delta version immediately before conversion (time-travel anchor for validation). |
| `pre_convert_num_files` | BIGINT | File count before conversion. |
| `pre_convert_size_bytes` | BIGINT | Size before conversion. |
| `error_class` | STRING | Error class on failure. |
| `error_message` | STRING | Error message on failure. |
| `detail` | STRING | Action-specific detail; JSON for `VALIDATE` events. |
| `start_time` | TIMESTAMP | Action start. |
| `end_time` | TIMESTAMP | Action end. |
| `created_at` | TIMESTAMP | Row creation. |
| `plan_run_id` | STRING | Plan generation the action belongs to. |
| `wave_id` | STRING | Wave the action belongs to. |
| `actual_cores` | INT | Cores actually used. |
| `recommended_cores` | INT | Cores recommended. |
| `cluster_size_status` | STRING | Advisory sizing verdict (WARNs only, never blocks). |
| `job_id` | STRING | Worker job, not workload target. Nullable on historical and off-job rows. |
| `job_run_id` | STRING | Worker Jobs run ID, not a stream `restart_id`. Nullable on historical and off-job rows. |

Both Jobs IDs are required to execute the workload bracket, including exact
restore. Match `STARTED` events to each logical `detail.ledger_key` under the
physical owner. `03c` can also audit `REOPEN_ACTION` before a new freeze cycle
after verified release. Neither audit intent nor a preview proves an effect.

**Ordering:** `LIFECYCLE_CLAIM/STARTED` records a request, not acquisition;
`SKIPPED` records a refusal. Fresh `04`/`06` executions confirm the full claim before recording stage
intent, then publish `CONVERTING`/`ROLLING_BACK`, recheck ownership for a single-use
dispatch and append the outcome before conditional terminal publication and release.
A failed or uncertain call retains its claim. An already-MANAGED observation is not
a `CONVERT/SUCCESS`. See [operator inspection](../../../docs/08-conversion-and-validation.md#inspect-an-interrupted-operation).

**Review refusals:** `REVIEWED_SCOPE_MISMATCH`, `WAVE_SELECTION_REFUSED` and
`BULK_SELECTION_REFUSED` are `FAILED` audit actions, not conversion outcomes.
`full_name` may be `04_select_waves`, `11_select_batch` or `04_convert` for a
stage-level refusal, or the target table on a dispatch recheck. Inspect any
operation owner and prior outcomes before reviewing again. Initial worker scope
validation can instead report `PLAN_DRIFT` in `CONVERT/SKIPPED` detail.

**Conversion refusals:** `CONVERT/SKIPPED` means no command was dispatched for
that target in that attempt. It can follow `CONVERT/STARTED` if a worker refused
after waiting. Match `full_name` and non-null `operation_id` before interpreting
the pair. A recorded `sql_command` is still only intent. Never infer a no-op or a
successful conversion from a missing outcome.

- `recent_compaction_activity`, `recent_vacuum_activity` and `recent_write_activity`
  indicate observed conflicts. Coordinate with the workload owner and reassess.
- `compaction_history_unavailable`, `vacuum_history_unavailable` and
  `write_history_unavailable` indicate missing proof. Repair the read or establish
  coverage before reassessing. Human confirmation cannot override them.

For [single and bulk conversion](../contracts/jobs.md#7-job_04_convert), `detail`
after an activity check is JSON containing `message` and `vacuum_window`:

- `history`: `RECENT_ACTIVITY`, `NO_RECORDED_ACTIVITY`, `UNAVAILABLE` or `DISABLED`.
  Only a covered interval with no recorded hit yields `NO_RECORDED_ACTIVITY`.
- `client_logging`: `UNVERIFIED` on both S3 and ADLS, including on success.
- `window_minutes`, UTC `evaluated_at`, `operator_confirmed` and `maintenance_verified`
  describe the lookback and the two independent safeguards. A disabled interval
  reports null for this extra live check, never a pass.

`STARTED` describes preflight. The worker checks again and uses the new evidence
on its outcome. Preserve legacy text and earlier refusals as text; a missing
`vacuum_window` never implies confirmation. `VACUUM_WINDOW` is a pre-claim refusal,
not a cleanup request.

**Reading accepted checks:** match `audit_log.full_name` and `audit_log.operation_id`
to the manifest table name and corresponding **non-null stage pointer**. Filter
`action=VALIDATE` and JSON `detail.stage` (`dry_run` or `validate`). `kind=check`
contains the check row (`phase=STARTED`, use `detail.status`); `kind=verdict`
gives the table result (`SUCCESS`/`FAILED`, `to_state`). `kind=refresh_uniform`
records a separately requested validation refresh, not the verdict. An event without
a matching pointer is not evidence of acceptance. Do not infer acceptance by timestamp.

The stages append immutable events, conditionally accept the pointer and verdict in
the manifest while retaining ownership, `MERGE` the compatibility cache on
`(full_name, check_num)` and then release. The same statement removes obsolete checks
only for those tables. A crash can leave a cache behind the accepted audit evidence.

For `05`, join the same operation's `kind=conversion_cycle` event to its
`conversion_cycle_id`, `uc_table_id` and `detail.conversion_operation_id`. For
`06` recovery, `LIFECYCLE_CLAIM` detail identifies `recovery_requested`, mode
and `prior_operation_id`. `RECONCILE/SUCCESS` can record a previously verified
conversion or an observed rollback; neither is a new command or a new clock.
Distinguish `ROLLBACK` events for `UNSET` from separate finalize-reversal SQL.

### Recovery reads

These are named app SQL queries, not new Delta objects. Upgrade the manifest and
audit columns before using them. They depend on [current cycle proof and strict UTC
deadlines](../contracts/control-tables.md#conversion-proof-and-deadlines). Old rows
remain readable by name; missing columns or unlinked legacy evidence cannot be
replaced with a default date or a limited audit feed.

- `rollback_candidates`: unique, unclaimed `CONVERTED` or `VALIDATED` rows with
  current proof and no same-cycle rollback success. Keeps closed windows visible
  (`ELIGIBLE` / `EXPIRED`, `within_window`, `days_left`).
- `cleanup_candidates`: same proof, `VALIDATED` only, strictly past the cleanup
  deadline with known manifest PO (`SKIP_PO` if on, `ELIGIBLE` if off). Neither
  picker is execution authority. Both return cycle and UC IDs, `converted_at`
  (success end), `evaluated_at`, operation-specific `deadline_at`, `disposition`
  and `reason`. Elapsed days are display only. `07` checks **live** PO and freeze state.
- `burndown_from_audit_log`: sparse daily and cumulative counts by UTC date of
  the **first** proven nonfuture conversion end per name across all plans. Rollback
  does not subtract it; reconversion does not double-count it. Excludes reconciliation.
- `rollback_impact`: one exact `full_name` (optionally `recover_operation_id`) or
  historical `plan_run_id` **and** `wave_id`. Bind unused selector fields to `""`.
  Historical `CONVERT/SUCCESS` rows supply names, never `wave_plan`. Evaluate
  current proof across all plans before comparing the historical pair. Duplicate
  successes for that pair do not become one permission via `DISTINCT`.

The impact query checks 1–10,000 members with an overflow row. A complete result
repeats `complete`, `member_count`, `evaluated_at` and `recovery_digest` on each row.
Require a complete transfer, unique named columns and names, one manifest match
per member, the exact count and a consistent digest. An incomplete receipt has no
usable members or digest. Each member includes the fields below plus `reason`,
`evaluated_at`, `rollback_deadline` and `cleanup_deadline`. `EXPIRED` includes the
uncertainty gap and equality and **does not imply cleanup eligibility**.
`SUPERSEDED` and `ALREADY_ROLLED_BACK` are display-only. `UNVERIFIABLE` blocks
`06`; `RECOVERY_PENDING` requires separate live inspection. Never silently exclude
these members to obtain an `ELIGIBLE` subset.

For interrupted operations the adapter also checks `last_operation_id`, `blockers`,
`convert_operation_id`, `claim_revision`, `recovery_operation_id`, `recovery_kind`,
`recovery_cycle_id`, `recovery_uc_table_id` and `intent_state`. These SQL fields
are internal evidence, not part of the displayed member or digest.

`recovery_digest` is lowercase SHA-256 over compact UTF-8 JSON `[selector,members]`:

```text
selector = ["recovery-v1",full_name,plan_run_id,wave_id,recover_operation_id]
member = [full_name,state,state_revision,operation_id,conversion_cycle_id,uc_table_id,rollback_deadline_us,cleanup_deadline_us,disposition]
```

Sort by raw UTF-8 `full_name`. Revisions (legacy NULL → `"0"`) and non-null
deadline epoch microseconds are decimal strings; preserve JSON nulls. Neither
the moving clock nor the reason is hashed. `GET /api/rollback/impact` and
`mtm_get_rollback_impact` validate the returned rows and recompute the digest.
Use only the response's optional `expected_recovery_digest` after full review,
never the raw SQL hash. Even a complete response omits the digest if any member
is unverifiable, no work qualifies or the deployed job cannot be verified.
`06` repeats the comparison and all execution checks.

---

## `migration_actions`

`<manifest_catalog>.<manifest_schema>.migration_actions`: the **work queue**. Every papercut
is one tracked, table- or schema-scoped row.

**Merge key:** `action_key` = `kind|scope_ref|target` (readable, not hashed), where
`scope_ref` is `full_name` for `TABLE` scope and `catalog.schema` for `SCHEMA` scope, and a
`NULL` target renders as `-`.

**Idempotency:** `merge_action_rows` refreshes only `GENERATOR_OWNED_COLUMNS` on MATCH.
`IDENTITY_COLUMNS` (including the stable `action_id`) and `OPERATOR_OWNED_COLUMNS` are
preserved. **Rows are never deleted**. Incomplete inputs cannot retire table or shared
schema obligations. Regeneration preserves real freezes, permission pairs and executor
actions. `04` checks the actual queue by table and schema membership, not action plan
pins. With the gate enabled, unreadable, malformed or duplicate rows and blocking
`OPEN`/`IN_PROGRESS` pre-convert actions refuse the wave before claim.

This is the one table an external system may write, and only its operator-owned columns.
Full detail: [reference/action-queue.md](../reference/action-queue.md).

| Column | Type | Ownership | Meaning |
|---|---|---|---|
| `action_key` | STRING | identity | Deterministic MERGE key. |
| `action_id` | STRING | identity | Stable UUID, assigned on first insert. |
| `action_kind` | STRING | identity | One of the kinds below. |
| `scope` | STRING | identity | `TABLE` \| `SCHEMA`. |
| `catalog` | STRING | identity | Catalog. |
| `schema` | STRING | identity | Schema. |
| `table_name` | STRING | identity | Table (`NULL` for schema scope). |
| `full_name` | STRING | identity | Table identity (`NULL` for schema scope). |
| `target_kind` | STRING | identity | `JOB` \| `PIPELINE` \| `SHARE` \| `CLUSTER` \| `SOURCE_FILE` \| `TABLE` \| `NONE`. |
| `target_id` | STRING | identity | The concrete target id. |
| `phase` | STRING | identity | `PRE_CONVERT` \| `POST_CONVERT` \| `POST_ROLLBACK`. |
| `blocking` | BOOLEAN | generator | Whether it gates the convert. |
| `title` | STRING | generator | Short summary. |
| `detail` | STRING | generator | Full explanation. |
| `remediation_sql` | STRING | generator | Exact SQL to run, when applicable. |
| `remediation_api` | STRING | generator | Exact CLI/API call, when applicable. |
| `owner` | STRING | generator | Discovered owner of the target. |
| `confidence` | STRING | generator | `high` \| `medium` \| `low`. |
| `source` | STRING | generator | Which scan raised it. |
| `plan_run_id` | STRING | generator | Plan generation. |
| `wave_id` | STRING | generator | Wave. |
| `detected_at` | TIMESTAMP | generator | First/most recent detection. |
| `updated_at` | TIMESTAMP | generator | Last generator refresh. |
| `status` | STRING | **operator** | `OPEN` \| `IN_PROGRESS` \| `DONE` \| `OBSOLETE` \| `DEFERRED`. `DEFERRED` is operator-set (see below). |
| `assignee` | STRING | **operator** | Who is doing it. |
| `resolution` | STRING | **operator** | How it was resolved. |
| `evidence` | STRING | **operator** | Proof of completion (executors persist exact statements here in dry-run). |
| `completed_at` | TIMESTAMP | **operator** | Completion time. |
| `completed_by` | STRING | **operator** | Who completed it. |
| `notes` | STRING | **operator** | Free-form operator notes. |

The three sets partition the 30 columns exactly once (11 identity + 12 generator +
7 operator), guarded by `src/tests/test_actions.py`.

**Action kinds** (`actions.ALL_KINDS`): `FREEZE_COMPACTION`, `UNFREEZE_COMPACTION`,
`STOP_STREAM`, `RESTART_STREAM`, `STOP_WRITER_JOB`, `RESTART_WRITER_JOB`, `RESHARE_D2D`,
`ENABLE_COMPAT`, `FIX_PATH_ACCESS`, `UPGRADE_CONSUMER_DBR`, `LEASE_OWNERSHIP`, `RESTORE_OWNERSHIP`,
`RETIRE_MAINTENANCE_JOB`, `ENABLE_PREDICTIVE_OPTIMIZATION`, `ENABLE_AUTO_LIQUID`.

**Freeze pairs** (`FREEZE_KIND_PAIRS`): `FREEZE_COMPACTION → UNFREEZE_COMPACTION`,
`STOP_STREAM → RESTART_STREAM`, `STOP_WRITER_JOB → RESTART_WRITER_JOB`.

**Convert permission pair** (kind names kept from the ownership lease): `LEASE_OWNERSHIP`
(`PRE_CONVERT`) → `RESTORE_OWNERSHIP` (`POST_CONVERT`), generated from `convert_authority`
verdicts that are `SELF_AUTHORIZABLE` or `NEEDS_GRANT` via `actions.generate_ownership_actions`
(the restore half, the revoke, only for self-grantable tables). It is closed at cleanup (`07`),
**not** at unfreeze (`05b`), because an in-window `UNSET MANAGED` rollback needs the same
privileges.

**`DEFERRED` status:** an operator sets a finish action the tool cannot close aside with
`08_reshare` / `08b_enable_compat` `finish_action=defer` (non-blank `defer_reason`,
`confirm_execute=true`), and returns it to `OPEN` with `finish_action=reopen`. Only
`actions.DEFERRABLE_KINDS` (`RESHARE_D2D`, `ENABLE_COMPAT`) may be `DEFERRED`. A `DEFERRED` row
never holds a wave (every wave `open_*` count reads only `OPEN`/`IN_PROGRESS`; `wave_status.deferred_post_convert`
counts it for display) but is still listed by `migration_runbook`. Obsolete detection still retires
it, and a MATCHed regeneration preserves it.

**`RETIRE_MAINTENANCE_JOB` sources:** raised by `05b_unfreeze_verify` when PO already maintains the
table at unfreeze, and by an executed `08c_enable_optimization` (`source = 08c_enable_optimization`,
same `action_key`) for OPTIMIZE or VACUUM jobs `05b` resumed on tables that are PO-on after `08c`
(PO runs both OPTIMIZE and VACUUM on managed tables). Advisory
only: the tool never pauses or deletes the job. **Closure is verified:** each executed `08c`
re-reads the job of every open row for its in-scope converted tables (Jobs API,
`executor.read_job_retire_state`, read-only) and closes it `DONE` (`evidence =
job_state=<ABSENT|PAUSED|UNSCHEDULED>`, audit row first) when the job is deleted, every
schedule/trigger is paused, or it has no schedule/trigger. An ACTIVE or unreadable (UNKNOWN) job, or
no workspace client, leaves it OPEN.

---

## `compaction_sources`

`<manifest_catalog>.<manifest_schema>.compaction_sources`: who is compacting each table.
Written by `00_profiler` and `03b_compaction_scan`; delete-then-append scoped by `full_name`.

| Column | Type | Meaning |
|---|---|---|
| `full_name` | STRING | Table. |
| `catalog` | STRING | Catalog. |
| `schema` | STRING | Schema. |
| `actor_kind` | STRING | `JOB` \| `PIPELINE` \| `NOTEBOOK` \| `USER` \| `PREDICTIVE_OPTIMIZATION` \| `UNKNOWN`. |
| `actor_id` | STRING | Job/pipeline id or user id. |
| `actor_name` | STRING | Human-readable actor. |
| `cluster_id` | STRING | Cluster that ran the OPTIMIZE, when known. |
| `operation_class` | STRING | `COMPACTION` or `VACUUM`. |
| `last_compaction_at` | TIMESTAMP | Most recent attributed compaction. |
| `compaction_count` | INT | Observed compactions in the history window. |
| `median_interval_seconds` | DOUBLE | Median gap between compactions. |
| `is_recurring` | BOOLEAN | Looks scheduled/recurring. |
| `confidence` | STRING | `high` \| `medium` \| `low`. |
| `scanned_at` | TIMESTAMP | When the scan ran. |
| `notes` | STRING | Notes from the published maintenance summary. |
| `next_scheduled_run_at` | TIMESTAMP | Best-effort next run for a job actor. |

Failed history or unavailable attribution leaves prior detail intact but invalidates
`producer_compaction`. Neither the older `notes` nor an empty table establishes coverage.

`compaction.LEDGER_COVERABLE_ACTORS` marks which actor kinds the freeze ledger can
mechanically cover (`JOB` and schema-scoped `PREDICTIVE_OPTIMIZATION`). Notebook, user, and
pipeline actors remain manual under the open-action gate. Coverage uses exact wave
members for jobs and the matching catalog and schema for PO, not sibling-wave jobs.

---

## `writer_sources`

`00_profiler` replaces classified WRITE-lineage detail by `full_name`. The additive,
nullable `actor_workspace_id STRING` is the lineage workspace, not discovery
provenance. Only a matching local job can be excluded by same-table maintenance ID
or typed Jobs not-found. A successful empty classification
can replace prior rows; failed reads or partial classifications cannot certify them.
`SCHEDULED_JOB` and `EVENT_JOB` with IDs require writer-stop coverage by default.
Schedule availability is advisory. See the [column contract](../contracts/control-tables.md).

---

## `freeze_ledger`

`<manifest_catalog>.<manifest_schema>.freeze_ledger`: one logical obligation per freeze
operation. `05b` restores forward using `prefer_po`; exact restoration is for `06` only.

**Merge key:** `ledger_key` = `op_kind|scope_ref|target`. **Never deleted**. The
36 columns split into 11 identity and 25 mutable fields. The first real snapshot is
immutable within a freeze cycle. Legacy rows have NULLs in the eight new evidence
columns. Preserve them for investigation; do not reconstruct proof from today's state.

| Column | Type | Ownership | Meaning |
|---|---|---|---|
| `ledger_key` | STRING | identity | Deterministic MERGE key. |
| `action_key` | STRING | identity | The `PRE_CONVERT` action this op satisfies. |
| `action_id` | STRING | identity | That action's stable id. |
| `op_kind` | STRING | identity | `PAUSE_JOB` \| `DISABLE_PO` \| `STOP_STREAM_JOB` \| `STOP_PIPELINE` \| `PAUSE_WRITER_JOB`. |
| `scope` | STRING | identity | `TABLE` \| `SCHEMA`. |
| `catalog` | STRING | identity | Catalog. |
| `schema` | STRING | identity | Schema. |
| `table_name` | STRING | identity | Table. |
| `full_name` | STRING | identity | Table identity. |
| `target_kind` | STRING | identity | `JOB` \| `PIPELINE` \| `NONE`. |
| `target_id` | STRING | identity | Job/pipeline id. |
| `prior_pause_status` | STRING | mutable | `UNPAUSED` if any launch block was unpaused, `PAUSED` if all paused, NULL if unscheduled. |
| `prior_po_enabled` | BOOLEAN | mutable | Predictive Optimization state before it was disabled. |
| `prior_run_id` | STRING | mutable | Sole active run/update when exactly one existed. NULL does not mean idle. |
| `trigger_type` | STRING | mutable | `SCHEDULE`, `TRIGGER`, `CONTINUOUS`, supported `+` combination, `UNSCHEDULED` or prior pipeline state. |
| `checkpoint_location` | STRING | mutable | **Evidence only, never modified.** |
| `freeze_run_id` | STRING | mutable | The freeze-stage run that wrote the row. |
| `plan_run_id` | STRING | mutable | Plan generation. |
| `wave_id` | STRING | mutable | Wave. |
| `dry_run` | BOOLEAN | mutable | `true` when planned only (reads allowed; no workload change). |
| `status` | STRING | mutable | `PLANNED` \| `FREEZE_PENDING` \| `FROZEN` \| `RESTORE_PENDING` \| `UNFROZEN` \| `FAILED` \| `ROLLED_BACK`. |
| `frozen_at` | TIMESTAMP | mutable | Freeze time. |
| `frozen_by` | STRING | mutable | Who froze. |
| `unfrozen_at` | TIMESTAMP | mutable | Restore time. |
| `unfrozen_by` | STRING | mutable | Who restored. |
| `evidence` | STRING | mutable | JSON for current writers: workspace, logical key, origin decision/basis/digest, worker run, statement and any restore policy and boundary. |
| `notes` | STRING | mutable | Free-form. |
| `updated_at` | TIMESTAMP | mutable | Row write time. |
| `resource_key` | STRING | mutable | Physical identity of this cycle's workload. |
| `operation_id` | STRING | mutable | Freeze owner. |
| `original_json` | STRING | mutable | Immutable per cycle: target, roles, snapshot ID and digest, original launch settings and all active run IDs, pipeline state/revision and update IDs, or schema identity and configured/effective PO. |
| `verified_at` | TIMESTAMP | mutable | Time suspension was verified. |
| `restore_operation_id` | STRING | mutable | Separate restore owner. |
| `restore_started_at` | TIMESTAMP | mutable | Restore intent time. |
| `restart_id` | STRING | mutable | Associated run or pipeline update, not proof it started. |
| `restore_verified_at` | TIMESTAMP | mutable | Time restoration was verified. |

**Exact rollback** (`06`): use `original_json` for the individual launch blocks
and configured PO setting, including `INHERIT`. The summary flags alone cannot
reconstruct them. Resume only previously unpaused blocks. Verify any required
stream restart from checkpoint; pipelines use `full_refresh=False`. A previous
forward restore is not permission to start a second stream. If the original
group or live state cannot be reconciled, inspect it before proceeding.

Coverage requires a verified non-preview `FROZEN` row for each table obligation
or PO schema. A writer pause can cover maintenance for the same job **on that table**;
a maintenance pause alone does not prove active writer runs were stopped. Pending
work is never coverage or permission to replay a call.

`03c` previews may refresh `PLANNED` rows only; `05b` previews audit without
updating the ledger. Execution persists the physical claim and matching pending
intent before dispatch. A timeout or lost acknowledgement can leave
`FREEZE_PENDING` or `RESTORE_PENDING` with `IN_PROGRESS` actions. Verify the
original worker is terminal, its `STARTED` evidence matches every obligation
and the live effect is attributable before accepting completion. No automatic
takeover of legacy `FROZEN`, `FAILED`, incomplete or contradictory records.

## `migration_resource_claims`

One physical record per job or pipeline in a workspace, or per PO schema in this
control plane. The permanent `__REGISTRAR__` row serializes first registration.
`ledger_keys` retains every covered obligation. `revision` and `write_id` fence
competing writes; `pins` protect dependent operations from premature restore.
The logical ledger key is not a lock. All roles of a job share one workspace/job
key; pipelines use a different namespace, and PO uses the catalog/schema pair.
`04` must hold its own pin and recheck the original group and live suspension.
No pin expires. `05b` follows the full original group even after a replan; `06`
cannot widen a rollback to do so. Never mix old and new writers. See the
[column contract](../contracts/control-tables.md#workload-identity-and-recovery)
and [workspace decision](../contracts/jobs.md#maintenance-workspace-confirmation).

---

## `ownership_ledger`

`<manifest_catalog>.<manifest_schema>.ownership_ledger`: the record of every convert-permission
grant **Authorize** (`03d_lease_ownership`) planned or ran, so `07_post_convert_cleanup` revokes
exactly what it added. `ALTER TABLE ... SET MANAGED` needs the executing identity (`run_as`,
the deployer by default) to hold USE CATALOG + USE SCHEMA, OWNER or MANAGE, and SELECT + MODIFY
unless it owns the table (`migration.authority`); Authorize grants only the missing ones, only
for a table the identity can authorize itself, and never changes ownership. Rows with
`op_kind = 'LEASE'` are **legacy**. They lack an immutable UC table ID.
`07` cannot prove the original object from its name or owner and never transfers it.

**Merge key:** `ledger_key` = `GRANT|<full_name>|<securable_type> <securable_name>|<privilege>|<grantee>`
(one row per table per privilege; a schema/catalog grant shared by several tables has one row
per table), `OWNERSHIP|<full_name>` for a legacy lease, or
`INSTALL|<securable_type> <securable_name>|<privilege>|<grantee>` for installer Change
rights. **Never deleted**. A grant flips `GRANTED → REVOKED`; `RESTORED` is
historical only. Created eagerly by
`ensure_control_plane()`; new columns are added in place by `_reconcile_columns`. MERGE-idempotent:
the identity columns are preserved and the mutable columns refreshed. The two sets partition the
30 columns exactly once (15 identity + 15 mutable), the same discipline the freeze ledger follows.

| Column | Type | Ownership | Meaning |
|---|---|---|---|
| `ledger_key` | STRING | identity | Deterministic MERGE key (above). |
| `action_key` | STRING | identity | The `LEASE_OWNERSHIP` action this op satisfies. |
| `action_id` | STRING | identity | That action's stable id. |
| `op_kind` | STRING | identity | `GRANT` (Authorize or installer), or `LEASE` (legacy). |
| `scope` | STRING | identity | `TABLE` for Authorize and legacy leases; `SCHEMA` or `CATALOG` for installer `INSTALL` rows (table and full name NULL). |
| `catalog` | STRING | identity | Catalog. |
| `schema` | STRING | identity | Schema. |
| `table_name` | STRING | identity | Table. |
| `full_name` | STRING | identity | Table identity. |
| `prior_owner` | STRING | identity | Legacy lease only: the owner captured before the transfer, for manual review. `NULL` on `GRANT` rows. |
| `new_owner` | STRING | identity | Legacy lease only: the group ownership was leased to. `NULL` on `GRANT` rows. |
| `dry_run` | BOOLEAN | mutable | `true` = `PLANNED` preview only (no statement run). A dry-run never overwrites a real `GRANTED` row. |
| `status` | STRING | mutable | `PLANNED` \| `GRANTED` \| `REVOKED` \| `FAILED`; installer `HANDBACK_READY`; legacy `LEASED` \| `RESTORED`. |
| `leased_at` | TIMESTAMP | mutable | Legacy lease time or installer record time. |
| `leased_by` | STRING | mutable | Authorize, installer or legacy lease operator. |
| `restored_at` | TIMESTAMP | mutable | Legacy restore time. |
| `restored_by` | STRING | mutable | Who revoked (or ran the legacy restore). |
| `plan_run_id` | STRING | mutable | Plan generation. |
| `wave_id` | STRING | mutable | Wave. |
| `evidence` | STRING | mutable | Authorize statement, execution and verification result; installer JSON records `front_door` and `plan_id`. |
| `notes` | STRING | mutable | The error, or `prior state unreadable (…); not revoked at cleanup`. |
| `updated_at` | TIMESTAMP | mutable | Row write time. |
| `securable_type` | STRING | identity | `TABLE` \| `SCHEMA` \| `CATALOG`. |
| `securable_name` | STRING | identity | The securable the privilege is on. |
| `privilege` | STRING | identity | `USE CATALOG` \| `USE SCHEMA` \| `MANAGE` \| `SELECT` \| `MODIFY`. |
| `grantee` | STRING | identity | Convert identity or installer-selected group. |
| `prior_held` | BOOLEAN | mutable | `true` if already held directly, `NULL` if unknown. Neither allows revocation. |
| `added` | BOOLEAN | mutable | Proof Authorize (possibly for a peer table) or the installer added the grant. `07` never revokes installer grants. |
| `granted_at` | TIMESTAMP | mutable | Authorize grant time (`NULL` if skipped). Installer record time even for an already-held grant; not proof of addition. |
| `revoked_at` | TIMESTAMP | mutable | After `07` verifies absence with `SHOW GRANTS`, or after an audited installer revoke succeeds. |

**Revoke is exact, not blanket** (`07_post_convert_cleanup`, gated by `confirm_execute`): only
real (`dry_run = false`) Authorize `GRANTED` rows with `added = true` and `prior_held = false`, only for
tables that are `CLEANED` or `ROLLED_BACK` (never earlier: an in-window `UNSET MANAGED` needs the
same privileges), in undo order (table data, table `MANAGE`, schema, catalog). Require all
peers and all covered tables, even those without a grant row, unclaimed, terminal and
inside the same cleanup scope and cap. `06_rollback` never revokes. Legacy `LEASED`
rows and their paired actions remain open even after a verified grant revoke.
`07` can mark an installer grant `HANDBACK_READY` and open or reopen its action even
with both confirmations false; only the [installer](../install-and-permissions.md#hand-back-rules-v3)
can revoke it after rechecking dependencies. The installer updates the ledger,
not the action. `07` later reconciles a matching pending action to `DONE` only
for a unique, still-revoked grant whose entire terminal scope fits the budget.

`migration.runbook.entries_from_ownership_ledger` emits each `GRANT` (`PRE_CONVERT`, item kind
`GRANT_PRIVILEGE`) with its `REVOKE` (`POST_CONVERT`, `REVOKE_PRIVILEGE`, omitted for a privilege
held before), and manual guidance for each outstanding legacy lease, surfaced in the
[`migration_runbook`](#migration_runbook-view) view via the ownership CTE
(`source_kind = 'OWNERSHIP_LEDGER'`).

---

## `wave_gate_evaluation`

`<manifest_catalog>.<manifest_schema>.wave_gate_evaluation`: **append-only**. One row per
gate evaluation, persisting results that were previously printed and discarded so a
read-only control plane can render them without recomputing engine logic.

**Row identity:** `evaluation_id`. Several checks can share a timestamp. `wave_id`
(and sometimes `plan_run_id`) is `NULL` for schema-level (campaign) and selector-level
(wave-target) verdicts, the same way `audit_log` scopes schema-level ops.

Gate writes are best-effort. `04_convert` can stop before later gates run, and a failed
append cannot suppress a refusal. A missing row is not a pass. For an individual run,
match plan, wave, gate, source and `job_run_id` where available and check Jobs and
`audit_log`. The latest view is not a historical run record.

| Column | Type | Meaning |
|---|---|---|
| `evaluation_id` | STRING | Generated UUID (stable row id). |
| `evaluated_at` | TIMESTAMP | When the gate was evaluated. **Order by this.** |
| `gate_kind` | STRING | `CAMPAIGN_GO_NOGO` \| `COMPACTION_COVERAGE` \| `STREAM_STOP_COVERAGE` \| `WRITER_STOP_COVERAGE` \| `OWNERSHIP_COVERAGE` \| `WAVE_TARGET_RESOLUTION`. |
| `plan_run_id` | STRING | Plan generation (key). |
| `wave_id` | STRING | Wave (key). `NULL` for campaign / wave-target rows. |
| `group_key` | STRING | `catalog.schema` scope, else `NULL`. |
| `catalog` | STRING | Catalog when single-scoped, else `NULL`. |
| `schema` | STRING | Schema when single-scoped, else `NULL`. |
| `verdict` | STRING | Campaign: `GO`\|`NO-GO`. Coverage: `PASS`\|`FAIL`\|`UNKNOWN`. Wave-target: `RESOLVED`\|`EMPTY`. |
| `passed` | BOOLEAN | For coverage, true only for `PASS`. Do not interpret false alone as a proven gap. |
| `reason` | STRING | Decision, evidence problems and any unattributed-stream caution. |
| `item_count` | INT | Gaps or resolved waves (0 for campaign). NULL when unknown, including `FAIL` with incomplete discovery. Never substitute zero. |
| `detail` | STRING | Display-only JSON. A partial gap list is not a total. |
| `selector` | STRING | Selector JSON for `WAVE_TARGET_RESOLUTION`; else `NULL`. |
| `include_streaming` | BOOLEAN | Selector context (campaign / wave-target). |
| `source` | STRING | `03_dry_run`, `03c_freeze`, `04_convert`, `08_campaign_gate:decide` or `04_select_waves`. |
| `operator` | STRING | `current_user()`, best-effort. |
| `job_run_id` | STRING | Jobs run id, best-effort provenance. |
| `notes` | STRING | Free-form (e.g. `compaction_sources/freeze_ledger unavailable` on a degraded read). |

**Gate kinds & sources:**

| `gate_kind` | Written by | Engine function | Verdict |
|---|---|---|---|
| `CAMPAIGN_GO_NOGO` | `08_campaign_gate` (`mode=decide`) | `conductor.schema_go_decision` | `GO` / `NO-GO` |
| `COMPACTION_COVERAGE` | `03`, `03c`, `04` (`require_compaction_frozen`) | `executor.compaction_coverage_gap` | `PASS` / `FAIL` / `UNKNOWN` |
| `STREAM_STOP_COVERAGE` | `03`, `03c`, `04` (`require_streams_stopped`) | `executor.stream_stop_coverage_gap` | `PASS` / `FAIL` / `UNKNOWN` |
| `WRITER_STOP_COVERAGE` | `03`, `03c`, `04` (`require_writers_stopped`) | `executor.writer_stop_coverage_gap` | `PASS` / `FAIL` / `UNKNOWN` |
| `OWNERSHIP_COVERAGE` | `04_convert` (`require_ownership_leased`) | `authority.build_gate_row` (convert permission) | `PASS` / `FAIL` / `UNKNOWN` on evaluation error |
| `WAVE_TARGET_RESOLUTION` | `04_select_waves` | `lineage.resolve_wave_targets` + `lineage.reviewed_selection` | `RESOLVED` / `EMPTY` |

`WAVE_TARGET_RESOLUTION.detail` can show `selector` and `targets` with `plan_run_id`,
`wave_id` and `scope_digest`. This is advisory: inactive waves are absent, expert
selection also produces digests, and the row proves neither human review nor dispatch.

`03` and `03c` preview the three freeze checks. `04` requires `PASS` for each enabled
check. A proven gap means `FAIL` even if the total is unknown; incomplete evidence
without a known gap means `UNKNOWN`. A complete empty check covers only the discovered
set. Jobs exemptions require typed SDK `NotFound` / `ResourceDoesNotExist` or error code
`NOT_FOUND` / `RESOURCE_DOES_NOT_EXIST`, never matching text, a permission error or a
timeout. A Jobs result cannot waive a pipeline or PO. Only an executed `03c` applies
its deletion probe to its preview; `04` checks independently.

---

## `operation_receipts`

Read-only for integrations. Retain this immutable, append-only history with
`audit_log`; there is no automatic deletion. Use the [column and digest
contract](../contracts/control-tables.md#operation-receipts) and
[task bindings](../contracts/jobs.md#operation-outcomes).

1. Resolve the exact Jobs parent and repair. Bind `workspace_id`, `job_id`,
   `job_run_id`, `repair_count` and `stage` together. Read **all** matching rows,
   not the newest task, a single child, a table's latest checks or a different repair.
2. The selector's `EXPECTED` declares the children. Each worker records `STARTED`,
   target `RESULT`s, supporting `CHECK` or `VERIFICATION` and `COMPLETE`. A
   completed child does not prove a complete fan-out.
3. Require one backend `RUN` matching the selector identity and stage, with
   `child_key` NULL. `check_num` counts the body (all rows except `RUN`).
   `evidence_digest` is SHA-256 over the compact, sorted-key, ASCII-escaped JSON
   `[outcome, body]`. Sort the body by `receipt_id`, excluding `recorded_at`
   and reader-added columns but retaining nulls. Consume its aggregate `outcome`;
   do not implement an independent verdict engine.

`run_receipts.sql` includes the pre-limit `receipt_count`. A mismatched count,
missing seal, ambiguous, denied or capped read means `UNKNOWN`. The backend
and the pinned MCP receipt query accept up to 50,000 rows including `RUN`
(one overflow row detects truncation), with at most 1,000 child keys. SQL
transport limits can still make a valid backend result unavailable to a reader.
Jobs `SUCCESS` and absent rows never substitute for `NO_OP`.

## `migration_next_actions`

`<manifest_catalog>.<manifest_schema>.migration_next_actions`: **append-only** conductor
recommendations. Read-only advice; nothing is auto-executed.

**Consumption:** `migration_next_actions.sql` chooses the newest publication
**before** testing validity. Reject a NULL or tied newest `as_of`, missing
snapshot, mixed or changed plan generation (both absent is valid), later
manifest `updated_at` or profiler `finished_at`, even after a zero-result scan.
Require `estate_discovered_tables` to match the active, non-`DROPPED` inventory
for actionable evidence. An explicit `UNKNOWN` can still be returned. No row,
legacy fields, failed reads or contradictions mean `UNKNOWN`, never permission
to reuse an older row. Selected fields below; see the [full registry](../contracts/jobs.md#control-column-registry).

| Column | Type | Meaning |
|---|---|---|
| `as_of` | TIMESTAMP | When the recommendation was computed. **Order by this.** |
| `plan_run_id` | STRING | Plan generation the recommendation is based on. |
| `snapshot_id` | STRING | Unique publication identifier shared with focus rows. |
| `scope_key` | STRING | `*` for the estate. |
| `disposition` | STRING | `NOT_ASSESSED` (profile), `EMPTY` (proved empty), `NEEDS_PLAN` (plan), `ACTIVE`, `REVIEW`, `FINISHED`, `UNKNOWN`. |
| `evidence_complete` | BOOLEAN | The engine could establish the required inventory and obligations. Not approval. |
| `remaining_reasons` | STRING | Sorted JSON array of all remaining reasons, not just the chosen step. |
| `plan_finished` | BOOLEAN | A nonempty plan has no outstanding member work. Unplanned or held tables can still require action. |
| `estate_discovered_tables` | INT | Active inventory, including tables outside the plan. |
| `estate_total_schemas` | INT | Schemas in the plan. |
| `estate_pct_migrated` | DOUBLE | Estate-wide percent migrated. |
| `estate_pct_validated` | DOUBLE | Estate-wide percent validated. |
| `schemas_done` | INT | Schemas fully done. |
| `schemas_in_progress` | INT | Schemas in progress. |
| `schemas_blocked` | INT | Schemas blocked. |
| `prev_summary` | STRING | Narrative of what was done last. |
| `next_step_kind` | STRING | One of the 14 step kinds (below). |
| `next_step_title` | STRING | Human title for the step. |
| `next_wave_id` | STRING | Wave the step targets. |
| `next_group_key` | STRING | Group grain of that wave. |
| `next_bucket` | STRING | Bucket of that wave. |
| `next_selector` | STRING | The selector value to pass to the job. |
| `next_selector_kind` | STRING | Which selector parameter it is. |
| `mutates` | BOOLEAN | Whether the step mutates user tables (`convert`/`resume` only). |
| `reversible` | BOOLEAN | Whether the step is reversible. |
| `eta_copy_min` | DOUBLE | Estimated copy time. |
| `max_downtime_min` | DOUBLE | Worst-case downtime. |
| `recommended_warehouse` | STRING | Advisory warehouse. |
| `recommended_cores` | INT | Advisory cores. |
| `remaining_tables` | INT | Tables left in scope. |
| `ready_now_tables` | INT | **Advisory.** Tables in the next wave whose `convert_window_ready = true`: a predicted idle window is open now. |
| `min_slack_min` | DOUBLE | **Advisory.** Smallest `convert_window_slack_min` across those ready-now tables (the tightest headroom). |
| `downstream_count` | INT | Downstream consumers affected. |
| `owners` | STRING | Plain comma+space-delimited display string (not JSON and not escaped CSV), deduplicated in first-seen order from `comms_feed.owners`; `NULL` when empty. The merge accepts comma or semicolon separators from its inputs but always emits comma+space. Example: `team-a@example.com, team-b@example.com`. |
| `needs_streaming_restart` | BOOLEAN | Streaming restart owed. |
| `needs_reshare` | BOOLEAN | Delta Sharing re-share owed. |
| `needs_compat` | BOOLEAN | Compatibility Mode owed. |
| `below_floor_consumers` | INT | Consumers below the DBR floor. |
| `resume_needed` | BOOLEAN | The selected wave has converting rows. A recommendation is not permission to resume an interrupted operation. |
| `blockers_summary` | STRING | **JSON array** of blockers. |
| `next_next_preview` | STRING | Preview of the step after next. |
| `exact_command` | STRING | Read, preparation or explicit preview only. Empty for conversion. |
| `directive` | STRING | The full operator directive text. |

**Step kinds** (`conductor.ALL_STEP_KINDS`): `replan`, `prep`, `convert`, `validate`,
`resume`, `blocked`, `done`, `freeze`, `unfreeze`, `actions`, `reshare`, `compat`, `lease`,
`optimize`.

`resume` remains a legacy token. Interrupted operations require inspection.
`mutates=false` does not waive confirmation or make a required restart optional.
`REVIEW` and `UNKNOWN` carry no launch. Neither rounded progress (even 100%)
nor `plan_finished` alone proves the estate `FINISHED`.

`conductor.pick_awaiting_wave` + `classify_next_step(awaiting_wave=...)` mean a data-ready
wave waiting on open pre/post-convert actions recommends `freeze` / `unfreeze` / `actions`
rather than falsely reporting `done`.

**Finish first** (`conductor.resolve_next_step`): a converted wave's remaining finish steps
(`unfreeze` → `reshare` → `compat` → `optimize`, from `conductor.post_convert_step`) are
recommended before any wave that has not started converting, and `next_wave_id` then names that
converted wave. `optimize` (run `job_08c_enable_optimization`) comes from
`wave_status.optimize_pending`, never from open `ENABLE_*` action rows. An in-flight wave keeps
priority: if any runnable wave has started, the lowest-ordered started one is recommended (even
ahead of a lower-ordered READY wave) and nothing is preempted; `replan` stays first. Finish steps are never excluded
by `include_streaming` (a converted streaming wave still owes its restarts). This is
recommendation order only; no convert gate reads it.

`ready_now_tables` / `min_slack_min` are computed by `conductor.build_implications` from the
next wave's `convert_window_ready` / `convert_window_slack_min` members and annotated onto
the `directive` for `convert` steps ("N table(s) in a predicted idle window now; tightest
slack ~M min"). They are **advisory only**: the conductor never reorders around them or
converts on their basis; the reactive convert-time gates remain authoritative.

---

## `migration_next_actions_by_scope`

Use `migration_next_actions_by_scope.sql`, not an independent `MAX(as_of)` per
schema. Require a complete current estate publication and **one** row for the
requested nonblank `scope_key` (`catalog.schema` or catalog, never `*`) matching
its `as_of`, `snapshot_id` and nullable plan generation. A selected wave must
have `next_group_key` and `next_selector` equal to that scope. Missing or
duplicate rows are unknown. Scope publication is best-effort; superseded
batches older than seven days may be pruned. This does not apply to receipts.

`estate_*` fields here describe only the scope. The same decision fields apply
even to a held-only scope without waves. `scope_status` (`ACTIVE`, `DONE`,
`BLOCKED`, `HELD_ELSEWHERE`, `ROLLED_BACK`, `NEEDS_REPLAN`), wave position,
streaming, rollback, held, unplanned and stale counts and `pin_rank` provide
context, not a second decision. A pin changes priority only.

## `migration_control_config`

`<manifest_catalog>.<manifest_schema>.migration_control_config`: the single-row deploy
handshake. Overwritten by `00_profiler` (latest wins).

| Column | Type | Meaning |
|---|---|---|
| `catalog` | STRING | The control-plane catalog in use. |
| `schema` | STRING | The control-plane schema in use. |
| `warehouse_id` | STRING | SQL warehouse for the dashboard/Genie. |
| `dashboard_id` | STRING | Deployed dashboard id. |
| `genie_space_id` | STRING | Genie space id, written by a second `00_profiler` call after the space is created via the SDK (`NULL` until then). The App reads it here rather than resolving by title. |
| `updated_at` | TIMESTAMP | Last write. |

An external control plane can read this to discover the live control location, warehouse,
and dashboard. Alternatively, search `system.information_schema.tables` for one of
`bootstrap.CONTROL_MARKER_TABLES` (`migration_next_actions`, `table_manifest`).

---

## `streaming_plan`

`<manifest_catalog>.<manifest_schema>.streaming_plan`: streaming relationships per table
and how to restart them.

Ensured at bootstrap and populated by the profiler. **Scoped by `full_name` only**. This table
has no `catalog`/`schema` columns, so a `catalog`/`schema` predicate throws. Use
`scoping.full_name_in_predicate` and keep a failed read distinct from an empty result.

| Column | Type | Meaning |
|---|---|---|
| `full_name` | STRING | Table. |
| `job_or_pipeline_id` | STRING | The streaming job or pipeline. |
| `type` | STRING | `DLT` \| `STRUCTURED_STREAMING` \| `UNKNOWN`. |
| `role` | STRING | `READ` \| `WRITE` relative to the table. |
| `owner` | STRING | Best-effort from lineage `created_by`. |
| `restart_action` | STRING | The restart instruction. |
| `confidence` | STRING | `high` \| `medium` \| `low`. |
| `updated_at` | TIMESTAMP | Row write time. |
| `next_scheduled_run_at` | TIMESTAMP | Optional next scheduled run; not stop evidence. |
| `entity_type` | STRING | Nullable, additive lineage entity namespace. |
| `actor_workspace_id` | STRING | Nullable, additive lineage workspace ID; never substitute the discovering workspace. |

Every streaming-wave target needs nonblank restart instructions even if the stream
is unattributed or the stop gate is off. With the gate on, `04` also compares the
restart relationships with the set it checked for stop coverage. An attributed ID
requires a compatible entity type and a known local workspace for automatic stop.
A foreign or ambiguous relationship is not waived by a local not-found.

---

## `consumer_runtime_plan`

`<manifest_catalog>.<manifest_schema>.consumer_runtime_plan`: per-cluster DBR audit trail
behind the consumer-runtime floor signal. Best-effort, JOB lineage only.

| Column | Type | Meaning |
|---|---|---|
| `full_name` | STRING | Table. |
| `role` | STRING | `WRITE` \| `READ` relative to the table. |
| `entity_id` | STRING | Lineage `JOB` entity id. |
| `entity_run_id` | STRING | Lineage `entity_run_id` (= job run id). |
| `compute_id` | STRING | Raw exploded `compute_ids` value. |
| `cluster_id` | STRING | The `compute_id` that joined `system.compute.clusters`. |
| `dbr_version` | STRING | Raw DBR version string. |
| `dbr_major` | INT | Major version. |
| `dbr_minor` | INT | Minor version. |
| `below_floor` | BOOLEAN | Below the DBR 15.4 LTS floor. |
| `created_by` | STRING | Who created the entity. |
| `confidence` | STRING | Table-level verdict confidence, denormalised for convenience. |
| `updated_at` | TIMESTAMP | Row write time. |

---

## `path_access_locations`

`<manifest_catalog>.<manifest_schema>.path_access_locations`: tier-2 scan results, exactly
where in source code a table's storage path is referenced. Written by `01_source_scan`.

| Column | Type | Meaning |
|---|---|---|
| `full_name` | STRING | The table whose `storage_location` was matched. |
| `entity_kind` | STRING | `NOTEBOOK` \| `JOB` \| `FILE`. |
| `entity_id` | STRING | Job id / object id (best-effort). |
| `entity_name` | STRING | Notebook path / job name (best-effort). |
| `source_path` | STRING | Workspace path of the scanned source. |
| `cell_index` | INT | 0-based notebook cell (`NULL` for non-notebook). |
| `line_number` | INT | 1-based line within the source. |
| `snippet` | STRING | The matched line, trimmed. |
| `matched_path` | STRING | The storage-path literal found on that line. |
| `confidence` | STRING | `high` (literal under `storage_location`) \| `low`. |
| `updated_at` | TIMESTAMP | Row write time. |

This feeds the per-consumer remediation on `FIX_PATH_ACCESS` actions
(`actions.build_path_fix_remediation`), which falls back to
`table_manifest.path_access_entities` when the scan has no hit. Path-based access is
**advisory-only**: no executor rewrites consumer code, but the action is blocking
`PRE_CONVERT`. The same scan run also writes the Verify verdict to
`table_manifest.path_access_scan_status`: a `CLEAN` verdict (literal previously located,
every located source re-exported without it) lifts the path holds and retires the action.

---

## `dry_run_results`

`03_dry_run` projects one row per check and table. `dry_run_state` repeats the
table verdict; `checked_at` is the check timestamp. For accepted evidence use
`dry_run_operation_id` and [`audit_log`](#audit_log), not the cache alone.

## `validation_results`

`<manifest_catalog>.<manifest_schema>.validation_results`: one row per check per table.
Written by `05_validate` in a scoped `MERGE`. For accepted evidence use
`validation_operation_id` and [`audit_log`](#audit_log). To inspect the checks
of a particular Jobs attempt use [`operation_receipts`](#operation_receipts).
The cache can be replaced; a validation pass is not evidence of a later restart.

| Column | Type | Meaning |
|---|---|---|
| `full_name` | STRING | Table. |
| `catalog` | STRING | Catalog. |
| `schema` | STRING | Schema. |
| `check_num` | INT | 1-8. |
| `check_name` | STRING | See below. |
| `status` | STRING | `PASS` \| `FAIL` \| `WARN` \| `INFO`. |
| `detail` | STRING | Human-readable detail. |
| `overall_state` | STRING | The resulting lifecycle state for the table. |
| `validated_at` | TIMESTAMP | When the check ran. |

Checks: `1 type`, `2 integrity`, `3 rowcount`, `4 readability`, `5 history_retained`,
`6 predictive_optimization`, `7 streaming_restart`, `8 compatibility_mode`.

**Gating:** only a `FAIL` keeps the table at `CONVERTED` with `validation_failed = true`.
`WARN` and `INFO` are advisory and still allow `VALIDATED`. Row-count integrity uses Delta
time travel (`VERSION AS OF` the `audit_log.pre_convert_version` boundary), so legitimate
growth is distinguishable from data loss without pre-recording counts.

---

## `migration_progress` (view)

Per `catalog.schema` rollup, `wave_plan` **JOIN** `table_manifest` on `full_name`. Recreated
by the planner after every plan write.

| Column | Type | Meaning |
|---|---|---|
| `catalog` | STRING | Catalog. |
| `schema` | STRING | Schema. |
| `total_tables` | BIGINT | Planned tables in the schema. |
| `dry_run_ok` | BIGINT | Count at `DRY_RUN_OK`. |
| `converting` | BIGINT | Count at `CONVERTING`. |
| `converted` | BIGINT | Count at `CONVERTED`. |
| `validated` | BIGINT | Count at `VALIDATED`. |
| `cleaned` | BIGINT | Count at `CLEANED`. |
| `blocked` | BIGINT | Count at `BLOCKED`. |
| `rolled_back` | BIGINT | Count at `ROLLED_BACK`. |
| `migrated_tables` | BIGINT | `CONVERTED` + `VALIDATED` + `CLEANED`. |
| `remaining_tables` | BIGINT | `total_tables - migrated_tables`. |
| `pct_migrated` | DOUBLE | Percent migrated, 1 decimal. |
| `pct_validated` | DOUBLE | Percent in `VALIDATED` + `CLEANED`, 1 decimal. |

"Migrated" = `('CONVERTED','VALIDATED','CLEANED')`. "Validated" = `('VALIDATED','CLEANED')`.

---

## `bulk_decisions` (view)

Bootstrap must create this view after `wave_status`. The
[ordered projection](../contracts/control-tables.md#bulk-decisions) is the source
for `wave_parallel_groups.sql` and `11e`. The planner's `wave_parallel_groups`
still defines grouping; the view supplies one member row with repeated
`bulk-v1` decision fields. Read one consistent generation and `batch_as_of`.
Check `plan_wave_count`, `group_count`, each `parallel_degree`, unique members
and consistent decision fields against the requested scope. A missing view,
unsupported version or incomplete result is `UNKNOWN`, not an empty campaign.

Read `batch_disposition`, `batch_next_step`, `batch_evidence_complete`,
`batch_plan_finished` and `batch_remaining_reasons` (text, not JSON) together.
`batch_rollup` and `batch_all_validated` describe progress; neither proves a
verified restart. `batch_open_freeze` comes from this same observation.
Do not join a separate ledger snapshot or compute a competing recommendation.
`batch_recommended` is ranked globally **before** filtering; a filtered read
can have no winner. `batch_explicit_start` excludes streaming starts from
automatic selection, not their validation or restore. See the
[bulk campaign contract](../contracts/jobs.md#bulk-campaign-parallel-wave-jobs).

## `wave_status` (view)

Per `(plan_run_id, wave_id)` rollup, `LEFT JOIN`ing `wave_action_status` so outstanding
papercut work is reflected in the derived state, and joining `table_manifest` to surface the
advisory `ready_now_count`.

| Column | Type | Meaning |
|---|---|---|
| `plan_run_id` | STRING | Plan generation. |
| `wave_id` | STRING | Wave. |
| `wave_order` | INT | Execution order. |
| `bucket` | STRING | Wave bucket. |
| `wave_label` | STRING | Human label. |
| `recommended_warehouse` | STRING | Advisory warehouse. |
| `recommended_cores` | INT | Advisory cores. |
| `total_tables` | BIGINT | Tables in the wave. |
| `dry_run_ok` | BIGINT | Count at `DRY_RUN_OK`. |
| `converting` | BIGINT | Count at `CONVERTING`. |
| `converted` | BIGINT | Count at `CONVERTED`. |
| `converted_external` | BIGINT | Count at `CONVERTED_EXTERNAL` (converted outside the app). |
| `validated` | BIGINT | Count at `VALIDATED`. |
| `cleaned` | BIGINT | Count at `CLEANED`. |
| `blocked` | BIGINT | Count at `BLOCKED`. |
| `rolled_back` | BIGINT | Count at `ROLLED_BACK`. |
| `dropped` | BIGINT | Count at `DROPPED`; excluded from `total_tables`. |
| `open_actions` | BIGINT | Open + in-progress actions (0 if none). |
| `open_blocking` | BIGINT | Of those, blocking. |
| `open_pre_convert` | BIGINT | Open `PRE_CONVERT` actions. |
| `open_post_convert` | BIGINT | Open `POST_CONVERT` actions. |
| `open_reshare` | BIGINT | Open `RESHARE_D2D` actions. |
| `open_compat` | BIGINT | Open `ENABLE_COMPAT` actions. |
| `open_post_convert_holding` | BIGINT | Open `POST_CONVERT` actions minus `actions.POST_CONVERT_DEFERRED_KINDS` (`ENABLE_*`, `RETIRE_MAINTENANCE_JOB`, `RESTORE_OWNERSHIP`): the post-convert work that holds a converted wave. |
| `deferred_post_convert` | BIGINT | **Display-only.** `POST_CONVERT` actions an operator set to `DEFERRED` (`08`/`08b` `finish_action=defer`). Never read by `wave_state` or the conductor, so a deferred re-share/Compat never holds the wave. |
| `fully_migrated` | BOOLEAN | `total_tables > 0 AND total_tables = validated + cleaned + converted_external`. |
| `optimize_pending` | BOOLEAN | `fully_migrated` and at least one active member has `table_manifest.optimize_run_at IS NULL`. Drives the `optimize` step. An executed `08c` stamps `optimize_run_at`, which clears this: a PO pass (`enable_po_on_convert=true`) on every in-scope converted table with no FAILED op, a declined run (`enable_po_on_convert=false`) on the not-yet-stamped ones. A dry-run stamps nothing; `06_rollback` clears the stamp. |
| `po_declined_tables` | BIGINT | **Display-only.** `COUNT_IF(active AND table_manifest.optimize_po_declined = true)` ("optimized · PO declined on N"). Never read by `wave_state` or the conductor. |
| `ready_now_count` | BIGINT | **Advisory.** `COUNT_IF(convert_window_ready = true)`: members with an open predicted idle window. Does not affect `wave_state`. |
| `readers_undecided` | BIGINT | **Advisory.** Active, not-yet-migrated members with external readers and no recorded decision (`compat.reader_readiness` = `UNDECIDED`). Feeds the pre-convert reader warning. Does not affect `wave_state`. |
| `readers_fgac_required` | BIGINT | **Advisory.** Active, not-yet-migrated members with external readers **and** row filters or column masks (`FGAC_REQUIRED`): those readers stop at convert until cross-engine ABAC is set up. Does not affect `wave_state`. |
| `remaining_tables` | BIGINT | `total_tables - (converted + converted_external + validated + cleaned)`. |
| `wave_state` | STRING | Derived lifecycle (below). |

`wave_state` precedence, exactly as in `progress.create_wave_status_view_sql`:

| Condition | `wave_state` |
|---|---|
| fully migrated **and** (`open_post_convert_holding > 0` **or** optimize still pending) | `AWAITING_ACTIONS` |
| fully migrated | `DONE` |
| all tables `rolled_back` | `ROLLED_BACK` |
| `blocked > 0` and `converting + converted + converted_external = 0` | `BLOCKED` |
| `converting + converted + converted_external + validated + cleaned > 0` | `IN_PROGRESS` |
| `dry_run_ok > 0` and `open_pre_convert > 0` | `AWAITING_ACTIONS` |
| `dry_run_ok > 0` | `READY` |
| otherwise | `PLANNED` |

"Fully migrated" here is `total_tables = validated + cleaned + converted_external` (the
`fully_migrated` column additionally requires `total_tables > 0`). So an all-`DROPPED` wave
(`total_tables = 0`) reads `fully_migrated = false`, and its `wave_state` is `DONE` only when
`open_post_convert_holding = 0`: the holding clause of the first branch has no `total_tables > 0`
guard, so leftover holding actions make it `AWAITING_ACTIONS`. "Optimize still pending" is at least one active member with
`optimize_run_at IS NULL`.

The conductor schedules only `READY` and `IN_PROGRESS` waves
(`conductor._RUNNABLE_WAVE_STATES`).

---

## `action_queue_open` (view)

`migration_actions` filtered to `status IN ('OPEN','IN_PROGRESS')` (so `DEFERRED` rows are
excluded; `migration_runbook` lists them), ordered
`blocking DESC`, then `PRE_CONVERT` → `POST_CONVERT` → other, then
`catalog, schema, table_name, action_kind`.

Columns (26): `action_key`, `action_id`, `action_kind`, `scope`, `catalog`, `schema`,
`table_name`, `full_name`, `target_kind`, `target_id`, `phase`, `blocking`, `status`,
`title`, `detail`, `remediation_sql`, `remediation_api`, `owner`, `assignee`, `confidence`,
`source`, `plan_run_id`, `wave_id`, `detected_at`, `updated_at`, `notes`.

Types match `migration_actions`. Note the view **omits** `resolution`, `evidence`,
`completed_at`, and `completed_by`. They are only meaningful on closed rows.

---

## `action_summary` (view)

Per `catalog, schema, action_kind` status rollup.

| Column | Type | Meaning |
|---|---|---|
| `catalog` | STRING | Catalog. |
| `schema` | STRING | Schema. |
| `action_kind` | STRING | Action kind. |
| `total` | BIGINT | All rows. |
| `open` | BIGINT | `status = 'OPEN'`. |
| `in_progress` | BIGINT | `status = 'IN_PROGRESS'`. |
| `done` | BIGINT | `status = 'DONE'`. |
| `obsolete` | BIGINT | `status = 'OBSOLETE'`. |
| `deferred` | BIGINT | `status = 'DEFERRED'`. |
| `open_blocking` | BIGINT | Open or in-progress **and** `blocking`. |

`open` is a reserved-ish identifier in some clients; quote it as `` `open` `` if your SQL
driver complains.

---

## `wave_action_status` (view)

Per `(plan_run_id, wave_id)` open-action rollup. Restricted to rows where both
`plan_run_id` and `wave_id` are non-`NULL`. This is the read surface `wave_status` joins.

| Column | Type | Meaning |
|---|---|---|
| `plan_run_id` | STRING | Plan generation. |
| `wave_id` | STRING | Wave. |
| `open_actions` | BIGINT | `OPEN` or `IN_PROGRESS`. |
| `open_blocking` | BIGINT | Of those, `blocking`. |
| `open_pre_convert` | BIGINT | Of those, `phase = 'PRE_CONVERT'`. |
| `open_post_convert` | BIGINT | Of those, `phase = 'POST_CONVERT'`. |
| `open_reshare` | BIGINT | Of those, `action_kind = 'RESHARE_D2D'`. |
| `open_compat` | BIGINT | Of those, `action_kind = 'ENABLE_COMPAT'`. |
| `deferred_post_convert` | BIGINT | **Display-only.** `status = 'DEFERRED'` and `phase = 'POST_CONVERT'`; not part of any `open_*` count, so it never holds a wave. |

---

## `freeze_ledger_open` (view)

`freeze_ledger` filtered to `FAILED` first, `FREEZE_PENDING`, `FROZEN` and
`RESTORE_PENDING` together, then `PLANNED`. Within each group the order is
`catalog, schema, table_name, op_kind`.

Columns (33): `ledger_key`, `action_key`, `op_kind`, `scope`, `catalog`, `schema`,
`table_name`, `full_name`, `target_kind`, `target_id`, `prior_pause_status`,
`prior_po_enabled`, `prior_run_id`, `trigger_type`, `checkpoint_location`, `freeze_run_id`,
`plan_run_id`, `wave_id`, `dry_run`, `status`, `frozen_at`, `frozen_by`, `evidence`,
`notes`, `updated_at`, `resource_key`, `operation_id`, `original_json`, `verified_at`,
`restore_operation_id`, `restore_started_at`, `restart_id`, `restore_verified_at`.

Types match `freeze_ledger`. The view **omits** `action_id`, `unfrozen_at`, and
`unfrozen_by`. Check the base ledger and physical claim too: a crash can leave
claim closeout pending after terminal ledger publication, or a claim without a
matching ledger row. An empty view does not prove all workloads are restored.

---

## `wave_gate_latest` (view)

Latest evaluation per `(plan_run_id, wave_id, gate_kind, source)` from the append-only
[`wave_gate_evaluation`](#wave_gate_evaluation) table. A later preview cannot replace
an execution observation.

```sql
SELECT <all 19 columns>
FROM (
  SELECT <all 19 columns>,
    ROW_NUMBER() OVER (
      PARTITION BY plan_run_id, wave_id, gate_kind, source
      ORDER BY evaluated_at DESC, evaluation_id DESC
    ) AS _rn
  FROM wave_gate_evaluation
)
WHERE _rn = 1
```

`NULL` `wave_id` / `plan_run_id` (schema-level campaign and selector-level wave-target rows)
form their own partitions, so the latest campaign / wave-target verdict is deduped the same
way. Columns (19) match `wave_gate_evaluation` exactly.

**Single-result readers.** The [app query](../../../app/config/queries/wave_gate_latest.sql)
requires one nonblank current plan, scopes waves through `wave_plan` membership and
handles NULL-wave campaign and selector rows separately. For compaction, stream and
writer coverage it picks `04_convert` first, otherwise the newest preview, then validates
the selection. Missing ordering fields, an unrecognized source or inconsistent evidence
cannot expose an older pass. If a legacy view hid an execution row, the query checks
the base table for its existence and suppresses the preview without recovering a verdict.

MCP preflight filters the plan and wave before the result cap. `PASS` requires `passed=true`,
zero gaps, a unique evaluation identity within the plan and wave, and NULL notes. An execution pass also needs a
nonblank Jobs run ID. A labeled preview need not have one and is not a run receipt.
`preflight_scope.producer_evidence_ok` checks the required publication markers across
the wave before narrowing to a table. It does not recompute detail digests; `04` does.
`FAIL` with
`passed=false` maps to `UNVERIFIED` even with an unknown total. `UNKNOWN`, missing or
invalid evidence maps to null. A known gap takes priority; otherwise unknown coverage
blocks a conversion-ready scope without recommending a freeze.
Preflight reports the sources; even `READY_TO_CONVERT` is advice, not a run guarantee.

`convert_authority_for_wave` pairs each still-to-convert name with the current plan,
wave, state and text revision for comparison with the membership read. A tie for
latest `evaluated_at`, an undated observation or a conflicting recorded plan/wave
pin leaves the verdict unavailable; never look back for an older `AUTHORIZED`.
Preflight checks the actor, read success and verdict consistency. Permissions,
coverage, action status and schedules are advisory observations outside the scope
digest, not a transaction with the membership read. `04` checks live evidence again.

---

## `migration_runbook` (view)

The one place that answers "what do I have to do by hand?". A `UNION ALL` of:

- **actions**: `migration_actions` where `status IN ('OPEN','IN_PROGRESS','DEFERRED')`
  (`actions.RUNBOOK_ACTION_STATUSES`) **and** `COALESCE(remediation_sql, remediation_api) IS NOT NULL`,
  so a deferred re-share/Compat stays listed with `status = 'DEFERRED'`;
- **outstanding freeze ops**: `PLANNED` statements, `FROZEN` restore guidance
  and `FREEZE_PENDING`, `RESTORE_PENDING`, `FAILED` or unverified freeze inspection.
  `LEGACY_FROZEN` and `UNKNOWN` are display labels, not ledger transitions; and
- **convert-permission grants**: `ownership_ledger` `op_kind = 'GRANT'` rows where `status IN
  ('PLANNED','GRANTED')`, each rendered as its exact `GRANT` (item kind `GRANT_PRIVILEGE`) plus,
  unless the privilege was held before, the `REVOKE` cleanup owes (`REVOKE_PRIVILEGE`); and legacy
  lease rows (`op_kind = 'LEASE'`, `status = 'LEASED'`) as manual guidance only
  (`RESTORE_OWNERSHIP`, POST_CONVERT, non-blocking; `<original owner>` when the prior owner was
  never captured). A legacy `PLANNED` lease preview yields nothing: no lease is ever offered again
  (`runbook.entries_from_ownership_ledger`).

Filtered to `statement IS NOT NULL`, ordered `phase_rank`, `blocking DESC`, then
`catalog, schema, full_name, source_kind, item_kind`.

| Column | Type | Meaning |
|---|---|---|
| `phase` | STRING | `PRE_CONVERT` \| `CONVERT` \| `POST_CONVERT`. |
| `phase_rank` | INT | `0` pre, `1` convert, `2` post, `9` other. Sort on this. |
| `blocking` | BOOLEAN | PRE_CONVERT freeze entries are blocking; `FROZEN` and `RESTORE_PENDING` are POST_CONVERT guidance. |
| `scope` | STRING | `TABLE` \| `SCHEMA`. |
| `catalog` | STRING | Catalog. |
| `schema` | STRING | Schema. |
| `full_name` | STRING | Table. |
| `source_kind` | STRING | `ACTION` (from the action queue), `FREEZE_LEDGER` (from the freeze ledger), or `OWNERSHIP_LEDGER` (from the ownership ledger). |
| `item_kind` | STRING | `action_kind` for actions, `op_kind` for freeze / ownership rows. |
| `title` | STRING | Human title. |
| `statement` | STRING | Remediation, preview or inspection guidance. Never replay a pending operation from this field. |
| `status` | STRING | Source-row status. |
| `plan_run_id` | STRING | Plan generation. |
| `wave_id` | STRING | Wave. |

`PLANNED` statements describe the intended operation, not a substitute for the
workspace, ownership, verification and recovery checks of the deployed Jobs.
So the runbook is never silently empty when work is owed.

The same content is exportable read-only by `09_cockpit` (`manual=export_runbook`) as `.sql`
and `.md` to a UC Volume. That export never executes anything.

**The export is slightly broader than the view.** `runbook.build_runbook`, the pure function
behind the export, unions three sources: `OPEN`/`IN_PROGRESS`/`DEFERRED` actions (the same
statuses as the view), preview, restoration and inspection entries from the freeze ledger,
**and** managed-location blockers (`source_kind = 'BLOCKER'`, with remediation from
`runbook._BLOCKER_REMEDIATION`, e.g. `ALTER CATALOG <cat> SET MANAGED LOCATION '<url>';`).
The SQL view carries the first two. Query the view for a live feed; use the export when you
need the blocker remediations alongside it.

---

## Related pages

- [job-api.md](./job-api.md): the invoke surface.
- [external-control-plane.md](./external-control-plane.md): integration patterns and example SQL.
- [../reference/action-queue.md](../reference/action-queue.md): action-queue deep dive.
- [../state-machine.md](../state-machine.md): the `state` column's domain.
