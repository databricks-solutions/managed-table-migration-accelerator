# 11 - Using the notebooks

This is the first of the two ways to use the repo: drive the migration straight from
`backend/notebooks/` via the Workflow jobs. (The other way is [Using the app](./12-using-the-app.md).)

## Stage order = file number

Stage numbers are execution order. The core path and the optional side-stages:

```
00 profiler
02 wave planner
03 dry run
   (03b compaction rescan - optional, read-only, one schema)
   (03c freeze - optional, left bracket)
   (03d authorize - optional, left bracket; grants only what is missing, revoked at 07)
04 convert          (per wave, via a selector)
05 validate
   (05b unfreeze + verify - required when restoration is owed)
   (08 reshare / 08b enable compat / 08c enable optimization - optional, post-convert finish steps)
06 rollback         (manual, preview first; UNSET only within the proven window)
07 cleanup          (VACUUM only after the window; schedule paused)

   (11* bulk campaign - optional, estate scale: convert a parallel-safe BATCH of waves)
   11b bulk freeze -> [03d authorize] -> 11 bulk convert -> 11c bulk validate -> 11d bulk unfreeze
   -> [08 re-share] -> [08b compat] -> [08c optimize]   (03d/08/08b/08c with batch_id)
   (11e bulk cockpit - app-free reflect + launch)
```

- `01 source scan` is optional (OFF by default; tier-2 path-access detail).
- `08 conductor` recommends the next step; `09 cockpit` is the interactive driver
  (`action=show` / `advance` / `advanced`); `99 setup` is install-time (Genie space + App
  SP grants), not part of the conversion path.
- `10 campaign` is a gated per-schema sequencer that stops before converting.
- `11*` bulk family converts a whole parallel-safe *batch* of waves at once by fanning the
  single-wave stages out, still separate, deliberate launches. See
  [Bulk convert](./14-bulk-convert.md).

