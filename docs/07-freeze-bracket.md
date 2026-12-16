# 07 - The freeze bracket

Maintenance and writers can race `SET MANAGED`. A concurrent VACUUM can delete
files mid-conversion and cause `FILE_VALIDATION_FAILED`. The **freeze bracket**
pauses or stops identified workloads before conversion, then restores them under
the forward maintenance policy. Neither bracket job deletes data, moves a
checkpoint, full-refreshes a pipeline, runs VACUUM or converts a table.

The bracket is the optional **execute tier** around convert: `03c_freeze` (left bracket) and
`05b_unfreeze_verify` (right bracket). Both default to a **dry-run** (`confirm_execute=false`).
Use deployed Jobs for execution. The worker needs its injected `job_id` and
`job_run_id` as well as the SDK workspace ID. These identify the original
worker for recovery, not the job being paused. Do not enter invented IDs in
notebook widgets. Preview needs the workspace but not those Jobs IDs.

## Discovery: compaction attribution

`backend/src/migration/compaction.py` attributes who runs OPTIMIZE (and VACUUM) by reusing the profiler's
existing `DESCRIBE HISTORY` read (widened to `job` / `notebook` / `userName` / `engineInfo` /
`operationParameters` when the runtime exposes them). `compaction.classify_actor(...)` assigns
an actor by priority:

> **PREDICTIVE_OPTIMIZATION -> JOB -> PIPELINE -> NOTEBOOK -> USER -> UNKNOWN.**

The JOB id comes from the history `job` struct. Attribution **degrades honestly**: a failed
read stamps `history_unavailable` and a runtime lacking the attribution columns stamps
`attribution_unavailable` (constants `NOTE_HISTORY_UNAVAILABLE` / `NOTE_ATTRIBUTION_UNAVAILABLE`).
Absence of evidence is never recorded as "no compaction". Results land in `compaction_sources`
plus the `has_recurring_compaction` / `last_compaction_at` manifest columns. VACUUM commits are
attributed the same way from the same read (`operation_class = VACUUM` on `compaction_sources`,
manifest `last_vacuum_at`), so a scheduled VACUUM job is a `JOB` actor paused by the same
`PAUSE_JOB` freeze as an OPTIMIZE job.

## Verify the workspace before freezing

