# 08 - Conversion and validation

Conversion starts only after the job claims the entire selected set for a wave. **Tables
can still finish independently.** If a run stops, [inspect the affected tables](#inspect-an-interrupted-operation)
before starting more work. See the [per-table state machine](../backend/docs/state-machine.md).

## Upgrading an existing control plane

Stop new launches and drain running and queued jobs, including bulk tasks, schedules and
standalone notebooks, across every workspace writing to the same control tables. Inspect
interrupted work before reopening launches. Upgrade the job definitions, notebooks,
shared code and app/MCP server together. An old writer can ignore a claim; an old job
can silently ignore review parameters. Do not run mixed versions, repair an old run
against upgraded tables or downgrade while work is outstanding.

Before reopening launches, verify the [deployed job contract](../backend/docs/contracts/jobs.md#reviewed-conversion-launches)
for each exact conversion job ID. A fresh, complete Jobs Get must show `mtm_review: scope-v1`,
safe parameter defaults, the selector wired to the correct `04_convert` worker
and the same deployment's conductor for the recommendation refresh. Verify
the [operation task wiring](../backend/docs/contracts/jobs.md#operation-outcomes),
including the read-only `check_outcome` leaf. Jobs supplies the receipt inputs;
they are not operator parameters.
The tag alone is insufficient; Jobs metadata cannot verify notebook contents. If the
definition is unreadable or incompatible, stop. This check adds no grants.
For [rollback and cleanup](./09-rollback-and-cleanup.md), verify the separate
`mtm_recovery=cycle-v1` contract on `06` and `07` before even a preview. Live
qualification in non-production is still required.

The upgrade adds nullable columns in place. The single-wave and bulk selectors
(`04_select_waves`, `11_select_batch`) reconcile the manifest and audit schemas before
fan-out. Use the deployed job entry points, not individual worker cells. A legacy null
revision compares as zero; a missing owner on `CONVERTING` or `ROLLING_BACK` does **not**
make that table available. A legacy NULL `conversion_cycle_id` or missing audit
`uc_table_id` cannot prove a conversion. Re-profiling does not backfill that proof.

**Re-profile before converting an existing plan.** The new discovery receipts start
NULL on legacy rows. Run `job_00_profiler` with history, compaction and action refresh
enabled; [check discovery](./03-discovery-and-signals.md#checking-discovery-before-conversion)
for every wave member. A dry run, freeze or `03b` alone cannot backfill the receipts.
If a wave includes previously migrated members without coverage receipts, stop and
review the wave with the migration owner. The profiler does not redo stream or writer
discovery for migrated tables, and replanning can retain them. Do not copy receipts.

## Dry run (`03_dry_run`)

`backend/notebooks/03_dry_run.py` (`job_03_dry_run`) runs the gating checks per table and
advances a passing table to `DRY_RUN_OK`, or sets `BLOCKED` with a blocker code that carries a
remediation into the runbook. It never runs `SET MANAGED`. It skips any table already past the
dry run (converting, converted, validated, cleaned, rolling back, or dropped) and lists them. A
schema that mixes converted and unconverted tables is therefore safe to dry-run; a rolled-back table
is checked again. Two checks are worth calling out:

- **Runtime gate.** `SET MANAGED` needs DBR 17.3 LTS+ (or Serverless). The notebook's runtime gate
  explicitly accepts "Serverless"; all stage jobs run serverless, which natively satisfies it.
  Serverless also removes any chance of DBR drift between convert and rollback, because there
  is no per-stage cluster or runtime version to keep in sync. In a classic-cluster workspace,
  give each job a `job_clusters` entry pinned to a single `spark_version` (`17.3.x` or later)
  instead.
- **Managed-location gate (Check 12): fail-closed.** `locations.effective_managed_location(...)`
  resolves the hierarchy **schema -> catalog -> metastore** and returns one of three statuses:

  | Status (`locations.ML_*`) | Meaning | Effect |
  |---|---|---|
  | `CONFIGURED` | a location was found at some scope | passes |
  | `NOT_CONFIGURED` | every scope resolved and none has a location | blocks with `no_managed_location` |
  | `UNRESOLVED` | a lookup errored, so absence could not be proven | blocks with the distinct `managed_location_unresolved` |

  The gate is **fail-closed**: absence of proof is never treated as "configured". Dry-run
  replaces only the blocker codes it owns (`locations.DRY_RUN_OWNED_BLOCKERS` via
  `replace_owned_blockers`), so repairing a location clears the blocker without wiping blockers
  owned by other stages. To clear `no_managed_location`, configure a managed location before
  converting, for example `ALTER CATALOG <catalog> SET MANAGED LOCATION '<url>'` (or the
  equivalent at the schema); `managed_location_unresolved` means a lookup errored (for
  example on missing grants), so fix that access and re-run the dry run.

## Convert (`04_convert` + `04_select_waves`)

`backend/notebooks/04_convert.py` runs `SET MANAGED` for both single-wave and bulk launches.

### Review the conversion scope

1. On a compatible deployment, open [**Review conversion of N tables**](./12-using-the-app.md#conversion-preflight)
   from **Migration** for one wave or **Advanced → Bulk convert** for a parallel batch.
   Opening the review starts no job. Without the app, use `action=show` in
   [cockpit `09`](./10-cockpit-and-conductor.md#review-and-advance-one-wave) or
   [`11e`](./14-bulk-convert.md#the-app-free-cockpit). Check the plan, each wave,
   its bucket, **all** members and which tables would change. A count, GO verdict
   or printed command is not a review.
2. For direct `job_04_convert` launches, send one exact `wave_ids` value plus `expected_plan_run_id`
   and `expected_scope_digest` from that same review. No list, whitespace, schema or
   bucket filter. [Bulk convert](./14-bulk-convert.md) instead requires `plan_run_id`,
   `batch_id` and `expected_batch_digest` for the entire batch. Copy the digest unchanged;
   it compares snapshots and grants no authority.
3. Confirm the compaction pause and VACUUM window separately for this scope. In the
   app, type the exact wave or batch ID and acknowledge recent maintenance and any
   external-reader warning. Notify affected teams first: their path-based reads
   stop at conversion. **Convert N tables** rechecks the review before sending
   the IDs, digest and both confirmations.

If the review is incomplete, stale or refused, stop. Inspect any started work
and resolve the cause before a new review. **Never omit the review fields, widen
the selector, switch jobs or fall back to an unreviewed launch.**

Only a direct expert Jobs/CLI invocation of `04` can deliberately select at job time
with `allow_unreviewed=true` (default `false`) and **both** `expected_*` fields empty.
This is a separate choice, never inferred from missing fields. It still requires an
explicit selector, both confirmations and the job's safety checks. The selection is
still fixed through dispatch. See [CLI parameters](./11-using-notebooks.md#the-safe-convert-invocation).

### Confirm the maintenance window

> **Before authorizing conversion**, check with the owners of every maintenance
> client, including external tools and other workspaces. Confirm that no VACUUM
> ran during the last 120 minutes (the default lookback), none is active and none
> will run through conversion. If you cannot confirm this, stop. Only after checking
> the whole selected scope, explicitly set `confirm_vacuum_window` to `true` for
> this launch. This is separate from `confirm_compaction_paused` and never runs
> VACUUM. The default is `false`. The app's **VACUUM window** checkbox starts
> unchecked. Older callers that omit this confirmation cannot launch conversion.

The job still refuses a recorded `VACUUM START` or `VACUUM END`, a failed or
incomplete history read, or missing proof that discovered maintenance is suspended.
Check the affected jobs' triggers and active runs and the effective Predictive
Optimization state. A confirmation cannot override a failed check. With a covered
read and no event, the audit records `NO_RECORDED_ACTIVITY` and client logging
`UNVERIFIED`. An unlogged operation is still possible. This is why the operator
must coordinate the window even when the job finds no maintenance actors.

If Predictive Optimization was detected on another table in the same schema,
the job checks the effective setting on **both** that table and the conversion
target. A disabled sibling does not prove the target is disabled. If a job
or schema-wide PO source changes between admission and dispatch, inspect outstanding
claims, refresh discovery and recheck the freeze before a new review. Each table sharing a job needs its
own ledger evidence. If an already-managed member stops the wave, the other
members' completed window checks remain on their `SKIPPED` audit rows.

[AWS external S3 tables](https://docs.databricks.com/aws/en/delta/vacuum#audit-information)
default to logging off. [Azure Databricks external tables](https://learn.microsoft.com/en-us/azure/databricks/tables/operations/vacuum#audit-information),
including ADLS Gen2, default to logging on. Neither a default nor a current session
setting establishes how other clients ran during the lookback. The accelerator does
not modify storage, logging settings, policies or grants. On S3, Databricks also
requires checking all writers' atomic commit coordination before enabling logging.

### What the job checks

- **Scope drift.** The selector checks the current generation and complete membership
  before publishing targets. `04` rechecks its wave before claiming and again after
  waiting, before each dispatch. A changed member, bucket or revision stops dispatch
  even if the count matches. A matching completed wave has nothing to run. On
  `REVIEWED_SCOPE_MISMATCH`, [inspect claims and outcomes](#inspect-an-interrupted-operation):
  other workers may already have acted.
- **Only unclaimed, eligible `DRY_RUN_OK` tables can start.** Treat a legacy
  `resume` instruction as stale. `04` refuses a wave containing an owner,
  `CONVERTING` or `ROLLING_BACK` rather than taking over or converting around it. If the
  cap is exceeded or the claim is incomplete, that wave issues no `SET MANAGED`.
- **Live gates.** The converter checks [actions and coverage](#reading-coverage-results)
  before claiming the wave. Workers recheck permissions, location, table type, UniForm
  properties and recent activity after waiting. An unreadable live property does not
  select a command from stale metadata. If the required command changes, review again.
  Each enabled activity window includes its exact cutoff. History reads expand to
  cover it, up to 8,192 versions. If coverage is still incomplete, the table cannot
  pass. Keep maintenance paused: these reads cannot detect uncommitted work or lock
  out changes between the final check and the command.
- **Convert-permission gate: fail-closed.** `SET MANAGED` needs the job's `run_as` to hold
  `USE CATALOG` / `USE SCHEMA`, ownership or `MANAGE`, and `SELECT` / `MODIFY` (unless it owns
  the table). `require_ownership_leased` (default `true`; the name is kept from the lease)
  re-reads the permission live for every table the wave will convert, stores the verdicts in
  `convert_authority`, and stops before any change unless each table is `AUTHORIZED`. On a gap
  the converter reports `OWNERSHIP_COVERAGE`, prints available `GRANT` statements and who
  can run them, and suggests Authorize (`03d_lease_ownership`); it never auto-runs it. It is
  skippable with `require_ownership_leased=false`. See [Convert permissions and Authorize](./07b-convert-permissions.md).
- **Streaming stays isolated.** Naming the reviewed streaming wave explicitly selects it.
  Cockpit `09` also requires `include_streaming=true`. The converter fails if a streaming
  table appears in a non-streaming wave. Every streaming-wave target needs readable,
  nonblank restart instructions in `streaming_plan`, including unattributed streams.
  `require_streams_stopped=false` does not waive this. See [Streaming](./04-streaming.md).
- **Pre-check refusals.** A failed table recheck can produce `CONVERT/SKIPPED` and
  `BLOCKED` with reasons; other passing tables can proceed. A required refusal fails
  the conversion task, including when all commands were skipped. If a target is already
  `MANAGED`, `04` instead records `SKIPPED`, releases the unused claims and stops the
  wave before dispatch. The observation does not create a `CONVERT/SUCCESS` record,
  advance the table to `CONVERTED` or start a new rollback window.
- **Workspace and actor.** The default ownership check needs a valid SDK workspace
  ID. A configured `current_workspace_id` must match it. `owning_workspace` cannot
  fix a mismatch. The permission check also rejects a changed run-as identity.
- **Conversion identity.** For each real attempt, `04` binds a new per-table
  `conversion_cycle_id` to the original EXTERNAL Unity Catalog object (`uc_table_id`).
  It checks that ID around the snapshot, before dispatch and after conversion.
  The Delta version must stay the same across `DESCRIBE DETAIL` and until dispatch.
  Check `CONVERT/STARTED` for both IDs, the command, plan and wave, and original
  Delta version, file count and size. The manifest must point to the cycle on
  entry to `CONVERTING`, not just on success. This ID is distinct from the worker's
  `operation_id` and Jobs run ID. Stop if any [required proof](../backend/docs/contracts/control-tables.md#conversion-proof-and-deadlines)
  is missing.
- **Dispatch.** `04` reads back all persisted intents before advancing, then each
  queued worker checks its own intent and ownership before its **one** dispatch.
  Missing, duplicated or conflicting receipts stop progress. The job reads back
  the matching `CONVERT/SUCCESS` and verifies the cycle before
  publication of `CONVERTED` and release. Those two events bound the
  [rollback and cleanup window](./09-rollback-and-cleanup.md#which-window-is-open).
  A failed call or unconfirmed result fails the job and leaves the table claimed in
  `CONVERTING`. A retry of a control-table write never repeats the command.

## Reading coverage results

`04` always requires access evidence for each target. By default it also requires proof
of queue generation and reads the wave's table and schema actions. An unreadable,
malformed or duplicate action, or a blocking `PRE_CONVERT` action still `OPEN` or
`IN_PROGRESS`, stops the wave. Follow the action's remediation: freezing a job cannot
fix a path reference or grant a permission. `require_pre_convert_actions_cleared=false`
skips only queue proof and inspection, not access evidence or separate coverage checks.

For each enabled check, `04` evaluates the **whole wave** against discovery receipts,
source rows and the freeze ledger: maintenance jobs and schema-wide Predictive Optimization,
attributed streams, and scheduled or event-driven writers. `03_dry_run` and `03c_freeze`
preview these checks. Only `04_convert` decides whether to proceed.

- `PASS`: no uncovered unit in the discovered set. Even a successful empty read says
  nothing about activity outside sampled lineage. Review manual actors and unattributed
  stream cautions separately.
- `FAIL`: at least one known gap. Review [the freeze bracket](./07-freeze-bracket.md)
  and the reported units. A dry-run `PLANNED` row is not a freeze. Only a typed Jobs
  not-found result can excuse a deleted job; it cannot excuse a pipeline.
- `UNKNOWN`: evidence is missing, malformed or unreadable and no gap is proven.
  Restore access or refresh discovery, then check again. `item_count` is NULL when the
  total is unknown, even on `FAIL` with known gaps.

Both `FAIL` and `UNKNOWN` stop a required check before claim or dispatch. `04` attempts
to record `CONVERT/SKIPPED` for the targets without changing their state. A failed gate
write cannot allow conversion. In **Past checks for this wave**, the app reads only the
current conversion cycle: a check from before the wave's latest completed rollback no
longer counts. Within the cycle, a `04_convert` pass outranks a newer preview; otherwise
the newest check wins, so a freeze after a refused convert replaces the refusal. Check the
source and time. Neither **Passed then** nor a preview establishes current safety or proves
the outcome of a particular run.

## Inspect an interrupted operation

1. **Stop overlapping launches.** Check the Jobs run and individual tasks, including
   parallel workers. Wait for the original work to stop; a timeout or cancellation request
   does not establish that the command stopped. Keep the freeze and restart records.
2. **Identify the attempt.** In the configured control schema, read `table_manifest` by
   `full_name`: `state`, `state_revision`, `operation_id`, `conversion_cycle_id`
   and both check pointers. Look
   for other rows with the same owner. `last_operation_id` only helps the writer confirm
   a terminal write or release. It is neither the owner nor proof of an effect.
3. **Compare intent with reality.** Match `audit_log` by `full_name` and `operation_id`.
   Inspect the action, phase, plan/wave, command, reason, snapshot, timestamps and errors.
   Check the cycle and compare `uc_table_id` to the live UC object, not just its name.
   For legacy rows with no ID, inspect the table's history and original run without
   assuming the latest event belongs to it. Compare with the live Unity Catalog table
   type, `DESCRIBE DETAIL` and `DESCRIBE HISTORY`. Check `freeze_ledger`, open actions and
   actual stream/job status for any remaining restore or restart work.
4. **Decide per table.** A released pre-check refusal can be corrected and reviewed
   afresh. A claim can survive even before the state changes or after a success audit.
   `STARTED` doesn't prove dispatch; `FAILED` doesn't prove nothing changed. Rollback
   can remain `ROLLING_BACK` and cleanup can remain `VALIDATED` **with an owner**.
   If a claim remains, an intermediate state is unowned, or evidence conflicts, keep
   launches stopped and give the migration owner the run, table and evidence for
   [deliberate single-table recovery](./09-rollback-and-cleanup.md#recover-an-interrupted-operation).
   With matching conversion success and live MANAGED proof, `06` can finish
   bookkeeping without another `SET MANAGED` or a fresh success timestamp.
   There is no automatic takeover or replay. Never clear or copy an owner, edit
   lifecycle state, infer a conversion date or retry the statement by hand.

## Advisory cluster sizing

Per Databricks guidance, size the convert compute to the table being copied. The planner maps
each size band to a recommendation (`eligibility.recommended_cores` /
`recommended_warehouse`):

| Table size | Recommended compute | Est. data-copy time | Est. reader/writer downtime |
|---|---|---|---|
| 100 GB or less | 32-core / X-Large SQL warehouse | ~6 min or less | ~1-2 min or less |
| 1 TB | 64-core / 2X-Large SQL warehouse | ~30 min | ~1-2 min |
| 10 TB and above | 256-core / 4X-Large SQL warehouse | ~1.5 hrs at 10 TB | ~1-5 min |

The per-table estimates behind these figures are described in
[Discovery and signals](./03-discovery-and-signals.md#size-and-effort-estimates).
Copy time and the estimated table switch are not the workload pause duration.
Allow time for separate reviews, validation and verified restarts.

`04_convert` detects the running cluster's cores and compares them to the wave's
`recommended_cores` via `eligibility.cluster_size_status(...)`, stamping `actual_cores` /
`recommended_cores` / `cluster_size_status` on the audit row. Undersized compute produces a
**warning only**: it never blocks a conversion (serverless / unknown cores -> INFO). Wave
sizing treats unknown-size members conservatively (top band), never as 0 bytes.

## Validate (`05_validate`)

`backend/notebooks/05_validate.py` (`job_05_validate`) checks the current conversion
cycle and live UC identity before claiming `CONVERTED` tables. It compares against
that cycle's original snapshot, not the most recent audit entry for the name. A `FAIL`
keeps a table `CONVERTED` with `validation_failed=true`; it does not trigger rollback.
`WARN` and `INFO` allow `VALIDATED`, which is not proof that streams restarted. Check
the results even when Jobs reports success. Restart every affected stream after conversion.

For both `03` and `05`, use `table_manifest.dry_run_operation_id` or
`validation_operation_id` to find the last **accepted** checks, including failed verdicts.
Match the pointer and `full_name` to `audit_log.operation_id` and `full_name` for
`action=VALIDATE`. JSON `detail.stage` distinguishes `dry_run` from `validate`;
`kind=check` carries each result, `kind=verdict` the table decision (`to_state`).
`kind=refresh_uniform` tracks the optional metadata refresh separately (off by default).
The job appends these events before conditionally accepting the check set in the
manifest, then updates `dry_run_results` or `validation_results` by scoped `MERGE`
before release. The cache may lag after a crash. Neither a null pointer, a cache row
nor the newest audit timestamp establishes acceptance.

## Verify a run

Record the **alias, job ID and parent run ID** when you launch.
[Activity](./12-using-the-app.md#inspect-a-run) reports Jobs status only.
**Submitted** is not completion; **Job finished** does not verify the operation,
data checks or workload restarts. A failed job may have changed tables. For an
uncertain submission, inspect Jobs before taking further action. Do not resubmit.

The **operation outcome** reports what the workers proved. Use the receipts below
or [check the exact run in Genie Code](./15-genie-code-mcp.md#check-an-exact-run).
A successful recommendation refresh, a `stage_run_ledger` summary or a green task
does not prove the operation succeeded.

For these jobs, check the append-only `operation_receipts` for the exact workspace,
job, parent run, `repair_count` and stage. `EXPECTED` records the full set of children
before work starts, including an explicitly empty selection:

- **Convert (`04`, `11`)**: one child per selected `(plan_run_id, wave_id)` sent to
  `04`, with per-table results. If only the selector published `EXPECTED`,
  the outcome is `UNKNOWN`. Reconciliation is not a new conversion.
- **Validate (`05`, `11c`)**: one `single` child for `05`; one per distinct
  `(catalog, schema)` for `11c`, not one per wave. A successful table `RESULT`
  requires all eight `CHECK` records for its conversion cycle. A `FAIL` makes the operation
  unsuccessful even if other tables passed.
- **Unfreeze (`05b`, `11d`)**: one `single` child for `05b`; one per selected
  wave for `11d`. Check each ledger key. Success needs `VERIFICATION` of the
  physical restore, operation and affected cycles, including the new run or
  update ID for a stream. A preview is `NO_OP`, not a restart.

Each child's `STARTED` fixes its targets and task attempt (`task_key`, `task_run_id`,
`execution_count`). `COMPLETE` seals that child's results and supporting evidence.
Require exactly one **`RUN`** receipt under the selector's identity. Its `outcome`
covers **all** expected children. `check_num` counts the other receipts and
`evidence_digest` binds the outcome and their contents in receipt ID order. Even an explicitly
empty selection needs the seal. A `RUN` row alone is insufficient: the complete
set must still verify. Never pick the newest child or combine attempts or repairs.

- `SUCCEEDED`: all work proved successful. `NO_OP`: explicit empty or no-effect
  work only. Neither proves the estate is finished.
- `REFUSED`: work was refused. `FAILED`: failures without proven success.
  `PARTIAL`: a proven partial result or success alongside failures or refusals.
- `UNKNOWN` takes precedence when evidence is missing, stale, contradictory,
  duplicated, from another attempt or cycle, unreadable or truncated. The reader
  is bounded at 1,000 children and 50,000 rows including `RUN`. Absence is never `NO_OP`.

After the `ALL_DONE` conductor refresh, the read-only `check_outcome` leaf
requires successful selector (for fan-out), worker and refresh results plus
`SUCCEEDED` or `NO_OP`. It does not retry or write evidence. A cancelled or
excluded task may leave no final check. **`03c`, `11b` and `06` check task status
only**, with no operation receipt verdict. Use the [freeze ledger](./07-freeze-bracket.md#the-ledger)
or [rollback evidence](./09-rollback-and-cleanup.md) there.
For an uncertain result, inspect the original run, claims, audit and live state.
**Do not retry, repair or replay work to recreate evidence.** An insert retry
for a receipt never retries the operation.

After data validation, verify every owed [restart](./07-freeze-bracket.md)
before moving on to re-share, external readers and optimization. Follow the
separate [cleanup gates](./09-rollback-and-cleanup.md) for later maintenance.

Full parameter truth for these stages (all knobs, defaults, gates) is in
[`backend/docs/contracts/jobs.md`](../backend/docs/contracts/jobs.md).
