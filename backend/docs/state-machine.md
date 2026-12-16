# Per-table state machine

Every row in `<manifest_catalog>.<manifest_schema>.table_manifest` carries a `state` column
that tracks where that table sits in its migration lifecycle. The state machine is owned by
`src/migration/audit.py` — the single source of truth — and re-exported through
`src/migration/eligibility.py` so notebooks can import every state from one place.

Two columns are easy to confuse. Keep them distinct in any integration:

| Column | Owner | Domain |
|---|---|---|
| `table_manifest.state` | the state machine (`audit.py`) | the 13 lifecycle states below |
| `table_manifest.eligibility` | the profiler's assessment (`eligibility.assess_eligibility`) | `ELIGIBLE`, `BLOCKED`, `NEEDS_REVIEW` |

`eligibility` is the profiler's verdict on whether a table *can* be converted;
`state` is how far along it *is*. A table can be `state='DISCOVERED'` and
`eligibility='BLOCKED'` at the same time.

`migration.lifecycle` checks the expected `state`, `state_revision` (legacy NULL compares
as zero) and `operation_id` inside each conditional Delta `MERGE`. A new claim requires
the original unowned snapshot; subsequent writes require that attempt's own ID. Each accepted write
increments the revision, even when the state is unchanged. `last_operation_id` is
stamped only on terminal publication or release for conditional readback; it proves
neither ownership nor a table effect. A lifecycle claim does not grant Unity Catalog rights.