A job ID is unique **within its workspace**, not across the account
([AWS Jobs](https://docs.databricks.com/aws/en/admin/system-tables/jobs),
[Azure Jobs](https://learn.microsoft.com/en-us/azure/databricks/admin/system-tables/jobs)).
For streams and writers the job checks the lineage workspace and entity type
before local lookup. A known ID with missing or foreign origin blocks local
operation. Coordinate with the owning workspace. A same-numbered local job,
even a deleted one, cannot settle that question.

Notebook, unknown and legacy stream IDs are not Jobs API targets. The manual
reminder covers **every** such client; keep its checkpoint and verify each
restart. A missing ID is advisory, but a supplied ID whose namespace cannot be
verified leaves required coverage unknown. For schema-wide Predictive
Optimization, at least one active **selected** table must still have verified
PO attribution. If only a stale action or a sibling wave supplies it, re-profile.

Delta history does not establish the maintenance job's workspace. For an
OPTIMIZE or VACUUM job, use this decision:

1. Preview the **exact plan and wave** in `job_03c_freeze` in Jobs with
   `confirm_execute=false`. For a batch, preview [11b](./14-bulk-convert.md)
   with the plan and batch. A schema-only freeze is restorable but lacks the
   wave pin required for conversion.
2. **No extra approval** if `system.access.workspaces_latest` returns exactly
   one row, `RUNNING` in the SDK workspace, and recorded discovery workspace
   IDs do not contradict it. This is an accelerator policy, not proof of past
   activity. See [AWS workspaces](https://docs.databricks.com/aws/en/admin/system-tables/workspaces)
   and [Azure workspaces](https://learn.microsoft.com/en-us/azure/databricks/admin/system-tables/workspaces).
3. **Multiple or unknown workspaces** (including an unreadable inventory):
   the preview prints the affected logical keys and digests. It skips lookup
   and snapshot of the entire physical job, including any other roles. Verify
   each owner independently. If a job is foreign or still uncertain, stop.
   Otherwise, in Jobs, set `confirm_maintenance_workspace` to the exact digests
   joined with `;` and no spaces, then set `confirm_execute=true` for the same
   selection. Each digest binds the workspace, key, plan/wave and discovery
   receipts. Preview again after any change. Never use a boolean or workspace ID.

The app, MCP and cockpits cannot send this field. `owning_workspace` concerns
catalog ownership. Neither it nor `confirm_vacuum_window` or
`confirm_compaction_paused` authorizes a workload in another workspace.

## Actions: freeze/unfreeze pairs

`actions._compaction_actions(...)` turns each attributed actor into a
**`FREEZE_COMPACTION` (PRE_CONVERT, blocking) + `UNFREEZE_COMPACTION` (POST_CONVERT)** pair:

- **Predictive Optimization** is **schema-scoped** (an `ALTER SCHEMA ... DISABLE PREDICTIVE
  OPTIMIZATION`).
- **JOB** actors are table-scoped. A sibling table's maintenance job is not
  selected merely because it shares the schema.
- **PIPELINE / NOTEBOOK / USER / UNKNOWN** maintenance actors stay **MANUAL**.
  A pipeline inferred from maintenance history is not a restartable stream ID.

The same bracket covers two more classes of concurrent writer, each with its own PRE_CONVERT ->
POST_CONVERT pair:

- **Streams**: `STOP_STREAM` -> `RESTART_STREAM` (structured-streaming jobs and DLT/Lakeflow
  pipelines; see [Streaming](./04-streaming.md)).
- **Scheduled batch writers**: `STOP_WRITER_JOB` -> `RESTART_WRITER_JOB`, generated for the
  `SCHEDULED_JOB` / `EVENT_JOB` writer classes the profiler attributes
  ([Discovery and signals](./03-discovery-and-signals.md#writer-attribution-and-the-schedule-verdict)).
  The bracket pauses the job's schedule/trigger/continuous block and cancels active runs before
  convert, then restores from the ledger after. Ad-hoc notebook/user writers stay advisory and
  are never auto-paused.

## Mapping actions to reversible operations

`executor.freeze_op_for_action(action_row)` maps an action to a concrete op, or returns `None`
(stays MANUAL; it only auto-operates with a real attributed target):

- `FREEZE_COMPACTION` + schema PO -> `OP_DISABLE_PO`
- `FREEZE_COMPACTION` + JOB -> `OP_PAUSE_JOB`
- `STOP_STREAM` + structured-streaming job -> `OP_STOP_STREAM_JOB`
- `STOP_STREAM` + DLT/Lakeflow -> `OP_STOP_PIPELINE`
- `STOP_WRITER_JOB` + scheduled/event job -> `OP_PAUSE_WRITER_JOB`

## The freeze notebook: capture prior state first

`03c` previews can read permitted workloads, audit and write `PLANNED` ledger
rows. They never claim a resource, change a workload, advance an action or
replace a real snapshot. `05b` previews read and audit only. Neither proves
that anything has stopped.

On execution, `03c` records the first real snapshot in `original_json`, claims
the physical resource and records `FREEZE_PENDING` and audit intent **before**
changing it. If the prior state cannot be captured, do not guess.

- **Jobs:** read the complete launch configuration and all active runs. A
  continuous job with no cron is still scheduled to run. An unsupported
  `triggers` array, a partial page or a failed read is not an idle, unscheduled
  job. Only a positive read with no launch blocks and no runs establishes that.
  Pause `schedule`, `trigger` or `continuous` blocks, preserving their settings.
  Cancel every active writer/stream run after pausing. Maintenance-only runs
  must drain. Verify all blocks paused **and** no active runs, including queued
  or terminating runs.
- **Pipelines:** capture revision, state and update IDs. Stop a running
  pipeline and verify `IDLE`; `STOPPING` is not stopped.
- **Schema PO:** capture the schema identity, configured setting (including
  `INHERIT`) and effective value. Disable if on, then verify disabled. A
  freeze in one schema cannot cover another.

**Allow for cooldown.** A confirmed pause prevents scheduled launches, not
manual ones, and does not erase recent history. Keep writers and maintenance
quiet through conversion. Wait out the configured recency windows after the
last activity and check again; elapsed time alone is not suspension proof.
Confirm the [VACUUM window](./08-conversion-and-validation.md) separately.

### Jobs that no longer exist

Lineage keeps a write or maintenance record for about 90 days after a job is deleted, for
example a job removed along with an old test estate. A deleted job cannot compact, stream or
write, so there is nothing to pause:

- The **profiler** excludes a proven local deleted writer and records
  `writer_job_deleted`. Regeneration preserves unresolved real work.
- An executed **freeze** can obsolete eligible open halves only after origin
  checks and a `SKIP_DELETED_JOB` audit. Deletion does not clear pending or
  legacy obligations. Conversion requires a fresh probe, not the old audit alone.

Only the Jobs API's own not-found error counts as proof. If the job can't be read for any other
reason (permissions, a timeout), the step stays open and the convert gate keeps holding.

## The ledger

`freeze_ledger` keeps each logical obligation (`ledger_key = op_kind|scope_ref|target`).
`migration_resource_claims` coordinates the physical work: one job per workspace
across roles, a separate pipeline namespace, or one PO setting per catalog and
schema. If two tables share a job, one snapshot and one physical change serve
both, but each table still needs its own ledger evidence.

Only verified suspension produces `FROZEN`. Conversion pins the admitted
resources and rechecks the group, owner, plan and live state before dispatch.
No restore while any conversion pin or active dependent operation remains.
Cross-workspace installs must share the same control plane for these claims
to coordinate work.

`03c` and `11b` end with a read-only `check_outcome` task. It checks the
freeze and refresh results, plus the batch selector for `11b`. This prevents
a green refresh from hiding a failed freeze. The check does not certify
suspension: inspect the ledger, claims and live state even after Jobs success.

## Verify, then restore

Normally validate first. Preview `05b_unfreeze_verify` using current member
tables or the affected schema. It follows the original claim to **all** its
dependents even after replanning. Review that full scope before execution.

For `05b` or `11d`, [verify the run](./08-conversion-and-validation.md#verify-a-run)
against the exact `EXPECTED` selection and `RUN` seal. Check `VERIFICATION`
for each successful ledger key. A `NO_OP` preview, a successful data check
or a green Jobs result does not prove restoration. Missing proof means
`UNKNOWN`; inspect the original attempt before any further action.

- `05b` restores forward (`prefer_po`), schema settings first. An originally
  unpaused maintenance-only job stays paused **only** if all its dependent
  tables have migrated and are effectively PO-enabled. This raises a retirement
  recommendation, not a deletion. Otherwise restore the original launch blocks.
  Already paused blocks stay paused. Never retire a shared writer or stream as
  redundant maintenance.
- Check the next scheduled fires before restoring. Ensure no resumed trigger
  can run VACUUM inside **any** affected table's 14-day rollback window.
  Coordinate with owners before the migration if that would conflict with a
  required stream restart. The bracket itself does not schedule a cooldown.
- Restart affected streams from their checkpoints, including readers.
  [Verify the specific new run or update](./04-streaming.md#verification);
  never full-refresh a pipeline. Verified forward restore yields `UNFROZEN`.
- Only `06_rollback` restores the exact prior configuration, including from a
  matching completed forward restore. The ledger's `conversion_cycles` evidence
  must match the conversion, UC object and operation for each restored table.
  The entire group must fit the verified [rollback scope](./09-rollback-and-cleanup.md).
  A successful `UNSET MANAGED` is not proof the workloads were
  restored. If `05b` already restarted streams, coordinate a fresh stop with
  their owners **before rollback**, leaving launch triggers paused. The earlier
  run cannot satisfy the [AWS](https://docs.databricks.com/aws/en/tables/convert-to-managed-rollback)
  or [Azure](https://learn.microsoft.com/en-us/azure/databricks/tables/convert-to-managed-rollback)
  restart requirement. `06` checks for quiescence before `UNSET MANAGED`
  and requires a fresh incremental restart afterward. It won't terminate a
  running stream or start a duplicate.
  An unresolved exact restore can leave the table `ROLLING_BACK`.

## Recover an interrupted bracket

1. Stop new launches. Check the original Jobs run and **all** branches,
   `audit_log` (`STARTED` and outcome), `freeze_ledger` and
   `migration_resource_claims` by physical key and owner. Inspect live state.
   A timeout, cancellation request or empty `freeze_ledger_open` is not proof
   that a worker stopped or claim closeout finished.
2. `FREEZE_PENDING` or `RESTORE_PENDING` means **verify, never replay**.
   After the original worker is proven terminal, matching `03c` or `05b`
   re-entry can verify the existing intent without repeating it. After a
   refused conversion, `05b` can verify the freeze first and then restore if
   no dependents still need it. A new `03c` after verified release starts a
   **new** cycle. Do not use it as a status check.
3. If the owner, snapshot, worker, restart ID, policy or group cannot be
   reconciled, stop and escalate with the evidence. Do not clear a pin, edit
   status, restart again or rerun rollback. Claims never expire. An uncertain
   call can have taken effect even when no result was returned.

**Upgrade:** drain older workers and resolve outstanding old brackets with the
owners before switching versions. Refresh the control objects, [re-profile](./03-discovery-and-signals.md#checking-discovery-before-conversion)
and replan. Nullable additions preserve old rows. A legacy `FROZEN` without
proof (`LEGACY_FROZEN` in the runbook) is still a possible restore obligation,
not coverage. Re-profiling cannot reconstruct the first snapshot or turn an
unverified legacy `UNFROZEN` into a verified release.

## The convert-time coverage gate

`04_convert` machine-verifies the freeze rather than trusting it. The pure
`executor.compaction_coverage_gap(...)` cross-checks every schedulable `compaction_sources`
actor (`JOB` / schema `PREDICTIVE_OPTIMIZATION`) against `freeze_ledger` and blocks unless each
has verified `FROZEN` (`dry_run=false`) evidence for its exact table or PO schema.
A writer pause can cover maintenance on the same job and table, not the reverse.
`require_compaction_frozen` defaults to `true`. A gap blocks; the job never auto-runs the freeze. Manual actors
(pipeline/notebook/user) cannot satisfy ledger coverage and stay under the open-action gate.

Two sibling gates enforce the same "verify, don't trust" rule for the other writer classes.
The **stream-stop gate** cross-checks every attributed stream in the wave against the ledger
(`executor.stream_stop_coverage_gap`, `require_streams_stopped`). The
**writer-job-stop gate** does the same for attributed schedulable writer jobs
(`SCHEDULED_JOB` / `EVENT_JOB`): `04_convert` refuses to convert unless each has a real
verified `FROZEN` (`dry_run=false`) `PAUSE_WRITER_JOB` row, via the `WRITER_STOP_COVERAGE` gate
(`require_writers_stopped`). Both default to `true` and, like the compaction gate,
are attributed-only (unattributed streams/writers surface as a printed CAUTION, never a silent
pass).

## The Authorize bracket (03d + the 07 revoke)

The freeze bracket is a pattern, not just a compaction fix: reversibly change platform state
around a convert, capture the prior state in a ledger, restore exactly, verify, never delete.
The **Authorize bracket** applies that same pattern to the convert permission, the other thing
a `SET MANAGED` needs. `03d_lease_ownership` (Authorize) grants the convert identity only the
privileges it is missing and can grant itself, holds them through the 14-day rollback window,
and cleanup revokes exactly those rather than `05b`. Ownership never changes. It has its own
page: [Convert permissions and Authorize](./07b-convert-permissions.md).

## Sequence

```mermaid
sequenceDiagram
  participant Profiler
  participant Freeze03c
  participant Ledger
  participant Verifier
  participant Convert04
  Profiler->>Profiler: classify_actor writes compaction_sources
  Freeze03c->>Freeze03c: freeze_op_for_action maps action to op
  Freeze03c->>Ledger: Claim resource and record snapshot and FREEZE_PENDING
  Freeze03c->>Freeze03c: Pause launches, disable PO or stop stream
  Verifier->>Ledger: Publish FROZEN only after live verification
  Convert04->>Ledger: Pin exact verified resources and recheck before dispatch
```

Action-queue invariants (the ownership split, the never-delete rule, `action_key`) are in
[`backend/docs/reference/action-queue.md`](../backend/docs/reference/action-queue.md); the
freeze knobs and the `03c`/`05b` parameters are in
[`backend/docs/contracts/jobs.md`](../backend/docs/contracts/jobs.md).
