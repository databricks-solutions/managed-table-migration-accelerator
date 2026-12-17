# Job contract

> Generated against repository base commit
> `ecb7be779a322b4215b98c762ab16a0934fa00fd` on 2026-08-26.
>
> Provenance caveat: the audited tree also contained uncommitted job, notebook, and
> `src/migration` changes. The SHA identifies the base commit, not a clean, fully
> reproducible source snapshot. Regenerate this contract after those inputs are committed.

This is the invoke and operational contract for the migration jobs consumed by the
Databricks App and any external control plane. Its source of truth is the current
`resources/job_*.yml`, corresponding notebooks, and `src/migration/*`; prose elsewhere is
secondary.

The repository contains **22 operator-facing bundle jobs**, plus the interactive
`notebooks/09_cockpit.py` operator surface, plus two E2E seeder jobs. The interactive cockpit is
not a Workflow job and has no bundle key. The last bundle job, `job_11e_bulk_cockpit` (§22), is,
like `09_cockpit`, a **reflect+launch** surface: it reflects the planner-computed
parallel-safe bulk batches and triggers the four `job_11*` bulk jobs, plus the lease, re-share,
Compat and optimize jobs with a `batch_id` selector, via `jobs.run_now`. It
gates its own launches (SR11 requires `convert_ready` or `resume_convert`, a matching
`expected_batch_digest`, `confirm_convert` and `confirm_vacuum_window`; unfreeze requires
`all_validated`; Compat requires a location). It never mutates customer tables itself.
See §22 for its control-plane writes.

All Jobs API parameter values are strings. Types below are their logical interpretation:

- **Run-now**: declared at job level; a UI can pass it through `job_parameters`.
- **Deploy-fixed**: a notebook `base_parameter`; not overridable through the current
  run-now contract.
- **Widget-only**: defined only by the notebook; also not part of the deployed run-now
  contract.
- Unless explicitly marked required, parameters are optional because the job, task or
  widget supplies a default. Boolean parameters accept `true|false`. Catalog, schema,
  table, workspace-path and Volume-path strings accept the platform's corresponding
  identifier/path domain; blank behavior is stated per parameter.
- Durations are operational estimates, not code-enforced SLAs.

Repeated parameters have these complete semantics wherever referenced:

- `manifest_catalog`: string; optional because a default is injected; default `main`;
  valid UC catalog identifier; selects the catalog containing migration control objects.
- `manifest_schema`: string; optional because a default is injected; default `migration`;
  valid UC schema identifier; selects the schema containing migration control objects.
- `catalog_filter`: glob string; optional; default `*`; any glob accepted by the notebook's
  filter helper; scopes candidate catalogs.
- `schema_filter`: glob string; optional; default `*`; any glob accepted by the notebook's
  filter helper; scopes candidate schemas.
- `parallelism`: integer; optional; job-specific default stated below; values parseable as
  integers and generally clamped to `>=1`; controls concurrent work on distinct targets or
  ETA rollups, never parallel operations on one table.
- `plan_run_id`: string; conditionally required with `wave_id`; default blank; any
  persisted plan identifier; pins an operation to one plan generation.
- `wave_id`: string; conditionally required with `plan_run_id`; default blank; any
  persisted wave identifier; pins an operation to one wave.
- `target_schema`: string; conditionally required when no plan/wave selector is supplied;
  default blank; exact two-part `catalog.schema`; selects a schema scope.
- `confirm_execute`: boolean; optional; default `false`; `true|false`; false previews
  without changing workloads, true permits execution subject to the stage's checks.
  Preview reads and control writes vary by stage. For `07` this controls only
  permission changes; `confirm_vacuum` defaults independently to `false`.
- `expected_recovery_digest`: `06` only; empty previews the exact scope.
  `recover_operation_id` is optional for a single interrupted table, never a wave.
- `job_id` / `job_run_id`: task inputs injected as `{{job.id}}` / `{{job.run_id}}`,
  not operator-supplied selectors. Workload execution (`03c`, `05b`, their `11b`/`11d`
  branches and `06` exact restore) requires both valid Jobs IDs **and** the SDK client's
  numeric workspace ID. They identify the worker, not the workload being paused.
  Preview can omit the Jobs IDs, not the workspace when inspecting workloads. Use
  deployed Jobs for execution; never manufacture IDs in an interactive notebook.
- `telemetry_enabled`: boolean; **deploy-fixed** from the bundle variable
  `${var.telemetry_enabled}` (default `true`) on every notebook task that runs an instrumented
  stage notebook (00, 02, 03, 03c, 03d, 04, 05, 05b, 06, 07, 08, 08b, 08c, 11e, 99 — including
  the nested `for_each` tasks of 04 and 11/11b/11c/11d and job_10's dry-run task); `false`, `0`,
  `no` or `off` disables it. When on, the stage stamps closed-vocabulary usage signals (stage,
  mode, outcome, banded counts, blocker/error codes; never names, paths or identities) on one
  cheap `current_user.me()` call to this workspace. Pure observability: it never reads or
  changes a gate, never raises, writes no control table, and is not part of the run-now
  contract. Signal catalogue: `backend/docs/operations/telemetry.md`.

Who the jobs run as:

- Every operator-facing job and `job_99_setup` (24 jobs) carries `run_as: ${var.jobs_run_as}`,
  a complex bundle variable (`service_principal_name`, `group_name` or `user_name`; default
  `{user_name: <the deployer>}` on every target, `prod` included; no target overrides it). The
  installer's `jobs_identity=sp:<application-id>` switches it to a service principal through
  `variable-overrides.json` and a redeploy. The two E2E seeder jobs have no `run_as` and run as the deployer. No target sets `run_as`: on a
  target it also applies to the app, which the Apps platform refuses. Pinned by
  `test_jobs_run_as.py`.
- The jobs' identity needs `CAN_MANAGE_RUN` on every job of the deployment (the `09` / `11e`
  `run_now` launches and the `run_job_task` conductor tails). The installer grants it as one
  `JOBS` plan line through the Permissions API (an additive update), never as bundle
  `permissions`, which would replace each job's access list and drop the app SP's run permission.
- The installer's `jobs_identity` option changes the identity by writing
  `.databricks/bundle/<target>/variable-overrides.json`; it takes effect at the next
  `bundle deploy` (the CLI offers to run it; `--yes` skips the prompt).

Common write sets:

- `audit_log`: append-only `audit_log[*]` rows, including nullable `operation_id`.
- Action progress: `status`, `resolution`, `evidence`, `completed_at`, `completed_by`,
  `updated_at`, as applicable to the transition.
- `wave_gate_evaluation`: complete 19-column append-only gate verdict rows.
- `freeze_ledger`: 36 columns, including nullable freeze and restore proof. A pending
  or legacy record is not authorization to repeat an effect or evidence of suspension.
