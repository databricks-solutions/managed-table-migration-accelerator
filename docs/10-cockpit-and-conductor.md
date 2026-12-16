# 10 - Cockpit and conductor

Once the estate is profiled and planned, the **conductor** recommends, the
**operator** approves, and the **cockpit** launches supported jobs. Only the
conversion worker runs `SET MANAGED`. For rollback and cleanup, the cockpit
directs you to Jobs without starting a run.
This page covers that loop plus the runbook and digest trust surfaces. It also describes the
**app-free bulk cockpit** for driving a parallel-safe *batch* of waves.

> **Convert (`09` and `11e`).** Both `confirm_convert` and `confirm_vacuum_window`
> default to `false`. The cockpit sends the compaction confirmation to the job, so first check
> that compaction is paused. Separately, confirm the VACUUM window only if, for every selected
> table across **all clients**, no VACUUM ran during the lookback (default 120 minutes) and
> none is active or scheduled through conversion. A human must explicitly set both widgets to
> `true` to launch. This neither runs nor authorizes VACUUM.
>
> A GO verdict or printed command cannot replace the scope review or consent. `04` blocks a recorded
> VACUUM, a history error or an incomplete scan. Even a complete scan with no recorded hit
> requires verified current maintenance suspension and the human confirmation. The audit
> records client logging as `UNVERIFIED`.

