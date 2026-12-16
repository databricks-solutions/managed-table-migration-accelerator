# 13 - Estate migration playbook

This ties every stage together into the step-by-step runbook for migrating an estate safely
at scale. It assumes the bundle is deployed (see
[Using the notebooks](./11-using-notebooks.md) for `bundle deploy`). The same principles hold
throughout: pilot first, isolate streaming, convert one wave (or one parallel-safe batch) at a
time, preview before execution and check both machine evidence and human approvals.
Live qualification in non-production is still required.

## The loop

```mermaid
flowchart TD
  prereq["0. Prereqs and runtime"]
  profile["1. Profile the estate - 00, optional 01"]
  plan["2. Plan waves - 02, read progress"]
  prep["3. Prep a wave - dry-run 03, resolve blockers, optional 03b"]
  freeze["4. Pause maintenance, writers and streams as needed - 03c"]
  lease["4b. Authorize - 03d, if a table is not authorized"]
  convert["5. Convert one wave - 04, selector + gates"]
  validate["6. Validate - 05"]
  unfreeze["7. Unfreeze + verify - 05b, restart streams"]
  post["8. Finish the wave - 08 reshare, 08b compat, 08c optimize"]
  drive["9. Conductor recommends - drive from cockpit 09 or app"]
  cleanup["10. Post-window cleanup - 07, installer handback separate"]
  rollback["Review rollback impact - 06"]

  prereq --> profile
  profile --> plan
  plan --> prep
  prep --> freeze
  freeze --> lease
  lease --> convert
  convert --> validate
  validate --> unfreeze
  unfreeze --> post
  post --> drive
  drive --> prep
  post --> cleanup
  convert -.->|"within 14 days"| rollback
```

**One schema at a time.** Select **Work on another schema** on **Migration**, or set
`target_schema` in the cockpit. Follow the conductor's order for that schema.
Inspect interruptions first. Finish a converted wave's restarts, re-sharing,
external-reader decisions and optimization before the next wave. Schema checks
can include other waves, and shared workloads can affect other tables.
**Team priorities** (`job_08_conductor pin_action=add`) ranks pinned schemas
after work already in flight and never skips a gate.

## The steps