Use the deployed stage jobs for the run identity and task wiring. Never run
`check_outcome` as a standalone stage or fill in receipt identity by hand.
After profiling, refresh `08` and check the [conductor disposition](./10-cockpit-and-conductor.md#read-the-conductor-disposition).
If evidence is missing or stale, `09` cannot infer the next job.

## The installer notebook

`backend/notebooks/install.py` is not a stage: it is the install front door for workspace-only
teams. Open it after the bundle deploy and **Run all**. Its `action` widget picks what it does:
`install` (the default), `check` (rights and plan only), `grant_convert` (one wave's convert rights),
`revoke_convert` (hand convert rights back) or `uninstall` (revoke what the tool granted, before
`bundle destroy`). With `confirm_grants=false`, the default, it prints the rights check and the
grant plan with its `plan_id` and grants nothing. With no scopes stored it plans `scopes=all`:
every catalog with external tables you can grant on, as `catalog.*`, with a note on how to narrow
it in the `scopes` widget. Set `confirm_grants=true` and that `plan_id` to
apply exactly the plan you reviewed: it grants, reads every grant back, runs `99 setup` and the data
step, and ends with `VERIFY PASSED` and the app URL.

![The grant plan the installer prints: each grant's set, grantee (you, since the jobs run as you), reason and status, ending with what is already held and what it will grant](images/install/notebook/plan.png)

A run that stops (a no-go, a changed plan) keeps what it printed, so the reason is in the job-run
output too. The CLI (`databricks bundle run install`) and the app's Permissions page run the same
engine; the full walkthrough is [Installation](./00-installation.md#install-from-the-workspace-recommended-no-local-cli).

## Bundle commands

```bash
# The workspace comes from your profile: add --profile <profile> to each command, or set
# DATABRICKS_CONFIG_PROFILE. Settings such as BUNDLE_VAR_warehouse_id apply to every command.

# Validate the bundle config (after editing databricks.yml or resources/*.yml)
databricks bundle validate -t dev            # or: make validate

# Deploy EVERYTHING (jobs + dashboard + Genie handshake + the app) in one command.
# This is the ONLY deploy command; never run `databricks apps deploy`.
databricks bundle deploy -t dev              # or: make deploy

# Run a stage
databricks bundle run job_00_profiler     -t dev
databricks bundle run job_02_wave_planner -t dev
databricks bundle run job_03_dry_run      -t dev
```

Run the backend unit tests locally (no cluster/Spark required):

```bash
python -m pytest backend/src/tests/ -q      # or: make test
```

`make help` lists all wrapper targets.

## The safe convert invocation

The examples below are templates. **This release is not qualified.** First
[verify the deployed job](./08-conversion-and-validation.md#upgrading-an-existing-control-plane).
An older job may ignore new parameters. Use the selector job, never a worker notebook.

For `job_04_convert`, run [cockpit `09` with `action=show`](./10-cockpit-and-conductor.md#review-and-advance-one-wave)
or request [server preflight](./12-using-the-app.md#conversion-preflight). Review every
member and the actionable subset. Copy **one** `wave_id` as `wave_ids`, `plan_run_id`
as `expected_plan_run_id` and `scope_digest` as `expected_scope_digest` from that
same review. Do not add a schema, bucket, second ID or internal `selected_*` fields.

For `04` and `11`, both confirmations default to `false`. A human must replace `<pause>` and
`<window>` separately with `true` only after checking each condition for the entire selection:

- `confirm_compaction_paused` (`<pause>`): compaction is paused.
- `confirm_vacuum_window` (`<window>`): across **all clients**, no VACUUM ran during the prior lookback
  (default 120 minutes) and none is running or scheduled through conversion. This does not
  run or authorize VACUUM.

`04` refuses a recorded VACUUM, a history error or an incomplete scan. A complete scan with no
recorded hit still requires verified current maintenance suspension and the human confirmation.
The audit records client logging as `UNVERIFIED`. In `09`, `confirm_convert` covers
conversion and the compaction pause; `confirm_vacuum_window` remains separate.
`confirm_execute=false` defaults reversible steps to dry-run and does not control conversion.

```bash
# Convert one reviewed wave. Replace placeholders only after review.
databricks bundle run job_04_convert -t dev \
  --params "wave_ids=<wave_id>,expected_plan_run_id=<plan_run_id>,expected_scope_digest=<scope_digest>,confirm_compaction_paused=<pause>,confirm_vacuum_window=<window>"
```

`make convert` checks the deployed job before submission. Supply `TARGET`, `PROFILE`,
`WAVES` (one ID), `EXPECTED_PLAN_RUN_ID`, `EXPECTED_SCOPE_DIGEST`,
`CONFIRM_COMPACTION_PAUSED` and `CONFIRM_VACUUM_WINDOW`. Naming a streaming wave
explicitly selects it; interactive `09` also requires `include_streaming=true`.

**Expert CLI option, direct `04` only.** To deliberately select current work when
the job starts, set `allow_unreviewed=true` (`ALLOW_UNREVIEWED=true` with Make)
and leave **both** review fields empty. Supply explicit `wave_ids` alone (one ID via
`--params`), `target_schema` with an optional `bucket` filter, or `bucket=streaming`
alone. Schema selection skips streaming unless `include_streaming=true` or
`bucket=streaming`. Both confirmations and the job's checks still apply. Never use
this option as a fallback after a refusal. Refresh, review and confirm again.

Check the Jobs result and the [sealed operation outcome](./08-conversion-and-validation.md#verify-a-run)
separately. Inspect any interruption before proceeding. Then validate:

```bash
databricks bundle run job_05_validate -t dev
```

For `04`/`11`, `05`/`11c` and `05b`/`11d`, retain each parent run ID and
check every expected child, not just the conductor refresh. Missing receipts
mean `UNKNOWN`; do not retry to fill a gap. Validation does not prove restart.
`06` has only a task-status check; verify rollback and restoration separately.

## Rollback and cleanup in Jobs

`make rollback` and `make cleanup` print guidance and exit nonzero. Like the
`09` cockpit's advanced modes, they **do not even start a preview**. Before
using Jobs, verify `mtm_recovery=cycle-v1` and the matching job, task and notebook
definitions. Older jobs can mutate on preview. Live non-production qualification
is still required. Follow the [full procedure](./09-rollback-and-cleanup.md).

- **`job_06_rollback`:** preview with a blank `expected_recovery_digest` and one
  `full_name` or a historical `plan_run_id` + `wave_id`. Inspect every member.
  Only after approval, repeat the same selection with the returned digest and a
  nonblank `reason`. For deliberate recovery, include the exact interrupted
  `recover_operation_id` with one `full_name` on **both** runs.
- **`job_07_post_convert_cleanup`:** Run now requires one `full_name`. Review with
  both approvals off. `confirm_vacuum=true` authorizes irreversible post-window
  VACUUM; `confirm_execute=true` independently authorizes only revocation of grants
  added by Authorize. Legacy leases require manual review. Neither setting enables
  estate scope.

## The bulk-safe invocation (a batch of waves at once)

At estate scale, convert a whole **parallel-safe batch** instead of one wave. The `11*` jobs
fan the single-wave stages out over a `wave_parallel_groups` batch at
`concurrency=bulk_max_parallel`. They stay separate, deliberate launches, with streaming kept serial.
After freeze and any Authorize step, use [`11e` with `action=show` and an explicit `batch_id`](./14-bulk-convert.md#the-app-free-cockpit).
Copy `plan_run_id`, `batch_id` and `expected_batch_digest` from that complete review,
including finished waves. The digest is mandatory; no opt-out. A legacy resume
prompt is not a current [batch decision](./14-bulk-convert.md#read-the-batch-decision).
Check both conditions above for **every wave** before replacing `<pause>` and `<window>` with `true`.

```bash
databricks bundle run job_11b_bulk_freeze   -t dev --params plan_run_id=<id>,batch_id=<id>,confirm_execute=true
# Stop here for a complete batch review before converting.
databricks bundle run job_11_bulk_convert   -t dev \
  --params "plan_run_id=<plan_run_id>,batch_id=<batch_id>,expected_batch_digest=<batch_digest>,confirm_compaction_paused=<pause>,confirm_vacuum_window=<window>"
# Check all selected wave outcomes before validation.
databricks bundle run job_11c_bulk_validate -t dev --params plan_run_id=<id>,batch_id=<id>
# Check all schema outcomes, preview restoration and review dependencies first.
databricks bundle run job_11d_bulk_unfreeze -t dev --params plan_run_id=<id>,batch_id=<id>,confirm_execute=true
```

See [Bulk convert](./14-bulk-convert.md) for the full recipe and the app-free `11_bulk_cockpit`.

## Walking one schema, and team priorities

```bash
# Walk one schema (its own next step, pinned to one wave): the cockpit notebook with
#   target_schema=<catalog.schema>  action=show   (then action=advance)
# Put a schema first for the whole team (after in-flight work; one schema per call):
databricks bundle run job_08_conductor -t dev \
  --params pin_action=add,pin_scope=<catalog.schema>,pin_reason="<why>"
databricks bundle run job_08_conductor -t dev --params pin_action=clear
```

## Dry-run defaults and the convert gates

- `confirm_execute=false` is the dry-run default on the executor stages `03c_freeze`,
  `03d_lease_ownership`, `05b_unfreeze_verify`, `08_reshare`, `08b_enable_compat`, and
  `08c_enable_optimization`. They
  plan, capture prior state, and persist the exact statements, but call no API. Set
  `confirm_execute=true` to act. This never authorizes VACUUM.
- `04_convert` re-enforces its gates. `require_pre_convert_actions_cleared`,
  `require_compaction_frozen`, `require_streams_stopped`, `require_writers_stopped`,
  `require_owning_workspace`, and `require_ownership_leased` all default `true`; the convert
  fails closed on a gap regardless of how it was launched. Each gate is described in the
  [operational runbook](../backend/docs/operations/runbook.md) under "Safety gates".
- `03d_lease_ownership` is app-bound (and Jobs UI / CLI runnable). It took the resource slot
  freed by folding the source scan into the profiler discovery chunk, so the app sits at 19 jobs
  + 1 warehouse = 20, exactly at the app-resource cap; the convert-permission gate is visible in
  the app.

The authoritative parameter reference (every parameter, default, selector rule, gate, and
side effect) is [`backend/docs/contracts/jobs.md`](../backend/docs/contracts/jobs.md). Do not
rely on this page for exact defaults; it summarizes them.