**Using the app instead?** On a compatible deployment, [review one wave or one
complete parallel batch](./12-using-the-app.md#conversion-preflight). The browser
requires its own review and both maintenance confirmations. Cockpit approvals do
not carry over. Live non-production qualification is still required.

## Read the conductor disposition

`job_08_conductor` publishes one estate decision in `migration_next_actions`
(`scope_key='*'`). Start with the **unique newest** `as_of`, then check its
`snapshot_id`, `evidence_complete=true`, current `plan_run_id` (null only
without a plan), membership and inventory. A newer profile or manifest change
invalidates the recommendation. Missing, tied, stale, legacy, unreadable or
inconsistent evidence means **`UNKNOWN`**. Stop, inspect the control plane and
refresh `08`. Never fall back to an older row, command or different scope.

Read `disposition` and **all** `remaining_reasons` (JSON) before `next_step_kind`:

- `NOT_ASSESSED`: profile first, then refresh `08`. `EMPTY`: assessment proved
  there are no active tables. Neither is a finished migration.
- `NEEDS_PLAN`: eligible unplanned work needs planning. Held tables alone
  need review, not repeated planning.
- `ACTIVE`: review the published step and wave. A recommendation is not approval.
- `REVIEW`: inspect holds, manual work, rollback, streaming or recovery reasons.
  Reassess rolled-back tables. For `RECOVERY`, an owner or an interrupted
  operation, inspect the original run, live state and audit. Never follow a
  legacy `resume` command or start another job to recover missing evidence.
- `FINISHED`: only this disposition proves completion for the requested scope.
  `plan_finished` covers the plan alone: one finished wave and four held tables
  can mean `plan_finished=true` and estate `REVIEW`. A rounded 100%, `done`,
  a green job or an empty queue is insufficient.

On [Migration](./12-using-the-app.md#read-the-guided-status), **Refresh status**
only rereads results. **Recompute recommendation**, when offered, starts `08`
after confirmation. It neither rescans nor replans. Check **Needs attention**
for held tables and unresolved work even when the plan is finished.

### One schema at a time, and team priorities

For `09` with `target_schema=<catalog.schema>` or `mtm_get_next_step(target=…)`,
require exactly one `migration_next_actions_by_scope` row for that `scope_key`
with its own complete evidence and the estate's **same** `snapshot_id`, `as_of`
and `plan_run_id` (including matching nulls). A missing focus row means
`UNKNOWN`, not permission to use the estate pick.

**Team priorities** (`focus.resolve_with_pins`) are an ordered list of pinned schemas. The estate
pick considers eligible pins after work already in flight. Pins change order, not gates.
A blocked / held / unplanned / orphaned pin is skipped (its status is on `focus_pins`); a pin clears
itself when its scope finishes. Change them with `job_08_conductor`
`pin_action=add|remove|move|clear` (one schema per call in `pin_scope`; `add` needs `pin_reason`,
`move` needs `pin_rank`), from the app's Team priorities panel, or Genie Code's
`mtm_set_focus_pins`. For example:

```bash
databricks bundle run job_08_conductor -t dev \
  --params pin_action=add,pin_scope=<catalog.schema>,pin_reason="<why first>"
databricks bundle run job_08_conductor -t dev --params pin_action=move,pin_scope=<catalog.schema>,pin_rank=1
```

### One wave end to end

The conductor walks **one wave through its whole journey** before it moves to the next:

```
dry-run → [freeze] → [authorize] → convert → validate → [unfreeze] → [re-share] → [compat] → [optimize] → next wave
```

Bracketed steps apply only when owed. Check unfinished work before starting
another wave. `include_streaming` controls starting a streaming conversion;
it never removes outstanding `VALIDATION` or `PENDING_RESTART` work.

This is **recommendation order only**. No convert gate reads it, and an operator can still select
another wave in `job_04_convert`. Finish steps are never excluded by `include_streaming`,
because a converted streaming wave still owes its restarts.

What counts as a finish step:

- `unfreeze` when a real (`dry_run=false`) freeze left restore work open. A preview
  alone requires no restore. [Inspect pending pauses and restarts](./12-using-the-app.md#inspect-workload-changes)
  with the workload owner. An empty action queue does not prove a restart.
- `reshare` / `compat` while an `OPEN` / `IN_PROGRESS` `RESHARE_D2D` / `ENABLE_COMPAT` action is
  open. One the tool cannot close (no attributable share, no Compat location chosen yet) can be
  set aside with `08` / `08b` `finish_action=defer` and a reason: it becomes `DEFERRED`, stops
  holding the wave, stays in `migration_runbook`, and `finish_action=reopen` brings it back.
- "Turn on liquid clustering" (`08c`, step kind `optimize`) while `wave_status.optimize_pending`
  (a member's `table_manifest.optimize_run_at` is NULL). In the app, **Review optimization**
  presents the choices. A preview does not finish the step. An executed skip records
  the decision without enabling clustering. Check failures and manual work separately. See
  [Post-convert maintenance policy](./08c-post-convert-maintenance.md).

`ENABLE_PREDICTIVE_OPTIMIZATION`, `ENABLE_AUTO_LIQUID`, `RETIRE_MAINTENANCE_JOB`
and `RESTORE_OWNERSHIP` are non-holding advisories. Valid deferrals remain
visible in the runbook. Never infer completion
from `open_post_convert_holding` alone: a restart or optimization may still be owed.

### Routing a wave that is waiting on actions

A data-ready wave in `AWAITING_ACTIONS` is never reported as `done`. `wave_status` splits its open
pre-convert work into `open_pre_convert_auto` and `open_pre_convert_manual` (mirroring
`executor.freeze_op_for_action`), so the conductor routes auto-freezable work to `freeze` (`03c`),
an open `LEASE_OWNERSHIP` action to `lease` (Authorize, `03d`), and manual-only work to `actions`
(resolve the action by hand), rather than dead-ending a manual OPTIMIZE on Freeze. A wave held
only by an open `LEASE_OWNERSHIP` action (for example a grant `03d` applied but could not verify)
routes to `lease`, never `actions`.

Separately, a READY wave (`dry_run_ok>0`) with `wave_status.open_lease>0` (tables still to convert
whose latest `convert_authority` verdict is not `AUTHORIZED`) recommends `lease` before `convert`.
The conductor re-checks the verdicts as the convert identity with the same rule the `04_convert`
gate enforces, so the recommendation matches the gate. When the identity is already authorized,
`open_lease` is `0` and the conductor recommends `convert` directly; otherwise the directive names
what is missing. The app does not offer a `require_ownership_leased=false` override.
Review the recorded grants and verify the job identity before approving any change. See
[Convert permissions and Authorize](./07b-convert-permissions.md).

The conductor writes one **append-only** row to `migration_next_actions` carrying the step, its
full implications (mutation, reversibility, ETA + max downtime, blast radius, post-actions), a
prior-activity narrative (`build_activity_summary`), and a command where appropriate.
There is no executable conversion command. The dashboard's **Next action** page
is read-only; verify the current decision before acting.

The conductor's schedule is set by the `conductor_schedule_cron` bundle variable (paused by
default). `cockpit_default_include_streaming` (default `false`) controls streaming
recommendations in the deployed conductor. It does not set the interactive `09`
widget or approve a streaming conversion.

## The gated campaign: the headless sequencer

`job_10_campaign` prepares **one** `target_schema` and then stops. It chains four tasks:
`resolve` (turn the schema into dry-run filters), `dry_run` (`03`, advancing passing tables to
`DRY_RUN_OK`), `conductor` (refresh the recommendation), and `decide`, which prints GO / NO-GO
and a reason. GO means ready for individual review. It never converts or grants approval.
Use it for a headless or scheduled "prep the next schema" run, and the cockpit for the
human decide-and-launch step:

|  | `job_10_campaign` | `09_cockpit.py` |
|---|---|---|
| Type | Deployed Workflow job | Interactive notebook |
| Runs how | CLI, Jobs UI, schedule, or launched by the cockpit | A human, attached to compute |
| Mutates tables? | No (stops before convert) | No (only `jobs.run_now`) |
| Triggers convert? | Never | Yes, the deliberate step |
| Best for | Headless "prep next schema" | Human decide, click, and watch |

The division holds across the control plane: the stage jobs are the only mutators, the conductor
is the brain, the campaign is the gated sequencer, and the cockpit is the launcher.

## The cockpit: the human launcher (interactive)

`backend/notebooks/09_cockpit.py` is an interactive notebook, not a Workflow job. You open
it and "Run all" to get the briefing, then approve the recommendation:

- `action=show` (default) shows the briefing only: what has been done, where the estate is, the
  recommended next step and its full implications, and a reference legend.
- `action=advance` approves the recommendation and launches the matching deployed job via
  `jobs.run_now` (with a duplicate-trigger guard and a clickable run link). Conversion
  requires the review below. Freeze, Authorize and Unfreeze use the recommended plan and
  wave, even in estate mode. Like re-share, Compat and optimize, they **default to dry-run**
  (`confirm_execute=false`). Set `confirm_execute=true` only to execute that reversible
  step; it never approves conversion. Compat needs a location; optimize sends
  `enable_po_on_convert=true` and the wave pin. Without a verified, actionable
  recommendation `advance` launches **nothing**. Run `job_08_conductor`
  separately. Only a verified `NOT_ASSESSED` recommendation routes to `job_00_profiler`.
- `action=advanced` with a `manual=` mode covers the rare operations:
  `replan` / `rollback` / `cleanup` / `export_runbook` / `digest`. There is no
  `manual=conductor`.
  **`manual=rollback` and `manual=cleanup` print guidance only.** Neither starts a
  job, even for preview. Open `job_06_rollback` or `job_07_post_convert_cleanup`
  in Jobs and verify `mtm_recovery=cycle-v1` and the deployed definition before
  any run. Follow [Rollback and cleanup](./09-rollback-and-cleanup.md) for the
  historical impact review or separate VACUUM approval.

The cockpit never runs `SET MANAGED` inline; it only launches deployed jobs. After a launch it
shows a "Job RUNNING" status with the run link, and an "Active runs" panel echoes any stage
already in flight. `manual=replan` refuses while a wave is `IN_PROGRESS` / `CONVERTING` unless
`confirm_replan=true`; that is a courtesy, because the planner itself still refuses while any table
is `CONVERTING` (see [Wave planning](./06-wave-planning.md#when-to-re-plan)).

### Review and advance one wave

1. Leave `target_schema` blank for the estate recommendation or set it for focus mode.
   With `action=show`, **Run all**. When convert is next, inspect Cell 7:
   check the plan, wave, bucket, every member and the actionable tables. A missing
   focus recommendation never falls back to estate conversion.
2. Copy `expected_plan_run_id` and `expected_scope_digest` from that display into
   the two blank widgets. `09` sends the exact recommended ID as `wave_ids` to `04`,
   never a whole schema. This review cannot approve rollback.
   For a streaming wave also set `include_streaming=true` (default `false`).
3. Only after checking the pause and window above, set `confirm_convert=true` and
   independently `confirm_vacuum_window=true`. Set `action=advance` and **Run all**.
   `09` rereads the review, verifies the deployed job and checks the widgets again.
   If anything changed or the review is incomplete, stop and review again.
4. Check the child run in Jobs, especially after a timeout. Both interactive cockpits
   consume the window confirmation before attempting launch. Clear the review fields,
   reset confirmations to `false` and run `action=show` again before the next step.
   Never replay an uncertain launch.

### Finding the control tables and ids

Cell 1 resolves where the control tables live
before it builds any table name (`bootstrap.resolve_control_schema`), in three layers:

1. **Config handshake.** With `manifest_catalog` / `manifest_schema` left blank, it reads the
   `migration_control_config` row the profiler wrote and adopts the `catalog.schema` it records.
   It prefers a config row at the default location, else the single `migration_control_config`
   found anywhere in `information_schema`, so a non-`main` deploy still resolves.
2. **Auto-resolve.** Otherwise it searches `information_schema` for the schema holding the
   control tables and adopts the single match.
3. **Fail fast.** If nothing is found, or the search is ambiguous, it stops and says which
   `manifest_catalog` / `manifest_schema` to set.

Typing a value into either widget forces that control schema; clearing the boxes returns to
auto-resolve. A blank `dashboard_id` is resolved by matching the deployed Migration Scope
dashboard's display-name suffix, and stage job ids are resolved the same way from each job's
name tail (both tolerate the `[dev <user>]` prefix of development mode). Cell 1b then repaints the
`manifest_catalog`, `manifest_schema`, and `dashboard_id` widgets with the resolved values, so the
boxes show what the run actually used.

## The bulk cockpit: the app-free batch launcher

`backend/notebooks/11_bulk_cockpit.py` (deployed as `job_11e_bulk_cockpit`) is the bulk twin
of `09_cockpit`. Where `09_cockpit` drives one recommended wave, the bulk cockpit reflects
each batch from the current [`bulk_decisions` view](./14-bulk-convert.md#read-the-batch-decision)
and, on `action=advance`, launches the selected published step
(`batch_readiness` → `next_bulk_step`) via `jobs.run_now`: a `job_11*` job, or Authorize
(`03d`) or a finish step (`08` / `08b` / `08c`) with `batch_id`. With `batch_id` blank it marks
the recommended batch only when the view supplies one. Like `09_cockpit`, it
is read-only: the mutation lives in the launched job, and each launch is a separate,
deliberate SR11 step (nothing auto-sequences).

For [Bulk convert](./14-bulk-convert.md#the-app-free-cockpit), run `action=show`
with an explicit `batch_id`. Review every wave, including finished ones. Copy
`plan_run_id`, `batch_id` and `expected_batch_digest` from the same display into
`advance`. Both `confirm_convert` and `confirm_vacuum_window` must cover the entire
batch. Neither cockpit offers `allow_unreviewed`.

## The recommend / approve / launch loop

```mermaid
flowchart LR
  conductor["08 conductor - recommend"]
  nextact["migration_next_actions"]
  operator["Operator approves"]
  cockpit["09 cockpit - launch via run_now"]
  job["Stage job runs and enforces gates"]
  tables["Control tables change"]
  conductor --> nextact
  nextact --> operator
  operator --> cockpit
  cockpit --> job
  job --> tables
  tables --> conductor
```

These stages include a read-only `recompute_next_step` task
(`run_job_task` → `job_08_conductor`, `run_if: ALL_DONE`): `03`, `03c`, `03d`, `04`, `05`, `05b`,
`06`, `08`, `08b`, `08c`, and the bulk `11`, `11b`, `11c`, `11d` (and `02` runs a `conductor` tail).
`00` runs it only after its path-redirect opt-in task, so a normal profile never launches it.
Refresh `08` after profiling. A refresh can run after a failed worker.
[Activity](./12-using-the-app.md#inspect-a-run) shows Jobs status only. For
`04`/`11`, `05`/`11c` and `05b`/`11d`, [verify the run](./08-conversion-and-validation.md#verify-a-run)
including the final `check_outcome` task and operation receipts. `03c`, `11b`
and `06` have status-only checks. A fresh recommendation is never an operation receipt.

## The runbook: do it by hand

In the app, **Advanced → Do by hand** shows manual instructions. A listed statement
is not permission to replay an operation or skip a required review.
`backend/src/migration/runbook.py::build_runbook(...)` combines, in phase order
`PRE_CONVERT` -> `CONVERT` -> `POST_CONVERT`:

- open `migration_actions` (their `remediation_sql` / `remediation_api`),
- `freeze_ledger` `PLANNED` / `FROZEN` ops (the exact freeze statement plus the paired restore
  statement from `executor.op_statement` / `restore_statement`), and
- managed-location / dry-run **blockers** (a precise remediation per code, e.g. the exact
  `ALTER CATALOG ... SET MANAGED LOCATION` DDL).

It surfaces as the `migration_runbook` view (created by `bootstrap.ensure_control_plane`), the
Runbook table on the dashboard's **Actions & Comms** page, and a read-only export from the cockpit
(`action=advanced`, `manual=export_runbook`, `runbook_volume_path=<UC Volume dir>`) that writes
an ordered, commented `.sql` + `.md` to a UC Volume. It never executes anything. In dry-run,
`03c` / `05b` print and persist the exact statement (ledger `evidence`) instead of calling
the API.

## The digest: opt-in blocker / stale-freeze rollup

`backend/src/migration/digest.py::build_digest(...)` is a thin, off-by-default read-only rollup
for operators/on-call: what still blocks a convert (the genuinely pending, blocking
runbook entries: action/blocker sources only; freeze-ledger entries are reported separately)
and what has been frozen too long (FROZEN ledger rows older than the threshold, via
`executor.freeze_staleness`, default 72h). It is pure (no network); delivery is the cockpit
`manual=digest` mode, which prints it and optionally writes a plain-text copy to a UC Volume.
Nothing here executes or mutates.

The `migration_next_actions` and `migration_runbook` column contracts are in
[`backend/docs/contracts/control-tables.md`](../backend/docs/contracts/control-tables.md).