**0. Prereqs and runtime.** Confirm the runtime floor: `SET MANAGED` /
`TRUNCATE UNIFORM HISTORY` need DBR 17.3 LTS+ or Serverless; all stage jobs run serverless, which
satisfies this. Confirm a managed storage location is configured (schema -> catalog ->
metastore). It is a fail-closed gate. The default [installation](./00-installation.md)
(`data_mode=real`) already runs discovery, planning and the conductor. Check what
finished in Jobs. For an existing migration, use [Finish setup](./12-using-the-app.md#finish-setup)
and **Continue migration** when offered. Don't repeat steps 1–2 for a current plan.
See [upgrade requirements](./08-conversion-and-validation.md#upgrading-an-existing-control-plane) and
[Overview](./01-overview.md#non-negotiable-set-managed-facts).

**1. Profile the estate.** If assessment is needed, check the filters and run
`job_00_profiler` to discover visible EXTERNAL tables in scope, set the risk flags
and seed the action queue. Optionally run `job_01_source_scan` for the
tier-2 path-access detail. See [Discovery and signals](./03-discovery-and-signals.md).

**2. Plan waves.** `job_02_wave_planner` replaces the shared plan and invalidates
earlier reviews. It buckets and slices tables into capped waves,
stamps a `plan_run_id`, and rebuilds the `migration_progress` / `wave_status` views. Read
those to see per-schema and per-wave standing. See [Wave planning](./06-wave-planning.md).

**3. Prep a schema/wave.** Run `job_03_dry_run` on the schema you intend to convert; it
advances passing tables to `DRY_RUN_OK` and marks the rest `BLOCKED` with a remediation. Work
the action queue / runbook to clear blockers (path access, external writers, managed
location). Optionally re-scan compaction with `job_03b_compaction_scan` (read-only) so
freeze knows what to pause. See [Conversion and validation](./08-conversion-and-validation.md).

**4. Pause affected workloads.** For maintenance jobs, Predictive Optimization,
writers or streams, preview `job_03c_freeze` first. Check shared dependencies
and [verify the workspace](./07-freeze-bracket.md#verify-the-workspace-before-freezing)
before `confirm_execute=true`. A pause can cancel active runs. Verify the ledger
and live state. [Workload inspection](./12-using-the-app.md#inspect-workload-changes)
shows recorded changes across plans, not live status. Neither copy time nor the
estimated table switch tells you how long workloads will stay paused.

**4b. Authorize.** If `convert_authority` says a table in the wave is not `AUTHORIZED` (the
job's `run_as` lacks `USE CATALOG` / `USE SCHEMA`, ownership or `MANAGE`, or `SELECT` /
`MODIFY`), run `job_03d_lease_ownership` (Authorize; dry-run first, then
`confirm_execute=true`). It grants only the missing privileges the identity can grant itself
and records each in `ownership_ledger`; anything else is a grant script naming who must run it.
The grants are **held through convert, validate, and the 14-day window** and revoked only at
cleanup (`07`), not at `05b`, because in-window rollback needs the same permission. Ownership
never changes. See [Convert permissions and Authorize](./07b-convert-permissions.md).

**5. Convert one wave.** On a compatible deployment, open
[Review conversion of N tables](./12-using-the-app.md#conversion-preflight) on
**Migration**. Check every member, exclusion and warning before confirming.
For a [direct launch](./11-using-notebooks.md#the-safe-convert-invocation) of
`job_04_convert`, supply one `wave_ids` value, `expected_plan_run_id` and
`expected_scope_digest` from the same review. Confirm compaction is paused and
separately attest to the [VACUUM window](./08-conversion-and-validation.md#confirm-the-maintenance-window)
across all clients. Notify affected external readers before their path-based
access stops. Keep streaming waves isolated. The selector and worker check
the plan and scope; the worker enforces
the [live gates](./08-conversion-and-validation.md) and must claim the whole
remaining selection within the table cap (default `300`).

Outcomes can differ by table. A live MANAGED observation alone does **not** prove
`CONVERT/SUCCESS` or start a rollback window. Keep the conversion cycle, original
Jobs run and UC identity for each table. Ignore legacy resume instructions.
[Inspect interruptions](./08-conversion-and-validation.md#inspect-an-interrupted-operation)
before a fresh review.

**5b. Scale up with a parallel-safe batch (optional).** For a large estate, convert a whole
**batch** of non-conflicting waves at once instead of one at a time. The wave planner colors
waves into batches in `wave_parallel_groups` (one risk tier, streaming isolated, capped by
`bulk_max_parallel`); the `job_11*` bulk jobs fan the freeze/convert/validate/unfreeze stages
out over the batch as separate, deliberate launches. In **Advanced → Bulk convert**,
review the whole batch, including completed waves. Every per-wave gate still applies.
See [Bulk convert](./14-bulk-convert.md).

**6. Validate.** [Check the conversion receipts](./08-conversion-and-validation.md#verify-a-run)
before running `job_05_validate`. Inspect every validation result for the
same cycle. A `FAIL` leaves the table `CONVERTED`. The `validation_results`
cache and Jobs status alone do not prove a pass.

**7. Unfreeze + verify.** `job_05b_unfreeze_verify` is forward-only. Preview
restoration before executing. A restored schedule does not prove a writer ran.
Restart every affected streaming reader and writer from its checkpoint without
full refresh, verify the new runs or updates and check the paired actions.
Only `06` restores the pre-migration configuration on rollback.

**8. Finish the wave.** Review each [finish step](./12-using-the-app.md#finishing-a-wave)
separately after unfreeze. `job_08_reshare` removes and re-adds converted D2D
tables to their shares `WITH HISTORY`. For external readers, check Unity Catalog
open APIs first. If a reader needs read-only Compatibility Mode, supply a distinct
empty external location per table to `job_08b_enable_compat`. In **Review optimization**,
**Turn on liquid clustering** requests Predictive Optimization where off and
automatic clustering on eligible tables (`job_08c_enable_optimization`).

All three jobs default to dry run. A re-share or Compat step the tool cannot close yet (no
attributable share, no location chosen) can be set aside with `finish_action=defer` and a
`defer_reason`: it becomes `DEFERRED`, stops holding the wave, stays on the runbook, and
`finish_action=reopen` brings it back. The optimize step can also skip clustering for now (an
executed run with `enable_po_on_convert=false`, `auto_liquid_policy=recommend`, changes no table,
keeps statements on the runbook). See [Post-convert maintenance policy](./08c-post-convert-maintenance.md).

**9. Check the [current disposition](./10-cockpit-and-conductor.md#read-the-conductor-disposition).**
Only `FINISHED` proves completion for the selected scope. Missing or stale
advice means `UNKNOWN`: refresh `08`. `job_08_conductor` publishes its decision in
`migration_next_actions`, and it **finishes the current wave first**: a converted wave's
remaining unfreeze → re-share → Compat → optimize steps come before a wave that has not started
converting (a recommendation, not a gate). Review held tables in **Needs attention**
even if the plan finished. [Activity](./12-using-the-app.md#inspect-a-run) reports
Jobs status only. A new recommendation is not proof of the last operation.
See [Cockpit and conductor](./10-cockpit-and-conductor.md#one-wave-end-to-end).

**10. Clean up deliberately.** Verify `mtm_recovery=cycle-v1` and the deployment
before any `06` or `07` run. The cockpit only directs you to Jobs.
**Advanced → Convert (expert)** offers [Review cleanup](./12-using-the-app.md#review-cleanup)
for one eligible, validated table with PO off. Irreversible VACUUM requires separate
approval (`confirm_vacuum=true`) and must start strictly after the proven conversion
success end + 336 hours UTC. The browser cannot preview `07` or approve revokes here.
In Jobs, preview one `full_name` with both approvals off. Even this can update
installer readiness and runbook items. `confirm_execute` separately controls revokes
of Authorize grants. A shared grant waits for all dependencies in the same capped
scope. [Installer handback](./00-installation.md#hand-convert-rights-back) has its own approval.

**Rollback is a separate decision.** [Review rollback](./12-using-the-app.md#review-rollback)
for one table or the original plan and wave. Check every member and coordinate
workload pauses before approving. `06` requires the unchanged selector, a reason
and `expected_recovery_digest`. A new `UNSET MANAGED` must start strictly before
the proven conversion intent start + 336 hours UTC. Neither command is allowed at
either cutoff, between them or without proof. For an interruption, stop and
follow the [owner recovery procedure](./09-rollback-and-cleanup.md#recover-an-interrupted-operation).

## Why the discipline

- **Pilot first** proves the tooling on a small, low-blast-radius, single-schema slice before
  anything precious moves.
- **Streaming isolation** keeps streaming waves out of parallel batches. Operators
  still need to coordinate stops and verify restarts.
- **One wave at a time** limits how many tables need inspection after interruption. At scale, a
  **parallel-safe batch** widens throughput without loosening this: batched waves are proven
  non-conflicting, streaming stays serial, and every per-wave gate still fires
  ([Bulk convert](./14-bulk-convert.md)).
- **Preview before execution.** A job preview can write migration records without
  making the proposed changes. It does not approve execution.
- **Machine-verified gates** check `freeze_ledger` and live state. A coverage gap
  stops conversion even if an operator confirmed the maintenance window.

The exact parameters for every stage are in
[`backend/docs/contracts/jobs.md`](../backend/docs/contracts/jobs.md); the column contract is in
[`backend/docs/contracts/control-tables.md`](../backend/docs/contracts/control-tables.md).