- `migration_resource_claims`: bootstrap creates the registrar in the same Delta
  statement as the table. The physical claim coordinates logical ledger keys; it
  does not establish the originating workspace of a discovered job. Pending claims
  and conversion pins have no expiry. See [workload identity and recovery](./control-tables.md#workload-identity-and-recovery).

### Current-plan identity

The App and every other consumer MUST define the current plan as the **single non-null
`plan_run_id` present in `wave_plan`**. The planner fully replaces `wave_plan`; it is a
current-state snapshot, not plan history. Zero rows means no current plan. Mixed generations
or any NULL or blank `plan_run_id` MUST fail closed until the planner is rerun.

Consumers MUST NOT resolve a mixed snapshot with `MAX(plan_run_id)`, lexicographic sorting,
or the greatest `planned_at`; `planned_at` is generation metadata, not a conflict resolver.
The latest `migration_next_actions` row is selected by `as_of`, but it may be combined with
plan-scoped views only when its `plan_run_id` equals the current `wave_plan.plan_run_id`
(or both are null when no plan exists). A mismatch is a stale recommendation: refresh or
recompute it, and do not render its directive beside another plan's waves.

### Reviewed conversion launches

The default `04` request binds **one wave**. `11` always binds **one full batch**,
including on resume. Echo the identifiers and digest from the same
[complete review](./control-tables.md#reviewed-conversion-scope); never derive them
from a count, the next-step command, or a later read. A digest compares snapshots.
It does not grant permission or replace either human confirmation.

1. **Verify the deployed job.** The app/MCP server checks capability at review and
   again before launch. `09` and `11e` check before launching the child. Use a fresh,
   complete Jobs Get for the exact client and job ID to be run. Require the
   `mtm_review: scope-v1` tag, matching parameter names and safe defaults, the
   enabled selector, and its success-only `for_each` over `wave_targets` running
   `04_convert` with the independent `selected_*` inputs below. A tag alone is
   insufficient. Both adapters check request, gate, retry and Jobs identity bindings.
   The `ALL_DONE` refresh must point only at the independently resolved conductor,
   without overrides. Require the separate [outcome leaf](#operation-outcomes),
   its direct dependencies, result bindings and the `convert` receipt inputs on
   selector, worker and checker. Jobs metadata proves wiring, not notebook contents. Keep
   readers, notebooks, shared code and job definitions at compatible versions.
   An unreadable, partial, legacy or mismatched definition means **no launch**.
   Direct Jobs/CLI callers must verify the deployment too: an old job can ignore
   unknown parameters. Never retry without pins, switch jobs, or fall back to an
   unreviewed request on refusal.
2. **Resolve and compare before publication.** Both conversion selectors compare
   the selected join with an independent bounded review and repeat selection
   before publishing. Bulk repeats workload checks as well. `reviewed_selection`
   contains `plan_run_id`, `batch_id`, `batch_digest` (both batch fields blank
   for `04`), `allow_unreviewed` (boolean), `waves` (all `[wave_id,scope_digest]`
   pairs) and `targets` (remaining wave IDs). `wave_targets` carries only those
   targets as `{plan_run_id,wave_id,scope_digest}`. Check each task value against
   **48 KiB** before publishing any. Do not truncate or split the review.
3. **Check the worker independently.** `selected_plan_run_id`, `selected_wave_id`
   and `selected_scope_digest` come from `{{input.plan_run_id}}`, `{{input.wave_id}}`
   and `{{input.scope_digest}}`. They are task-only, never job parameters. The worker
   compares them with the selector's `reviewed_selection` task value and original
   request, including the batch digest over all pairs for `11`. It checks its
   complete wave and actionable targets on entry, rereads the wave before claim
   and checks it again after waiting, before each dispatch. Only this attempt's
   claim and subsequent `CONVERTING` or released `BLOCKED` transition are accounted
   for in that comparison. A change to another member, generation, bucket or
   revision refuses dispatch. A refusal stops queued dispatches in this wave;
   already-started work cannot be recalled. Inspect outstanding claims and in-flight work;
   refresh and review again. There is no cross-wave transaction or automatic retry.

The strict HTTP/MCP launch schemas accept only the reviewed selector fields and
both literal `true` confirmations in conversion parameters. They reject extra
selectors, overrides and the expert switch. MCP also requires `confirm=true` for
mutation; bulk tools remain withheld. The server supplies attribution, preserves
the request ID as the Jobs idempotency token and refuses an active run (`409`) or
unverified capability (`503`) before submitting. Do not infer VACUUM consent from
suggested arguments.

The local browser sends the reviewed pins in each conversion POST:

- `convert` (one wave): `wave_ids`, `expected_plan_run_id`, `expected_scope_digest`.
- `bulk_convert` (full batch): `plan_run_id`, `batch_id`, `expected_batch_digest`.

Both require independent operator confirmations for `confirm_compaction_paused`
and `confirm_vacuum_window`. The server refuses legacy requests missing a pin or
either confirmation; it never fills them in. Mocked POSTs do not prove deployment
compatibility. Verify the deployed job graph as in step 1 before launch.
Neither stored gate results nor a preflight recommendation supersede `04`'s live checks.

### Lifecycle exclusion

These common reads and writes apply to profiling and reconciliation, source scan,
redirect decisions, planning, compaction scan, dry run, conversion, validation,
rollback, VACUUM and optimization, including their campaign and bulk callers.

- `migration.lifecycle` compares the selected `state`, `state_revision` (legacy NULL
  compares as zero) and `operation_id` inside a conditional Delta `MERGE`. The initial
  owner must be NULL; subsequent writes require this attempt's ID. Every accepted
  write increments the revision and stamps `updated_at` at statement time,
  including same-state changes, claims and releases. This invalidates older
  recommendations; accepted checks retain their own audit times. Only terminal publication
  or release stamps nullable `last_operation_id` (`STRING`) for conditional readback. It grants no authority
  and does not prove an effect.
- `audit_log` `LIFECYCLE_CLAIM/STARTED` records a request, not acquisition. A stale,
  competing or incomplete claim stops dispatch (`SKIPPED`); only this attempt's
  confirmed unused claims can be released. Refresh the selection after a mismatch.
- Fresh `04` and `06` executions confirm the complete claim, append stage `STARTED` intent, then
  publish `CONVERTING` or `ROLLING_BACK`. `07` retains `VALIDATED` during VACUUM.
  Each `SET MANAGED`, `UNSET MANAGED`, `VACUUM` or requested `05` UniForm refresh
  requires a single-use dispatch permit per table and attempt and a fresh ownership
  check after waits. Retrying a conditional Delta write never retries the effect.
  Outcome audit precedes terminal manifest publication. These are separate writes.
- `03` and `05` append immutable `VALIDATE` events, then compare and set (CAS) the
  verdict and stage pointer while retaining ownership. A scoped cache `MERGE` follows
  before release. See [accepted checks](./control-tables.md#accepted-checks).

**Upgrade:** stop launches and drain old writers, including queued and running tasks
across workspaces sharing the control plane. Upgrade all writers together. Before
fan-out, `04_select_waves` reconciles existing manifest columns and `11_select_batch`
ensures the manifest; both ensure and reconcile `audit_log`.
Do not bypass the selector with a worker-only launch. Newly added receipt columns
start NULL on existing rows. Older stream and writer strings may remain but do
not satisfy `stream:v2` or `writer:v2`, even for empty results. Refresh control
objects and re-profile the affected scope with `job_00_profiler` before conversion;
a selector, dry run, freeze or compaction-only rescan cannot establish all five
receipts. Inspect outstanding legacy brackets with their owners **before**
switching writers: a label without its original snapshot, owner and verified claim
cannot be adopted by a new freeze or restore. Preserve the records; do not infer
the old settings from an already paused workload.

**Interruption:** a retained claim or an unowned legacy `CONVERTING`/`ROLLING_BACK`
row requires [operator inspection](../../../docs/08-conversion-and-validation.md#inspect-an-interrupted-operation).
Stop overlapping work, confirm the task has drained and compare the manifest with
operation-specific audit and live table history. Neither elapsed time nor a `resume`
recommendation permits takeover. Never clear an owner or replay an uncertain call.
Only [reviewed single-table recovery](#10-job_06_rollback) can conditionally
exchange an interrupted owner after proving the original worker has stopped.

### Recovery deployment contract

Both `job_06_rollback` and `job_07_post_convert_cleanup` require `mtm_recovery: cycle-v1`.
Before even a manual preview, verify the tag and matching deployment: old jobs may
ignore new parameters and act immediately. The app and MCP check Jobs Get for the
bound ID, complete settings, exact defaults and task inputs, control schema, Jobs
provenance, worker and retry settings, and the `06` conductor refresh and
status-only `check_outcome` leaf (`07` has neither).
Both workers require `max_retries: 0` and `disable_auto_optimization: true`. Missing,
partial or incompatible metadata blocks submission; never retry via an older alias.
This check cannot attest to notebook contents. Upgrade readers, jobs and notebooks
together and reconcile the additive control columns **before** preview. Legacy NULLs
are not conversion proof. Live Jobs metadata, UC identity continuity across the
switch, warehouse SQL and competing Delta sessions still need qualification.

AppKit's `POST /api/jobs/:alias/run` rejects `convert`, `bulk_convert`, `rollback`
and `cleanup`, even with valid inputs. HTTP launches use the checked `/trigger`
route; MCP uses the same trigger checks. Never fall back to `/run`.

### Operation outcomes

Jobs status, the operation verdict, each table's data checks and each workload's
verified restore are separate facts. Neither a successful conductor refresh nor
`stage_run_ledger` establishes any of the other three. The authoritative operation
record is [`operation_receipts`](./control-tables.md#operation-receipts), not telemetry.

| Job | `receipt_stage` | Selector → substantive task | Actual child attempt |
|---|---|---|---|
| `03c` | none | `freeze` | **Status only**; inspect the verified physical claim and logical freeze ledger. |
| `11b` | none | `select_batch` → `freeze_batch` | **Status only**; `freeze_one_wave` per wave, same proof as `03c`. |
| `04` | `convert` | `select_waves` → `convert_waves` | `convert_one_wave` per selected plan/wave |
| `11` | `convert` | `select_batch` → `convert_batch` | `convert_one_wave` per selected plan/wave |
| `05` | `validate` | `validate` selects and works | `single` |
| `11c` | `validate` | `select_batch` → `validate_batch` | `validate_one_schema` per selected catalog/schema, **not wave** |
| `05b` | `unfreeze` | `unfreeze_verify` selects and works | `single` |
| `11d` | `unfreeze` | `select_batch` → `unfreeze_batch` | `unfreeze_one_wave` per selected plan/wave |
| `06` | none | `rollback` | **Status only**; recovery uses its own audit and claim receipts. |

These are **task inputs**, not run-now parameters. For receipt stages Jobs resolves
`receipt_workspace_id={{workspace.id}}`, `job_id={{job.id}}`, `job_run_id={{job.run_id}}`,
`receipt_repair_count={{job.repair_count}}`, `receipt_task_key={{task.name}}`,
`receipt_task_run_id={{task.run_id}}` and `receipt_execution_count={{task.execution_count}}`
on the selector, actual worker and checker. The stage is fixed by the bundle.
Never copy the outer loop's task identity to a child. Unresolved references,
partial IDs and manual runs cannot certify an operation.

1. Persist and read back `EXPECTED` before making the exact child list available
   to workers. Single workers do this themselves before `STARTED`. An explicitly
   empty selection is distinct from a selector that did not publish.
2. Record the actual attempt and target set before work. Publish `RESULT` and
   supporting evidence after the stage's own publication, then `COMPLETE`.
   Missing results are not successful skips. No receipt authorizes retry.
3. The worker observing a complete set (the selector for zero children) publishes
   `RUN` under the **selector's** identity and stage. `child_key` is NULL,
   `outcome` is the aggregate verdict, `check_num` counts all non-`RUN` rows and
   `evidence_digest` binds `[outcome, body]` in [receipt ID order](./control-tables.md#operation-receipts). Concurrent
   finishers derive the same row; late conflicting evidence invalidates the read.
4. `recompute_next_step` still runs with `ALL_DONE`. A separate, read-only
   `check_outcome` leaf (`ALL_DONE`, no retry) depends directly on the worker,
   refresh and any selector. Its fixed `worker_task` selects the required stage.
   `worker_result`, `conductor_result` and, for fan-out, `selector_result` bind
   to `{{tasks.<task_key>.result_state}}`. Only literal lowercase `success`
   passes each check, unlike SDK `SUCCESS`. For the six receipt jobs only a
   verified `SUCCEEDED` or `NO_OP` passes. `03c`, `11b` and `06` check only
   their task results, including the selector on `11b`. Automatic retry and
   serverless auto-optimization are disabled on these workers and the `11b`
   selector. The leaf never writes evidence, reruns work or changes Jobs
   history. Cancellation or exclusion can leave no completed check.

The six receipt jobs read and write `operation_receipts[*]`; their checkers
only read it. The backend verifies up to 1,000 children and 50,000 rows
**including** `RUN`. A repair must have its own complete selector, workers and
checker. Partial repairs cannot borrow prior evidence. This does not authorize
rerunning a mutation to fill a gap.
Missing, truncated, overlapping, mixed-attempt or conflicting evidence is
`UNKNOWN`. Ignore `NO_OP` when work exists: `UNKNOWN` dominates, then `PARTIAL`
(including success mixed with failure or refusal), then `FAILED`, `REFUSED`,
`SUCCEEDED`. Only explicit empty work or all no-ops yields `NO_OP`. A completely
refused conversion is not an empty success. A failed Jobs result can coexist
with a committed change; inspect before considering another operation.

## Control-column registry

Within this document, `<object>[*]` means every column listed here. This keeps per-job
read/write declarations concise without leaving "all columns" undefined.

- `table_manifest[*]`:
  `catalog,schema,table_name,full_name,table_type,table_owner,data_source_format,storage_location,storage_sub_directory,table_size_bytes,num_files,created,last_altered,uniform_iceberg_enabled,min_reader_version,min_writer_version,table_features,is_delta_shared,has_streaming_writer,has_external_non_databricks_writer,has_path_based_access,needs_compatibility_mode,downstream_consumer_count,eligibility,blockers,size_band,size_source,est_data_copy_minutes,est_data_copy_seconds,est_downtime_minutes,compat_mode_sql,access_notes,access_confidence,path_access_entities,path_access_last_seen_at,path_access_scan_status,path_access_clean_at,path_access_located_sources,path_access_scan_notes,path_redirect_verdict,path_redirect_consumers,path_redirect_eligible,path_redirect_optin_status,path_redirect_optin_at,path_redirect_optin_by,path_redirect_optin_reason,path_redirect_optin_fingerprint,min_consumer_dbr,has_below_floor_consumer,readers_below_zero_downtime,consumer_dbr_confidence,consumer_runtime_notes,last_write_at,last_read_at,write_count,read_count,recency_scanned_at,recency_notes,last_compaction_at,compaction_actor_count,has_recurring_compaction,compaction_scanned_at,compaction_notes,last_vacuum_at,partition_columns,clustering_columns,cluster_by_auto,write_interval_p50_s,write_interval_p90_s,predicted_next_write_at,convert_window_ready,convert_window_slack_min,convert_window_confidence,window_scanned_at,convert_window_notes,writer_classes,has_adhoc_writer,writer_scanned_at,writer_notes,next_scheduled_write_at,writer_schedule_verdict,writer_schedule_reason,writer_schedule_notes,po_enabled,optimize_run_at,optimize_po_declined,validation_failed,history_scanned_at,reconcile_probed_at,discovery_run_id,discovered_in_workspace_id,discovered_by_principal,discovery_source,first_seen_at,last_seen_at,state,assessed_at,updated_at,state_revision,operation_id,last_operation_id,conversion_cycle_id,dry_run_operation_id,validation_operation_id,producer_access,producer_stream,producer_compaction,producer_writer,producer_actions`.
- `location_map[*]`:
  `scope_type,scope_name,managed_location,region,cloud,resolution_status,resolution_note,updated_at`.
- `wave_plan[*]`:
  `full_name,catalog,schema,plan_run_id,planned_at,wave_id,wave_order,wave_label,group_key,wave_seq_in_group,wave_count_in_group,bucket,blast_radius,downstream_consumer_count,size_band,table_size_bytes,est_data_copy_minutes,est_downtime_minutes,planned_table_count,planned_total_bytes,recommended_cores,recommended_warehouse,max_size_band,exceeds_wave_byte_cap,has_streaming,has_external_consumer,is_delta_shared,needs_compatibility_mode,cross_region_risk,planned_window,updated_at`.
- `wave_parallel_groups[*]`:
  `plan_run_id,wave_id,wave_order,bucket,group_key,batch_id,batch_order,parallel_degree,blocked_from_parallel,conflict_reason,table_count,size_bytes,est_copy_min,max_downtime_min,recommended_warehouse,computed_at`.
- `comms_feed[*]`:
  `plan_run_id,wave_id,wave_order,wave_label,full_name,owners,downstream_consumers,downstream_consumer_count,blast_radius,est_downtime_minutes,recommended_cores,recommended_warehouse,max_size_band,planned_window,updated_at`.
- `audit_log[*]`:
  `audit_id,full_name,action,phase,from_state,to_state,operator,runtime_version,sql_command,pre_convert_version,pre_convert_num_files,pre_convert_size_bytes,error_class,error_message,detail,start_time,end_time,created_at,plan_run_id,wave_id,actual_cores,recommended_cores,cluster_size_status,operation_id,job_id,job_run_id,conversion_cycle_id,uc_table_id`.
- `migration_actions[*]`:
  `action_key,action_id,action_kind,scope,catalog,schema,table_name,full_name,target_kind,target_id,phase,blocking,title,detail,remediation_sql,remediation_api,owner,confidence,source,plan_run_id,wave_id,detected_at,updated_at,status,assignee,resolution,evidence,completed_at,completed_by,notes`.
- `compaction_sources[*]`:
  `full_name,catalog,schema,actor_kind,actor_id,actor_name,cluster_id,operation_class,last_compaction_at,compaction_count,median_interval_seconds,is_recurring,confidence,scanned_at,notes,next_scheduled_run_at`.
- `writer_sources[*]`:
  `full_name,catalog,schema,entity_type,entity_id,writer_class,confidence,scanned_at,notes,next_scheduled_run_at,actor_workspace_id`.
- `freeze_ledger[*]`:
  `ledger_key,action_key,action_id,op_kind,scope,catalog,schema,table_name,full_name,target_kind,target_id,prior_pause_status,prior_po_enabled,prior_run_id,trigger_type,checkpoint_location,freeze_run_id,plan_run_id,wave_id,dry_run,status,frozen_at,frozen_by,unfrozen_at,unfrozen_by,evidence,notes,updated_at,resource_key,operation_id,original_json,verified_at,restore_operation_id,restore_started_at,restart_id,restore_verified_at`.
- `migration_resource_claims[*]`:
  `resource_key,operation_id,ledger_keys,status,restore_operation_id,revision,pins,write_id,restore_from`.
- `ownership_ledger[*]`:
  `ledger_key,action_key,action_id,op_kind,scope,catalog,schema,table_name,full_name,prior_owner,new_owner,dry_run,status,leased_at,leased_by,restored_at,restored_by,plan_run_id,wave_id,evidence,notes,updated_at,securable_type,securable_name,privilege,grantee,prior_held,added,granted_at,revoked_at`.
- `convert_authority[*]`:
  `authority_key,full_name,catalog,schema,table_name,actor,status,basis,basis_via,missing,grant_sql,grant_requests,self_grantable,metastore_admin,table_owner,schema_owner,catalog_owner,reason,reads_ok,source,plan_run_id,wave_id,job_run_id,evaluated_at`.
- `wave_gate_evaluation[*]`:
  `evaluation_id,evaluated_at,gate_kind,plan_run_id,wave_id,group_key,catalog,schema,verdict,passed,reason,item_count,detail,selector,include_streaming,source,operator,job_run_id,notes`.
- `operation_receipts[*]`:
  `receipt_id,workspace_id,job_id,job_run_id,repair_count,task_key,task_run_id,execution_count,stage,receipt_kind,child_key,keys_json,target_key,full_name,operation_id,conversion_cycle_id,target_id,outcome,reason,check_num,check_name,status,detail,evidence_digest,recorded_at`.
- `bulk_decisions[*]`:
  `plan_run_id,batch_id,batch_order,parallel_degree,blocked_from_parallel,conflict_reason,wave_id,wave_order,bucket,group_key,table_count,size_bytes,est_copy_min,max_downtime_min,recommended_warehouse,wave_state,fully_migrated,open_blocking,open_pre_convert,open_pre_convert_auto,open_pre_convert_manual,open_pre_convert_lease_unverified,open_post_convert,open_lease,total_tables,dry_run_ok,converting,converted,validated,cleaned,converted_external,rolled_back,open_post_convert_holding,open_reshare,open_compat,readers_undecided,readers_fgac_required,optimize_pending,wave_writer_verdict,wave_next_scheduled_write_at,convert_ready,blocked,dropped,deferred_post_convert,plan_wave_count,group_count,batch_decision_version,batch_as_of,batch_disposition,batch_rollup,batch_next_step,batch_remaining_reasons,batch_evidence_complete,batch_plan_finished,batch_open_freeze,batch_explicit_start,batch_started,batch_all_validated,batch_recommended`.
- `migration_next_actions[*]`:
  `as_of,plan_run_id,estate_total_schemas,estate_pct_migrated,estate_pct_validated,schemas_done,schemas_in_progress,schemas_blocked,prev_summary,next_step_kind,next_step_title,next_wave_id,next_group_key,next_bucket,next_selector,next_selector_kind,next_job_alias,mutates,reversible,eta_copy_min,max_downtime_min,recommended_warehouse,recommended_cores,remaining_tables,downstream_count,owners,needs_streaming_restart,needs_reshare,needs_compat,below_floor_consumers,ready_now_tables,min_slack_min,resume_needed,blockers_summary,next_next_preview,exact_command,directive,readiness_evaluated,estate_total_tables,estate_migrated_tables,estate_converted,estate_validated_tables,estate_remaining_tables,estate_blocked_tables,estate_discovered_tables,estate_ineligible_tables,estate_open_pre_convert,focus_pins,pin_applied_scope,snapshot_id,scope_key,disposition,evidence_complete,remaining_reasons,plan_finished`.
- `migration_next_actions_by_scope[*]`:
  `as_of,plan_run_id,estate_total_schemas,estate_pct_migrated,estate_pct_validated,schemas_done,schemas_in_progress,schemas_blocked,prev_summary,next_step_kind,next_step_title,next_wave_id,next_group_key,next_bucket,next_selector,next_selector_kind,next_job_alias,mutates,reversible,eta_copy_min,max_downtime_min,recommended_warehouse,recommended_cores,remaining_tables,downstream_count,owners,needs_streaming_restart,needs_reshare,needs_compat,below_floor_consumers,ready_now_tables,min_slack_min,resume_needed,blockers_summary,next_next_preview,exact_command,directive,readiness_evaluated,estate_total_tables,estate_migrated_tables,estate_converted,estate_validated_tables,estate_remaining_tables,estate_blocked_tables,estate_discovered_tables,estate_ineligible_tables,estate_open_pre_convert,focus_pins,pin_applied_scope,snapshot_id,scope_key,disposition,evidence_complete,remaining_reasons,plan_finished,scope_status,wave_index,wave_count,held_streaming_waves,rolled_back_waves,held_review_tables,held_blocked_tables,unplanned_tables,plan_stale_waves,pin_rank`.
- `migration_focus_pins[*]`:
  `event_id,at,action,scope_key,rank,operator,reason,plan_run_id,job_run_id`.
- `migration_control_config[*]`:
  `catalog,schema,warehouse_id,dashboard_id,updated_at`.
- `streaming_plan[*]`:
  `full_name,job_or_pipeline_id,type,role,owner,restart_action,confidence,updated_at,next_scheduled_run_at,entity_type,actor_workspace_id`.
- `consumer_runtime_plan[*]`:
  `full_name,role,entity_id,entity_run_id,compute_id,cluster_id,dbr_version,dbr_major,dbr_minor,below_floor,created_by,confidence,updated_at`.
- `path_access_locations[*]`:
  `full_name,entity_kind,entity_id,entity_name,source_path,cell_index,line_number,snippet,matched_path,confidence,updated_at`.
- `validation_results[*]`:
  `full_name,catalog,schema,check_num,check_name,status,detail,overall_state,validated_at`.
- `dry_run_results[*]`:
  `full_name,catalog,schema,size_band,check_num,check_name,status,detail,dry_run_state,checked_at`.
- `migration_progress[*]`:
  `catalog,schema,total_tables,dry_run_ok,converting,converted,validated,cleaned,blocked,rolled_back,migrated_tables,remaining_tables,pct_migrated,pct_validated`.
- `wave_status[*]`:
  `plan_run_id,wave_id,wave_order,bucket,wave_label,recommended_warehouse,recommended_cores,total_tables,dry_run_ok,converting,converted,converted_external,validated,cleaned,blocked,rolled_back,dropped,open_actions,open_blocking,open_pre_convert,open_pre_convert_auto,open_pre_convert_manual,open_pre_convert_lease_unverified,open_post_convert,open_reshare,open_compat,open_optimize,open_retire,open_restore_ownership,open_post_convert_holding,deferred_post_convert,po_declined_tables,fully_migrated,optimize_pending,open_lease,authority_unevaluated,ready_now_count,readers_undecided,readers_fgac_required,wave_writer_verdict,wave_next_scheduled_write_at,remaining_tables,wave_state,flags_outranking,plan_stale`.
- `action_queue_open[*]`:
  `action_key,action_id,action_kind,scope,catalog,schema,table_name,full_name,target_kind,target_id,phase,blocking,status,title,detail,remediation_sql,remediation_api,owner,assignee,confidence,source,plan_run_id,wave_id,detected_at,updated_at,notes`.
- `freeze_ledger_open[*]`:
  `ledger_key,action_key,op_kind,scope,catalog,schema,table_name,full_name,target_kind,target_id,prior_pause_status,prior_po_enabled,prior_run_id,trigger_type,checkpoint_location,freeze_run_id,plan_run_id,wave_id,dry_run,status,frozen_at,frozen_by,evidence,notes,updated_at,resource_key,operation_id,original_json,verified_at,restore_operation_id,restore_started_at,restart_id,restore_verified_at`.
- `migration_runbook[*]`:
  `phase,phase_rank,blocking,scope,catalog,schema,full_name,source_kind,item_kind,title,statement,status,plan_run_id,wave_id`.

## 1. `job_00_profiler`

**bundle_key:** `job_00_profiler`

**purpose:** Discover EXTERNAL tables, assess eligibility and migration signals, bootstrap
the control plane, and record the config handshake (`catalog`/`schema`/`warehouse_id`). It
has **no Genie or App awareness**. Creating the Genie space, granting the App SP, and
publishing the knowledge docs to the `genie_knowledge` volume are the install-time `job_99_setup`'s job (split out in the
`de55524` refactor so the profiler stays a standalone deliverable).

This job is also the **discovery chunk**: it optionally runs the tier-2 source scan
(`notebooks/01_source_scan.py`, the same logic as `job_01_source_scan` §2) as a second,
gated task. Two toggles (`run_profiler`, `run_source_scan`) select which halves run:
profiler only (default), source scan only, or both. So the app triggers the source scan
through the `profiler` alias and needs no separate binding for it. `job_01_source_scan`
stays bundle-deployed for the standalone CLI path; it is simply no longer app-bound.

The DAG is two independent root condition gates plus one ordering edge: `gate_profiler` →
`profiler`, and `gate_source_scan` → `source_scan`, where `source_scan` also depends on
`profiler` with `run_if: NONE_FAILED`. Because a condition branch that is not taken
leaves its task **Excluded** (and an Excluded upstream is treated as success for a downstream
run_if, unless *all* deps are excluded), source-scan-only works (profiler Excluded, gate ran)
while both-mode runs the scan only after a **successful** profile. A failed profile leaves
the scan skipped and the run loud-failed, never scanning a stale manifest.

A **third** independent gate records the customer's **path-based redirect opt-in**:
`gate_path_redirect` (`path_redirect_action != none`) → `path_redirect_decision`
(`notebooks/01b_path_redirect_optin.py`), ordered after `profiler` and `source_scan` with
`run_if: NONE_FAILED` (an excluded profile/scan in opt-in-only mode does not exclude it), then a
read-only `recompute_next_step` conductor tail (`run_if: ALL_DONE`) gated on the same outcome.
The default `none` excludes all three, so a normal profiler or scan run never executes them.
It is the job's **only mutating mode** (control plane only, audited, operator-attributed).
Name-based access verified by the scan stays the default exit; the opt-in is the exception for
code the customer cannot change.

### Parameters

Run-now:

- `run_profiler`: boolean; optional; default `true`; runs the profiler half. Set `false`
  (with `run_source_scan=true`) for a source-scan-only run.
- `run_source_scan`: boolean; optional; default `false`; runs the folded tier-2 source scan
  (§2 logic). When true, the scan knobs below apply and `scan_source` is forced on internally.
- `force_rescan`: boolean; optional; default `false`; `true|false`; ignores the
  `history_scanned_at` resume marker. Even without forcing, a marker cannot skip
  a missing or failed stream or enabled compaction receipt.
- `catalog_filter`: glob string; optional; default `*`; scopes catalogs.
- `schema_filter`: glob string; optional; default `*`; scopes schemas.
- `scan_mode`: string; optional; default `${var.scan_mode}` (`targeted_jobs`); source-scan
  half only; `broad` selects a workspace walk (see §2).
- `workspace_paths`: comma-separated workspace paths; optional; default
  `${var.scan_workspace_paths}` (`/`); source-scan broad-mode only.
- `exclude_paths`: comma-separated prefixes; optional; default `${var.scan_exclude_paths}`
  (`/Repos,/Shared/Archive`); source-scan broad-mode only.
- `max_notebooks`: integer; optional; default `${var.scan_max_notebooks}` (`500`); clamped
  `>=1`; source-scan broad-mode only.
- `workspace_id`: string; optional; default `${var.workspace_id}`; the authoritative numeric
  workspace/org id stamped into `table_manifest.discovered_in_workspace_id` and
  `profiler_run_ledger.workspace_id`. Deterministic on serverless (the runtime probes in
  `run_ledger.resolve_workspace_id` both fail there); blank falls back to those probes. A NULL
  result WARNs; unknown ownership blocks under federation. Set
  `var.workspace_id` per target so this is populated on every run.
- `path_redirect_action`: string; optional; default `none`; `none|accept|revoke`. Anything but
  `none` runs the opt-in task (`path_access.parse_optin_action`; another value fails the task).
  App/MCP send it with `run_profiler=false` for an opt-in-only run.
- `path_redirect_tables`: string; required with an action; full names split on commas,
  semicolons, or whitespace (`path_access.parse_optin_tables`). There is no implicit opt-in-all.
- `path_redirect_reason`: string; required (non-blank) for `accept`; recorded on the manifest and
  the audit row.
- `confirm_execute`: boolean; optional; default `false` = dry-run (prints each decision, writes
  nothing). Consumed only by the opt-in task.
- `operator`: string; server-injected by the app/MCP (`profiler` is in `OPERATOR_ALIASES`);
  blank falls back to `current_user()`.

Deploy-fixed:

- `manifest_catalog`: string; default `main`.
- `manifest_schema`: string; default `migration`.
- `scan_history`: boolean; optional; default `true`; enables history-based streaming,
  compaction and write-window scans. `false` disables stream and compaction evidence
  even for previously scanned tables.
- `max_history_tables`: integer; optional; default `1000`; `>0` caps the run and `<=0`
  means unlimited; controls the history-scan throttle.
- `history_parallelism`: integer; optional; default `8`; clamped to `>=1`; controls
  concurrent history reads.
- `history_batch_size`: integer; optional; default `200`; clamped to `>=1`; controls
  incremental persistence granularity.
- `scan_consumer_runtime`: boolean; optional; default `true`; enables JOB-consumer runtime
  floor resolution.
- `scan_recency`: boolean; optional; default `true`; enables lineage read/write recency
  aggregation.
- `recency_lookback_days`: integer; optional; default `365`; clamped to `>=1`; sets the
  lineage recency window.
- `scan_compaction`: boolean; optional; default `true`; enables OPTIMIZE/VACUUM attribution.
  Without compaction evidence the profiler cannot certify writer exclusions or the queue.
- `recent_optimize_minutes`: integer; optional; default `120`; practical range `>=0`; sets
  the recent-compaction classification window.
- `scan_writer_schedule`: boolean; optional; default `true`; enables the schedule pass
  (`migration.job_schedule`) that resolves each table's writer jobs' real schedules
  (best-effort Jobs-API read with lineage fallback) and MERGEs the advisory
  `writer_schedule_verdict` (`SAFE_NOW`/`WARN_WINDOW`/`MUST_STOP`/`UNKNOWN`) +
  `next_scheduled_write_at`/`writer_schedule_reason`/`writer_schedule_notes` onto the manifest.
  Degrades to `UNKNOWN` when the schedule can't be read (SR7 — honest, never a green light).
- `writer_schedule_safety_margin_min`: integer; optional; default `15`; practical range `>=0`;
  headroom (minutes) added to the estimated downtime when deciding `SAFE_NOW`/`WARN_WINDOW`/`MUST_STOP`.
- `refresh_actions`: boolean; optional; default `true`; regenerates the action queue.
  `false` preserves the queue but disables its receipt; the default action gate refuses it.
- `warehouse_id`: string; default bundle `warehouse_id`, normally blank; recorded into
  `migration_control_config` so the cockpit/app can resolve the control plane. A
  control-plane DESCRIPTOR only; the profiler creates no Genie space and no App grants.

> **Genie / App parameters moved.** `ensure_genie`, `genie_warehouse_id`,
> `genie_parent_path`, `genie_grant_users`, `dashboard_id`, and `app_name` are **not**
> profiler parameters; they belong to `job_99_setup` (`notebooks/99_setup.py`), the
> install-time job that provisions the Genie space + App-SP grants. `job_99_setup` is not
> surfaced in the app (it is not one of the 20 operator jobs) and is run at install time,
> order-independent with the profiler. It also takes `installer_group` (default bundle
> `installer_group`, blank): the group granted read access to the control schema and `MODIFY` on
> the install records (`audit_log`, `migration_scope`, `ownership_ledger`); blank = each installer
> grants themselves that access. It persists `genie_warehouse_id` as
> `migration_control_config.warehouse_id` too, so a fresh install's handshake is complete before
> the first profile.

Widget-only:

- `predict_write_window`: boolean; optional; default `true`; derives advisory predicted
  convert windows from history.
- `window_safety_margin_min`: float; optional; default `5`; practical range `>=0`; adds
  headroom to the advisory window calculation.
- `owner_assignee_map`: JSON object string; optional; default blank; accepts
  `{owner: assignee}` with optional `*` fallback; routes open actions without changing
  generator ownership.
- `scan_bindings`: boolean; optional; default `false`; opt-in; reads catalog×workspace
  bindings and writes the `coverage_matrix` blind-spot snapshot (WS3/D6).
- `run_preflight`: boolean; optional; default `false`; opt-in; prints the tiered privilege
  preflight and the exact `GRANT`s for gaps (WS4; never executes a GRANT).
- `report_stale`: boolean; optional; default `false`; opt-in; prints in-scope manifest rows
  not refreshed by the latest covering run for this workspace+scope (WS5/D1). **Print-only:
  never writes a `STALE` state and never deletes.**
- `reconcile_lifecycle`: boolean; optional; default `true`; the **out-of-band reconcile pass**.
  Diffs each in-scope manifest row's LIVE `table_type` (`information_schema`, no EXTERNAL filter)
  against its `state` and, **on proven positive evidence only**, flips it to `CONVERTED_EXTERNAL`
  (found live `MANAGED`), `DROPPED` (a positive `NOT_FOUND` probe), or back to `ASSESSED` (an
  out-of-band `UNSET MANAGED` on a converted/validated row). **Side effects:** writes
  `table_manifest.state`/`table_type`/`last_seen_at`/`reconcile_probed_at` via a separate
  lifecycle claim (never the discovery MERGE), and appends a `RECONCILE` `audit_log` row
  **before** each flip. Claimed rows and `CONVERTING`/`ROLLING_BACK` rows, even without
  an owner, are inert. Mere absence stays `stale_manifest` (never
  `DROPPED`); `PERMISSION_DENIED` never becomes `DROPPED`; foreign-workspace rows are fail-closed
  skipped (D4). An externally-converted streaming table's `RESTART_STREAM` reminder is carried by
  the action backlog (the generator is state-agnostic). `false` = pure discovery (today's
  behavior). Runs **no** `SET MANAGED`/`UNSET`/`VACUUM`/`DROP`.
- `max_reconcile_probes`: int; optional; default `500`; caps the NOT_FOUND existence probes per
  run. `reconcile_probed_at` markers make the capped probe resumable across runs.
- `scan_convert_authority`: boolean; optional; default `true`; the **convert-permission pass**
  (`migration.authority.refresh_authority`). Reads owners and privileges from
  `system.information_schema` AS this job's identity (the convert identity) and MERGEs one
  `convert_authority` row per in-scope table: status, what is missing, the narrowest `GRANT`
  statements and who can run each. Read-only (grants nothing); an unreadable table is `UNKNOWN`.
  `false` leaves existing verdicts untouched.

Additionally, `job_00_profiler` always prints a cheap, non-blocking **`manifest_catalog`
collision preflight** (WS5/D4.1): a WARN when the control catalog is the shared default
(`main`) or is not visible in this workspace (likely a binding/typo), else an OK line. It
never blocks the run.

### Reads

- `table_manifest[*]` for in-scope rows.
- `streaming_plan`: `full_name,type,role,job_or_pipeline_id,owner,confidence`.
- `compaction_sources`:
  `full_name,actor_kind,actor_id,actor_name,cluster_id,confidence`.
- `writer_sources`, `migration_actions` and `freeze_ledger` for queue regeneration.
- `wave_plan`: `full_name,plan_run_id,wave_id`, best-effort.
- Live UC/system metadata: information schema, `DESCRIBE DETAIL`, lineage, history,
  runtime, managed-location and sharing metadata.

### Writes

- Creates or ensures all core control tables and views.
- `migration_control_config`: `catalog,schema,warehouse_id,updated_at` (partial upsert;
  preserves `dashboard_id`/`genie_space_id` written by `job_99_setup`).
- `table_manifest[*]` on insert only. Existing-row assessment uses the pre-scan snapshot
  and a separate conditional write, preserving lifecycle state and other stages' blockers.
  Enrichment writes:
  - access and compatibility signals, including `path_access_last_seen_at` (the latest path
    event that still needs a fix) and, when the native path-consumer runtime read succeeds,
    `path_redirect_verdict,path_redirect_consumers` (a failed read leaves both untouched).
    `has_path_based_access` counts only path events after the scan's `path_access_clean_at`
    watermark. It also writes `path_redirect_eligible` (`path_access.redirect_eligibility`)
    and, for a table with a Databricks path consumer and no valid opt-in
    (`path_access.native_hold`), the `path_redirect_requires_name_based_or_opt_in`
    `NEEDS_REVIEW` hold (self-healing; never `BLOCKED`). An `ACTIVE` opt-in that no longer
    holds (`path_access.optin_lapsed`: a new consumer/role or lost eligibility) flips to
    `LAPSED` after a `PATH_REDIRECT_OPT_IN_LAPSED` audit row, and its `FIX_PATH_ACCESS` action
    reopens `DONE` → `OPEN`;
  - `has_streaming_writer,history_scanned_at`;
  - `producer_access,producer_stream,producer_compaction,producer_writer,producer_actions`
    ([discovery receipts](./control-tables.md#discovery-receipts));
  - compaction fields;
  - consumer-runtime fields;
  - recency fields;
  - predictive-window fields;
  - `updated_at`.
- `location_map[*]`.
- `streaming_plan[*]`, scoped delete-append. Preserve lineage `entity_type` and
  `actor_workspace_id` in the relationship identity and [v2 receipt](./control-tables.md#discovery-receipts).
- `compaction_sources[*]`, scoped delete-append.
- `writer_sources[*]`, scoped replacement after complete WRITE classification, including
  successful empty results. Preserve lineage `actor_workspace_id`; only a proven local
  job may be excluded by a maintenance ID or typed Jobs not-found evidence.
- `consumer_runtime_plan[*]`, scoped delete-append.
- `convert_authority[*]` for in-scope tables (`source=00_profiler`), MERGE on `authority_key`,
  when `scan_convert_authority=true`.
- `migration_actions`: generator-owned fields; obsolete status; optional `assignee`.
  Only complete inputs permit retiring stale generator actions, including the entire
  relevant schema for shared actions. With that evidence a never-executed paired bracket on a
  table that has reached a migrated state (`CONVERTED`/`VALIDATED`/`CLEANED`/`CONVERTED_EXTERNAL`)
  is flipped to `OBSOLETE` (PRE via generator suppression + `obsolete_keys`, never-run POST via
  `bracket_keys_to_obsolete`). Real, pending and uncertain restore obligations are
  protected from orphan cleanup; the convert permission pair is untouched.
- `path_access_locations[*]` plus the scan Verify verdict (manifest `path_access_scan_*` /
  `path_access_clean_at`, `PATH_ACCESS_CLEAN` audit rows, obsoleted `FIX_PATH_ACCESS` actions),
  only when `run_source_scan=true` (the folded tier-2 scan, §2).
- Opt-in task only (`path_redirect_action=accept|revoke` **and** `confirm_execute=true`), per
  table the engine accepts (`path_access.optin_transition`):
  - `audit_log`: one `PATH_REDIRECT_OPT_IN` (detail = reason + consumer fingerprint) or
    `PATH_REDIRECT_REVOKE` `SUCCESS` row, written **first**;
  - `table_manifest` (UPDATE-only MERGE):
    `path_redirect_optin_status,path_redirect_optin_at,path_redirect_optin_by,path_redirect_optin_reason,path_redirect_optin_fingerprint,eligibility,blockers,updated_at`
    (accept lifts the redirect hold, revoke restores it);
  - `migration_actions`: accept closes the table's `FIX_PATH_ACCESS` `OPEN|IN_PROGRESS` → `DONE`
    (resolution names the operator and reason); revoke reopens `DONE` → `OPEN`
    (`actions.set_path_fix_status`, operator-owned columns only; never `OBSOLETE`, so it stays
    reversible).
  `accept` is refused (`not_eligible` with the reasons, or `reason_required`) unless every
  Databricks path consumer is a job verified at its floor (DBR 18.1 reads / 18.2 writes) or
  proven serverless and no engine outside Databricks uses the path. A refused or unknown table
  makes the task fail loud **after** the valid ones are recorded.
  The scan reads the manifest the profiler writes, so a source-scan-only run against a
  never-profiled control plane exits friendly (`skipped: no manifest …`) instead of throwing.

**mutates:** **NO** customer tables, streams or shares. It mutates only control objects
(the control tables/views and the `migration_control_config` descriptor); the opt-in task
writes only the control rows listed above and never runs `SET MANAGED`. Genie spaces,
App-SP grants, and knowledge-volume files are mutated by `job_99_setup`, not here.

**reversible:** Control writes are idempotent. Genie and Volume changes are not
automatically removed.

**preconditions:** None; this is the bootstrap job. It requires UC/system metadata
permissions. Genie additionally needs a warehouse ID and Genie permissions.

**failure_mode:** A failed required read can preserve old detail while invalidating its
receipt. A successful job need not certify every table. Repeat capped runs with
`force_rescan=false` to continue. An interrupted publication may retain its claim;
`force_rescan=true` does not override it.

**task_values:** None.

**typical_duration:** Roughly 10-90 minutes; hours for large estates or repeated throttled
passes.

## 2. `job_01_source_scan`

**bundle_key:** `job_01_source_scan`

**purpose:** Optionally scan notebook and job source for exact storage-path literals
associated with path-based table access.

> **App triggering is folded into `job_00_profiler` (the discovery chunk, §1).** The app
> fires this scan through the `profiler` alias with `run_profiler=false, run_source_scan=true`;
> there is no `source_scan` app binding. `job_01_source_scan` remains bundle-deployed and
> **CLI-runnable** (`databricks bundle run job_01_source_scan`), like `job_03b_compaction_scan`;
> it is just not one of the app's bound resources. The parameters below are the standalone
> job's own run-now surface (the discovery chunk exposes the same knobs as §1 params).

### Parameters

Run-now:

- `scan_source`: boolean; optional; default `${var.scan_source}` (`false`); false exits as
  a no-op. Primary on/off toggle.
- `scan_mode`: string; optional; default `${var.scan_mode}` (`targeted_jobs`); `broad`
  selects a workspace walk and every other value falls back to targeted-job scanning.

Run-now (advanced; broad-mode workspace walk only):

- `workspace_paths`: comma-separated workspace paths; optional; default
  `${var.scan_workspace_paths}` (`/`).
- `exclude_paths`: comma-separated prefixes; optional; default `${var.scan_exclude_paths}`
  (`/Repos,/Shared/Archive`).
- `max_notebooks`: integer; optional; default `${var.scan_max_notebooks}` (`500`);
  practical range `>=1`.

Deploy-fixed:

- `manifest_catalog`: default `main`. Deploy-fixed on every job so a run-now caller cannot
  redirect writes into another control plane.
- `manifest_schema`: default `migration`. Deploy-fixed for the same reason.

### Reads

- `table_manifest`, rows matching `path_access.SCAN_TARGET_PREDICATE`
  (`has_path_based_access = true OR coalesce(path_redirect_verdict, 'NONE') <> 'NONE'`, so an
  opted-in table is still scanned and a later name-based rewrite can still reach `CLEAN`):
  `full_name,storage_location,has_path_based_access,path_access_entities,eligibility,blockers,path_redirect_verdict,path_access_scan_status,path_access_clean_at,path_access_located_sources,path_access_last_seen_at`.
- Workspace and Jobs APIs for source export.

### Writes

- `path_access_locations[*]`.
- `table_manifest` (conditional MERGE under the original scan selection's claim):
  `path_access_scan_status,path_access_clean_at,path_access_located_sources,path_access_scan_notes,updated_at`
  for every target (verdict from the pure `path_access.scan_verdict`). On a `CLEAN` verdict
  also `has_path_based_access=false`, `path_redirect_verdict` (any native verdict → `NONE`),
  `path_redirect_eligible` (→ NULL), and `eligibility,blockers` with both path hold tokens
  lifted (`path_access.clean_reconcile`).
- `audit_log`: one `PATH_ACCESS_CLEAN` `SUCCESS` row per `CLEAN` table, written **before** the
  holds lift.
- `migration_actions`: open `FIX_PATH_ACCESS` rows on `CLEAN` tables flip to `OBSOLETE`
  (`actions.mark_obsolete`, never deleted).

**Verify semantics:** zero hits alone never clears a table. `CLEAN` requires that a previous
scan located the path literal (`path_access_located_sources`) and that every located source
re-exported without it. `STILL_FOUND` = literal still present; `NOT_COVERABLE` = never
located, a located source failed to re-export, or a non-Databricks engine accesses the path
(no scan sees its code; its only exit is the 90-day lineage window); `CONTRADICTED` = a path
event after `path_access_clean_at`, kept until the scan finds the literal again.

**mutates:** **NO** customer data or workload state. Control-plane only (the writes above).

**reversible:** A successful scan replaces locations only for the claimed table names,
including clearing prior hits for those with no matches. A wrongly-CLEAN table re-flags on its next path event after the watermark (the
profiler counts it; the next scan reads `CONTRADICTED`).

**preconditions:** Profiler must have populated path-access signals for targeted mode to be
useful. Broad mode needs workspace-list and export permission.

**failure_mode:** The scan claims the original snapshots before scoped replacement.
Verdicts follow the location write; `CLEAN` audit rows precede the hold lift. A crash
can leave partial evidence and a retained claim requiring inspection.

**task_values:** None.

**typical_duration:** Under a minute when disabled; approximately 1-20 minutes when enabled.

## 3. `job_02_wave_planner`

**bundle_key:** `job_02_wave_planner`

**purpose:** Assign eligible tables to capped, ordered migration waves and produce
stakeholder communication data.

### Parameters

Run-now (Expert Replan surface; wave-shape knobs):

- `pilot_schema`: string; optional; default `${var.pilot_schema}` (blank); exact
  `catalog.schema` or blank; blank auto-selects the densest schema.
- `pilot_max_tables`: integer; optional; default `${var.pilot_max_tables}` (`15`); clamped
  to `>=1`; caps the pilot before overflow is demoted.
- `wave_max_tables`: integer; optional; default `${var.wave_max_tables}` (`300`); clamped
  to `>=1`; caps non-pilot wave membership.
- `wave_max_tb`: float; optional; default `${var.wave_max_tb}` (`25`); `>0` is the TB cap
  and `<=0` disables it.
- `wave_grain`: enum string; optional; default `${var.wave_grain}` (`catalog_schema`);
  `catalog_schema|catalog`; controls grouping before chunking.

Deploy-fixed:

- `manifest_catalog`: default `main`. Deploy-fixed on every job so a run-now caller cannot
  redirect writes into another control plane.
- `manifest_schema`: default `migration`. Deploy-fixed for the same reason.
- `lineage_lookback_days`: integer; fixed `90`; clamped to `>=1`; controls lineage
  blast-radius history. Estate policy, not per-run wave shape.
- `parallelism`: integer; fixed `4`; clamped to `>=1`; used for ETA rollups.
- `export_volume`: writable Volume directory; fixed blank, which causes automatic
  `/Volumes/<catalog>/<schema>/exports`.

### Reads

- `table_manifest[*]` across the whole manifest; only `eligibility=ELIGIBLE` rows
  are plan candidates.
- `streaming_plan`, `writer_sources`, `compaction_sources` and manifest producer
  receipts for per-wave resource attribution.
- `location_map[*]`.
- System lineage for consumers and owners.

### Writes

- `wave_plan[*]`: full overwrite with a new `plan_run_id`.
- `wave_parallel_groups`: derived batching by member schemas and physical resources;
  isolate streaming waves and unverifiable attribution (see bulk campaign below).
- `comms_feed[*]`: full overwrite.
- `table_manifest.downstream_consumer_count`.
- Recreates `migration_progress` and `wave_status`, producers first: `mf.reconcile_manifest_columns`
  (additive `ALTER TABLE ADD COLUMNS` for declared manifest columns such as `optimize_run_at`;
  never creates the schema or table, so an absent manifest fails loudly),
  then `ax.ensure_action_views` (incl. `wave_action_status`), then the two progress views. A
  column added by a code deploy therefore cannot fail the view with `UNRESOLVED_COLUMN`.
- Creates or overwrites CSV output in the export Volume.
- `migration_next_actions[*]`, appended by the read-only `conductor` tail task, not the
  planner task itself (see **side_effects**).

**mutates:** **NO** customer data.

**reversible:** Re-run produces a new plan, but this invalidates prior plan pins used by
conversion. It is not safe to treat re-planning as harmless during an in-flight wave; the
job now refuses to run in that state (see preconditions).

**preconditions:** The planner must claim its original manifest snapshot, including
non-candidates, before replacing the plan. An owner, `CONVERTING`, `ROLLING_BACK` or
stale snapshot prevents publication. The planner also checks for newly discovered names
before overwriting. Refresh after a conflict; inspect interrupted operations first.

**failure_mode:** Even a refused plan can have schema, claim or audit writes. Plan,
communications, views and enrichment writes are sequential, not transactional. A crash
after publication begins can leave inconsistent outputs and retained claims.

**side_effects:** A second task, `conductor` (`depends_on: wave_planner`), runs
`notebooks/08_conductor.py` after planning completes: the same read-only recommendation
refresh the mutating stages tail (§12 **auto-invoked**), applied here to a non-mutating stage.
It mirrors `job_08_conductor` verbatim, passing
`include_streaming: ${var.cockpit_default_include_streaming}` (the conductor's own default,
**not** a hardcoded `false`). So every plan run, including an Expert Replan, leaves a fresh
`migration_next_actions` recommendation rather than a stale one pinned to the previous plan.
Read-only; it mutates no customer data and appends only recommendation history. Before that tail,
the planner task itself reconciles in the same order as the conductor (§12): manifest columns
(`mf.reconcile_manifest_columns`), then the action views (`ax.ensure_action_views`), then
`migration_progress`, then `wave_status` (see **Writes**).

**task_values:** None.

**typical_duration:** Approximately 1-15 minutes.

## 4. `job_03_dry_run`

**bundle_key:** `job_03_dry_run`

**purpose:** Run the fifteen conversion pre-flight checks and move eligible tables to
`DRY_RUN_OK` or `BLOCKED`. It acts only on tables whose state is `DISCOVERED`, `ASSESSED`,
`ELIGIBLE`, `BLOCKED`, `DRY_RUN_OK`, `ROLLED_BACK` or NULL (`eligibility.dry_run_may_restate`).
A table already past the dry run (`CONVERTING`, `CONVERTED`, `VALIDATED`, `CLEANED`,
`ROLLING_BACK`, `CONVERTED_EXTERNAL`, `DROPPED`) is skipped and printed. Its existing checks
and manifest row are untouched. An owned or stale candidate prevents a complete claim.

### Parameters

Run-now:

- `catalog_filter`: glob; optional; default `${var.catalog_filter}` (`*`).
- `schema_filter`: glob; optional; default `${var.schema_filter}` (`*`).
- `size_band_filter`: string; optional; default `*`; intended values
  `*|<=100GB|~1TB|~10TB|>10TB`; an unknown non-`*` value is not rejected but selects no
  matching rows.
- `recent_optimize_minutes`: integer; optional; default `${var.recent_optimize_minutes}`
  (`120`); practical range `>=0`; window within which an OPTIMIZE/compaction commit is
  flagged as recent. (Now wired to the standalone job; `job_10_campaign` also supplies it.)
- `current_workspace_id`: string; optional; default `${var.workspace_id}`; this workspace's
  numeric id, resolved authoritative-first (`run_ledger.resolve_workspace_id`). Feeds **Check 13
  (workspace ownership)**, which PREDICTS the `job_04_convert` ownership guard: evidence-based
  (only fails a blank-provenance row under genuine federation), it stamps `unknown_owning_workspace`
  / `foreign_workspace` on `table_manifest.blockers` so a would-be convert block surfaces at dry-run
  (Runbook page) instead of mid-convert. Blank falls back to runtime probes.

> **Check 14 — writer schedule verdict (advisory INFO/WARN; never FAIL).** When the manifest row
> carries a Milestone-C `writer_schedule_verdict` (written by `job_00_profiler`'s schedule pass),
> the dry-run appends an advisory check: `MUST_STOP`/`WARN_WINDOW` → `WARN`, `SAFE_NOW`/`UNKNOWN` →
> `INFO` (SR7 — `UNKNOWN` is honest, not a green light). It **never** `FAIL`s, blocks, or raises,
> and never overrides the reactive convert-time gates (recent-write, recent-compaction,
> recent-vacuum, writer-stop coverage) — those remain the authority. A pre-Milestone-C manifest
> (NULL verdict) stays silent (no Check 14 row).

> **Check 4 — convert permission (advisory INFO/WARN; never FAIL).** One batched read of owners
> and privileges AS this job's identity (`migration.authority.refresh_authority`,
> `source=03_dry_run`), persisted to `convert_authority`. `AUTHORIZED` → `INFO` with the basis;
> anything else → `WARN` with `convert_authority.reason` plus each `GRANT` statement and who can
> run it (`authority.dry_run_check`). It never blocks: `job_04_convert` re-reads live and is the
> hard gate. (Number 4 was the retired columnMapping check.)

Deploy-fixed:

- `manifest_catalog`: default `main`. Deploy-fixed on every job so a run-now caller cannot
  redirect writes into another control plane.
- `manifest_schema`: default `migration`. Deploy-fixed for the same reason.

### Reads

- `table_manifest[*]` for in-scope eligible rows.
- `streaming_plan[*]`.
- `location_map[*]`.
- Live runtime, `DESCRIBE DETAIL`, history and managed-location metadata.
- `wave_plan[*]`, `compaction_sources[*]`, `writer_sources[*]`, `freeze_ledger[*]` and
  full-wave manifest receipts for the advisory wave-grain
  coverage preview (see Writes). Skipped with a printed note if `wave_plan` does not exist yet.

### Writes

- `audit_log[*]`: `VALIDATE` events (`detail.stage=dry_run`, kinds `check` and `verdict`).
- `table_manifest`: `state,blockers,updated_at,dry_run_operation_id` accepted together.
- Lazily creates `dry_run_results`; projects accepted checks by scoped `MERGE`:
  `full_name,catalog,schema,size_band,check_num,check_name,status,detail,dry_run_state,checked_at`.
- `convert_authority[*]` for the candidate tables (`source=03_dry_run`), MERGE on `authority_key`;
  best-effort (a failed write is printed and the checks still run).
- `wave_gate_evaluation`: best-effort **advisory** preview for each full wave in the
  current plan (`COMPACTION_COVERAGE`, `STREAM_STOP_COVERAGE`, `WRITER_STOP_COVERAGE`;
  `source='03_dry_run'`). These are separate from the accepted dry-run verdict.
  `04` re-evaluates [coverage](./control-tables.md#coverage-verdicts) before claiming targets.

**mutates:** **NO** customer data.

**reversible:** Re-running recalculates state and replaces only dry-run-owned blockers; the
coverage preview is append-only telemetry (`wave_gate_latest` keeps each source separately).

**preconditions:** Profiler must have produced eligible rows. Runtime must support conversion
or the job aborts globally. Managed location must resolve as `CONFIGURED` to pass.

**failure_mode:** Audit events alone do not replace accepted checks. A crash after
acceptance but before cache projection can leave the previous cache in place and the
claim held. Read the [accepted checks](./control-tables.md#accepted-checks) and inspect
the interrupted operation before launching again.

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` after the dry run so `migration_next_actions` moves on (freeze / Authorize /
convert) rather than staying on `prep`. Read-only; runs even after a failed dry run.
`job_10_campaign` runs the dry-run notebook directly with its own conductor task, so it does not
trigger this tail.

**task_values:** None.

**typical_duration:** Approximately 2-30 minutes; potentially longer for large scopes.

## 5. `job_03b_compaction_scan`

**bundle_key:** `job_03b_compaction_scan`

**purpose:** Re-scan recent history for compaction actors and refresh the scoped migration
action backlog.

> **Not app-bound (CLI-only).** The app does NOT bind or trigger `job_03b_compaction_scan`; its
> resource slot went to the SQL warehouse binding (Databricks Apps cap at 20 resources). It stays
> bundle-deployed and CLI-runnable (`databricks bundle run job_03b_compaction_scan …`). The app
> covers the same job-to-be-done via the scoped profiler ("Re-profile a schema"). Its run-now
> parameters below therefore apply to CLI / Jobs-UI runs, not to app triggers.

### Parameters

Run-now:

- `target_schema`: string; optional; default `${var.target_schema}` (blank); blank or exact
  `catalog.schema`; preferred selector, the "which schema to rescan before converting it"
  knob. Falls back to `catalog_filter`/`schema_filter` when blank.

Run-now (advanced):

- `recent_optimize_minutes`: integer; optional; default `${var.recent_optimize_minutes}`
  (`120`); practical range `>=0`; classifies recent compaction.

Deploy-fixed:

- `manifest_catalog`: default `main`. Deploy-fixed on every job so a run-now caller cannot
  redirect writes into another control plane.
- `manifest_schema`: default `migration`. Deploy-fixed for the same reason.
- `catalog_filter`: glob; default `*`; fallback selector.
- `schema_filter`: glob; default `*`; fallback selector.
- `history_limit`: integer; default `200`; clamped to `>=1`; controls
  `DESCRIBE HISTORY LIMIT` per table.
- `parallelism`: integer; default `8`; clamped to `>=1`; controls concurrent
  table-history reads.
- `refresh_actions`: boolean; default `true`; `true|false`; regenerates the scoped action
  queue when true. `false` marks action evidence `DISABLED`, not clear.

### Reads

- `table_manifest[*]` for in-scope rows.
- `streaming_plan`: `full_name,type,role,job_or_pipeline_id,owner,confidence`.
- `compaction_sources`:
  `full_name,actor_kind,actor_id,actor_name,cluster_id,confidence`.
- `writer_sources`, `migration_actions` and `freeze_ledger` for queue regeneration.
- `wave_plan`: `full_name,plan_run_id,wave_id`, best-effort.
- Live table history.

### Writes

- `compaction_sources[*]`, scoped replacement.
- `table_manifest`:
  `last_compaction_at,compaction_actor_count,has_recurring_compaction,compaction_scanned_at,compaction_notes,last_vacuum_at,updated_at,producer_compaction,producer_actions`.
- `migration_actions`: generator fields and, only with complete inputs, `OBSOLETE` status — including the ledger-aware
  orphaned-bracket self-heal (parity with `00_profiler`): a never-executed paired freeze/stop
  bracket on an already-migrated table is flipped to `OBSOLETE`.

**mutates:** **NO** customer data or workload state.

**reversible:** Re-run refreshes the scope; actions are retained and marked obsolete rather
than deleted.

**preconditions:** Profiler-created manifest. Prefer an exact schema immediately before
conversion.

**failure_mode:** Failed history or attribution preserves prior detail but invalidates
compaction proof. A change to the maintenance job IDs excluded from writer classification
invalidates writer and action proof until `00` refreshes WRITE lineage. The scan holds
its claim through action regeneration. A crash after compaction persistence can leave
fresh signals with a stale queue and a claim requiring inspection.

**task_values:** None.

**typical_duration:** Approximately 1-15 minutes per schema.

## 6. `job_03c_freeze`

**bundle_key:** `job_03c_freeze`

**purpose:** Pause attributed maintenance and writer jobs and stop attributed streams while recording exact
prior state for restoration.

### Parameters

Run-now:

- `plan_run_id`: string; default blank.
- `wave_id`: string; default blank.
- `target_schema`: string; conditionally required; default blank; exact `catalog.schema`;
  selects freeze actions for one schema.
- `confirm_execute`: boolean; default `false`; false plans only.
- `confirm_maintenance_workspace`: string; default blank. **Direct human Jobs parameter**
  for ambiguous maintenance jobs only. Supply the exact preview digest(s), separated
  by semicolons, on execution. See [maintenance workspace confirmation](#maintenance-workspace-confirmation).
- `operator`: string; optional; default blank; **server-injected** attribution: the forwarded
  human identity (`X-Forwarded-Email`, fallback `X-Forwarded-Preferred-Username`) that
  `app/server/routes/job-trigger.ts` injects into `job_parameters` **after** the `.strict()`
  Zod parse (never client-supplied). Stamped into `audit_log.operator` /
  `wave_gate_evaluation.operator`; the notebook falls back to `current_user()` when blank
  (CLI / fixture runs).

Deploy-fixed:

- `manifest_catalog`: default `main`.
- `manifest_schema`: default `migration`.
- `parallelism`: integer; default `4`; clamped to `>=1`.

A complete `plan_run_id+wave_id` pair or `target_schema` is required. The pair takes
precedence if both selector forms are supplied; a partial pair fails. Use the pair
for conversion. A schema-only freeze can be restored but has no conversion plan pin.

### Maintenance workspace confirmation

Job IDs are workspace-local ([AWS Jobs](https://docs.databricks.com/aws/en/admin/system-tables/jobs),
[Azure Jobs](https://learn.microsoft.com/en-us/azure/databricks/admin/system-tables/jobs)).
Compare lineage `actor_workspace_id` with the SDK workspace **before** looking up
a writer or stream. A foreign or unknown attributed actor, including a conflicting
role on the same job, blocks local execution. Coordinate in the owning workspace;
neither a local namesake nor local not-found proves anything about that actor.

History supplies a maintenance job ID, not a supported workspace binding. `03c`
uses the following policy for `PAUSE_JOB` (OPTIMIZE or VACUUM), not for schema PO:

1. No extra confirmation if `system.access.workspaces_latest` returns exactly **one**
   row, `RUNNING` and matching the SDK workspace, and all recorded non-null profiler
   and manifest discovery workspace IDs agree. This is a policy shortcut, not
   proof of historical activity. See [AWS workspaces](https://docs.databricks.com/aws/en/admin/system-tables/workspaces)
   and [Azure workspaces](https://learn.microsoft.com/en-us/azure/databricks/admin/system-tables/workspaces).
2. Multiple, missing, unreadable or inconclusive inventory requires a human to
   preview the same `job_03c_freeze` or `job_11b_bulk_freeze` selection in Jobs
   with `confirm_execute=false`. The output names each affected `ledger_key` and
   digest. No lookup, snapshot or `PLANNED` row for that physical group until authorized.
3. Independently verify each maintenance job belongs to this workspace. If foreign
   or still uncertain, stop and coordinate. Otherwise pass the required 64-character
   lowercase SHA-256 hex digests as `confirm_maintenance_workspace` (`;` between
   values, no spaces) with `confirm_execute=true`. Each binds SDK workspace, logical
   key, plan/wave and all five producer receipts. Missing or stale proof refuses
   execution; preview again after a change. This is not a boolean or workspace ID.

The app, MCP and cockpits have no field for this confirmation. `owning_workspace`,
`current_workspace_id`, `confirm_compaction_paused`, `confirm_vacuum_window` and
matching numeric IDs cannot supply it. `04` requires current locality or matching
executed origin evidence; an audited deletion permits only a fresh deletion probe.

### Reads

- `migration_actions[*]`: both halves of `FREEZE_COMPACTION|STOP_STREAM|STOP_WRITER_JOB`
  brackets. Exact member tables for jobs and pipelines, matching schemas for PO.
  A schema action alone cannot authorize `DISABLE_PO`: require current sealed
  attribution on at least one active selected member, rechecked before the effect.
  A sibling wave cannot supply this proof. The change itself is schema-wide.
  Include `DONE` for recovery or an audited new cycle after verified restoration.
- `migration_resource_claims[*]`, dependent manifest state and revisions, producer
  receipts and detail, workspace inventory and profiler provenance as above.
- Live job, run, pipeline and schema Predictive Optimization state.
- `freeze_ledger_open` for display.
- `wave_plan[*]`, `table_manifest` receipts, `compaction_sources[*]`, `streaming_plan[*]`,
  `writer_sources[*]` and `freeze_ledger[*]` to re-evaluate coverage for the
  frozen scope (see Writes).

### Writes

- Preview reads eligible workloads, audits `SKIPPED` on success and may refresh
  `PLANNED` rows only. No workload mutation, action progress or acquisition.
- Execution acquires `migration_resource_claims[*]` per physical group and publishes
  `freeze_ledger[*]` as `FREEZE_PENDING` with the immutable original configuration
  before dispatch. Only verified suspension advances to `FROZEN`.
- `migration_actions`: action-progress columns. Only an executed freeze probes for deleted
  jobs and marks eligible open table-scoped JOB bracket halves `OBSOLETE`. It uses the
  same typed deletion proof to skip the operation and evaluate coverage. A message
  match, denied or transient read, missing client or probe cap never excuses a job.
- `audit_log`: `FREEZE` and `STOP_STREAM` rows, plus `SKIP_DELETED_JOB` before
  closure and `REOPEN_ACTION` before reactivating completed actions for a new cycle.
  Deletion never discards a real or uncertain restore obligation.
- `wave_gate_evaluation`: best-effort **advisory** compaction, stream and writer checks
  (`source='03c_freeze'`) for the pinned wave or every wave touching the selected schema,
  each over its full membership. `PLANNED` is not coverage. In the app's coverage
  selection a newer preview cannot displace a `04_convert` PASS from the current cycle;
  it does replace an older `04_convert` refusal (`FAIL`/`UNKNOWN`), and evidence from
  before the wave's latest successful `ROLLBACK` is ignored.

**mutates:** **YES when `confirm_execute=true`; NO by default.** Pause supported
`schedule`, `trigger` or `continuous` blocks; cancel **all** active writer/stream
runs after pausing. Maintenance-only jobs must drain. Verify every launch block
paused and no active runs, pipeline `IDLE` or schema PO disabled, as applicable.
Incomplete Jobs reads or unsupported settings (including plural `triggers`) are
not an unscheduled idle job. An unreadable original prevents dispatch.
The Jobs list-runs endpoint may omit `runs` for an idle job
([AWS](https://docs.databricks.com/api/workspace/jobs/listruns),
[Azure](https://docs.databricks.com/api/azure/workspace/jobs/listruns)).
A valid empty object is distinct from a missing, null or malformed body.

**reversible:** Through `job_05b_unfreeze_verify`. There is no automatic resume.
A verified pause does not cancel the conversion cooldown: allow the enabled
recency windows to pass after the last activity and keep manual launches stopped.
Elapsed time alone cannot prove suspension or authorize conversion.

**preconditions:** Matched generated brackets, unchanged scope, origin and dependent
state, and injected Jobs identity for execution. Manual actors are not executed.

**failure_mode:** Independent resources can partially succeed. A failed task or API
timeout is not evidence of no effect. After bounded polling, unresolved intent stays
pending with action `IN_PROGRESS` where published. Check the original Jobs run,
`STARTED` events, claim, ledger and live state. Re-entry can verify a matching
operation after the original worker is proven terminal; it cannot dispatch it
again. An orphan claim, changed origin, missing receipt or unresolved pin requires
inspection. For a refused conversion use `05b` once no dependent operation is active.

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` after the freeze so `migration_next_actions` moves on (lease / convert)
rather than staying on `freeze`. Read-only; runs even after a failed freeze.

**task_values:** None.

**typical_duration:** Seconds to roughly 10 minutes.

## 6b. `job_03d_lease_ownership`

**bundle_key:** `job_03d_lease_ownership` (app alias `lease_ownership`, app-triggerable, and
Jobs-UI / CLI runnable; the app binding took the slot freed by folding source-scan into the
profiler discovery chunk; see the app note in
[`app/docs/app-sp-grants.md`](../../../app/docs/app-sp-grants.md)).

**purpose:** **Authorize** (job key and app alias kept from the ownership lease). Give the
convert identity — this job's `run_as`, the same identity `job_04_convert` runs as — only the
Unity Catalog privileges `SET MANAGED` needs and it is missing: USE CATALOG, USE SCHEMA, OWNER or
MANAGE (on the table, schema or catalog), and SELECT + MODIFY unless it owns the table. The rule
is `migration.authority.evaluate`; the verdict is persisted in `convert_authority`. Ownership
never changes. The grants it adds are recorded in `ownership_ledger` (`op_kind=GRANT`)
for [scoped hand-back](#11-job_07_post_convert_cleanup).

### Parameters

Run-now:

- `plan_run_id`: string; default blank.
- `wave_id`: string; default blank.
- `batch_id`: string; default blank; **bulk selector**: with a non-blank `plan_run_id`,
  authorizes every wave in that planner-computed parallel batch (`parallelism.wave_ids_for_batch`)
  in one run. Batch-first precedence; `batch_id` without `plan_run_id` raises; mutually exclusive
  with `wave_id` / `target_schema`. No new app binding; bulk authorize reuses this SAME `job_03d`
  (the 20-resource cap is reached), fanning nothing itself.
- `target_schema`: string; conditionally required; default blank; exact `catalog.schema`;
  selects that schema's still-to-convert tables when no pair is supplied, narrowed by
  `authority.schema_scope_rows` to the ones in the current `wave_plan` plus the ones held out of
  it only by `convert_identity_cannot_read` (Authorize is their way in; the next profile plans
  them). A table held back for any other reason, or not planned yet, is left out and counted in
  the run output: a grant on a table that never converts is never revoked. The guided app card
  and the conductor's `exact_command` pin `plan_run_id` + `wave_id`; the Convert permission page
  is the schema-wide launch.
- `confirm_execute`: boolean; default `false`; false **plans only**: prints the exact `GRANT`s,
  persists `PLANNED` ledger rows carrying them, and runs no `GRANT`. A dry-run never downgrades a
  real `GRANTED` row.
- `operator`: string; optional; default blank; **server-injected** attribution (identical
  contract to §6), stamped into `audit_log.operator` and `ownership_ledger.leased_by` (who ran the
  grants); the notebook falls back to `current_user()` when blank.
- `table_owner_group`: string; optional; default `${var.table_owner_group}`; **deprecated and
  ignored** (a non-blank value prints a NOTICE). Kept as a job parameter so existing run-now
  callers stay valid.

Deploy-fixed:

- `manifest_catalog`: default `main`.
- `manifest_schema`: default `migration`.
- `parallelism`: integer; default `4`; clamped to `>=1`; parallel table-level grants (schema and
  catalog grants run first, once each, in order).

A `batch_id` (+`plan_run_id`), a complete `plan_run_id+wave_id` pair, or `target_schema` is
required; no implicit authorize-all (blank raises). `batch_id` takes precedence, then the pair,
then `target_schema`.

### Reads

- `wave_plan[*]` joined to `table_manifest.state` for the selected waves (or `table_manifest` for
  `target_schema`); only tables still to convert (`authority.to_convert_names`) are in scope.
- Live authority facts AS the job identity (`authority.read_authority_facts`: ownership, direct and
  group grants on table / schema / catalog, metastore admin), evaluated and MERGEd into
  `convert_authority` (`source = 03d_authorize`).
- `migration_actions[*]` open `LEASE_OWNERSHIP` for the scope (after seeding).
- `ownership_ledger[*]` real `GRANTED` `GRANT` rows (a grant another table already added is
  shared, so it stays revocable; a dry-run never overwrites them).
- `SHOW GRANTS <grantee> ON <securable>` per distinct grant, to record `prior_held`.

### Writes

- `convert_authority[*]` (before and, on execute, after the grants).
- `migration_actions`: seeds the `LEASE_OWNERSHIP` / `RESTORE_OWNERSHIP` pair from the verdicts
  (`actions.generate_ownership_actions`: the lease half carries the exact `GRANT`s and who can run
  each, `owner` = the first named grantor when Authorize cannot grant it). On execute, a verified
  table's action → `DONE` (`authorized (verified)`; an already-`AUTHORIZED` table's open action
  closes the same way); granted but not yet verified → `IN_PROGRESS`
  (`authority.unverified_grant_text`).
- `ownership_ledger[*]` one row per table per privilege: `op_kind=GRANT`, `ledger_key =
  GRANT|<full_name>|<securable_type> <securable_name>|<privilege>|<grantee>`, status
  `PLANNED|GRANTED|FAILED`, `prior_held` (held directly before; never revoked), `added` (Authorize
  provably added it — the only rows 07 revokes; an unreadable prior state records `false`),
  `granted_at`, `evidence` (the statement and whether it ran).
- `audit_log`: `GRANT_PRIVILEGE` rows — `STARTED` for every table **before** any `GRANT` runs,
  then `SUCCESS` / `FAILED`; `SKIPPED` on a dry-run. The detail says `self-grant as metastore
  admin` when the identity is a metastore admin.

**mutates:** **YES when `confirm_execute=true`; NO by default.** Only Unity Catalog privileges for
the convert identity, and only for a table it can authorize itself (`SELF_AUTHORIZABLE`, all or
nothing per table). Never changes ownership, never touches data, never `SET MANAGED`.

**reversible:** Yes. `job_07_post_convert_cleanup` with `confirm_execute=true` can
revoke a proven addition only after all dependencies are unclaimed, `CLEANED` or
`ROLLED_BACK` and in scope. `UNSET MANAGED` needs those rights. `job_06_rollback`
never revokes.

**preconditions:** A precise selector. A table that needs another principal's grant
(`NEEDS_GRANT`) or whose facts could not be read (`UNKNOWN`) stays MANUAL: the run prints the
grant script grouped by grantor (`authority.grant_script`), and its open action lists who can run
each grant.

**failure_mode:** A shared schema/catalog grant that fails fails every table that needs it. Every
result is persisted, then the run raises if any grant failed. Re-running resumes (granting a held
privilege is a no-op; an authorized table is skipped).

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` after Authorize so `migration_next_actions` moves on to convert rather than
staying on the authorize step. Read-only; runs even after a failed run.

**task_values:** None.

**typical_duration:** Seconds to a few minutes.

## 7. `job_04_convert`

**bundle_key:** `job_04_convert`

**purpose:** Convert the remaining eligible tables of one reviewed wave with `SET MANAGED`.
Only direct expert Jobs/CLI selection can opt out of the caller's prior review.

### Parameters

Run-now:

- `wave_ids`: string; default blank; exactly one unmodified wave ID for a reviewed
  request. No whitespace, comma, semicolon, list or repeated ID.
- `expected_plan_run_id`: string; default blank; required reviewed `plan_run_id`.
- `expected_scope_digest`: string; default blank; required reviewed `scope_digest`
  (64 lowercase hex characters, `scope-v1`).
- `allow_unreviewed`: boolean; default `false`. **Direct expert Jobs/CLI on `04`
  only:** `allow_unreviewed=true` requires both `expected_*` fields to be empty.
  It resolves the current selection at job time without a prior caller snapshot.
  It still binds that selection through dispatch and retains confirmations and gates.
  A blank or partial review never selects this mode automatically.
- `target_schema`: string; default blank; expert only, exact `catalog.schema`.
- `bucket`: enum string; default blank; blank or `(all)` means no filter. Only expert
  selection may filter by `pilot|normal|streaming|compat|share|final_large`.
- `include_streaming`: boolean; optional; default `false`; `true|false`; admits streaming
  waves for schema selection. Naming a streaming wave explicitly already selects it.
- `confirm_compaction_paused`: boolean; runtime-required as `true`; default `false`;
  `true|false`; records the operator attestation but does not itself pause compaction.
- `confirm_vacuum_window`: boolean; runtime-required as `true`; default `false`.
  Separate, explicit human confirmation for this scope: no VACUUM ran during the
  lookback and none is running or scheduled through conversion, including clients
  that may not log it. Never authorizes cleanup. Do not prefill it in launchers.
- `convert_max_tables_per_wave`: integer; optional; default `300`; practical range `>=1`;
  the entire remaining wave must fit or conversion aborts before mutation.
- `recent_optimize_minutes`: integer; optional; default `120`; range `>=0`, with `0`
  disabling the recency check; rechecks history before each mutation.
- `require_pre_convert_actions_cleared`: boolean; optional; default `true`; `true|false`;
  requires complete `producer_actions` for every target and a valid queue with no open
  blocking `PRE_CONVERT` actions. `false` waives only this check, never `producer_access`.
- `require_compaction_frozen`: boolean; optional; default `true`; `true|false`; enforces
  coverage for maintenance jobs on wave members and PO across their schemas. An enabled
  VACUUM window cannot pass with this verification disabled.
- `require_streams_stopped`: boolean; optional; default `true`; `true|false`; enforces
  coverage for attributed streams. `false` never waives streaming-wave restart instructions.
- `require_writers_stopped`: boolean; optional; default `true`; `true|false`; when `true`,
  requires writer-stop coverage for attributed `SCHEDULED_JOB`/`EVENT_JOB` writers.
  A maintenance pause alone does not establish that an active writer stopped.
- `require_ownership_leased`: boolean; optional; default `true`; `true|false`; the fail-closed
  **convert permission gate** (the name is kept from the ownership lease it replaced): before any
  mutation it reads the wave's still-to-convert tables AS the job's `run_as`
  (`authority.refresh_authority`, `source=04_convert`, persisted to `convert_authority`) and blocks
  every table that is not `AUTHORIZED` — the identity needs `USE CATALOG`, `USE SCHEMA`, `OWNER` or
  `MANAGE` (on the table, schema or catalog; direct, inherited or through a group) and, unless it
  owns the table, `SELECT` and `MODIFY`. An unreadable table is `UNKNOWN` and blocks (fail-closed).
  On a gap it fails loud, prints each table's verdict sentence, the exact `GRANT` statements and the
  grant script grouped by who can run each grant, and suggests `job_03d_lease_ownership`
  (Authorize, `confirm_execute=true`; never auto-run). Attempts to append an `OWNERSHIP_COVERAGE`
  row to `wave_gate_evaluation` (`authority.build_gate_row`). Set `false` to skip entirely. A
  `SET MANAGED` that still fails with a permission error prints `authority.explain_failure` (the
  platform's "not an owner" message is misleading when the real gap is a privilege).
- `table_owner_group`: string; optional; default `${var.table_owner_group}`; **deprecated and
  ignored** (prints a notice when set). Ownership never changes.
- `owning_workspace`: string; optional; default blank; the operator's assertion that **this**
  workspace owns the wave's catalogs (federation override; D4.2). A blank value means "no
  override": ownership is judged purely from `table_manifest.discovered_in_workspace_id`. A
  value that names a *different* workspace than the running one never permits.
- `require_owning_workspace`: boolean; optional; default `true`; `true|false`; when `true`,
  `job_04_convert` **fails loud before any `SET MANAGED`** if any in-scope table is owned by a
  different workspace (or has unknown ownership under genuine federation) and is not cleared by
  `owning_workspace`. This is the D4.2 double-conversion guard for overlapping workspace-catalog
  bindings; it never mutates manifest state (a foreign row stays convertible for its true owner).
  Set `false` to skip. The guard requires successful reads of `profiler_run_ledger.workspace_id`
  and `table_manifest.discovered_in_workspace_id`. A failed read is not a single-workspace
  result. Only under genuine federation (>1 distinct workspace) is a
  blank-provenance row `UNKNOWN` (blocked); a single-workspace estate (including one whose
  provenance is NULL because the runtime could not resolve the id) OWNS its unattributed rows and
  is never bricked. A truly FOREIGN row is blocked regardless. `job_03_dry_run` Check 13 predicts
  this verdict with the same logic.
- `current_workspace_id`: string; optional; default `${var.workspace_id}`. The enabled
  ownership guard requires a valid live SDK workspace ID. A configured ID must match
  it, never replace it. `owning_workspace` asserts a catalog handoff, not the
  running workspace's identity. Never default that assertion to the current ID.
- `writer_schedule_safety_margin_min`: integer; optional; default `15`; range `>=0`; the
  safety margin (min) added to each table's `est_downtime_minutes` when the **advisory**
  writer-schedule verdict is **re-derived against a fresh clock at convert time** (F2). Mirrors
  the `job_00_profiler` widget of the same name so the gate-time re-check uses the same
  downtime+margin the verdict was originally stamped with. Advisory only — it never gates or
  raises.
- `recheck_writer_schedule_live`: boolean; optional; default `false`; `true|false`; when `true`,
  the advisory block additionally re-reads each **attributed writer JOB's** live schedule from
  the Jobs API (bounded to the wave's attributed job ids) and folds the fresh live verdict into
  the per-table advisory using the same **one-directional** rule (most-restrictive wins — a live
  `SAFE_NOW` can never upgrade a cautious verdict). Default-off keeps the default path
  zero-new-API-cost; the branch is fully failure-isolated (any error prints a note and leaves
  the stored-then-rechecked advisory untouched). Advisory only — never gates or raises.
- `operator`: string; optional; default blank; **server-injected** attribution: the forwarded
  human identity (`X-Forwarded-Email`, fallback `X-Forwarded-Preferred-Username`) that
  `app/server/routes/job-trigger.ts` injects into `job_parameters` **after** the `.strict()`
  Zod parse (never client-supplied). Stamped into `audit_log.operator` /
  `wave_gate_evaluation.operator`; the notebook falls back to `current_user()` when blank
  (CLI / fixture runs).

Deploy or task-fixed:

- `manifest_catalog`: default `main`.
- `manifest_schema`: default `migration`.
- `parallelism`: integer; default `4`; clamped to `>=1`.
- `allow_restart`: fixed `false`; no stream restart is performed.
- `job_id`, `job_run_id` and the three [selector inputs](#reviewed-conversion-launches)
  `selected_plan_run_id`, `selected_wave_id`, `selected_scope_digest`. Do not send
  `plan_run_id` or `wave_id` as `04` job parameters.

Widget-only:

- `recent_write_minutes`: integer; optional; default `0`; range `>=0`, with `0`
  disabling the recent-write gate; rechecks writer activity before mutation.
- `recent_vacuum_minutes`: integer; optional; default `120`; range `>=0`, with `0`
  disabling the recent-VACUUM gate; rechecks `DESCRIBE HISTORY` (same evidence as
  `recent_optimize_minutes`) for a `VACUUM START`/`VACUUM END` commit within the window and
  hard-blocks the table (blocker `recent_vacuum_activity`). A concurrent VACUUM physically
  deletes files while `SET MANAGED` validates/copies the latest snapshot and can trip
  `DELTA_ALTER_TABLE_SET_MANAGED_FAILED.FILE_VALIDATION_FAILED`.

**VACUUM window.** Both `04` and `11` use the `120` minute notebook default.
`VACUUM_WINDOW` refuses missing confirmation before claim. With a positive window,
a recorded event or incomplete history always blocks, even with confirmation.
If no event is recorded in a covered interval, additionally require current discovery
receipts, real freeze coverage and live verification of discovered schedulable
maintenance (including paused triggers and no active work). An authoritative empty
discovery means there are no such actors to check, not that no client can run VACUUM.
An explicit zero disables history inspection only for this signal, never the need
to confirm that VACUUM will not overlap the conversion.

This is accelerator policy. The operator covers the residual risk of unlogged activity;
the job does not claim historical logging completeness. A failed or missing read is
never replaced by an attestation. Older callers without the new parameter must not
launch conversion.

`recency_evidence.read_activity` examines progressively longer history prefixes
(32 through 8,192 rows), aggregating in Spark and comparing a separate latest commit.
Each enabled window includes its exact UTC cutoff. An uncovered interval, changed
tip, unavailable read or malformed input is unknown, not a clean scan. Positive
activity still blocks. The cap limits work, not the time interval required for a pass.
Checks repeat after the worker wait, following live metadata and permission reads.
The final ownership read and the table operation are not a cross-system transaction.

Selector rules (in addition to the [review checks](#reviewed-conversion-launches)):

- Reviewed requests require `wave_ids` and both review fields together, with
  `target_schema` empty and no bucket filter. An unknown ID or changed digest fails,
  even if no work remains. A matching completed wave yields an empty fan-out.
- Expert requests still need an explicit selector. `wave_ids` is exclusive with
  schema or bucket selection. Only here may Jobs API/UI send comma-separated IDs;
  bundle CLI `--params` uses commas as delimiters.
- In expert mode `bucket` filters `target_schema`; only `bucket=streaming` can
  stand alone. A schema excludes streaming unless `include_streaming=true` or
  `bucket=streaming`. No matching wave is an error.

> **Pilot selector.** The pilot wave's `group_key` is its real `catalog.schema`, not
> the token `"pilot"`. A schema selection can include the pilot and other waves.
> Review the exact pilot wave and use its ID with the review pair. Only expert
> schema selection accepts `bucket=pilot`.

### Reads

- `wave_plan[*]` for the current generation and complete wave membership.
- `table_manifest[*]`: review **all** members, including eligibility, state, revision
  and owner. Only unowned eligible `DRY_RUN_OK` targets may start; claimed,
  `CONVERTING` or `ROLLING_BACK` members force refusal, not omission.
- `migration_actions[*]` by exact table and shared schema membership. Validate identity,
  phase, blocking flag and status before filtering for `OPEN`/`IN_PROGRESS` blockers.
- `compaction_sources[*]`.
- `writer_sources[*]`.
- `freeze_ledger[*]`, `migration_resource_claims[*]`, executed maintenance
  origin evidence and live workload settings and activity.
- `streaming_plan[*]`.
- Full-wave producer receipts; live convert authority and workspace provenance where required.
- Live type, detail, history and managed-location metadata. Require the same UC
  `table_id` and exact name on both sides of the original EXTERNAL Delta snapshot,
  before dispatch (EXTERNAL) and at verification (MANAGED). Require the same Delta
  version before and after `DESCRIBE DETAIL` and again just before dispatch.
  The enabled authority gate rejects missing table evidence or a change of actor.

### Writes

- Selector task reconciles manifest and audit columns before fan-out and attempts a
  display-only `WAVE_TARGET_RESOLUTION` row in `wave_gate_evaluation`. Selection
  failures can write `REVIEWED_SCOPE_MISMATCH` or `WAVE_SELECTION_REFUSED` to
  `audit_log`; worker recheck failures can write `REVIEWED_SCOPE_MISMATCH`.
- Converter attempts to append compaction, stream, writer and permission verdicts to
  `wave_gate_evaluation` as each enabled gate is reached (`source='04_convert'`).
- `table_manifest`: `state,blockers,updated_at` under the wave claim. Publish a new
  per-table `conversion_cycle_id` with the advance to `CONVERTING`.
- `migration_resource_claims[*]`: pin admitted frozen resources before lifecycle
  advance. Recheck the owner, individual pin, entire ledger group, plan membership
  and live suspension after waits. Release only this attempt's pins after safe
  publication or known non-dispatch. Uncertain pins require inspection.
- `migration_actions`: after the outcome audit and before release, **retires orphaned freeze/stop brackets** on the
  tables just converted — only a never-executed bracket can be flipped to `OBSOLETE`
  via `bracket_keys_to_obsolete`. Preserve pending, failed and frozen obligations. Best-effort
  (queue hygiene never aborts a completed convert).
- `audit_log[*]`: `CONVERT/STARTED` with the command and original version, file count
  and bytes, then `SUCCESS` or `FAILED`; bind intent and outcome to the same
  `conversion_cycle_id` and `uc_table_id`. `SKIPPED` records table pre-check refusals.
  Read back all submitted intents before advance, the table's intent after queueing
  and intent plus outcome before publication. Require globally unique `audit_id`s,
  the expected rows for this operation and cycle, and [valid cycle proof](./control-tables.md#conversion-proof-and-deadlines)
  for each success. An append acknowledgement is insufficient.
- `stage_run_ledger`: a best-effort `CONVERT` row with Jobs provenance and a `no_op`
  flag when execution reaches the summary. An empty fan-out, earlier refusal or crash
  can leave no row.

**mutates:** **YES.** Executes `ALTER TABLE ... SET MANAGED`, or
`SET MANAGED TRUNCATE UNIFORM HISTORY`.

**reversible:** Yes through `job_06_rollback`, but only within **14 days** of successful
conversion.

**preconditions:**

- Serverless or DBR 17.3 LTS+ (SET MANAGED and UniForm `TRUNCATE UNIFORM HISTORY` share the floor).
- Valid current plan pin.
- Remaining targets fit the cap and the complete selection is claimed. Only unowned
  `DRY_RUN_OK` rows with `eligibility=ELIGIBLE` may start.
- Both `confirm_compaction_paused` and `confirm_vacuum_window` explicitly true.
- Table remains EXTERNAL and healthy. Structured type and live UniForm properties
  must establish the command. An unavailable live read cannot use a profiler snapshot.
  The command cannot change between intent and dispatch.
- Name-based access. A Databricks path consumer passes only with a
  valid redirect opt-in (`path_access.native_hold` re-checks status `ACTIVE`, eligibility, and
  the consumer fingerprint at mutation time; else blocker `path_redirect_opt_in_required`).
- Managed location resolves `CONFIGURED`.
- Complete evidence and no recent compaction, write or VACUUM within enabled windows.
- Valid access receipt per target. The default queue gate additionally requires all four
  discovery inputs, completed regeneration and a readable, well-formed queue with no
  duplicate keys or open blocking pre-convert actions. Disabling an individual ledger
  check does not waive the queue's input requirements.
- Each enabled [coverage check](./control-tables.md#coverage-verdicts) must return `PASS`
  across the full wave, including members not being converted. Coverage requires
  `FROZEN`, `dry_run=false`, operation and resource identity, verification time and
  the exact table obligation or PO schema. A typed Jobs not-found result can exempt
  only a job proven local, never a pipeline or schema. Unattributed streams remain a caution.
- For the VACUUM window, compare each target's maintenance jobs and schema-wide
  PO sources with wave admission before intent and again before dispatch. Drift
  refuses that target. PO must be effectively disabled on the target as well as
  the tables that supplied the PO evidence.
- Each streaming-wave target has nonblank restart instructions and any known streaming
  writer has a matching write relationship. With the stop gate enabled the checked
  table/type/ID/role/entity type/workspace identities and counts must still match. Newly detected streams in a non-streaming wave
  require replanning.

**failure_mode:** Required wave gate errors, `FAIL` and `UNKNOWN` refuse the wave before
claim. `04` attempts `CONVERT/SKIPPED` audit rows for the targets and raises without
changing their state, even if gate telemetry or auditing fails. Use each blocking action's
remediation; freeze is not a remedy for missing access or permissions.
An incomplete claim dispatches **zero** conversions for this wave.
If a target is already MANAGED, `04` records `CONVERT/SKIPPED`, releases the unused
claims and raises before dispatch. Skipped siblings retain any completed VACUUM
window checks, without a command or start timestamp. No success or rollback date is inferred.
Other failed table rechecks publish `BLOCKED` and release that table while passing
members can proceed. Required refusals fail the substantive task even if zero commands
ran. Once dispatch begins, outcomes are independent. A failed or unverified
`SET MANAGED` fails the job and stays claimed in `CONVERTING`; verified successes are
audited before conditional publication as `CONVERTED`. There is no automatic resume.

**task_values:**

- `select_waves` writes `EXPECTED` before publishing `reviewed_selection`, then `wave_targets` as
  `[{plan_run_id,wave_id,scope_digest}, ...]`.
- `convert_waves` consumes it as `for_each` input with concurrency 1.

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` after conversion, even after partial failure. Its recommendation
does not release a claim or authorize a retry. `check_outcome` is the terminal task.

**typical_duration:** Tens of minutes to hours per wave.

## 8. `job_05_validate`

**bundle_key:** `job_05_validate`

**purpose:** Validate converted tables with eight checks and advance tables with no
`FAIL` to `VALIDATED`.

### Parameters

Run-now:

- `catalog_filter`: glob; optional; default `${var.catalog_filter}` (`*`).
- `schema_filter`: glob; optional; default `${var.schema_filter}` (`*`).
- `operator`: string; optional; default blank; **server-injected** attribution: the forwarded
  human identity (`X-Forwarded-Email`, fallback `X-Forwarded-Preferred-Username`) that
  `app/server/routes/job-trigger.ts` injects into `job_parameters` **after** the `.strict()`
  Zod parse (never client-supplied). Stamped into `audit_log.operator` /
  `wave_gate_evaluation.operator`; the notebook falls back to `current_user()` when blank
  (CLI / fixture runs).

Deploy-fixed:

- `manifest_catalog`: default `main`. Deploy-fixed on every job so a run-now caller cannot
  redirect writes into another control plane.
- `manifest_schema`: default `migration`. Deploy-fixed for the same reason.
- `confirm_streaming`: boolean; deploy-fixed `true`; `true|false`; enables SDK-based
  streaming restart checks. **Kept fixed on purpose: exposing it would weaken the only
  post-conversion verification step.**
- `refresh_uniform`: boolean; deploy-fixed `false`; `true|false`; when true, issues
  `REFRESH TABLE ... SYNC UNIFORM` for applicable tables. **Kept fixed on purpose for the
  same reason.**

### Reads

- `table_manifest[*]` for in-scope `state=CONVERTED` rows.
- `audit_log[*]`: the [current conversion proof](./control-tables.md#conversion-proof-and-deadlines)
  and its original snapshot, not a latest success by name. Recheck live MANAGED
  identity. Count restart evidence only for a matching restore cycle.
- `streaming_plan[*]`.
- Live table type, detail, history, row counts, readability, PO and compatibility
  properties.

### Writes

- `audit_log[*]`: `VALIDATE` events (`detail.stage=validate`, kinds `conversion_cycle`, `check`, `verdict`
  and, only for an optional metadata refresh, `refresh_uniform`).
- `table_manifest`: `state,validation_failed,po_enabled,updated_at,validation_operation_id`
  accepted together.
- `validation_results[*]`: scoped `MERGE` of accepted checks, then claim release.

**mutates:** **NO** in the deployed configuration. `refresh_uniform=true` would issue
metadata refresh SQL, but that value is not run-now exposed and is fixed false.

**reversible:** An accepted failed verdict leaves the table `CONVERTED`; after release
it can be validated again. Warnings alone do not block `VALIDATED` or prove restart.

**preconditions:** A complete claim on the selected rows; zero `CONVERTED` targets is a
successful no-op. Accurate row-count comparison for selected tables depends on successful
conversion audit history.

**failure_mode:** Publish the accepted verdict and cache before reporting the
current attempt's check evidence. A data `FAIL` fails the task after recording
the results; a mixture of successful and failed tables is `PARTIAL`. A claim or
publication error can also fail the job; the cache can lag the accepted pointer. If
`refresh_uniform` is enabled, the job records intent and verifies `Last Refreshed Version`
against the latest source version. Failure or an unconfirmed refresh stops publication
and retains the claim for inspection. Do not replay the refresh.

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` after validation so the recommendation advances (next wave / DONE) rather
than staying on `validate`. The [outcome checker](#operation-outcomes) is the final leaf.

**task_values:** None.

**typical_duration:** Minutes to hours, depending primarily on row-count work.

## 9. `job_05b_unfreeze_verify`

**bundle_key:** `job_05b_unfreeze_verify`

**purpose:** Restore and verify workloads from the original physical freeze, including
after a refused conversion. Forward policy only; exact restoration belongs to `06`.

### Parameters

Run-now:

- `plan_run_id`: string; default blank.
- `wave_id`: string; default blank.
- `target_schema`: blank or exact `catalog.schema`.
- `confirm_execute`: boolean; default `false`.
- `operator`: string; optional; default blank; **server-injected** attribution: the forwarded
  human identity (`X-Forwarded-Email`, fallback `X-Forwarded-Preferred-Username`) that
  `app/server/routes/job-trigger.ts` injects into `job_parameters` **after** the `.strict()`
  Zod parse (never client-supplied). Stamped into `audit_log.operator` /
  `wave_gate_evaluation.operator`; the notebook falls back to `current_user()` when blank
  (CLI / fixture runs).

Deploy-fixed:

- `manifest_catalog`: default `main`.
- `manifest_schema`: default `migration`.
- `parallelism`: integer; default `4`; clamped to `>=1`.

Widget-only `post_convert_maintenance_policy` defaults to `prefer_po`. Legacy
`exact_restore` / `rollback_exact` requests are coerced to `prefer_po` with a note.
The selector contract matches 03c; a complete plan and wave pair takes precedence.

### Reads

- `freeze_ledger[*]` by current member names and PO schemas, not historical wave
  stamps. Include pending work and interrupted terminal closeout. Follow the
  `migration_resource_claims` row's `ledger_keys` to the complete original physical
  group across replans. Verify dependent manifest identities, state/revisions,
  Jobs worker, audit and live job, pipeline and PO evidence. Active operations
  or pins block restore. A pending restart cannot predate a later conversion.
- Bind each converted dependent to the proven MANAGED cycle and its original
  bracket. A pre-conversion abort requires live EXTERNAL and no evidence that
  conversion started; a missing success alone does not permit restore.

### Writes

- Preview: reads and preview audit only; no ledger, claim, workload or action change.
- Execution: persist `RESTORE_PENDING` with a distinct restore owner and fixed
  `restore_started_at`, correlate `restart_id` where required. Only verification
  allows `UNFROZEN`, `restore_verified_at`, completion fields and claim closeout.
- `migration_actions`: paired `UNFREEZE_COMPACTION|RESTART_STREAM|RESTART_WRITER_JOB`
  progress and, where appropriate, `RETIRE_MAINTENANCE_JOB`.
- `audit_log`: `UNFREEZE` and `RESTART_STREAM`; resolving a pending freeze first
  also records its freeze outcome.

**mutates:** **YES when `confirm_execute=true`; NO by default.** Restore each
`schedule`, `trigger` or `continuous` block from the original snapshot. Resume
only previously unpaused blocks. Restart streams from their checkpoints and
pipelines without full refresh. A launch setting is not a restart receipt.

**reversible:** Restore schema PO first, including `INHERIT`. Leave an originally
unpaused maintenance-only job paused and recommend retirement only if **all**
its dependents are migrated and effectively PO-enabled. Otherwise restore original
launch settings, including for shared writer/stream roles. Before resuming any
trigger, ensure it cannot run VACUUM inside a table's 14-day rollback window.

**preconditions:** Real `03c` work and matching claims. A pending freeze must first
verify; a pending restore allows verification only. Execution needs Jobs identity.

**failure_mode:** Preview writes Jobs evidence (`NO_OP`), not restore proof.
Execution records each verified ledger result; refusal, partial restoration
or incomplete evidence fails the task. An uncertain effect stays
pending; do not repeat a restart, even when no ID was returned. Inspect the original
worker and live state as in §6. Restart proof requires the specific new run/update
on that target, alone active and `RUNNING`, strictly after the original restore
boundary. Neither a latest run nor an API acknowledgement suffices.

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` after the unfreeze so `migration_next_actions` moves on to the next finish
step (re-share / Compat / optimize), the next wave, or DONE. Read-only; runs even after a
failed unfreeze.

**task_values:** None.

**typical_duration:** Seconds to roughly 10 minutes.

## 10. `job_06_rollback`

**bundle_key:** `job_06_rollback`

**purpose:** Preview one historical scope, then on a separate reviewed launch run
`UNSET MANAGED` within the window or recover one interrupted operation. Manual only;
verify `mtm_recovery: cycle-v1` [before preview](#recovery-deployment-contract).

### Parameters

Run-now:

- `full_name`: string; default blank; one exact `catalog.schema.table` **instead of**
  the historical pair. Reject mixed, partial, wildcard or empty selectors.
- `plan_run_id`: string; conditionally required with `wave_id`; default blank; any
  successful conversion plan ID; pins audit-derived wave membership.
- `wave_id`: string; conditionally required with `plan_run_id`; default blank; any wave
  ID with successful conversion audits; selects a wave.
- `recover_operation_id`: string; default blank; interrupted ID, only with `full_name`.
  Include it unchanged in both preview and execution. Never use a Jobs run ID.
- `expected_recovery_digest`: string; default blank **means preview only**, even with
  a reason. Copy the exact digest from the complete review for execution.
- `reason`: string; default blank; required and nonblank for execution, recorded in audit.
- `owning_workspace`: string; optional; default blank; the operator's assertion that **this**
  workspace owns the targets' catalogs (federation override; D4.2). Same semantics as
  `job_04_convert`.
- `require_owning_workspace`: boolean; optional; default `true`; `true|false`; when `true`,
  `job_06_rollback` **fails loud before any `UNSET MANAGED`** if any target is owned by a
  different workspace (or has unknown ownership under genuine federation) and is not cleared by
  `owning_workspace`. An `UNSET MANAGED` from a non-owning workspace is as dangerous as the
  convert, so the owning workspace must run it. Evidence-based (`federation_seen`), identical to
  `job_04_convert`. Never mutates manifest state. Set `false` to skip.
- `current_workspace_id`: string; optional; default `${var.workspace_id}`; when set
  must match the live workspace ID. Distinct from `owning_workspace`.
- `restore_prior_state` (widget-only, not a job parameter): boolean; default `true`.
  After verified `UNSET MANAGED`, use `POLICY_ROLLBACK_EXACT` and the original
  physical snapshot. Restore individual launch blocks and the configured PO
  setting, including `INHERIT`. A verified `05b` restart remains historical
  evidence, not a post-rollback restart. For each such stream the owner must
  first quiesce it with launch blocks paused. Require an idle observation and
  a **different**, verified run/update after the new restore intent; do not
  cancel an active stream, modify checkpoints or use full refresh. Active or
  unknown state requires inspection. Bare IDs do not suppress reminders.
  Never infer a safe retry from a failed run. Set `false` for the
  legacy advisory-checklist-only behavior. **RB-M1/M4 boundary:** it does not reverse `08c`
  finalize deltas (that is RB-M2); on each **verified** restore it stamps the ledger `ROLLED_BACK`
  and `mark_obsolete`s the paired freeze/unfreeze actions (RB-M4), so
  the rolled-back EXTERNAL table drops out of `migration_runbook` / the freeze work-queue and a later
  `05b` skips it.
- `reconcile_finalize` (widget-only, not a job parameter): boolean; default `true`.
  After exact restore, undo only a verified `08c` change on the same cycle and UC
  object. Require one matching `STARTED`/`SUCCESS` pair per change, including live
  before/after states and command. Restore clustering first (`NONE` or prior keys),
  then the table PO setting (`DISABLE` or `INHERIT`). Skip an already restored
  state. Verify each reversal and obsolete the paired `ENABLE_*` actions. Ambiguous
  history, drift, unknown state or unverified reversal stops publication for inspection;
  never infer the prior layout from a profile or replay a prior attempt.
- `operator`: string; optional; default blank; **server-injected** attribution: the forwarded
  human identity (`X-Forwarded-Email`, fallback `X-Forwarded-Preferred-Username`) that
  `app/server/routes/job-trigger.ts` injects into `job_parameters` **after** the `.strict()`
  Zod parse (never client-supplied). Stamped into `audit_log.operator` /
  `wave_gate_evaluation.operator`; the notebook falls back to `current_user()` when blank
  (CLI / fixture runs).

Deploy-fixed:

- `manifest_catalog`: default `main`.
- `manifest_schema`: default `migration`.
- `parallelism`: fixed `2`.

### Review and recovery

The blank-digest worker prints `selector`, `complete`, `evaluated_at` and all members
without internal proof, then exits before claims, schema reconciliation or effects.
Review the output, not just Jobs status. A display over 512,000 UTF-8 bytes yields
guidance to narrow to one table, not a digest. A valid historical review covers
1–10,000 members. Only an actionable review prints `expected_recovery_digest`.

- `ELIGIBLE` identifies unclaimed `CONVERTED`/`VALIDATED` targets before the strict
  rollback deadline. Keep `EXPIRED`, `SUPERSEDED` and `ALREADY_ROLLED_BACK` in the
  review, never in the claim. `UNVERIFIABLE`, an incomplete set, changed digest or
  no matching work stops the request. Recompute all members again before claim.
- With `recover_operation_id`, require `RECOVERY_PENDING`. This proposes inspection,
  not a retry. Verify a different Jobs run, the original terminal worker and task
  history in the same workspace, claim receipt, revision, intent, outcome if any,
  current cycle and live Spark/UC identity. A precise interrupted rollback intent
  before advance or an attributable `rollback_failed` block may qualify; an unrelated
  `BLOCKED` row, missing intent or ambiguous history cannot. Audit the new request
  and conditionally exchange only the inspected snapshot.
- `RECONCILE_CONVERT`: a matching `CONVERTING` row or exact `VERIFICATION_FAILED`
  block with proven success and live MANAGED can finish `CONVERTED` only.
  `FINISH_ROLLBACK`: a matching live EXTERNAL
  can complete outstanding restores and bookkeeping. Both record `RECONCILE`,
  not another command success, even after expiry. `RETRY_ROLLBACK` is the only
  recovery mode that may issue `UNSET`: still MANAGED, no proven rollback success,
  fresh approval, new intent and all live gates including age.

### Reads

- `table_manifest[*]` and `audit_log[*]` for [historical impact](../integration/control-tables.md#recovery-reads).
  The exact historical pair selects names from `CONVERT/SUCCESS`, not today's
  `wave_plan`. A table converted again in the same pair after a rollback is one member:
  only its latest cycle's success names it (a tie, a missing cycle or end time, or two
  successes in one cycle leaves the review incomplete). Evaluate each manifest cycle
  against all plans. Check the complete
  reviewed snapshot, including inactive siblings, before claiming actionable rows.
- For fresh or retry dispatch, verify stream quiescence, live run-as authority
  under `04`'s rule, Spark MANAGED type, UC identity, conversion proof and age
  before claim and again at dispatch. Verify EXTERNAL and the same UC ID afterward.
  The SDK workspace must match any configured ID even if the federation check
  is disabled. Missing authority evidence or a different actor stops dispatch.
- At each receipt check, `rollback_receipts` reads claims and relevant history
  from one Delta audit snapshot. Require globally unique IDs, unchanged prior
  evidence, the reviewed cycle and exact submitted rows with matching Jobs attribution.
  Check all fresh intents before advancing any target, each queued target before
  `UNSET`, and verified outcomes or recovery observations before restoration and
  terminal publication. A partial append or conflicting receipt stops progress.
- `streaming_plan[*]`.
- With `restore_prior_state=true`, read real `freeze_ledger[*]` obligations including
  pending work and same-cycle `UNFROZEN` rows, `migration_resource_claims[*]` and
  dependent manifest and audit evidence. Require Jobs identity. Only verified
  EXTERNAL successes still held by this rollback may authorize exact restore.
  Never widen a partial table selection to unrelated obligations. Reject stale
  intent, a conflicting pending forward policy, incomplete groups or active pins.
- For finalize reversal, read `ENABLE_PREDICTIVE_OPTIMIZATION`, `ENABLE_AUTO_LIQUID`
  and `ROLLBACK` history plus live layout and PO on the verified EXTERNAL subset.

### Writes

- `table_manifest`: `state,updated_at`; plus it clears `optimize_run_at` and
  `optimize_po_declined` (to NULL) on each successfully rolled-back table, so a re-conversion
  re-offers optimize (`wave_status.optimize_pending`). Before the `ROLLING_BACK` mark the notebook runs
  `manifest.reconcile_manifest_columns` (additive `ALTER TABLE ADD COLUMNS`; never creates the
  table), so an estate converted before either column existed cannot fail the terminal MERGE
  after `UNSET MANAGED` has succeeded.
- `audit_log[*]`: fresh `ROLLBACK/STARTED` with reason and command before
  `ROLLING_BACK`; `SUCCESS` or `FAILED` before restore work. Separate cycle-linked
  intent/outcome for reversal SQL. Recovery records `LIFECYCLE_CLAIM` with
  `kind=recovery_requested`, mode and previous owner before the exchange.
- `migration_resource_claims` and `freeze_ledger`: exact `RESTORE_PENDING` intent,
  restart evidence where applicable, then `ROLLED_BACK` only for verified restoration.
  A successful `UNSET MANAGED` can still leave a claimed `ROLLING_BACK` table and
  unresolved workload work. Inspect it; do not repeat `UNSET MANAGED`.
- `migration_actions`: paired freeze/unfreeze actions → `OBSOLETE` for verified restores (`mark_obsolete`;
  no-op on the common-path `DONE` rows).

**mutates:** Preview does not. A reviewed execution can run `ALTER TABLE ... UNSET MANAGED`.

**reversible:** Re-conversion through a new 04 run is possible after reassessment; it is
not an automatic inverse. Rollback itself is allowed only within **14 days** of conversion.
With `restore_prior_state=true` (default), rollback also restores the pre-migration maintenance
topology (paused jobs / PO / streams) from `freeze_ledger` — the advisory streaming-restart
reminders become verified restarts where the ledger has coverage.
With `reconcile_finalize=true` (default), rollback also reverses `08c`'s table-grain finalize
deltas (proactively-enabled Predictive Optimization / automatic liquid clustering) back to the
captured pre-migration state where the audit evidence + live state + pre-migration layout support
it (fail-closed; metadata-only), and obsoletes the reversed `ENABLE_*` actions.

**preconditions:** Serverless or DBR 17.3 LTS+, exact selector. Execution requires
the reviewed digest, nonblank reason and verified workspace and Jobs identity.
`UNSET` requires UTC now **strictly before** conversion intent start + 336 hours.

**failure_mode:** Expired members are excluded before claim. A late gate refusal
can leave the claim held. Parallel rollbacks can partially succeed. A failed or unverified
`UNSET MANAGED` fails the job and leaves `ROLLING_BACK` with its owner, not `BLOCKED`.
The command can also succeed before follow-up work or publication of `ROLLED_BACK`
finishes. Inspect first; ordinary resubmission cannot adopt it.

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` even after preview or failure. It refreshes recommendations,
not the table or the recovery decision.

**task_values:** None.

**typical_duration:** Tens of minutes to hours.

## 11. `job_07_post_convert_cleanup`

**bundle_key:** `job_07_post_convert_cleanup`

**purpose:** Separately authorize irreversible post-window VACUUM and permission
hand-back. Check `mtm_recovery: cycle-v1` [before use](#recovery-deployment-contract).

### Parameters

Run-now:

- `full_name`: string; default blank; **required for run-now**, one exact
  `catalog.schema.table`. No wildcard or implicit estate.
- `allow_estate_cleanup`: boolean; default `false`. Only a literally empty name,
  explicit `true` and a matching live `PERIODIC`, `RUNNING` Jobs run with notebook
  context and no repair history admit estate scope. The schedule alone is insufficient.
- `max_tables`: positive integer; default `50`; one shared budget for executed VACUUM,
  Authorize revokes, installer readiness, action reconciliation and legacy lease review. Reserve VACUUM targets
  first, never split a shared grant to fit the remaining budget.
- `confirm_vacuum`: boolean; default `false` (print eligible statements only).
  Only literal `true` permits VACUUM. Independent of `04`'s `confirm_vacuum_window`.
- `confirm_execute`: boolean; default `false`; gates **only** Authorize revocation.
  `false` previews those permission changes.
  `true` = revoke, verify the privilege is gone (`SHOW GRANTS`), flip the ledger `GRANTED →
  REVOKED`, and close the table's `RESTORE_OWNERSHIP` action once every privilege added for it is
  revoked, unless a real legacy lease still needs manual review.
- `table_owner_group`: default `${var.table_owner_group}`; deprecated and ignored.
- `operator`: string; optional; default blank; **server-injected** attribution: the forwarded
  human identity (`X-Forwarded-Email`, fallback `X-Forwarded-Preferred-Username`) that
  `app/server/routes/job-trigger.ts` injects into `job_parameters` **after** the `.strict()`
  Zod parse (never client-supplied). Stamped into `audit_log.operator` /
  `ownership_ledger.restored_by` (who revoked); the notebook falls back to `current_user()` when blank
  (CLI / fixture runs).

Deploy-fixed:

- `manifest_catalog`: default `main`. Deploy-fixed on every job so a run-now caller cannot
  redirect writes into another control plane.
- `manifest_schema`: default `migration`. Deploy-fixed for the same reason.

Widget-only:

- `parallelism`: integer; optional; default `4`; clamped to `>=1`; controls concurrent
  VACUUM operations on distinct tables.

### Reads

- VACUUM: unclaimed `VALIDATED` manifest snapshot, current cycle and original size,
  live MANAGED UC identity and effective PO explicitly off. Read schema PO
  `freeze_ledger` and `migration_resource_claims`: temporary disablement, uncertain
  release or conflicting evidence blocks. No profile fallback or force option.
- Read all prior `CLEANUP` events for the name. Only matching cycle/UC operations with
  exactly `STARTED` + `SKIPPED` prove non-dispatch. At dispatch also require this
  operation's single `STARTED`; recheck cycle, live identity, PO, age and ownership.
- Hand-back: read the complete manifest, `ownership_ledger` and stored `migration_scope`
  **before** narrowing. Missing, duplicate, claimed or nonterminal dependencies cannot
  release a shared grant. Recheck the complete grant group before acting.
- `SHOW GRANTS <grantee> ON <securable>` after each `REVOKE` (verification).

### Writes

- `table_manifest`: claim the capped VACUUM targets while still `VALIDATED`; publish
  `state=CLEANED,updated_at` only after `CLEANUP/SUCCESS`.
- `audit_log[*]`: `CLEANUP` rows; `REVOKE_PRIVILEGE` rows (`STARTED` for every affected table
  **before** any `REVOKE`, then `SUCCESS` / `FAILED`). With `confirm_execute=true`,
  record `RESTORE_OWNERSHIP/SKIPPED` for in-scope legacy leases flagged for review.
- `ownership_ledger[*]`: a verified revoke flips every row of that grant `GRANTED → REVOKED`
  (`revoked_at`, `restored_by`). Require real Authorize rows, `added=true`,
  `prior_held=false`, all grant peers and **every** covered table (even without a
  grant row) unclaimed, `CLEANED` / `ROLLED_BACK` and inside the selected budget.
  A single-table request cannot release a multi-table grant. Legacy `LEASED` rows
  lack the immutable UC table ID. Even a matching name and owner on a `CLEANED`
  table cannot establish the original object. Review manually; `07` never
  transfers ownership or changes the lease to `RESTORED`.
- `migration_actions`: closes a table's `RESTORE_OWNERSHIP` action `DONE` when every privilege
  added for it is revoked (`ownership.restore_actions_to_close`), unless an outstanding
  legacy lease shares that action. Leave that action open.
- **Installer hand-back (even with both confirmations false):** a proven installer `MANAGE`
  grant with a complete, nonempty terminal scope inside the same budget may flip
  `GRANTED → HANDBACK_READY` (`provision.handback_ready_keys`) and open or reopen
  one schema-scoped, non-blocking `POST_CONVERT` `RESTORE_OWNERSHIP` action
  (`RESTORE_OWNERSHIP|<catalog.schema>|MANAGE:<grantee>`, `source=07_post_convert_cleanup`) whose
  `remediation_sql` is the exact `REVOKE`. It changes no grant: the jobs' identity cannot revoke
  its own `MANAGE`, so a person runs the installer's `action=revoke_convert` (or the app's Hand
  back), which revokes and records `REVOKED` without writing actions. A later `07`
  can mark the matching `OPEN` / `IN_PROGRESS` action `DONE` even without a new
  grant plan. It rechecks unchanged, complete terminal membership within scope
  and budget, and matches a unique still-revoked grant in the update itself.
  Obsolete detection never retires it (`provision.is_handback_action_key`).

**mutates:** Only the separately approved effects above, plus control bookkeeping.
PO-managed tables skipped by `07` stay `VALIDATED`; a skip or a dropped member
does not establish hand-back readiness. The app/MCP cleanup alias exposes only
one-table VACUUM with explicit consent, never permission changes or estate mode.

**reversible:** **NO.** Removal of old external data is irreversible and ends rollback
viability.

**preconditions:** Serverless or DBR 17.3 LTS+. VACUUM requires UTC now **strictly
after** the proven success end + 336 hours. The schedule is daily at
09:00 America/Chicago but paused by default.

**failure_mode:** A final window check that refuses before VACUUM records `SKIPPED`
and releases the unused claim. A failed or uncertain VACUUM leaves `VALIDATED` **with
the owner retained** and fails the job. Inspect the operation even if bookkeeping is
the only apparent failure. A failed or unverified revoke keeps the ledger `GRANTED`
and also fails the executed run. A manual lease notice alone is not a failed revoke.

**task_values:** None.

**typical_duration:** Minutes to hours per table; default cap 50.

## 12. `job_08_conductor`

**bundle_key:** `job_08_conductor`

**purpose:** Compute and persist the single recommended next operator step, plus one
recommendation per scope (`group_key`) for focus mode, and record the team's pin changes. Never
touches a table: the only writes are the recommendation tables, `convert_authority` (as below),
the pin event log and their audit rows.

**next_step_kind vocabulary:** `replan, prep, convert, resume, validate, freeze, lease, unfreeze,
reshare, compat, optimize, actions, blocked, done` (`conductor.ALL_STEP_KINDS`).
`resume` is a legacy token, not an instruction to replay an interrupted operation.
Read `next_step_kind` with the [published decision](./control-tables.md#recommendation-publication):

- `NOT_ASSESSED` routes `replan` to the profiler; `NEEDS_PLAN` routes it to the
  planner. A proved empty inventory (`EMPTY`) is distinct from no assessment.
- `ACTIVE` proposes one next step. `REVIEW` (`actions` or `blocked`) needs
  inspection, including interrupted ownership or manual restart. `UNKNOWN`
  means evidence is incomplete or inconsistent; refresh, do not launch.
- `FINISHED` requires exact plan completion and no other remaining work.
  `plan_finished` describes planned members only; `remaining_reasons` lists
  obligations even outside the chosen wave. Neither percentage nor `done`
  alone proves completion.

`conductor.resolve_next_step` prioritizes started runnable work and outstanding
finish steps (`unfreeze` → `reshare` → `compat` → `optimize`) before new starts.
Excluding streaming starts never hides required validation, inspection or
restart. A verified frozen obligation can route to unfreeze; a manual restart
cannot be cleared by data validation. `optimize`
recommends `job_08c_enable_optimization` (§15) with `enable_po_on_convert=true`, routed off
`wave_status.optimize_pending` (per-table `table_manifest.optimize_run_at`), never off open
`ENABLE_*` action rows; like the other finish steps it is NOT a mutating step. `lease` (titled
**Authorize the convert identity**) recommends the non-mutating `job_03d_lease_ownership` (app alias
`lease_ownership`) whenever a READY wave (`dry_run_ok>0`) has `wave_status.open_lease>0`, i.e. tables
still to convert that the convert identity is not yet `AUTHORIZED` for (the conductor re-reads the
verdicts for the job's `run_as`, `authority.refresh_waves`). It preempts `convert` because the
`04_convert` permission gate blocks exactly those tables. The directive quotes
`authority.wave_authority_text` (counts, one table's verdict sentence, and how many Authorize can
grant itself); skip only with `require_ownership_leased=false`. Like `freeze` it is NOT a mutating
step (`mutates=false`).

**Team pins (`migration.focus`).** The estate pick honors the team's ordered pin list only
AFTER in-flight work: `replan` → a started runnable wave → a converted wave's finish steps → the
first pinned scope (by rank) whose own step is a happy-path step (`scope_status = ACTIVE`) → the
default pick (`focus.resolve_with_pins`; with no pins it is exactly `resolve_next_step`). A pinned
scope that is blocked, held elsewhere (only streaming left), rolled back, needing a re-plan, or
missing from the plan is skipped and its status recorded on `focus_pins`; it is never cleared. A
pin clears itself (`AUTO_CLEAR`, audit `PIN_AUTO_CLEARED` first) only when every wave of its scope
is `DONE` in the current plan. Pins never change `include_streaming` and never affect bulk.

**Per-scope recommendations (focus mode).** After the estate row, the conductor appends one
`migration_next_actions_by_scope` row per scope, including inventory outside planned
waves. `focus.resolve_scoped_steps` uses the same decision rules on scope-local
counts and obligations. Match `snapshot_id`, `as_of` and nullable `plan_run_id`
to the newest estate row (`scope_key='*'`). A failed scope append does not undo
the estate publication; old scope rows are **not** fallback evidence.
`exact_command` contains only read/preparation commands or explicit dry runs
(wave-pinned where supported). Conversion requires a fresh review, not a command.

### Parameters

Run-now (team pins; every default is a no-op, so the stage tails and "Refresh recommendation"
only recompute):

- `pin_action`: `none|add|remove|move|clear`; default `none`. Not `none` runs the gated
  `pin_decision` task (`08a_focus_pins.py`) before the conductor; the conductor task depends on
  `gate_pin` (outcome `false`) and `pin_decision` with `run_if: ALL_DONE`, so it recomputes whether
  the pin task ran, was excluded or refused. (Databricks excludes a task whose dependencies are all
  excluded, whatever its `run_if`; the `false` edge is met exactly when `pin_decision` is excluded.)
- `pin_scope`: the scope to pin, an exact `group_key` in the current plan (`catalog.schema`, or a
  catalog under catalog grain); required unless `clear`.
- `pin_rank`: integer ≥1; `add` defaults to last; required for `move`. `add` of an already-pinned
  scope is a move (or a no-op without a rank).
- `pin_reason`: required for `add` (audited).
- `operator`: app-injected attribution; blank = the job identity.

A refused op (unknown scope, missing reason, more than 10 pins, moving or removing a scope that is
not pinned) fails the pin task before anything is written. An accepted op writes its `audit_log`
row (`PIN_SCOPE` / `UNPIN_SCOPE` / `MOVE_PIN` / `CLEAR_PINS`, `full_name` = the scope, `*` for
clear) and then the `migration_focus_pins` event. CLI example (one schema per call; `--params` is
comma-delimited):
`databricks bundle run job_08_conductor -t dev --params pin_action=add,pin_scope=cat.sales,pin_reason="Q4 deadline"`.

Deploy-fixed:

- `manifest_catalog`: default `main`.
- `manifest_schema`: default `migration`.
- `job_run_id`: `{{job.run_id}}` (pin auto-clear provenance).
- `parallelism`: integer; optional; default `4`; must parse as an integer; controls
  recommendation ETA assumptions.
- `include_streaming`: boolean; optional; default `false`; `true|false`; allows streaming
  waves into next-step selection.
- `convert_run_as`: string; optional; default blank. The identity the CONVERT job will run as,
  whose convert permission sets `wave_status.open_lease` (see **side_effects**). Blank = assume the
  convert job shares this conductor's `run_as` (true for this bundle: every job runs as
  `var.jobs_run_as`, the deployer unless overridden). Set only when a workspace runs
  the convert job under a different principal than the conductor; the stored
  `convert_authority` verdicts for that identity are then used (this job cannot re-read them).

### Reads

- `migration_progress[*]`.
- `wave_status[*]`.
- `wave_plan[*]`.
- `table_manifest[*]` including unplanned and held inventory, state, operation,
  producer and cycle evidence; `profiler_run_ledger` for assessment history.
- `migration_actions[*]`, `streaming_plan[*]`, `freeze_ledger[*]` and
  `audit_log[*]` for deferrals, restart obligations and accepted checks.
- `comms_feed[*]`.
- `system.information_schema.{tables,schemata,catalogs,table_privileges,schema_privileges,catalog_privileges,metastores}`
  and `is_account_group_member()`, AS this job's identity, for the plan's still-to-convert tables
  (`authority.refresh_waves`); or `convert_authority[*]` for `convert_run_as` when it differs.
- `migration_focus_pins[*]` (the team pin event log; the only reader).
- `wave_gate_latest`: `wave_id,gate_kind,group_key` for each scope's selected wave.

### Writes

- `migration_next_actions`: all recommendation columns, append-only (incl. `focus_pins`,
  `pin_applied_scope`).
- `migration_next_actions_by_scope`: one row per scope per run, append-only (same `as_of` as the
  estate row); superseded batches older than 7 days are pruned best-effort.
- `migration_focus_pins` + `audit_log`: a pin change (`pin_decision` task) or an auto-clear,
  audit row first.
- `convert_authority[*]` for the plan's still-to-convert tables (`source=08_conductor`), only when
  this job runs as the convert identity; best-effort.

**side_effects:** Before deriving recommendations, the conductor reconciles its derived read views producers-first — manifest columns first (`manifest.reconcile_manifest_columns`: additive `ALTER TABLE ADD COLUMNS`, e.g. `optimize_run_at`, which `wave_status` reads; it never creates the schema or table, so a mistyped `manifest_schema` fails loudly instead of creating an empty manifest), then `actions.ensure_action_views` (incl. `wave_action_status`), then `migration_progress`, then `wave_status` — via `conductor.reconcile_read_views`, so a column added by a code deploy cannot crash the run against a stale table or view (previously failed with `UNRESOLVED_COLUMN wa.open_pre_convert_auto`).

**Rollout step (run once after every `databricks bundle deploy`):** run `job_08_conductor` once,
or press Overview → **Recalculate** in the app (same job), before using the app. `bundle deploy`
ships the app's `wave_plan_status` query but does not recreate `wave_status`. That query selects
`wave_status` columns added in M2/M3 (`open_post_convert_holding`, `deferred_post_convert`,
`fully_migrated`, `optimize_pending`, `po_declined_tables`), so it fails with an unresolved column
against the old view until this reconcile runs. Every `wave_plan_status` consumer breaks with it:
the Waves and Convert boards, the Overview wave lookups (journey `wave_state` fallback, prep /
convert wave breakdowns, guided convert scope), the Schema / Bucket / Wave pickers, the Settings query health
list, and the MCP read tool `mtm_list_waves`. The profiler (`bootstrap.ensure_control_plane`), the
wave planner, and every stage that tails this job also recreate `wave_status`. This job is the
read-only way to do it on demand.

Before classifying the next step, the notebook refreshes **convert permission** for the plan so
the RECOMMENDATION matches what the `04_convert` gate ENFORCES. Through
`authority.refresh_waves`, the one edge it shares with `job_11e_bulk_cockpit` (§22), it reads the
plan's still-to-convert members (`wave_plan` ⋈ `table_manifest.state`), evaluates them AS the
convert identity (`authority.authority_for`: re-read and persisted when this job is that
identity, else the stored `convert_authority` rows for `convert_run_as`), and sets each wave's
`open_lease` to the members that are not `AUTHORIZED` or have no verdict
(`authority.apply_authority_to_waves`, which also stamps `lease_total` and
`authority_unevaluated` in memory). Result: in dev/e2e (where `run_as` owns the tables) the
conductor recommends **convert** directly; a scope missing a privilege recommends the Authorize
step (`lease`). Fail-closed: an unreadable verdict counts as not authorized; an unreadable member
list keeps the view's `open_lease`. Still **NO** customer-data mutation.

**mutates:** **NO** customer data.

**reversible:** Not applicable; recommendation rows are history and consumers select the
latest.

**preconditions:** Meaningful after profiler and planner, but an empty plan produces a
`replan` recommendation. Its schedule is paused by default.

**auto-invoked:** In addition to the on-demand cockpit trigger and the (paused) schedule,
this job is run as a read-only `recompute_next_step` tail task (`run_job_task` →
`job_08_conductor`, `run_if: ALL_DONE`) after every stage that moves a wave along: the freeze and
lease brackets `job_03c_freeze` and `job_03d_lease_ownership`; `job_04_convert`,
`job_05_validate`, and `job_06_rollback`; the finish steps `job_05b_unfreeze_verify`,
`job_08_reshare`, `job_08b_enable_compat`, and `job_08c_enable_optimization`; and the bulk
`job_11b_bulk_freeze`, `job_11_bulk_convert`, `job_11c_bulk_validate`, and
`job_11d_bulk_unfreeze`. So the latest `migration_next_actions` row moves on (next finish step /
next wave / DONE) instead of staying on the step just run. It is **also** run as a `conductor` tail task on the non-mutating
`job_02_wave_planner` (§3 **side_effects**), so every plan run leaves a fresh recommendation
rather than one pinned to the previous plan. `ALL_DONE` means the refresh also runs after a
partial/failed run (the failed task still fails that run and surfaces); the conductor never
mutates, so this tail is always safe to run. The job sets `queue: {enabled: true}` (with the
default `max_concurrent_runs: 1`): a tail that overlaps a running conductor is **queued**, not
skipped — a skipped run would fail the parent's `recompute_next_step` task (a false `FAILED`) and
leave `migration_next_actions` stale. Each queued run recomputes from the then-current state.

**failure_mode:** Missing required control views fails the job. A failed append leaves prior
recommendations intact.

**task_values:** None.

**typical_duration:** Seconds to a few minutes.

## 13. `job_08_reshare`

**bundle_key:** `job_08_reshare`

**purpose:** Remove and re-add converted D2D-shared tables with history, then verify share
membership.

### Parameters

Run-now:

- `plan_run_id`: string; default blank.
- `wave_id`: string; default blank.
- `batch_id`: string; default `""`. Bulk selector: with `plan_run_id`, every wave in the
  parallel batch (`wave_parallel_groups`). Takes precedence over `wave_id` and `target_schema`.
  `batch_id` without `plan_run_id` fails.
- `target_schema`: blank or exact `catalog.schema`.
- `confirm_execute`: boolean; default `false`.
- `finish_action`: enum; default `run`; `run|defer|reopen`. `run` is the re-share described
  below. `defer` sets the scope's `OPEN`/`IN_PROGRESS` `RESHARE_D2D` actions to `DEFERRED`
  (`resolution = deferred: <defer_reason>`), so a re-share the tool cannot close (no attributable
  share, recipient not ready) stops holding the wave while `migration_runbook` still lists it.
  `reopen` returns the scope's `DEFERRED` `RESHARE_D2D` actions to `OPEN`. Both use the same
  selector as `run`, run no `ALTER SHARE`, and are gated by `confirm_execute`: `false` prints the
  affected `action_key`s and writes nothing; `true` appends one `DEFER_ACTION` / `REOPEN_ACTION`
  audit row per action **before** flipping the status (`actions.finish_transition` →
  `set_action_progress`, operator-owned columns only). Only `actions.DEFERRABLE_KINDS`
  (`RESHARE_D2D`, `ENABLE_COMPAT`) can be deferred.
- `defer_reason`: string; default blank; **required (non-blank) for `finish_action=defer`**
  (a blank reason raises before any write); optional note for `reopen`; ignored by `run`.
- `action_keys`: string; default blank; comma-separated `action_key` values that narrow
  `finish_action=defer|reopen` to those actions (`actions.select_action_keys`). A key that is not
  among the scope's actions in the status the mode acts on raises before any write; a non-blank
  value that names no key (separators/whitespace only, e.g. `","`) raises before any write
  (`actions.require_action_keys`) instead of widening to the whole scope; non-blank with
  `finish_action=run` raises. Like `wave_ids`, a multi-key value cannot be passed through CLI
  `--params` (comma is the delimiter); the app sends one key per click.
- `operator`: string; optional; default blank; **server-injected** attribution: the forwarded
  human identity (`X-Forwarded-Email`, fallback `X-Forwarded-Preferred-Username`) that
  `app/server/routes/job-trigger.ts` injects into `job_parameters` **after** the `.strict()`
  Zod parse (never client-supplied). Stamped into `audit_log.operator` /
  `wave_gate_evaluation.operator`; the notebook falls back to `current_user()` when blank
  (CLI / fixture runs).

Deploy-fixed:

- `manifest_catalog`: default `main`.
- `manifest_schema`: default `migration`.

The selector is a batch (with its plan), a plan and wave pair, or an exact schema, in that
precedence; there is no implicit all-scope. `finish_action`, `defer_reason` and `action_keys`
are in the app's `job-params.ts` allowlist (`FINISH_ACTION_FIELDS`, with the defer-needs-a-reason and
keys-need-defer-or-reopen rules); the app's per-action Defer / Reopen buttons send one
`action_keys` value. The MCP `mtm_reshare` / `mtm_enable_compat` tools derive their input schema
from the same allowlist. Their descriptions state the refine-only rules (non-blank reason,
`action_keys` only with `defer|reopen`, separator-only rejected).

### Reads

- `migration_actions[*]` filtered to open `RESHARE_D2D` rows (`finish_action=reopen`: `DEFERRED`
  `RESHARE_D2D` rows).
- Live `SHOW SHARES` and `SHOW ALL IN SHARE` (`run` only).

### Writes

- `migration_actions`: action-progress columns; `status=DEFERRED|OPEN` + `resolution` on an
  executed `defer` / `reopen`.
- `audit_log`: `RESHARE` rows; `DEFER_ACTION` / `REOPEN_ACTION` rows on an executed `defer` /
  `reopen`.

**mutates:** **YES when `confirm_execute=true`; NO by default.** Executes
`ALTER SHARE ... REMOVE TABLE` followed by `ADD TABLE ... WITH HISTORY`.

**reversible:** Re-running REMOVE and ADD is supported. There is no 14-day window, but no
automatic restoration of the old pointer.

**preconditions:** Converted table, open re-share action, attributable share, ALTER SHARE
permission, and explicit scope.

**failure_mode:** Failure after REMOVE but before ADD leaves the recipient without the
table. The action remains open or failed and the job raises after persistence; re-run or
manual ADD is required. Applied but unverifiable operations remain `IN_PROGRESS`.

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` after the re-share (or a defer/reopen) so `migration_next_actions` moves on to
the next finish step, the next wave, or DONE. Read-only.

**task_values:** None.

**typical_duration:** Approximately 1-15 minutes.

## 14. `job_08b_enable_compat`

**bundle_key:** `job_08b_enable_compat`

**purpose:** Enable Compatibility Mode on converted managed tables using a human-supplied
empty external location.

### Parameters

Run-now:

- `plan_run_id`: string; default blank.
- `wave_id`: string; default blank.
- `batch_id`: string; default `""`. Bulk selector: with `plan_run_id`, every wave in the
  parallel batch (`wave_parallel_groups`). Takes precedence over `wave_id` and `target_schema`.
  `batch_id` without `plan_run_id` fails.
- `target_schema`: blank or exact `catalog.schema`.
- `confirm_execute`: boolean; default `false`.
- `compat_location`: path string; optional; default blank; concrete external-location path
  or blank. `compat_location` is a default for tables with no map entry. Each table needs its
  own empty path, so a location that more than one in-scope table resolves to (compared without
  trailing slashes) sends all of them to MANUAL (`shared_location`). For a multi-table scope, use `compat_location_map`. Each such
  refused table keeps its action status, and the `shared_location` reason is persisted on the
  action's `evidence` in both dry-run and execute. An executed run (`confirm_execute=true`) with
  any such refusal fails after persisting all other state.
- `compat_location_map`: JSON object string; optional; default blank;
  `{full_name: path}`; supplies per-table locations that take precedence over the fallback.
- `finish_action`: enum; default `run`; `run|defer|reopen`. Identical contract to §13 for
  `ENABLE_COMPAT`: `defer` sets the scope's `OPEN`/`IN_PROGRESS` `ENABLE_COMPAT` actions to
  `DEFERRED` (for example when no empty Compatibility Mode location has been chosen yet), `reopen`
  returns `DEFERRED` ones to `OPEN`; same selector as `run`; no `ALTER TABLE`; gated by
  `confirm_execute` (dry-run prints the keys and writes nothing); one `DEFER_ACTION` /
  `REOPEN_ACTION` audit row per action before the status flip.
- `defer_reason`: string; default blank; required (non-blank) for `finish_action=defer`.
- `action_keys`: string; default blank. Identical contract to §13: comma-separated `action_key`
  values that narrow `finish_action=defer|reopen` to those `ENABLE_COMPAT` actions
  (`actions.select_action_keys`); a key that is not among the scope's actions in the status the
  mode acts on raises before any write; a separator/whitespace-only value raises before any write;
  non-blank with `finish_action=run` raises; the app sends one key per click.
- `operator`: string; optional; default blank; **server-injected** attribution: the forwarded
  human identity (`X-Forwarded-Email`, fallback `X-Forwarded-Preferred-Username`) that
  `app/server/routes/job-trigger.ts` injects into `job_parameters` **after** the `.strict()`
  Zod parse (never client-supplied). Stamped into `audit_log.operator` /
  `wave_gate_evaluation.operator`; the notebook falls back to `current_user()` when blank
  (CLI / fixture runs).

Deploy-fixed:

- `manifest_catalog`: default `main`.
- `manifest_schema`: default `migration`.
- `refresh_interval`: string; optional but deploy-fixed `1 HOUR`; any nonblank table
  property value accepted by Databricks; sets `compatibility.targetRefreshInterval`.

Scope selection follows the re-share rule: a batch (with its plan), a plan and wave pair, or
an exact schema, in that precedence. Blank or placeholder paths do not produce
executable operations; affected tables stay manual.

### Reads

- `migration_actions[*]` filtered to open `ENABLE_COMPAT` rows (`finish_action=reopen`:
  `DEFERRED` `ENABLE_COMPAT` rows).
- Live table properties for verification (`run` only).

### Writes

- `migration_actions`: action-progress columns; `status=DEFERRED|OPEN` + `resolution` on an
  executed `defer` / `reopen`.
- `audit_log`: `ENABLE_COMPAT` rows; `DEFER_ACTION` / `REOPEN_ACTION` rows on an executed
  `defer` / `reopen`.

**mutates:** **YES when `confirm_execute=true`; NO by default.** Executes
`ALTER TABLE ... SET TBLPROPERTIES`.

**reversible:** Properties can be manually changed or removed; no automated disable job or
time window exists.

**preconditions:** The table must already be MANAGED, an open action must exist, and a real
empty registered-location path must be supplied. The code does not independently prove
storage emptiness.

**failure_mode:** Per-table failures are persisted and the job raises after processing.
An executed run (`confirm_execute=true`) with any shared-location refusal (`shared_location`)
also raises, after persisting the other tables' results and each refusal's reason on its
action's `evidence`; a dry-run with a refusal does not raise. Successful but unverifiable
changes remain `IN_PROGRESS`. Re-running the property assignment is idempotent.

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` after the Compat enable (or a defer/reopen) so `migration_next_actions` moves
on to the next finish step, the next wave, or DONE. Read-only.

**task_values:** None.

**typical_duration:** Approximately 1-15 minutes.

## 15. `job_08c_enable_optimization`

**bundle_key:** `job_08c_enable_optimization`

**purpose:** Two POST_CONVERT maintenance capabilities in one run: (1) turn Predictive
Optimization ON where a converted managed table has it OFF (opt-in, `enable_po_on_convert`), so PO
maintains the table after conversion (the sibling of the M1 `RETIRE_MAINTENANCE_JOB`
recommendation); and (2) enable **automatic liquid clustering** (`CLUSTER BY AUTO`) on the eligible
clean set (opt-out, `auto_liquid_policy`, default-on). PO ops run **first** (auto-liquid depends on
PO being effective-ON), then auto-liquid; **both** are `confirm_execute`-gated (default dry-run).

### Parameters

Run-now:

- `plan_run_id`: string; default blank.
- `wave_id`: string; default blank.
- `batch_id`: string; default `""`. Bulk selector: with `plan_run_id`, every wave in the
  parallel batch (`wave_parallel_groups`). Takes precedence over `wave_id` and `target_schema`.
  `batch_id` without `plan_run_id` fails.
- `target_schema`: blank or exact `catalog.schema`.
- `enable_po_on_convert`: boolean; default `false`. Opt-in gate. `false` (default): `08c` is a
  no-op discovery for PO — emits no executable PO ops, no advisories (an executed run still
  records the declined stamp, below). `true`: for converted (MANAGED)
  tables with PO OFF, plan an executable `ALTER TABLE … ENABLE PREDICTIVE OPTIMIZATION` (still
  `confirm_execute`-gated). PO-on tables are skipped; PO-unknown tables stay MANUAL.
- `auto_liquid_policy`: enum; default `enable_eligible`. Auto-liquid clustering (**opt-out**).
  `enable_eligible` (default): plan an executable `ALTER TABLE … CLUSTER BY AUTO` for the eligible
  clean set, MANUAL/advisory for the rest (still `confirm_execute`-gated). `recommend`:
  advisory-only (persist the statement on the action `evidence`, run nothing on execute). `off`:
  don't touch clustering at all. **Fail-closed:** only the explicit `enable_eligible` value can
  produce a mutating op — any unknown/typo value routes ELIGIBLE tables to MANUAL, never executed
  (project golden rule for a mutating gate). Eligibility is derived from the LIVE layout
  (`executor.read_layout_for_table`, manifest layout columns per field when a read fails) plus ZORDER
  hints read from `DESCRIBE HISTORY … LIMIT 200` (`operationParameters.zOrderBy`, newest non-empty;
  history retention bounds what is found) — see `migration.optimization.auto_liquid_eligibility`
  for the first-match gate order (already_auto→SKIP; Iceberg→MANUAL; non-Delta→SKIP;
  UniForm→MANUAL `uniform_needs_confirm`; all-layout-None→MANUAL `layout_unknown`;
  partitioned→MANUAL `partitioned_needs_reorg`; PO-off→MANUAL `po_off`; manual keys→ELIGIBLE
  `manual_keys_to_auto` (`CLUSTER BY AUTO` keeps them as the starting keys), or MANUAL
  `manual_keys_auto_unknown` when the AUTO flag could not be read; ZORDER with valid
  hints→ELIGIBLE `zorder_hints`; ZORDER without valid hints→ELIGIBLE `zorder_no_valid_hints` (plain
  AUTO); else ELIGIBLE `clean`). A hint is kept only when it is a top-level column of a
  clustering-key type with statistics (`delta.dataSkippingNumIndexedCols`, default 32 flattened
  leaves, or `delta.dataSkippingStatsColumns`), at most 4 (`optimization.clustering_hints`).
  **`zorder_hints` runs two statements as one action** (`CLUSTER BY (hints)` then `CLUSTER BY AUTO`;
  no single SQL form sets both): if the platform rejects the hints (e.g.
  `DELTA_CLUSTERING_COLUMN_MISSING_STATS`, table unchanged) it falls back to plain AUTO
  (`hints_rejected` in the evidence); if AUTO fails after the keys landed, it undoes them
  (`optimization.compensation_statement`) and reports FAILED with `keys undone=` in the detail
  (`optimization.execute_auto_liquid_op`). `CLUSTER BY` adds the `clustering`, `domainMetadata`
  and `rowTracking` table features, which `CLUSTER BY NONE` does not remove. UniForm (Iceberg-reads) tables report `data_source_format=DELTA`, but the gate consults
  the profiler's `uniform_iceberg_enabled` manifest signal and gates them to MANUAL alongside genuine
  `ICEBERG`. **Residual:** this is a best-effort manifest-signal gate, not a guarantee — if the
  profiler could not read a table's properties, `uniform_iceberg_enabled` is NULL and the table is
  treated as non-UniForm.
- `confirm_execute`: boolean; default `false`.
- `operator`: string; optional; default blank; **server-injected** attribution: the forwarded
  human identity (`X-Forwarded-Email`, fallback `X-Forwarded-Preferred-Username`) that
  `app/server/routes/job-trigger.ts` injects into `job_parameters` **after** the `.strict()`
  Zod parse (never client-supplied). Stamped into `audit_log.operator` /
  `wave_gate_evaluation.operator`; the notebook falls back to `current_user()` when blank
  (CLI / fixture runs).

Deploy-fixed:

- `manifest_catalog`: default `main`.
- `manifest_schema`: default `migration`.

Scope selection follows the re-share rule: a batch (with its plan), a plan and wave pair, or
an exact schema, in that precedence. With `enable_po_on_convert=false` (default) no PO
executable operations are produced regardless of scope — but auto-liquid is opt-out, so with
`auto_liquid_policy=enable_eligible` (default) executable `CLUSTER BY AUTO` ops ARE planned for the
eligible clean set (still `confirm_execute`-gated). Set `auto_liquid_policy=off` for a true no-op.
Under a batch selector, each emitted action and audit row carries the table's own `wave_id`.

### Reads

- On execute require current conversion proof and the same live MANAGED UC object;
  planned fallback metadata cannot prove an executable or reversible change.
- `migration_actions[*]` filtered to open `ENABLE_PREDICTIVE_OPTIMIZATION` / `ENABLE_AUTO_LIQUID` rows,
  and (executed runs) open `RETIRE_MAINTENANCE_JOB` rows for the in-scope converted tables.
- The LIVE table layout for auto-liquid eligibility (`executor.read_layout_for_table`:
  `DESCRIBE DETAIL` partition/clustering columns + `DESCRIBE TABLE EXTENDED … AS JSON`
  `table_properties.clusterByAuto`), falling back field by field to the `table_manifest` layout
  columns (`partition_columns` / `clustering_columns` / `cluster_by_auto`, profile-time, read while
  the table was EXTERNAL) when a read fails (`optimization.effective_layout`). A table live on AUTO
  is skipped (`already_auto`) instead of re-planned. Plus `compaction_notes`.
- Each auto-liquid op carries `statements` (run in order, one `spark.sql` each) and the layout it
  saw (`pre_layout`), written as the `ENABLE_AUTO_LIQUID` audit `from_state`; a `SUCCESS` row's
  `to_state` is the re-read layout. Verification reads `clusterByAuto` from the same re-read.
- Executed runs also close OPEN / IN_PROGRESS `ENABLE_AUTO_LIQUID` actions for tables whose live
  `clusterByAuto` is true (`optimization.already_auto_close_keys`), audit row first (`SKIPPED`,
  "already on"), so a table enabled by an earlier run whose re-read could not confirm it is not left
  pending verify.
- For execution read both configured and effective PO from the UC Tables API and
  live `clusterByAuto` (`DESCRIBE TABLE EXTENDED … AS JSON`). Verify explicit `ENABLE`
  and effective PO on after the change. Tables already effectively PO-ON (incl. inherited) are skipped as a correct no-op
  (`SKIPPED` audit row); unreadable PO stays MANUAL.
- `freeze_ledger[*]` filtered to real (`dry_run=false`) `FROZEN|UNFROZEN` rows for the tables that
  are PO-on after this run (`executor.read_restorable_ledger_rows`; executed runs only; the retire
  scan below). A failed read degrades honestly: it is printed and no retire recommendation is raised.
- Jobs API `jobs.get` for the `target_id` of every open `RETIRE_MAINTENANCE_JOB` row on the
  in-scope converted tables (executed runs only; `executor.read_job_retire_state`; read-only).

### Writes

- `migration_actions`: action-progress columns (self-emitted `ENABLE_PREDICTIVE_OPTIMIZATION` and
  `ENABLE_AUTO_LIQUID` rows are MERGEd, then progressed/closed on execute); on an executed run,
  `RETIRE_MAINTENANCE_JOB` rows with `source = 08c_enable_optimization` (MERGE on `action_key`, the
  same key `05b` uses, so the two never duplicate); `RETIRE_MAINTENANCE_JOB` → `DONE` with
  `evidence = job_state=<ABSENT|PAUSED|UNSCHEDULED>` on verified retirement.
- `table_manifest`: `optimize_run_at` **and** `optimize_po_declined` on an executed run (the
  stamp, below). Every run first reconciles the manifest columns
  (`manifest.reconcile_manifest_columns`: additive `ALTER TABLE ADD COLUMNS`, never creates the
  table), so an upgraded estate that predates either column cannot fail the stamp MERGE.
- `audit_log`: cycle- and UC-bound `ENABLE_PREDICTIVE_OPTIMIZATION` / `ENABLE_AUTO_LIQUID`
  intent and outcome with before/after evidence; the declined
  `ENABLE_PREDICTIVE_OPTIMIZATION` `SKIPPED` rows; `RETIRE_MAINTENANCE_JOB` rows.

**side_effects:** Three cells run on an executed run (`confirm_execute=true`) after the PO /
auto-liquid results are persisted and before the fail-loud cell; a dry-run exits earlier and does
none of them.

- **Stamp `table_manifest.optimize_run_at`** (`optimization.optimize_stamp_rows`,
  conditional publication under the optimization claim). A PO pass (`enable_po_on_convert=true`) stamps every in-scope
  converted table that has no FAILED PO or auto-liquid op — PO-unreadable (MANUAL) and manual
  auto-liquid tables included, their `ENABLE_*` actions staying OPEN as runbook work — with
  `optimize_po_declined=false`. A declined run (`enable_po_on_convert=false`) stamps only the
  not-yet-stamped non-FAILED tables, with `optimize_po_declined=true` unless the table was read as
  already PO-on; it first appends one `ENABLE_PREDICTIVE_OPTIMIZATION` `SKIPPED` audit row
  ("operator declined PO") per declined table, **before** the manifest MERGE. A dry run stamps
  nothing. A FAILED table receives no new stamp and retains its claim. A pending
  recommendation does not authorize replay. The stamp clears `optimize_pending` (and so `STEP_OPTIMIZE`);
  `job_06_rollback` sets both columns back to NULL.
- **Raise `RETIRE_MAINTENANCE_JOB`** for OPTIMIZE or VACUUM jobs `05b` resumed. `05b` retires a
  scheduled OPTIMIZE or VACUUM job only when PO was already on at unfreeze; otherwise it resumed
  the job. For each
  UNFROZEN, non-dry-run `PAUSE_JOB` ledger row whose table is now PO-on (verified `ENABLED` this
  run, or read as already on), `executor.retire_candidates_after_po` applies the same `prefer_po`
  decision `05b` uses and `08c` raises the same advisory recommendation. It never pauses or
  deletes a job.
- **Verify `RETIRE_MAINTENANCE_JOB`**: re-reads the job of every open row for the in-scope
  converted tables (including rows just raised). The row goes `DONE` when the job is ABSENT
  (deleted), PAUSED (every schedule/trigger paused) or UNSCHEDULED (no schedule or trigger). It
  stays OPEN when the job is ACTIVE or UNKNOWN (unreadable), or when there is no workspace client.
  Audit first. Never pauses or deletes the job.

A `recompute_next_step` tail task (`run_if: ALL_DONE`) then triggers `job_08_conductor` so
`migration_next_actions` moves on from `optimize` (next wave / DONE). Read-only.

**mutates:** **YES when `confirm_execute=true` AND (`enable_po_on_convert=true` OR
`auto_liquid_policy=enable_eligible`); NO by default for PO (opt-in), but auto-liquid is
default-on so an `enable_eligible` + `confirm_execute=true` run WILL execute
`ALTER TABLE … CLUSTER BY AUTO` on the eligible clean set.** Executes
`ALTER TABLE … ENABLE PREDICTIVE OPTIMIZATION` (PO first) and `ALTER TABLE … CLUSTER BY AUTO`
(auto-liquid, metadata-only/no data rewrite). Never `SET MANAGED`s, deletes data, or VACUUMs.
Auto-liquid is reversible per table: `ALTER TABLE … CLUSTER BY NONE` for a table that had no keys,
`ALTER TABLE … CLUSTER BY (prior keys)` for one whose manual keys were switched to AUTO
(`06_rollback` `reconcile_finalize` does either from the recorded `from_state`).

**reversible:** PO can be disabled manually (`ALTER TABLE … DISABLE PREDICTIVE OPTIMIZATION`); no
automated disable job or time window exists.

**preconditions:** The table must already be MANAGED with PO OFF, and an open action must exist.
PO-on tables are skipped; PO-unknown tables stay MANUAL.

**failure_mode:** Per-table failures are persisted and the job raises after processing.
Inspect failed tables' retained claims, audit evidence and live layout before recovery.

**app / MCP:** **App-bound (M5)** as the `enable_optimization` alias (env
`DATABRICKS_JOB_ENABLE_OPTIMIZATION`, `CAN_MANAGE_RUN`), triggered from the Maintenance workstream's
gated `MaintenanceEnableCard` (dry-run default; `.strict()` params `{plan_run_id?, wave_id?,
target_schema?, enable_po_on_convert?, auto_liquid_policy?, confirm_execute?}`, `operator`
server-injected). It took the 20-resource binding slot freed by un-binding `job_09_get_started` (the
app stays at 19 job bindings + 1 sql-warehouse; see `app/resources/app.yml`). **MCP (M4):** exposed
as `mtm_enable_optimization` at `MCP_TIER=v2` only (mutating; `confirm=true`). The conductor's
`optimize` next step sends the wave pin (else `target_schema`) with `enable_po_on_convert=true`,
`auto_liquid_policy=enable_eligible`, `confirm_execute=true` (design D3). Decline is explicit only.
The job defaults are unchanged. Still CLI-runnable via
`databricks bundle run job_08c_enable_optimization`.

**task_values:** None.

**typical_duration:** Approximately 1-15 minutes.

## 16. `job_09_get_started`

**bundle_key:** `job_09_get_started`

**purpose:** The non-mutating **discover → plan → conduct** orchestrator for a first run. It
chains `job_00_profiler` then `job_02_wave_planner` (which itself tails the conductor, §3), so a
single launch takes a fresh control plane from "nothing known" to a recommended next step in
`migration_next_actions` **without ever mutating a table**. It **never** runs `SET MANAGED`;
conversion stays a deliberate, separate operator step. It is the job behind the app's one-click
"Rescan + plan from scratch" affordance on the Overview first-run landing.

### Parameters

Run-now:

- `catalog_filter`: glob string; optional; default blank (`""`); passed through to the
  profiler's first scan; blank scans all catalogs.
- `schema_filter`: glob string; optional; default blank (`""`); passed through to the
  profiler's first scan; blank scans all schemas.

It exposes **only** these two scope filters (no `SET MANAGED` knob, no selector, no
`confirm_*` gate) because it mutates nothing. `max_concurrent_runs: 1`.

### Reads

- None directly. It is a `run_job_task` orchestrator; its child jobs do the reading
  (`job_00_profiler` reads UC/system metadata; `job_02_wave_planner` reads the manifest and
  lineage).

### Writes

- None directly. Control-plane writes happen **inside** the child jobs: `job_00_profiler`
  bootstraps and enriches the control tables/manifest; `job_02_wave_planner` writes
  `wave_plan`/`comms_feed` and, via its `conductor` tail, `migration_next_actions`.

**mutates:** **NO** customer data; it runs no `SET MANAGED`, `UNSET MANAGED`, or `VACUUM`.
Every write is a control-plane write performed by a child job.

**reversible:** No customer-resource change is made to reverse. A new run invokes the
child jobs again; it cannot adopt their previous claims.

**app-surfaced:** **No longer app-bound (M5).** The `get_started` alias/binding was removed to free
the 20-resource slot for `job_08c_enable_optimization`; `job_09_get_started` stays bundle-deployed +
CLI-runnable (`databricks bundle run job_09_get_started`). The Overview 'rescan + plan from scratch'
redo is now the two-step `job_00_profiler` → `job_02_wave_planner` flow.

**preconditions:** None; this is the first-run entry point. The launching identity must be able
to start the child jobs (the app's service principal holds `CAN_MANAGE_RUN` on
`job_00_profiler` and `job_02_wave_planner` through the existing bindings).

**failure_mode:** The two `run_job_task` steps run in order (`wave_planner` `depends_on`
`profiler`); a failed child fails the chain and stops the next step. Inspect outstanding
claims and any partially published plan before relaunching.

**task_values:** None.

**typical_duration:** Dominated by the profiler (roughly 10-90 minutes), plus a few minutes for
planning and the conductor tail.

## 17. `job_10_campaign`

**bundle_key:** `job_10_campaign`

**purpose:** Prepare one schema by resolving scope, running dry-run, refreshing Conductor,
and returning GO or NO-GO without converting.

### Parameters

Run-now:

- `target_schema`: string; runtime-required; default blank; exact `catalog.schema`; scopes
  all campaign tasks.
- `confirm_compaction_paused`: boolean; optional; default `false`; `true|false`; only
  echoes the attestation into the proposed convert command and does not pause anything.

> **Pilot selector.** The pilot wave's `group_key` is its real `catalog.schema` (not the
> token `"pilot"`), so prep can select its schema. Prep is not conversion review.
> Review the exact pilot wave for `job_04_convert` (§7).
- `recent_optimize_minutes`: integer; optional; default `120`; practical range `>=0`;
  supplies the dry-run recent-compaction window.
- `include_streaming`: boolean; optional; default `false`; `true|false`; includes streaming
  waves in Conductor and GO/NO-GO evaluation.

Deploy-fixed:

- `manifest_catalog`: default `main`.
- `manifest_schema`: default `migration`.
- Conductor `parallelism`: default `4`.

### Reads

Composite of dry-run, Conductor and campaign gate:

- `table_manifest[*]`
- `streaming_plan[*]`
- `location_map[*]`
- `wave_plan[*]`
- `wave_status[*]`
- `migration_progress[*]`
- `comms_feed[*]`
- `audit_log[*]`

### Writes

- Same `VALIDATE` audit, conditional `table_manifest` update
  (`state,blockers,updated_at,dry_run_operation_id`) and scoped `dry_run_results`
  projection as `job_03_dry_run` (§4).
- `migration_next_actions[*]`.
- `wave_gate_evaluation`: `CAMPAIGN_GO_NOGO` row.
- `stage_run_ledger`: one `CAMPAIGN` row from the `decide` task (`no_op=False`; the campaign
  always does prep work). Records that a scheduled/headless campaign launched, with the GO/NO-GO
  verdict in `notes`. Best-effort (never fails the gate).

**mutates:** **NO** customer data. It does advance control state.

**reversible:** Re-runnable; dry-run state and recommendation are recalculated.

**preconditions:** Exact target schema and profiler-created control plane. A plan is needed
for meaningful GO or NO-GO.

**failure_mode:** The standard task DAG stops on a failed task. Gate-telemetry append
failure is swallowed so it cannot hide the actual verdict.

**task_values:**

- `resolve` publishes `catalog_filter,schema_filter,target_schema`.
- `dry_run` consumes `catalog_filter,schema_filter`.
- `decide` publishes `schema_go`; nothing downstream consumes it.

**typical_duration:** Approximately 5-60 minutes, dominated by dry-run.

# Bulk campaign (parallel-wave) jobs

The `job_11*` group runs one **batch** (a planner-computed set of parallel-safe waves) as a
bounded-concurrency campaign. All four share the `11_select_batch.py` selector task, which
ensures the manifest and audit schemas before fan-out, resolves the batch's members,
re-verifies they are still conflict-free at launch (fails before fan-out on plan drift,
over-cap, or conflict drift), and publishes `wave_targets` (`[{plan_run_id, wave_id}, ...]`,
the per-wave fan-out) and `schema_targets` (`[{catalog_filter, schema_filter}, ...]`,
the distinct-schema fan-out). `11`, `11c` and `11d` persist `EXPECTED` before
publishing task values; `11b` does not participate in operation receipts.
**Only bulk convert** adds `scope_digest` to each wave
target and publishes `reviewed_selection` before the target lists (§19). Each
job then fans an **unchanged** single-wave/single-schema stage notebook out over those targets
at `concurrency=bulk_max_parallel`.

Both `02` and the multi-wave selector compare actual member schema sets and
receipt-checked `compaction_sources`, `writer_sources` and `streaming_plan`.
Jobs conflict across roles, including writer vs maintenance. Known workspaces
distinguish namesakes; a history ID without origin conflicts in any workspace.
Pipeline IDs are distinct from job IDs. Streaming and `attribution_unavailable`
waves plan as singletons. Positive conflicts and mixed tiers veto the original
batch before remaining-work filtering; missing proof vetoes actual parallel
fan-out. Serial recovery, especially `05b`, remains possible subject to its own
checks. Refresh evidence and replan before another parallel launch.

**Ordering contract (SR11, no auto-sequencing).** The four jobs are **separate, deliberate
launches** in strict order: **`job_11b_bulk_freeze` → `job_11_bulk_convert` →
`job_11c_bulk_validate` → `job_11d_bulk_unfreeze`**, with the optional bulk lease before convert
and the finish steps after unfreeze (both below). All are pinned to one
`(plan_run_id, batch_id)`; nothing chains them automatically. The operator (or app) triggers
each step, and readiness for the next step only appears after the producing job rewrites the
control tables. `bulk_max_parallel` is a deploy-fixed bundle variable (default `4`) used as
both the selector's batch-size cap and the `for_each` concurrency on all four jobs; effective
concurrent SET MANAGED is `bulk_max_parallel * parallelism`.

**One decision per batch.** The [`bulk_decisions` view](./control-tables.md#bulk-decisions)
owns classification and ranking. `parallelism.batch_readiness` validates and
projects the pinned rows; neither a second ledger query nor a client-side
engine supplies a step. Reject mixed generations, stale or incomplete membership,
inconsistent repeated fields and truncated reads as `UNKNOWN`.

- `REVIEW` holds blocked, interrupted, claimed, uncertain, manual or incomplete
  work. Manual preparation does not route to freeze. Otherwise eligible rolled-back
  members require `bulk_dry_run` (§22), not a new conversion.
- `ACTIVE` routes automated freeze → Authorize → convert → validate → unfreeze →
  re-share → Compat → optimize, skipping satisfied obligations. Authorize
  (`bulk_lease`) reuses `03d` with `plan_run_id` and `batch_id` for missing
  authority or an open `LEASE_OWNERSHIP` action. `resume_convert` describes
  remaining eligible `DRY_RUN_OK` work only, never takeover of `CONVERTING`.
- `batch_all_validated` can coexist with outstanding restoration or finish
  steps. Verified freezes need `bulk_unfreeze`; an unresolved restart without
  executable proof needs review. Finish jobs `08`, `08b`, `08c` reuse the batch
  selector. Only `FINISHED` yields `bulk_done`.

Each step remains a separate deliberate launch. A recommendation grants no authority.

## 18. `job_11b_bulk_freeze`

**bundle_key:** `job_11b_bulk_freeze`

**purpose:** Freeze every wave in a parallel-safe batch, bounded-concurrently, by fanning the
unchanged `03c_freeze` notebook out over the batch's waves (one branch per wave).

### Parameters

Run-now:

- `plan_run_id`: string; conditionally required with `batch_id`; default blank; pins the
  batch to one plan generation.
- `batch_id`: string; conditionally required with `plan_run_id`; default blank; selects one
  planner-computed parallel-safe batch.
- `confirm_execute`: boolean; optional; default `${var.confirm_execute}` (`false`); false
  plans only (dry-run) and true invokes the freeze executor's platform mutation.
- `confirm_maintenance_workspace`: string; default blank. Preview this batch in
  Jobs and independently verify each owner as in [§6](#maintenance-workspace-confirmation).
  Join the required digests from **all** wave tasks with `;`. The same string is
  forwarded to every branch; each checks its own obligations before local lookup.
- `operator`: string; optional; default blank; **server-injected** attribution by the
  app/MCP for this bulk alias (`OPERATOR_ALIASES`; identical contract to §6); passed to
  every fanned-out `03c_freeze` task; blank = the notebook's `current_user()`.

Deploy-fixed:

- `manifest_catalog`: default `main`. Deploy-fixed on every job so a run-now caller cannot
  redirect writes into another control plane.
- `manifest_schema`: default `migration`. Deploy-fixed for the same reason.
- `bulk_max_parallel`: integer; default `${var.bulk_max_parallel}` (`4`); clamped to `>=1`;
  the `for_each` concurrency over the batch's waves and the selector's batch-size cap.
- `parallelism`: integer; default `${var.parallelism}` (`4`); clamped to `>=1`; per-wave
  `03c_freeze` thread count.

### Reads

- Selector: plan, member receipts and all three detail sets as above.
- Per-wave `03c_freeze`: full §6 reads, including writer brackets and physical claims.

### Writes

- Same preview and execution rules as §6: optional `PLANNED` preview,
  `migration_resource_claims[*]` and `FREEZE_PENDING` → verified `FROZEN`.
- `migration_actions`: action-progress columns, plus the per-wave `03c` deleted-job bracket
  closure (`OBSOLETE`, see `job_03c_freeze`).
- `audit_log`: `FREEZE` and `STOP_STREAM` rows, plus `SKIP_DELETED_JOB` and `REOPEN_ACTION` where applicable.
- `wave_gate_evaluation`: advisory freeze-bracket coverage with `source='03c_freeze'` per wave.

**mutates:** **YES when `confirm_execute=true`; NO by default.** Pause job launch
blocks, cancel active writer/stream runs, disable Predictive Optimization and
stop attributed pipelines. Restoring settings does not resume a cancelled run.

**reversible:** Yes, through `job_11d_bulk_unfreeze` (fans `05b_unfreeze_verify`). Manual or
unattributed actors are surfaced, not executed.

**preconditions:** A current plan, a valid `batch_id`, and generated freeze/stop actions. The
selector fails closed before any freeze on plan drift, an over-cap batch, or conflict drift.

**failure_mode:** Fan-out is per-wave. One branch can refuse or fail after others
have acted. Inspect every branch and outstanding claim before proceeding.

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` after the batch so `migration_next_actions` stays current. Read-only; runs
even after a partial/failed batch.

**task_values:** `select_batch` publishes `wave_targets` and `schema_targets`; `freeze_batch`
consumes `wave_targets` as `for_each` input at `concurrency=bulk_max_parallel`.

**typical_duration:** Seconds to roughly 10 minutes per wave, run concurrently across the batch.

## 19. `job_11_bulk_convert`

**bundle_key:** `job_11_bulk_convert`

**purpose:** SET MANAGED across a parallel-safe batch of waves, bounded-concurrently, by
fanning the unchanged `04_convert` notebook out over the batch's waves. This is the mutating
bulk job. The [VACUUM window check](#7-job_04_convert) applies to every
member. Batch-level checks do not establish table-level history coverage.

### Parameters

Run-now:

- `plan_run_id`: string; required; default blank; reviewed plan generation.
- `batch_id`: string; required; default blank; one reviewed parallel-safe batch.
- `expected_batch_digest`: string; required; default blank; `batch_digest` (64
  lowercase hex characters, `batch-v1`) over **every** member wave including
  completed waves. Review is mandatory for all callers, including Jobs/CLI and
  resume. There is no expert mode or substitute set of single-wave parameters.
- `confirm_compaction_paused`: boolean; runtime-required as `true`; default `false`; records
  the operator attestation, passed to each wave's `04_convert`.
- `confirm_vacuum_window`: boolean; runtime-required as `true`; default `false`.
  Independent confirmation covering the entire batch, passed unchanged to each wave.
- `convert_max_tables_per_wave`: integer; optional; default `300`; practical range `>=1`; the
  entire remaining wave must fit or that wave's conversion aborts before mutation.
- `recent_optimize_minutes`: integer; optional; default `120`; range `>=0`; rechecks history
  before each mutation.
- `require_pre_convert_actions_cleared`: boolean; optional; default `true`; gates open blocking
  `PRE_CONVERT` actions per wave.
- `require_compaction_frozen`: boolean; optional; default `true`; enforces real ledger coverage
  for schedulable compactors per wave.
- `require_streams_stopped`: boolean; optional; default `true`; enforces real ledger coverage
  for attributed streams per wave.
- `owning_workspace`: string; optional; default blank; federation ownership override (D4.2),
  same semantics as `job_04_convert` (§7).
- `require_owning_workspace`: boolean; optional; default `true`; fails loud before any
  `SET MANAGED` on foreign/unknown ownership unless cleared; same semantics as §7.
- `operator`: string; optional; default blank; **server-injected** attribution by the
  app/MCP for this bulk alias (`OPERATOR_ALIASES`; identical contract to §6); passed to
  every fanned-out `04_convert` task; blank = the notebook's `current_user()`.

Deploy-fixed:

- `manifest_catalog`: default `main`. Deploy-fixed so a run-now caller cannot redirect writes.
- `manifest_schema`: default `migration`. Deploy-fixed for the same reason.
- `bulk_max_parallel`: integer; default `${var.bulk_max_parallel}` (`4`); `for_each`
  concurrency over the batch's waves and the selector's batch-size cap.
- `parallelism`: integer; default `${var.parallelism}` (`4`); per-wave `04_convert`
  table-thread count.
- `allow_restart`: fixed `false`; no stream restart is performed by convert.
- `job_id`, `job_run_id`, `selected_plan_run_id`, `selected_wave_id`,
  `selected_scope_digest`: [task-only bindings](#reviewed-conversion-launches).
  The original `plan_run_id` job parameter is separate from the selected plan.
- `convert_remaining_only`: fixed `true` on `select_batch` (a base parameter, not a job
  parameter; N1: no new `require_*` knob). `select_batch` runs with
  `convert_remaining_only=true`, so only waves with an ELIGIBLE `DRY_RUN_OK` or
  `CONVERTING` member reach fan-out. This filter does not authorize either state;
  `04` refuses interrupted waves. Conflict and cap checks cover the whole batch.

Pinned on the fan-out (parity with `job_04_convert`'s job defaults, §7; base parameters, not job
parameters — N1: no new knob): `require_writers_stopped` `true` and `require_ownership_leased`
`true` (fail-closed, as in `job_04`); `current_workspace_id` `${var.workspace_id}` (the ownership
guard checks this pin against the SDK ID; blank still requires the SDK ID; see §7);
`writer_schedule_safety_margin_min` `15` and `recheck_writer_schedule_live` `false`
(advisory, as in `job_04`). Guarded by `test_job_bulk_journey_params.py`.

Not passed: `table_owner_group` (deprecated and ignored by `job_04`).

### Reads

- Selector: full batch membership in `wave_parallel_groups`, `wave_plan` and
  `table_manifest`, member receipts and all three detail sets as above; ensures
  the manifest and audit schemas before fan-out. No remaining work is a refusal,
  not a successful bulk launch.
- Per-wave `04_convert`: `wave_plan[*]`, `table_manifest[*]` (including owner and revision),
  `migration_actions[*]`, `compaction_sources[*]`, `writer_sources[*]`, `freeze_ledger[*]`, `streaming_plan[*]`,
  `migration_resource_claims[*]`, origin evidence, live workload and table metadata.

### Writes

- Selector: `audit_log` may record `REVIEWED_SCOPE_MISMATCH` or `BULK_SELECTION_REFUSED`.
- Per-wave `04_convert`: `wave_gate_evaluation` (best-effort verdicts as in §7),
  `migration_resource_claims` pins, `table_manifest` (`state,blockers,updated_at` under the claim), and `audit_log[*]`
  `LIFECYCLE_CLAIM` and `CONVERT` rows.

**mutates:** **YES.** Executes `ALTER TABLE ... SET MANAGED` (or
`SET MANAGED TRUNCATE UNIFORM HISTORY`) across the batch. Each wave still fails closed on its
own gates at mutation time.

**reversible:** Yes through `job_06_rollback`, but only within **14 days** of successful
conversion.

**preconditions:** Same per-wave preconditions as `job_04_convert` (§7). Use `job_11b`
for owed freeze operations and resolve other blockers through their own runbook steps.
The selector fails closed on plan drift, an over-cap batch, or conflict drift
before any mutation.

**failure_mode:** Each `04_convert` branch must claim its complete selection before
dispatch. A refusal in one branch does not undo or prevent other branches' effects.
Partial success is possible. Inspect owners and intermediate states as in §7;
relaunching the batch does not recover interrupted operations.

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` after the batch so `migration_next_actions` stays current. Read-only; runs
even after a partial/failed batch.

**task_values:** `select_batch` publishes `reviewed_selection`, `wave_targets`
(`[{plan_run_id,wave_id,scope_digest}, ...]`) and `schema_targets`. `convert_batch`
consumes only the remaining waves as `for_each` input at `concurrency=bulk_max_parallel`.
Each worker checks its selected wave against the full batch's published digest pairs.

**typical_duration:** Tens of minutes to hours per wave, run concurrently across the batch.

## 20. `job_11c_bulk_validate`

**bundle_key:** `job_11c_bulk_validate`

**purpose:** Validate every schema in a batch, bounded-concurrently, by fanning the unchanged
schema-scoped `05_validate` notebook out over the batch's distinct schemas. Gates the unfreeze.

### Parameters

Run-now:

- `plan_run_id`: string; conditionally required with `batch_id`; default blank; pins the batch.
- `batch_id`: string; conditionally required with `plan_run_id`; default blank; selects one
  parallel-safe batch.
- `operator`: string; optional; default blank; **server-injected** attribution by the
  app/MCP for this bulk alias (`OPERATOR_ALIASES`; identical contract to §6); passed to
  every fanned-out `05_validate` task; blank = the notebook's `current_user()`.

Deploy-fixed:

- `manifest_catalog`: default `main`. Deploy-fixed so a run-now caller cannot redirect writes.
- `manifest_schema`: default `migration`. Deploy-fixed for the same reason.
- `bulk_max_parallel`: integer; default `${var.bulk_max_parallel}` (`4`); `for_each`
  concurrency over the batch's distinct schemas and the selector's batch-size cap.
- `confirm_streaming`: boolean; deploy-fixed `true`; enables SDK-based streaming restart checks.
- `refresh_uniform`: boolean; deploy-fixed `false`; suppresses `REFRESH TABLE ... SYNC UNIFORM`.

### Reads

- Selector: plan, member receipts and all three detail sets as above; derive distinct `schema_targets`.
- Per-schema `05_validate`: `table_manifest[*]` (`state=CONVERTED`), `audit_log`,
  `streaming_plan[*]`, and live type/detail/history/row-count/readability/PO/compat metadata.

### Writes

- Per-schema `05_validate`: `VALIDATE` audit events, conditional `table_manifest`
  acceptance (`state,validation_failed,po_enabled,updated_at,validation_operation_id`),
  scoped `validation_results[*]` projection and release (§8).

**mutates:** **NO** in the deployed configuration (read-only on table data; advances
`CONVERTED → VALIDATED`).

**reversible:** A failed check leaves the table `CONVERTED`; after release it can be
validated again.

**preconditions:** A current plan and a valid `batch_id`. Zero `CONVERTED` targets is a
successful no-op. The selector fails closed on plan drift or an over-cap batch. Check
accepted verdicts before `job_11d_bulk_unfreeze`; a green run alone is insufficient.

**failure_mode:** A `FAIL` fails its schema branch after recording the verdict.
An incomplete or negative aggregate fails the [final leaf](#operation-outcomes). A publication failure
can leave retained claims; inspect each affected schema's pointers and audit as in §8.

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` after the batch. Read-only.

**task_values:** `select_batch` publishes `wave_targets` and `schema_targets`; `validate_batch`
consumes `schema_targets` as `for_each` input at `concurrency=bulk_max_parallel`.

**typical_duration:** Minutes to hours per schema, run concurrently across the batch.

## 21. `job_11d_bulk_unfreeze`

**bundle_key:** `job_11d_bulk_unfreeze`

**purpose:** Restore maintenance, writers and streams for a batch after validation by
fanning the unchanged `05b_unfreeze_verify` notebook out over the batch's waves. A separate
deliberate launch (SR11, nothing auto-releases).

### Parameters

Run-now:

- `plan_run_id`: string; conditionally required with `batch_id`; default blank; pins the batch.
- `batch_id`: string; conditionally required with `plan_run_id`; default blank; selects one
  parallel-safe batch.
- `confirm_execute`: boolean; optional; default `${var.confirm_execute}` (`false`); false
  plans only (dry-run) and true invokes the restore executor's platform mutation.
- `operator`: string; optional; default blank; **server-injected** attribution by the
  app/MCP for this bulk alias (`OPERATOR_ALIASES`; identical contract to §6); passed to
  every fanned-out `05b_unfreeze_verify` task; blank = the notebook's `current_user()`.

Deploy-fixed:

- `manifest_catalog`: default `main`. Deploy-fixed so a run-now caller cannot redirect writes.
- `manifest_schema`: default `migration`. Deploy-fixed for the same reason.
- `bulk_max_parallel`: integer; default `${var.bulk_max_parallel}` (`4`); `for_each`
  concurrency over the batch's waves and the selector's batch-size cap.
- `parallelism`: integer; default `${var.parallelism}` (`4`); per-wave `05b_unfreeze_verify`
  thread count.

### Reads

- Selector: plan, member receipts and all three detail sets as above.
- Per-wave `05b_unfreeze_verify`: same §9 reads including pending work, complete
  physical claims, dependent manifest rows, audit and live platform state.

### Writes

- Same as §9: preview audit only by default. Execution records restore intent,
  verification, paired action progress and any retirement recommendations.

**mutates:** **YES when `confirm_execute=true`; NO by default.** Restore schema
PO and launch settings under §9 and restart streams without full refresh. Check
each dependent table's 14-day VACUUM restriction before resuming triggers.

**reversible:** Forward `prefer_po` policy as in §9. A verified release permits a new cycle.

**preconditions:** Normal path: validate first (`all_validated` in the cockpit).
The selector refuses plan drift or an over-cap batch. Use `05b` serially for
recovery after an aborted conversion once no dependent operation is active.

**failure_mode:** Partial restoration fails the branch. Unverified effects stay
pending, never `UNFROZEN`. Re-entry verifies the original intent without replay.

**side_effects:** A `recompute_next_step` tail task (`run_if: ALL_DONE`) triggers
`job_08_conductor` after the batch so `migration_next_actions` stays current. Read-only; runs
even after a partial/failed batch.

**task_values:** `select_batch` publishes `wave_targets` and `schema_targets`;
`unfreeze_batch` consumes `wave_targets` as `for_each` input at `concurrency=bulk_max_parallel`.

**typical_duration:** Seconds to roughly 10 minutes per wave, run concurrently across the batch.

## 22. `job_11e_bulk_cockpit`

**bundle_key:** `job_11e_bulk_cockpit`

**purpose:** The app-free operator surface for the parallel-wave bulk campaign; the deployed,
bulk twin of the interactive `09_cockpit.py` (§23). It reflects each planner-computed
parallel-safe batch's readiness from `bulk_decisions` via `parallelism.batch_readiness`,
and LAUNCHES one job per `advance` via `jobs.run_now` under SR11 gating: the four `job_11*` bulk
jobs (§18-§21), and the single-wave lease (§6b), re-share (§13), Compat (§14) and optimize (§15)
jobs with the batch selector. **It never mutates customer tables itself.** Every `SET MANAGED`,
freeze, lease, restore or finish step happens inside the launched job, never here.
For conversion, `action=show` with an explicit `batch_id` and a `bulk_convert`
recommendation displays the full batch, including finished waves and each wave's
actionable names. `advance` rereads it, checks scorecard membership, status presence
and table count, and requires the three matching values below. A changed, incomplete
or empty selection cannot launch. Both cockpits refuse a review whose formatted JSON
exceeds 1,000,000 UTF-8 bytes; neither substitutes a summary or a partial display.

`batch_recommended` identifies at most one eligible batch: started work first,
then READY work by tier, schedule safety and planner order. Non-streaming
singletons do not compete. Streaming freeze, Authorize and convert require
explicit selection; streaming follow-up remains visible. Filtering must not
promote another batch. `advance` rereads the selected decision, including exact
members, counts, evidence, obligations and step. Drift stops the launch.

**A rolled-back member** (`wave_status.rolled_back > 0`, a table returned to EXTERNAL through `06`)
makes the batch's rollup `ROLLED_BACK` (a BLOCKED member still reads `BLOCKED`) and its
`next_bulk_step` `bulk_dry_run`, ahead of every other step: nothing in the batch can convert until
those tables are dry-run back to `DRY_RUN_OK`. `03` re-selects any `ELIGIBLE` table whatever its
state, so the existing `job_03_dry_run` is the remedy; there is no bulk dry-run job and it has no
batch selector. `parallelism.batch_readiness` names the members (`rolled_back_wave_ids`, plus
`rolled_back_tables`) and derives one `dry_run_scopes` entry per distinct rolled-back schema from
the wave's `group_key` (`catalog.schema` → that schema; a catalog-grain key → `schema_filter='*'`;
a blank key → no scope, never an estate-wide run). `parallelism.rolled_back_step_note` says why
(e.g. "wave_08 was rolled back; re-run its dry run (job_03_dry_run, one per schema) before this
batch can convert again."), on the card's Rollback row.

The permission count is for the bulk convert identity (the `08_conductor` wiring, §12). The
convert identity is the `convert_run_as` parameter, else the `run_as_user_name` of the deployed
`job_11_bulk_convert` from the Jobs API (run interactively, `current_user()` is the human, not the
job's identity). Before the rollup it calls `authority.refresh_waves` (the same edge as
`08_conductor`): when this run IS the convert identity it re-reads and persists the plan's
still-to-convert tables; otherwise it uses the stored `convert_authority` verdicts for that
identity (a human's grants prove nothing about it, so nothing is written).
An unresolved identity or unreadable member list leaves the view count with
a note. After refresh `11e` rereads the **whole view**; a mismatch with the
refreshed `open_lease` counts means `UNKNOWN`, not a local override.

`advance` launches exactly one of these steps (`next_bulk_step` order):

| Step | Launched job | Parameters sent (beside `plan_run_id` + `batch_id`) |
|---|---|---|
| `bulk_dry_run` | `job_03_dry_run`, once per `dry_run_scopes` entry | `catalog_filter`, `schema_filter` only (no `plan_run_id` / `batch_id`: 03 has no batch selector); read-only. The duplicate-trigger guard refuses a second launch while one runs, so re-`advance` after it finishes; a scope already dry-run drops out of the list. |
| `bulk_freeze` | `job_11b_bulk_freeze` | `confirm_execute` |
| `bulk_lease` | `job_03d_lease_ownership` | `confirm_execute` |
| `bulk_convert` | `job_11_bulk_convert` | `expected_batch_digest`, `confirm_compaction_paused=true`, `confirm_vacuum_window=true`; requires `convert_ready` or `resume_convert`, a matching full review, `confirm_convert` and independent `confirm_vacuum_window` |
| `bulk_validate` | `job_11c_bulk_validate` | none |
| `bulk_unfreeze` | `job_11d_bulk_unfreeze` | `confirm_execute`; refused unless `all_validated` |
| `bulk_reshare` | `job_08_reshare` | `confirm_execute` |
| `bulk_compat` | `job_08b_enable_compat` | `compat_location`, `compat_location_map`, `confirm_execute`; refused (nothing launched) unless at least one location is set |
| `bulk_optimize` | `job_08c_enable_optimization` | `enable_po_on_convert=true`, `auto_liquid_policy=enable_eligible` (D9), `confirm_execute` |

`bulk_done` launches nothing. The job-level defaults of the launched jobs are unchanged.

**Exit value.** The notebook reads `bulk_decisions` through `parallelism.batch_joined_sql` and ends with
`dbutils.notebook.exit(<JSON>)` from `parallelism.cockpit_summary`: `plan_run_id`, `action`,
`lease_note`, `recommended_batch`, `batch_id`, `next_step` (the selected batch's, else null), and
`batches` (per batch: `batch_id`, `batch_order`, `rollup`, `member_wave_ids`, `table_count`,
`convert_ready`, `resume_convert`, `all_validated`, `open_pre_convert`, `open_pre_convert_freeze`,
`open_pre_convert_lease`, `open_pre_convert_lease_unverified`, `open_lease_to_convert`, `open_freeze`,
`finish_step`, `readers_undecided`, `readers_fgac_required`, `readers_attention`,
`rolled_back_wave_ids`, `dry_run_scopes`, `disposition`, `evidence_complete`,
`plan_finished`, `remaining_reasons`, `as_of`, `deferred_post_convert`, `next_step`).
The counts explain the backend step; they do not independently choose one.
Read it with `databricks jobs get-run-output` on the
task run. After `action=advance` the summary is the pre-launch snapshot (the launched step is not
reflected; re-run `action=show`). The notebook adds `conversion_review` (the batch
snapshot or null). It is output only; nothing reads it as a gate.

### Parameters

Run-now:

- `plan_run_id`: string; default blank; blank can discover the single current
  `wave_plan` generation for display. Conversion requires its explicit echo.
- `batch_id`: string; optional; default blank; selects the parallel-safe batch to reflect or
  advance; blank shows the scorecard for every batch.
- `expected_batch_digest`: string; default blank; required for convert or resume.
  Copy the digest with `plan_run_id` and `batch_id` from the same `show` review.
  Clear it and `confirm_convert` before advancing a different step.
- `action`: enum string; optional; default `show`; `show|advance`; `show` re-renders the batch
  scorecard and recommended next step, `advance` launches the recommended step's job.
- `confirm_convert`: boolean; optional; default `false`; the bulk-convert mutation gate; the
  convert it LAUNCHES (`job_11_bulk_convert`, §19) is what mutates; `advance` refuses to launch
  convert unless `true`.
- `confirm_vacuum_window`: boolean; default `false`. Independently required for bulk
  convert, including resume. Never inferred from `confirm_convert` or `confirm_execute`.
  The launcher task disables serverless automatic retries. After an uncertain launch,
  inspect the child run before considering a fresh request; do not replay the launcher.
- `confirm_execute`: boolean; optional; default `false`; the dry-run→execute gate passed to every
  reversible step it launches (`job_11b`, `job_03d`, `job_11d`, `job_08_reshare`,
  `job_08b_enable_compat`, `job_08c_enable_optimization`; false launches a dry-run; true executes).
- `compat_location`: string; optional; default blank; forwarded verbatim to
  `job_08b_enable_compat` (§14) for `bulk_compat`. Useful only for a single-table scope: `08b`
  refuses (MANUAL) a location that resolves for more than one table.
- `compat_location_map`: JSON object string; optional; default blank; `{full_name: path}`, one
  EMPTY path per table; forwarded verbatim to `job_08b_enable_compat`. The cockpit invents no
  location: with both Compat parameters blank, `bulk_compat` prints guidance and launches nothing.
  A map with more than one entry contains commas, which collide with the CLI `--params`
  delimiter: pass it from the Jobs UI or a `run_now` JSON body, not `databricks bundle run --params`.
- `convert_run_as`: string; optional; default blank; the convert identity whose permission sets
  the lease (Authorize) count; blank uses the deployed `job_11_bulk_convert`'s `run_as_user_name`.

Deploy-fixed:

- `manifest_catalog`: default `${var.manifest_catalog}` (`main`); passed to the notebook so a
  run-now caller cannot redirect reads into another control plane.
- `manifest_schema`: default `${var.manifest_schema}` (`migration`); same reason.
- `bundle_target`: default `${bundle.target}`; used only to resolve deployed `job_11*` names by
  display-name suffix and to render exact CLI hints; it does not constrain job resolution.

`max_concurrent_runs: 1`.

### Reads

- `bulk_decisions[*]` pinned to the resolved `plan_run_id`. `11e` recreates
  the view after reconciling `wave_status`. Missing evidence never means zero freezes.
- `wave_plan[wave_id, full_name]` ⋈ `table_manifest[state]` for the plan's still-to-convert members.
  Conversion also reads the [complete review](./control-tables.md#reviewed-conversion-scope)
  and checks [deployed child capability](#reviewed-conversion-launches) before launch.
- `system.information_schema` owners/privileges AS this run's identity when it is the convert
  identity, else `convert_authority[*]` for that identity; and the Jobs API `run_as_user_name` of
  `job_11_bulk_convert` (when `convert_run_as` is blank).

### Writes

- `convert_authority[*]` (`source=11e_bulk_cockpit`), only when this run is the convert identity;
  best-effort. No other control-table rows and no files.

**side_effects:** Before reading, the cockpit reconciles the derived read views producers-first
via `conductor.reconcile_read_views` (the same call as the conductor, §12): additive manifest
columns (`ALTER TABLE ADD COLUMNS` on the existing manifest; never creates it), then the action views (incl. `wave_action_status`), then
`migration_progress`, `wave_status`, then `bulk_decisions` (idempotent `CREATE OR REPLACE VIEW`).
A reconciliation or read failure is `UNKNOWN`; nothing can launch. This is
distinct from a successful read of an empty plan.
Reconciliation does not change data rows. The separate authority refresh can append rows as above.

**mutates:** **NO.** It never runs `SET MANAGED`, `UNSET MANAGED`, or `VACUUM`; a launched
job may mutate under its own gates.

**reversible:** Delegated to the launched job (`job_11_bulk_convert` is reversible via
`job_06_rollback` within 14 days; `job_11b`/`job_11d` are reversible metadata brackets;
the grants a `job_03d` Authorize added are revoked at cleanup (§6b); the finish jobs are
re-runnable).

**preconditions:** A wave planner (02) run that populated `wave_parallel_groups`, and the four
`job_11*` jobs plus `job_03d`, `job_08_reshare`, `job_08b_enable_compat` and
`job_08c_enable_optimization` deployed (resolved by display-name suffix; a missing job is reported
at launch, never guessed). It degrades honestly when the control
tables are not populated yet, printing guidance instead of crashing.

**failure_mode:** Each `advance` launches exactly ONE deliberate step chosen by
`next_bulk_step` (SR11, nothing auto-sequences). A duplicate-trigger guard refuses to start a
second run of a step while one is already active. Launches are asynchronous; the cockpit reports
the run id and page URL and does not wait for completion.

**task_values:** None.

**typical_duration:** Seconds for a reflect or a single launch; downstream duration depends on
the launched job.

## 23. `09_cockpit` interactive surface

**bundle_key:** None. `notebooks/09_cockpit.py` is not a Workflow job.

**purpose:** Display the operator briefing and launch deployed jobs selected by the current
recommendation or advanced controls.

### Parameters and widgets

- `manifest_catalog`: string; optional; default blank; any UC catalog; blank invokes
  control-schema auto-resolution.
- `manifest_schema`: string; optional; default blank; any UC schema; blank invokes
  control-schema auto-resolution.
- `bundle_target`: string; optional; default `dev`; used in displayed commands and hints,
  but does not constrain job resolution, which matches deployed job names by suffix.
- `action`: enum string; optional; default `show`; `show|advance|advanced`; selects
  briefing-only, recommended-step launch, or manual-operation mode.
- `expected_plan_run_id`, `expected_scope_digest`: strings; default blank; both
  required for convert. `show` displays the recommended wave, every
  member and the actionable names. Copy both values. `advance` rereads the review
  and requires the same plan, wave, bucket and digest, with actionable work.
  It always sends **one** `wave_ids` value and the pair to `04` even in estate
  mode. Never send a schema selector or use the old conductor command for convert.
  Clear the pair and `confirm_convert` before advancing a different step.
- `confirm_convert`: boolean; optional; default `false`; `true|false`; gates launching
  04 for `convert`.
- `confirm_vacuum_window`: boolean; default `false`. Independently required to launch
  `04` for `convert`; see §7 for the attestation. In both interactive
  cockpits the launch cell reads both confirmations afresh and requires literal
  `true` for each. The window confirmation is consumed before the launch attempt. To re-arm in
  the same session, run `action=show` with `confirm_vacuum_window=false`, then
  review and confirm again. A session guard is not durable Jobs execution evidence.
- `target_schema`: string; optional; default blank; blank follows the recommendation;
  otherwise **focus mode** for that exact `group_key` (`catalog.schema`, or a catalog under
  catalog grain): the briefing and `action=advance` follow that scope's matching
  `migration_next_actions_by_scope` row (its own step kind and wave, not the estate's), and every
  wave-scoped launch is pinned to that wave (`wave_ids=` for convert, `plan_run_id`+`wave_id` for
  freeze / authorize / unfreeze / re-share / Compat / optimize; validate gets
  `catalog_filter`/`schema_filter`). Missing focus row or a changed scope refuses
  `advance`; conversion also requires `next_selector` to match the requested focus.
  There is no fallback to an estate conversion.
  The team's pins (`focus_pins` on the estate row) are printed in the briefing.
- `include_streaming`: boolean; optional; default `false`; passed to campaign/convert
  launches. `09` additionally requires explicit `true` for a reviewed streaming wave.
- `dashboard_id`: string; optional; default blank; blank auto-resolves the deployed
  dashboard by display-name suffix.
- `confirm_execute`: boolean; optional; default `false`; `true|false`; passed to re-share,
  compatibility, and enable-optimization (`08c`) executors.
- `compat_location`: path string; optional; default blank; supplies the default empty
  Compatibility Mode external location for tables with no `compat_location_map` entry. Each
  table needs its own empty path, so `08b` (§14) refuses (MANUAL, `shared_location`) a location
  that more than one in-scope table resolves to; for a multi-table scope use
  `compat_location_map`.
- `compat_location_map`: JSON object string; optional; default blank; maps
  `{full_name: path}` for per-table Compatibility Mode locations.
- `manual`: enum string; optional; default `none`;
  `none|replan|rollback|cleanup|export_runbook|digest`; selects the advanced operation.
- `runbook_volume_path`: Volume path string; optional; default blank; destination for
  runbook or digest files; required by export and optional for digest.
- `runbook_scope`: string; optional; default blank; blank means all in-scope rows, otherwise
  exact `catalog.schema`.
- `confirm_replan`: boolean; optional; default `false`; permits re-planning while a wave is
  in flight.

`manual=rollback` and `manual=cleanup` show guidance only. No recovery widgets,
preview or child launch. The Make targets `rollback` and `cleanup` likewise print
guidance and exit nonzero. Use the matching `cycle-v1` job in Jobs.

### Reads

- `migration_control_config[*]`
- `migration_next_actions[*]`
- `migration_progress[*]`
- `wave_status[*]`
- `audit_log[*]`
- `migration_actions[*]`
- `freeze_ledger[*]`
- `migration_next_actions_by_scope[*]` (matching estate snapshot) when `target_schema` is set.
- For convert, `wave_plan` and `table_manifest` for the [complete wave](./control-tables.md#reviewed-conversion-scope)
  and Jobs Get for [deployed child capability](#reviewed-conversion-launches).
- Current inventory, profiler finish and §12 decision evidence to check publication freshness.
- Export and digest additionally read `action_queue_open[*]`, `table_manifest[*]`,
  `freeze_ledger[*]` and `migration_actions[*]`.

### Writes

- No control tables.
- `export_runbook` writes `.sql` and `.md` files to a Volume.
- `digest` may write a `.txt` file.
- Launches Jobs API runs for 00 (the profiler, for a first-profile `replan` row), 02, 03c, 03d (Authorize, for a `lease` step), 04, 05, 05b,
  08 Conductor, 08 re-share, 08b, 08c and 10.

`09` compares the published decision against fresh evidence using the same
backend rules. It never swaps in a different step. `replan` launches `00` only
for `NOT_ASSESSED`, `02` for `NEEDS_PLAN`. Missing, ambiguous or stale advice
(including a newer profile) is `UNKNOWN`: refresh `08` before advancing.

For `next_step_kind=optimize`, `action=advance` launches `job_08c_enable_optimization` (§15)
pinned to the selected recommendation's `plan_run_id` + `next_wave_id`, including
in focus mode. It always sends `enable_po_on_convert=true` and
`auto_liquid_policy=enable_eligible`, and passes `confirm_execute` from the widget (default
`false` = dry-run). The job-level defaults are unchanged.

**mutates:** **NO directly.** A launched job may mutate.

**reversible:** Delegated to the launched job.

**preconditions:** Deployed jobs must be resolvable by display-name suffix; the control
schema must be discoverable.

**failure_mode:** Missing jobs and duplicate active runs are rejected before launch. Job
launches are asynchronous; the cockpit reports the run ID and does not wait for completion.

**task_values:** None.

**typical_duration:** Seconds for display or launch; downstream duration depends on the
launched job.

# Seeders

## 24. `job_e2e_seed_stream`

**bundle_key:** `job_e2e_seed_stream`

**purpose:** Create a small synthetic EXTERNAL Delta table with genuine Structured
Streaming history for integration tests.

### Parameters

No run-now parameters.

Deploy-fixed:

- `catalog`: string; required and nonblank; defaults to `manifest_catalog`; selects the
  catalog for the synthetic table.
- `schema`: string; optional; default `e2e_stream`; selects or creates the synthetic
  schema.
- `table`: string; optional; default `src_01`; names the synthetic table.
- `external_base`: path string; required and nonblank; default bundle
  `e2e_external_base`; root for data and checkpoint paths.
- `rows_per_second`: integer; optional; default `50`; clamped to `>=1`; controls the
  bounded rate source.
- `reset`: boolean; optional; default `true`; `true|false`; drops the test table and
  removes its data/checkpoint paths before reseeding.

### Reads

No migration control tables.

### Writes

Test schema and table, external Delta files, and checkpoint files.

**mutates:** **YES**, but only intended E2E objects. With `reset=true`, it drops the test
table and recursively removes its data and checkpoint paths first.

**reversible:** Drop the synthetic table and remove its dedicated paths; `reset=true`
performs this before reseeding.

**preconditions:** Nonblank writable `external_base`, catalog or schema creation permission,
and Structured Streaming support.

**failure_mode:** Drop or path removal, streaming write, and table registration are
separate. A failure can leave files without a table or an empty location. It raises if no
`STREAMING UPDATE` appears.

**task_values:** None.

**typical_duration:** Approximately 1-5 minutes.

## 25. `job_e2e_seed_fixture_estate`

**bundle_key:** `job_e2e_seed_fixture_estate`

**purpose:** Populate an allowlisted development control plane with a deterministic
synthetic estate for UI and pagination testing.

### Parameters

No run-now parameters.

Deploy-fixed:

- `manifest_catalog`: string; required and nonblank; no general domain beyond UC names,
  but the catalog/schema pair must be in `DEV_FIXTURE_CONTROL_PLANES` (built-in
  `mtm_e2e_dev.migration`) or equal `fixture_control_plane`; selects the control catalog.
- `manifest_schema`: string; optional; default `migration`; pair must be allowlisted;
  selects the control schema.
- `table_count`: integer; optional; default `300`; clamped to `>=32`; controls approximate
  synthetic-estate size.
- `plan_currency`: enum string; optional; default `newest`; `newest|older`; controls
  whether the synthetic `plan_run_id` sorts as current or historical.
- `rng_seed`: integer; optional; default `42`; any integer; makes generated identities and
  values deterministic.
- `seed_real_writes`: boolean; optional; default `false`; `true|false`; enables the hybrid
  real EXTERNAL-table path.
- `external_base`: path string; conditionally required for real writes; default bundle
  `e2e_external_base`; blank with `seed_real_writes=true` skips that hybrid path.
- `teardown`: boolean; optional; default `false`; `true|false`; removes most fixture rows
  and exits instead of seeding.
- `fixture_control_plane`: `catalog.schema` string; optional; default bundle
  `e2e_fixture_control_plane` (blank); one extra allowlisted control plane on top of the
  built-in one. A malformed value (not exactly `catalog.schema`) fails before any write.

### Reads

- Existing `table_manifest[*]`, `wave_plan[*]`, `comms_feed[*]`, `audit_log[*]`,
  `wave_gate_evaluation[*]`, `freeze_ledger[*]`, `migration_actions[*]` and
  `path_access_locations[*]` rows during MERGE and delete operations.
- Acceptance checks read `wave_status[*]`, `action_queue_open[*]`,
  `freeze_ledger_open[*]` and `migration_runbook[*]`.
- The optional real-write path reads and writes synthetic tables only.

### Writes

- Synthetic rows in:
  `table_manifest,wave_plan,comms_feed,audit_log,wave_gate_evaluation,freeze_ledger,migration_actions,path_access_locations`.
- Rebuilds or uses control views.
- Optional `fx_real` EXTERNAL tables and data files.

**mutates:** **YES** control data; optionally YES synthetic external tables. It never runs
SET or UNSET MANAGED or VACUUM.

**reversible:** `teardown=true` removes most fixture rows, but intentionally retains fixture
`path_access_locations`; optional real tables and files are not removed by that teardown.
`plan_currency=newest` can temporarily shadow a real current plan.

**preconditions:** Exact allowlisted development control-plane pair. Optional real writes
need a writable external base.

**failure_mode:** Sequential writes can leave a partial fixture. Deterministic IDs make
re-run repair practical. The safety guard runs before writes.

**task_values:** None.

**typical_duration:** Approximately 5-20 minutes; longer with optional real writes.

# Install front door (not a job)

## 26. `install` bundle script and `backend/notebooks/install.py`

**bundle_key:** `scripts.install` (`databricks bundle run install -t <target> --profile <p>`),
which runs `python3 backend/scripts/install.py`. The notebook `backend/notebooks/install.py` is the
same engine (`migration.provision` + `migration.provision_io`) from the workspace, and the app's
Settings → Permissions (`/api/permissions*`) is its TypeScript mirror. None is a Workflow job, so
none is an app binding.

### Parameters

One option set, `provision.OPTIONS`: notebook widgets, CLI flags on a direct run, and `MTM_<NAME>`
environment variables through the bundle (a bundle script takes no arguments). A flag wins over its
variable. A guard test pins every widget and flag to the list.

| Option | Default | Meaning |
|---|---|---|
| `action` | `install` | `install` / `check` / `grant_convert` / `revoke_convert` / `uninstall` (`uninstall` is notebook and CLI only) |
| `confirm_grants` | `false` | `false` prints the plan and runs nothing |
| `plan_id` | blank | Rules v3: discard older previews. Grant and revoke fingerprints differ. Optional pin on notebook/CLI; required on app/MCP apply. |
| `scopes` | the stored scopes, else `all` | `catalog.schema` / `catalog.*` / `all`, comma-separated. `all` (`install` / `check` only) = every catalog with external tables the installer can grant on as `catalog.*`, else the grantable schemas of that catalog (`system`, `hive_metastore`, `samples` and non-standard catalog types are left out). Blank with nothing stored is `all`; stored scopes are never widened by a blank value. When a `catalog.*` scope is planned, every door prints the narrowing note (`provision.narrowing_note`) |
| `convert_rights` | `all_at_once` | `all_at_once` grants `MANAGE` on every scope; `per_wave` leaves it to `grant_convert` |
| `wave_id`, `plan_run_id` | blank | `grant_convert`: the wave, pinned to the current `wave_plan` |
| `jobs_identity` | `keep` | `sp:<application-id>` / `group:<name>` / `user:<email>`: writes `jobs_run_as` to `.databricks/bundle/<target>/variable-overrides.json`; needs a redeploy. `keep` uses the deployed `run_as` (the deployer by default). When the deployed identity is not the one this install's Look / Read / Change grants went to (`provision.identity_drift`), the jobs' identity check is NO-GO and the install stops, naming both fixes; an explicit `jobs_identity` clears it |
| `grantee_group` | blank | Grant to a group that contains the jobs' identity |
| `data_mode` | `real` | `real` (`09 get started`), `fixture` (dev allowlist only), `none` |
| `fixture_control_plane` | blank | Extra fixture allowlist entry, dev only |
| `app_name` | blank | Blank resolves this deployment's app from the `99 setup` job's `app_name` parameter |
| `yes`, `output` | `false`, `text` | CLI only: answer the prompts; `json` prints one document |

Deploy-fixed through `scripts.install.env`: `MTM_CATALOG`, `MTM_SCHEMA`, `MTM_TARGET`,
`MTM_DEPLOYMENT`, `MTM_APP_NAME`, `MTM_WAREHOUSE_ID`, `MTM_FIXTURE_CONTROL_PLANE`.

`bundle run` resolves the variables again, so set them the same way for the deploy and every run
(the target's `variables` or `BUNDLE_VAR_*`, not a `--var` on the deploy alone). A blank
`warehouse_id` fails `bundle run` itself (`dashboard warehouse_id is required`). A run whose
`MTM_CATALOG` / `MTM_SCHEMA` differ from the deployed `99 setup` job's `manifest_catalog` /
`manifest_schema` exits `2` before any read, naming the deployed control schema (the notebook
stops the same way).

### Reads

The installer's own rights (`current_user`, workspace and metastore admin, the control catalog's
owner), the deployed jobs' `run_as`, `system.information_schema.tables` as the installer (candidate
scopes), `SHOW GRANTS` read-backs, `migration_scope`, `ownership_ledger`, `audit_log`, `wave_plan` and
`table_manifest` (all dependencies, state and active owners). [Hand-back](../install-and-permissions.md#hand-back-rules-v3)
requires complete unclaimed terminal membership, not a date estimate.

### Writes

`audit_log` (`INSTALL_GRANT` / `INSTALL_REVOKE`, written before each statement), `migration_scope`
(one row per scope, flagged never deleted), `ownership_ledger` (`INSTALL|…` rows: `GRANTED` →
`HANDBACK_READY` (by `07`) → `REVOKED`, with `added` / `prior_held`). The installer
does not write `migration_actions`; `07` reconciles hand-back actions in scope.
Unity Catalog `GRANT` / `REVOKE`, workspace folder
`CAN_READ` and jobs `CAN_MANAGE_RUN` (additive Permissions API updates). With `action=install` and
`confirm_grants=true` it then runs `job_99_setup`, the `data_mode` step and `08 conductor`.

**preconditions:** The bundle is deployed (preflight finds the app and its jobs by name). Grants
run as the caller: the notebook session, the CLI profile, or the signed-in admin.

**failure_mode:** Every step is idempotent. A line the caller cannot grant is listed with who can,
never retried. CLI exit codes: `0` done, `1` no-go, `2` invalid options, `3` applied with gaps,
`4` `plan_id` mismatch (nothing ran), `5` waiting on a redeploy. The notebook stops with the same
sentence, after the cell that printed the reason. `MTM_OUTPUT=json` adds `scopes`, `scopes_from`
(`option` / `stored` / `all` / `none`) and `scope_note` to the document. `PLAN_RULES_VERSION` `2`:
a `plan_id` reviewed under rules `1` no longer matches.

**typical_duration:** `check` well under a minute; `install` with `data_mode=real` waits for
`99 setup` and the profiling job (about 30 minutes on a fresh serverless estate).

# Dependency DAG

```text
00 profiler
 ├─▶ 01 source scan (optional)
 ├─▶ 02 wave planner ─▶ 08 conductor tail ─▶ 03 dry run ─▶ 04 convert
 ├─▶ 03 dry run                                          ├─▶ 05 validate ─▶ 07 VACUUM (after success end + 336h)
 └─▶ 03b compaction scan (optional)                      ├─▶ 06 UNSET (before intent start + 336h)
                                                         ├─▶ 08 re-share
03c freeze ─────────────────────────────────────────────▶├─▶ 08b compatibility
  └─────────────────────────────────────────────────────▶05b unfreeze/verify

09 get_started: non-mutating orchestrator chaining 00 profiler → 02 wave planner (which tails
    08 conductor); one launch, no SET MANAGED.
08 conductor: meaningful after 00+02; may run repeatedly. Also runs as a tail task on 02 wave
    planner and after 03c/03d/04/05/05b/06/08/08b/08c/11/11b/11c/11d (recompute_next_step), so
    the recommendation is never left stale.
10 campaign: 00+02 → resolve → 03 dry-run → 08 conductor → decide.
11* bulk campaign (per batch, each a separate launch, SR11):
    11b bulk freeze → [03d lease, batch_id] → 11 bulk convert → 11c bulk validate
    → 11d bulk unfreeze → [08 re-share / 08b Compat / 08c optimize, batch_id].
09 cockpit launches the stage jobs; 11e bulk cockpit launches the 11* bulk jobs and, with
    batch_id, 03d/08/08b/08c. Neither is a DAG task.
```

Important qualifications:

1. `01` is independent of `02`; it only needs profiler path signals.
2. `03b` is optional but should run close to conversion.
3. `03c` is conditionally required by 04's default compaction, stream and writer coverage gates.
4. `04` requires current 02 plan pins and a complete claim on eligible `DRY_RUN_OK` targets.
5. `05b` selects real obligations, including pending verification, not previews.
6. `06` reviews the historical selector against current conversion proof, not `wave_plan`.
7. `07` VACUUM requires explicit approval, `VALIDATED` and UTC now strictly after success end + 336 hours.
8. `08` and `08b` require post-conversion actions.
9. Seeder path:
   `seed_stream → 00 → 02/03b → 03c → 04 → 05b/06`.
10. The fixture seeder is outside the migration DAG.
11. The `job_11*` bulk jobs fan the unchanged 03c/04/05/05b stage notebooks over one
    planner batch; they add no new stage logic and are launched in the fixed order
    11b → 11 → 11c → 11d, all pinned to one `(plan_run_id, batch_id)`. The optional lease
    (`03d`) and the finish steps (`08`, `08b`, `08c`) are the single-wave jobs run with the
    same `batch_id` selector. `job_11e_bulk_cockpit` (§22) is the read-only launcher over that
    journey: it reflects each batch and triggers one step per `advance` via `run_now`,
    mutating nothing itself.
12. `09 get_started` (§16) is a `run_job_task` orchestrator, not a stage: it chains
    `00 profiler → 02 wave planner` (the planner tails 08 conductor), never runs `SET MANAGED`,
    and is the app's one-click first-run entry point. `02 wave planner` (§3) now ends with an
    `08 conductor` tail task, so every plan run (standalone, via `09 get_started`, or an Expert
    Replan) refreshes `migration_next_actions`.

# UI mutation confirmation ranking

This ranking is deliberately scoped to jobs that mutate customer tables, workload state,
share state, table properties, or E2E data. Control-plane-only writes such as re-planning,
dry-run state, validation state and recommendation history are excluded because the UI
confirmation requirement is specifically for customer-resource mutation. Ranked by
potential customer impact:

1. **`job_11_bulk_convert`**: fans SET MANAGED across multiple waves of a batch in
   parallel; reversible only for 14 days. Slightly above `job_04_convert` because it
   mutates several waves at once.
2. **`job_04_convert`**: SET MANAGED across one or multiple waves; reversible only for
   14 days.
3. **`job_07_post_convert_cleanup`**: confirmed VACUUM of one table or an opted-in scheduled scope (default shared cap 50); irreversible.
4. **`job_06_rollback`**: UNSET MANAGED for a table or wave; high-impact topology
   reversal.
5. **`job_03c_freeze`, `confirm_execute=true`**: may pause many production jobs, streams,
   pipelines and Predictive Optimization within a schema or wave.
6. **`job_05b_unfreeze_verify`, `confirm_execute=true`**: restarts writers and production
   workloads.
7. **`job_08_reshare`, `confirm_execute=true`**: temporarily removes recipient access and
   rewrites share membership.
8. **`job_08b_enable_compat`, `confirm_execute=true`**: changes managed-table properties
   and binds an external location.
9. **`job_08c_enable_optimization`, `enable_po_on_convert=true` + `confirm_execute=true`**:
   enables Predictive Optimization on a converted table (a maintenance property change; no
   data movement, manually reversible via `DISABLE PREDICTIVE OPTIMIZATION`).
10. **`job_e2e_seed_stream`**: destructive reset of its synthetic table and path; it
   should never appear in the production UI.
11. **`job_e2e_seed_fixture_estate`**: can replace the apparent current control-plane plan
   and optionally create real synthetic tables; it should never appear in the production
   UI.

No customer-data confirmation is needed for 00, 01, 02, 03, 03b, 05 under its deployed
defaults, 08 Conductor, `job_09_get_started` (non-mutating discover→plan→conduct orchestrator),
10 Campaign, `job_11e_bulk_cockpit` (reflect+launch; reconciles control-plane read views only),
or the cockpit itself.

Control-plane mutation risk, ranked separately:

1. **`job_02_wave_planner`**: fully replaces `wave_plan` and can invalidate plan/wave pins.
   It requires a complete manifest claim before publication, including non-candidates.
2. **`job_e2e_seed_fixture_estate`**: can make a synthetic plan appear current and writes
   across most control tables; it should be hidden outside explicitly allowlisted dev use.
3. **`job_03_dry_run` / `job_10_campaign`**: change manifest lifecycle state and blockers
   across the selected scope.
4. **`job_00_profiler`**: discovery preserves existing lifecycle state; its separate
   reconciliation pass can change an available row on positive live evidence.
5. **`job_05_validate`**: appends check evidence, conditionally accepts a verdict and
   refreshes the validation cache.
6. **`job_03b_compaction_scan`**: refreshes compaction evidence and the scoped action
   queue.
7. **`job_01_source_scan`**: replaces path-location evidence.
8. **`job_08_conductor`**: appends recommendation history only.

# Current UI integration gaps

Recently closed (parameter promotions):

- `job_01_source_scan`: `scan_source`, `scan_mode` now run-now; broad-mode walk params
  (`workspace_paths`, `exclude_paths`, `max_notebooks`) exposed as advanced run-now. NOT
  app-bound/triggerable as its own alias; folded into `job_00_profiler` (the discovery chunk)
  behind `run_source_scan`; the app fires it via the `profiler` alias, and the slot it freed now
  holds `job_03d_lease_ownership`. Standalone job stays CLI / Jobs-UI runnable.
- `job_02_wave_planner`: Expert Replan surface: `pilot_schema`, `pilot_max_tables`,
  `wave_max_tables`, `wave_max_tb`, `wave_grain` now run-now. The mid-conversion barrier is
  enforced in the job (including claims and both intermediate states), not just the UI.
- `job_03_dry_run`: `catalog_filter`, `schema_filter`, `size_band_filter`,
  `recent_optimize_minutes` now run-now (`recent_optimize_minutes` is newly wired).
- `job_03b_compaction_scan`: `target_schema` now run-now (primary selector);
  `recent_optimize_minutes` exposed as advanced run-now. NOT app-bound/triggerable (CLI / Jobs-UI
  only); its app slot went to the SQL warehouse binding; the app re-profiles a schema instead.
- `job_05_validate`: `catalog_filter`, `schema_filter` now run-now.
- `job_06_rollback`: historical review digest and optional single-table recovery ID.
- `job_07_post_convert_cleanup`: exact `full_name` for run-now and independent `confirm_vacuum` / `confirm_execute`.

Remaining gaps:

- 07's `parallelism` remains widget-only. No PO override is supported.
- 08 Conductor and both seeders expose no run-now parameters. Conductor's
  `include_streaming` is intentionally kept deploy-fixed (the latest row is global and
  concurrent callers race through last-write-wins).
- `manifest_catalog` / `manifest_schema` are deploy-fixed on every job by design, so a
  run-now caller cannot redirect control-plane writes.
- `09_cockpit` has no bundle key and must not be resolved as a Workflow job.

# Generation and drift prevention

Approximately **70-85%** of this document can be generated. The remaining prose is
operational policy that should be represented as explicit machine-readable annotations,
not inferred from arbitrary notebook code.

## Directly derivable today

The following can be extracted without changing runtime behavior:

- Bundle keys, display names, schedules, task DAGs, task keys, notebook paths,
  `max_concurrent_runs`, job parameters and defaults from `resources/job_*.yml`.
- Notebook `base_parameters`, including whether each value is a bundle variable, literal,
  job parameter, task value or `for_each` input.
- Widget names, widget defaults and dropdown choices by parsing the Databricks source
  notebooks' Python AST.
- Published and consumed task values by detecting `dbutils.jobs.taskValues.set` and DAB
  `{{tasks.<task>.values.<key>}}` references.
- Control-table schemas from the existing column constants, StructTypes and DDL builders in
  `manifest.py`, `actions.py`, `executor.py`, `lineage.py`, `conductor.py`,
  `gate_eval.py`, `streaming.py`, `consumer_runtime.py`, `source_scan.py` and
  `validate.py`, `check_publication.py` and `audit.py`.
- Lifecycle states, action kinds, bucket enums, gate kinds and size bands from module
  constants.
- Exact SET MANAGED, UNSET MANAGED, VACUUM, re-share and compatibility SQL from their pure
  command builders.
- Intra-job dependencies from DAB `depends_on` and `for_each_task`.

## Derivable with small source annotations

Static analysis of arbitrary Spark code is too fragile for a contractual `reads` and
`writes` registry. Add explicit declarations near each notebook edge or in a central
registry:

```python
JOB_CONTRACT = {
    "bundle_key": "job_04_convert",
    "reads": {
        "wave_plan": ["plan_run_id", "wave_id", "full_name", "..."],
        "table_manifest": ["state", "state_revision", "operation_id", "eligibility", "blockers", "..."],
    },
    "writes": {
        "table_manifest": ["state", "state_revision", "operation_id", "last_operation_id", "blockers", "updated_at"],
        "audit_log": "*",
        "wave_gate_evaluation": "*",
    },
    "mutation": {
        "kind": "SET_MANAGED",
        "gates": ["confirm_compaction_paused", "confirm_vacuum_window"],
        "reversible_by": "job_06_rollback",
        "window_days": 14,
    },
    "duration_class": "minutes_to_hours",
}
```

With this registry, a generator can deterministically emit:

- read and write columns;
- `written_by` and `read_by` attribution;
- mutation and confirmation-dialog metadata;
- reversibility and rollback windows;
- cross-job dependencies;
- duration classes;
- failure semantics such as `fail_loud_after_persist`, `best_effort`, or
  `partial_per_item`.

The annotations should be validated against the table schema constants so a misspelled or
removed column fails CI. This validation proves internal consistency between the registry
and known schemas; by itself it does **not** prove that arbitrary notebook behavior still
matches the registry.

## Recommended generator

Add `scripts/generate_contracts.py` with two modes:

```text
python scripts/generate_contracts.py
python scripts/generate_contracts.py --check
```

Suggested pipeline:

1. Parse `databricks.yml` and `resources/job_*.yml`.
2. Parse notebook widget and task-value declarations with Python AST and template scanning.
3. Import the pure schema and enum constants from `src/migration`.
4. Merge those facts with a small explicit `JOB_CONTRACT` registry for behavioral fields.
5. Render deterministic Markdown into `docs/contracts/jobs.md` and, later,
   `docs/contracts/control-tables.md`.
6. In `--check` mode, render to memory and fail when it differs from the committed file.

CI should run:

```text
python scripts/generate_contracts.py --check
```

This directly catches bundle parameter changes, widget drift, schema-column additions and
generated-document drift. It catches writer attribution, mutation behavior, reversibility
and failure-semantics drift only if one of these stronger controls is also adopted:

- route control reads and writes through declared wrapper functions that assert the
  registered object and column set at runtime or in unit tests;
- add contract tests that monkeypatch Spark/SDK edges and compare observed operations with
  `JOB_CONTRACT`;
- add targeted AST checks for direct `spark.table`, `saveAsTable`, SQL mutation and SDK
  mutation calls, failing on undeclared operations;
- keep the small behavioral registry under explicit code review when static proof is not
  practical.

Without those controls, the registry makes the document reproducible but can still drift
semantically from notebook code.

## Commit-SHA caveat for generated files

A tracked file cannot contain the SHA of the same commit that contains it without a
self-reference problem: changing the SHA changes the commit. Use one of these models:

1. Generate a separate bot commit after the source commit and stamp the source commit SHA.
2. Stamp the parent/source SHA, as this document does, and separately calculate a
   deterministic hash over only the contract inputs.
3. Let CI inject the checked-out SHA into an uncommitted rendered artifact while comparing
   the committed body with the provenance line excluded.

The most reliable model is **source commit SHA plus contract-input hash**. The SHA is
human-readable provenance; the input hash lets CI prove whether relevant files drifted.