`conversion_cycle_id` identifies a conversion of one table, not a worker or a wave.
`04` records the same UC `table_id` around the original EXTERNAL snapshot, before
dispatch and at MANAGED verification. It publishes the cycle with `CONVERTING`
and stores both IDs in the audit. The pointer survives rollback; reconversion
starts a new cycle. An old plan, a same-name replacement or an observation that
the table is MANAGED cannot substitute for [matching intent and success](./contracts/control-tables.md#conversion-proof-and-deadlines).

`04` requires one stable Delta version across the snapshot read and until dispatch.
Both `04` and `06` read back the persisted audit rows before advancing fresh work,
again before dispatch and before publishing success. Missing, duplicate or changed
receipts stop progress. `06` checks claims and outcomes in the same audit snapshot.

For a proven cycle, `UNSET` is possible only **before** intent start + 336 hours;
VACUUM only **after** success end + 336 hours. Both use elapsed UTC time.
Equality, the interval between those cutoffs and invalid bounds allow neither.
This conservative accelerator policy governs new commands, not the completion
of already verified bookkeeping.

A third dimension is **ownership**, tracked in `ownership_ledger`, not in `state`.
`ALTER TABLE ... SET MANAGED` must run as the job's `run_as` (by default the deployer), which
needs the convert privileges (USE CATALOG, USE SCHEMA, OWNER or MANAGE, and SELECT + MODIFY unless
it owns the table). `job_03d_lease_ownership` (Authorize) grants the ones it is missing where it
can; they are **held through convert, validate, and the entire 14-day rollback window**, and
eligible for confirmed revocation by `job_07_post_convert_cleanup` only when all
dependencies are unclaimed, `CLEANED` or `ROLLED_BACK`, and in scope. Convert
permission is orthogonal to `state` — it is **not** a lifecycle state; each grant moves on its own
`ownership_ledger` track, `PLANNED → GRANTED → REVOKED`. Legacy `LEASED` rows
lack immutable UC table identity and remain open for manual review. `RESTORED`
is historical only. For installer grants, the installer records `REVOKED` and
a later in-scope `07` reconciles the action; the installer never writes actions.

## The 13 states

| State | Meaning |
|---|---|
| `DISCOVERED` | The profiler has inserted the row. Signals may still be filling in. |
| `ASSESSED` | Assessment complete; declared in the machine as a re-entry point after rollback or unblocking. |
| `ELIGIBLE` | Passed assessment; declared in the machine as a re-entry point. |
| `BLOCKED` | A blocker prevents conversion (see `blockers`). Correct a known pre-check refusal before a fresh dry run. Inspect legacy operation failures first. |
| `DRY_RUN_OK` | Every dry-run gating check passed. The only normal entry point to conversion. |
| `CONVERTING` | Conversion intent recorded; the command may not have started, or the live result may be ahead of the manifest. |
| `CONVERTED` | Conversion succeeded. Rollback requires a proven current cycle and an open window. |
| `VALIDATED` | No validation check failed. Warnings, including an unverified stream restart, may remain. |
| `ROLLING_BACK` | Rollback intent recorded; dispatch, verification or follow-up bookkeeping may be incomplete. |
| `ROLLED_BACK` | Rollback succeeded; the table is EXTERNAL again and can re-enter the pipeline. |
| `CONVERTED_EXTERNAL` | The profiler observed a live `MANAGED` table from an external-side state. Counts as migrated; this observation is not the tool's conversion success or proof of a rollback window. |
| `DROPPED` | The reconcile pass proved the table gone via a positive `NOT_FOUND` probe (dropped/renamed away). Left the active universe. |
| `CLEANED` | Terminal. Stage 07 published a successful post-window `VACUUM`. A PO skip alone does not set this state. |

`CONVERTED_EXTERNAL` and `DROPPED` are written only by the `job_00_profiler` **reconcile pass**
on **proven positive evidence** — a live `table_type = 'MANAGED'`, or a positive
`TABLE_OR_VIEW_NOT_FOUND` probe. Mere absence from a listing is never proof: it stays in the
`stale_manifest` view (honest degrade). See the reconcile pass in "Which stage effects each
transition" below.

## Legal transitions

Exactly as declared in `audit._TRANSITIONS`:

| From | Allowed to |
|---|---|
| `DISCOVERED` | `ASSESSED`, `ELIGIBLE`, `DRY_RUN_OK`, `BLOCKED`, `CONVERTED_EXTERNAL`, `DROPPED` |
| `ASSESSED` | `ELIGIBLE`, `DRY_RUN_OK`, `BLOCKED`, `CONVERTED_EXTERNAL`, `DROPPED` |
| `ELIGIBLE` | `DRY_RUN_OK`, `BLOCKED`, `CONVERTING`, `CONVERTED_EXTERNAL`, `DROPPED` |
| `DRY_RUN_OK` | `CONVERTING`, `BLOCKED`, `CONVERTED_EXTERNAL`, `DROPPED` |
| `CONVERTING` | `CONVERTED`, `BLOCKED`, `DROPPED` |
| `CONVERTED` | `VALIDATED`, `ROLLING_BACK`, `BLOCKED`, `ASSESSED`, `DROPPED` |
| `VALIDATED` | `ROLLING_BACK`, `CLEANED`, `ASSESSED`, `DROPPED` |
| `ROLLING_BACK` | `ROLLED_BACK`, `BLOCKED`, `DROPPED` |
| `ROLLED_BACK` | `ASSESSED`, `ELIGIBLE`, `DRY_RUN_OK`, `BLOCKED`, `CONVERTED_EXTERNAL`, `DROPPED` |
| `BLOCKED` | `ASSESSED`, `ELIGIBLE`, `DRY_RUN_OK`, `CONVERTED_EXTERNAL`, `DROPPED` |
| `CONVERTED_EXTERNAL` | `VALIDATED`, `BLOCKED`, `DROPPED` |
| `DROPPED` | `DISCOVERED`, `ASSESSED` |
| `CLEANED` | *(terminal — empty set)* |

**The graph is not a dispatch policy.** `audit.is_valid_transition` also allows
self-transitions and unknown starting states, but each stage restricts its own inputs
and outputs. For example, `04` requires `DRY_RUN_OK` even though the graph includes
`ELIGIBLE → CONVERTING`. The older edges from intermediate states to `BLOCKED` do not
describe failed calls: an uncertain operation retains its intermediate state and owner.

The profiler reconciles only unclaimed external-side states (including `ROLLED_BACK`)
and `CONVERTED`/`VALIDATED`. A proven out-of-band rollback returns the latter to
`ASSESSED`. The profiler never adopts `CONVERTING` or `ROLLING_BACK`, even with a
legacy NULL owner. `04` finding an already-MANAGED target stops the wave before
dispatch; it does not manufacture `CONVERT/SUCCESS`.

## Which stage effects each transition

| Stage (job / notebook) | Writes `state` | Notes |
|---|---|---|
| `job_00_profiler` / `00_profiler.py` | `DISCOVERED` **on INSERT only** | `merge_manifest_rows` only inserts unseen keys. A claimed reassessment of existing rows can update `eligibility` and `blockers` without resetting `state`. |
| `job_00_profiler` **reconcile pass** (gated by `reconcile_lifecycle`, default true) | `CONVERTED_EXTERNAL`, `DROPPED`, or out-of-band-rollback `→ ASSESSED` | Requires positive live evidence and workspace ownership. Records `RECONCILE` before conditional publication under its own claim. |
| `job_01_source_scan` / `01_source_scan.py`, `01b_path_redirect_optin.py` | — | Claim affected rows before publishing path evidence or decisions, including changes to eligibility and blockers. |
| `job_02_wave_planner` / `02_wave_planner.py` | — | Claims the original manifest snapshot, including non-candidates, before replacing `wave_plan` / `comms_feed` and rebuilding the progress views. |
| `job_03_dry_run` / `03_dry_run.py` | `DRY_RUN_OK` or `BLOCKED` | Accepts the verdict and `dry_run_operation_id` together, replacing only dry-run-owned blockers. Eligible `ROLLED_BACK` rows can be checked again. |
| `job_03b_compaction_scan` | — | Read-only rescan + action-queue refresh. |
| `job_03c_freeze` | — | Claims physical resources, records freeze intent and verifies suspension; never writes table `state`. |
| `job_03d_lease_ownership` | — | Records grants in `ownership_ledger` and closes verified `LEASE_OWNERSHIP` actions, never writes `state`. |
| `job_04_convert` / `04_convert.py` | `DRY_RUN_OK` → `CONVERTING` → `CONVERTED` | A failed table pre-check can instead set `BLOCKED` before dispatch. A failed or unverified `SET MANAGED` stays claimed in `CONVERTING`. |
| `job_05_validate` / `05_validate.py` | `VALIDATED` if no `FAIL` | Selects `CONVERTED` and checks the proven original snapshot and current UC identity. A failed check keeps `CONVERTED` and sets `validation_failed`. Both outcomes publish `validation_operation_id`. |
| `job_05b_unfreeze_verify` | — | Verifies pending work and restores complete unpinned groups under `prefer_po`; never writes table `state`. |
| `job_06_rollback` / `06_rollback.py` | Normally `CONVERTED` or `VALIDATED` → `ROLLING_BACK` → `ROLLED_BACK` | Blank digest previews only. Expired members are not claimed. A late refusal, failed or unverified `UNSET` or incomplete restore can leave `ROLLING_BACK` claimed. See recovery below. |
| `job_07_post_convert_cleanup` | `VALIDATED` → `CLEANED` | Only verified post-window cleanup with `confirm_vacuum=true`. `confirm_execute` separately gates Authorize revocation only. Installer readiness and action reconciliation require neither approval. No permission change advances table state. |
| `job_08c_enable_optimization` | — | Conditional optimization stamps; failed tables remain claimed for inspection. |
| `job_10_campaign`, `job_11_bulk_convert`, `job_11c_bulk_validate` | Same as `03`, `04`, `05` respectively | Reuse the stage notebooks and their claim rules. |
| `job_08_conductor`, `job_08_reshare`, `job_08b_enable_compat`, `09_cockpit` | — | Never write `state` directly. |

## Deliberate single-table recovery

`06` is the only recovery entry here. Preview one exact `full_name` with its
`recover_operation_id`. Review all evidence before resubmitting the same selector
with `expected_recovery_digest` and a reason. `RECOVERY_PENDING` is provisional:
the job proves the original Jobs worker has terminated, checks the exact claim,
revision, audit and live object, then audits and conditionally exchanges that
snapshot for a new owner. This is not a general transition out of `BLOCKED`.

- `RECONCILE_CONVERT`: finish a proven success in `CONVERTING` or an exactly
  attributable `VERIFICATION_FAILED` block as `CONVERTED`. Keep the original
  snapshot and timestamps. No `SET` or `UNSET`.
- `FINISH_ROLLBACK`: matching live EXTERNAL after rollback intent allows
  outstanding exact restore, finalize reversal and publication without another
  `UNSET`, even after expiry.
- `RETRY_ROLLBACK`: still MANAGED with no success requires fresh gates, authority,
  stream quiescence, in-window approval and a new intent. The inspected rollback
  may have stopped between intent and advance, or at a proven `rollback_failed`
  block. A missing intent, ambiguous prior attempt or unrelated block stays manual.

See [review and recovery](./contracts/jobs.md#review-and-recovery). An uncertain
VACUUM is **not** recoverable through `06`; retain the `VALIDATED` claim for inspection.

## Workload state is separate

`freeze_ledger.status` describes a logical obligation, not a table. All roles of
one workspace job share a physical `migration_resource_claims` row. Pipelines
have their own namespace and schema PO is shared across the control estate.

- `PLANNED` is a preview, never a claim. An executed `03c` records the immutable
  original configuration and `FREEZE_PENDING` before dispatch. Only verified
  suspension advances to `FROZEN`. Each dependent `04` holds its own pin;
  a pin, active dependent operation or ambiguous owner prevents restoration.
- `05b` can also restore after a refused conversion. It verifies pending freeze
  work first, then records a distinct owner and `RESTORE_PENDING` before the
  forward restore. Only verification yields `UNFROZEN`. A later freeze is a
  new cycle, not a retry of the original effect.
- `06` alone can restore exactly, from `FROZEN` or a same-cycle `UNFROZEN`
  through `RESTORE_PENDING` to ledger `ROLLED_BACK`. It must hold the affected
  tables in `ROLLING_BACK` and verify their EXTERNAL results. It cannot widen
  the rollback to complete a shared group. A `ROLLBACK/SUCCESS` audit can
  precede unresolved workload work and terminal manifest publication.
  Match `evidence.conversion_cycles` to the table's proven cycle, object and
  conversion operation. An earlier `05b` restart is not a post-rollback restart.
  Reverse only verified same-cycle `08c` changes with matching live state.

Pending effects need verification, not replay. Inspect the original Jobs run,
audit, ledger, actions, physical owner and pins together. A terminal ledger write
can precede claim closeout. No timer, legacy status, manual action closure or
`VALIDATED` table proves release or a stream restart. See the
[freeze recovery procedure](../../docs/07-freeze-bracket.md#recover-an-interrupted-bracket).

## Audit trail

Correlate append-only `audit_log` events by `full_name` and `operation_id`. A
`LIFECYCLE_CLAIM/STARTED` row is a request, not an acquired claim; `SKIPPED` records
a refusal. The manifest, not an audit phase, identifies the current owner.

Other `action` values include `CONVERT`, `ROLLBACK`, `CLEANUP`, `VALIDATE`, `RECONCILE`, `FREEZE`, `UNFREEZE`,
`STOP_STREAM`, `RESTART_STREAM`, `RESHARE`, `ENABLE_COMPAT`, `LEASE_OWNERSHIP`,
`RESTORE_OWNERSHIP`, `DEFER_ACTION`, `REOPEN_ACTION`. `DEFER_ACTION` / `REOPEN_ACTION` record
`08`/`08b` `finish_action=defer`/`reopen`; `03c` also uses `REOPEN_ACTION` to
reactivate a completed bracket after a verified restore. These events precede
the action status change and never change `state`. `RECONCILE` is the out-of-band reconcile pass's state flip (evidence-backed,
not a mutation this tooling performed) — `phase=SUCCESS` for `CONVERTED_EXTERNAL`/rollback,
`phase=SKIPPED` for `DROPPED`. `06` also writes `RECONCILE/SUCCESS` for observed
recovery without dispatch. Neither observation is a new `CONVERT/SUCCESS`.

`phase` values: `STARTED`, `SUCCESS`, `FAILED`, `SKIPPED`.

**Fresh effect ordering:** confirm the complete claim → append stage intent (`STARTED`) →
publish `CONVERTING` or `ROLLING_BACK` → recheck ownership and consume one dispatch
per table → append the outcome → conditionally publish success and release. `07` keeps
`VALIDATED` while claiming a `VACUUM`; an uncertain failure retains that owner. These
are separate writes, not a transaction. An audit row can precede a crash at any boundary.

**Check ordering:** `03` and `05` append `VALIDATE` evidence, accept the stage pointer
and verdict under the claim, project the cache by `MERGE`, then release. See the
[accepted-check contract](./contracts/control-tables.md#accepted-checks).

## Operation outcomes are not table states

`04`/`11`, `05`/`11c` and `05b`/`11d` persist [immutable operation
receipts](./contracts/control-tables.md#operation-receipts). The selector records
`EXPECTED` before dispatch. Each actual task attempt declares `STARTED`, records
target `RESULT`s with validation `CHECK` or restore `VERIFICATION` evidence,
then publishes `COMPLETE`. `RUN` binds the entire set to the selector and
stage, not the last worker. These are receipt kinds, not `audit_log.phase`
values or transitions in `table_manifest`.

- A mixed run can be `PARTIAL` while individual successful tables stay
  `CONVERTED`. Refusing every target is `REFUSED`, not `NO_OP`. Absent or
  conflicting proof is `UNKNOWN`; do not infer rollback or replay a change.
- An accepted validation `FAIL` leaves the table `CONVERTED` and fails the
  worker after publication. A warning can coexist with `VALIDATED` and an
  outstanding restart. Only verified restoration discharges that obligation.
- The read-only [final leaf](./contracts/jobs.md#operation-outcomes) checks
  substantive tasks and refresh, plus the run evidence for these six jobs.
  `03c`, `11b` and `06` check task status only. A successful refresh cannot clear a failed
  operation, and a failed refresh cannot undo committed work.

## Reading state safely from outside

- Treat an interrupted owner or an unowned intermediate state as
  [inspection required](../../docs/08-conversion-and-validation.md#inspect-an-interrupted-operation).
  No timer, `resume` recommendation or job retry authorizes takeover.
- Use `migration_progress` and `wave_status` for counts. For action read the
  [current estate or scope publication](./integration/control-tables.md#migration_next_actions)
  or the [bulk decision](./integration/control-tables.md#bulk_decisions-view).
  `plan_finished` can coexist with held or unplanned tables. `FINISHED`
  requires exact completion; `EMPTY` requires a proved empty inventory.
  A missing, stale or incomplete observation is `UNKNOWN`. Neither a rounded
  percentage nor a data-only state establishes that all obligations are closed.
- `state` alone does not tell you whether a table is *safe* to convert. The open
  pre-convert action queue and the managed-location gate are separate conditions. See
  [reference/action-queue.md](./reference/action-queue.md) and
  [operations/runbook.md](./operations/runbook.md#safety-gates).
- **Never write `state` from an external system.** State transitions are effected by the
  stages that perform the corresponding mutation, together with their audit rows. The only
  columns an external control plane may write are the operator-owned columns on
  `migration_actions` —
  see [external-control-plane.md](./integration/external-control-plane.md#3-the-safe-write-contract).
