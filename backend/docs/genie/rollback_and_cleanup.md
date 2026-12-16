# Rollback and Cleanup — The 14-Day Window and What Happens to the Old Data

A conversion is reversible, but only for 14 days: while the old external-location data still
exists, `UNSET MANAGED` returns the table to EXTERNAL; after that the old data is removed and the
conversion is permanent. This document answers how long a rollback is possible and how it works,
what a rollback restores (the pre-migration maintenance state, the Predictive Optimization and
liquid clustering the finish step turned on), what happens at day 14 (Predictive Optimization's
automatic delete or the cleanup VACUUM), how the convert grants are revoked at cleanup, why VACUUM
must never run inside the window, and what happens to data written while a rolled-back table was
MANAGED. It is read-only guidance: the Agent explains these operations; a human runs them from the
deployed jobs.

## The 14-day window

Use the current manifest cycle's unique conversion intent and success for the
same UC table ID and original Delta snapshot. Rollback requires UTC time **before**
intent start + 336 hours. VACUUM requires **after** verified success end + 336
hours. Neither is allowed at equality, in the gap or with ambiguous evidence.
Verify the `mtm_recovery: cycle-v1` deployment before previewing either job.

## Rolling back a table or a wave

Rollback (`job_06_rollback`) reverses a conversion by issuing:

```sql
ALTER TABLE <catalog>.<schema>.<table> UNSET MANAGED;
```

- **Manual only.** A blank `expected_recovery_digest` previews only. Review every
  member, then supply the proposed digest and a reason with the same selector.
- **Selector.** One table (`full_name`) or one wave (`plan_run_id` + `wave_id`), never both.
  A wave rollback derives its targets from the recorded **conversion history**
  — the audit rows of tables that actually converted under that pin — not from the current plan,
  so a re-plan cannot misdirect it.
- **Preconditions.** Fresh rollback requires an unclaimed `CONVERTED` or `VALIDATED`
  table, matching live identity and authority, stopped streams, an open rollback
  window and Serverless or DBR 17.3 LTS+ (see
  [Platform reference](platform_reference.md)). By default it refuses, before any `UNSET MANAGED`,
  to act on a table whose catalog another workspace owns (`require_owning_workspace=true`;
  `owning_workspace` asserts this workspace owns it), because an `UNSET MANAGED` from a non-owning
  workspace is as dangerous as the convert.
- **Partial outcomes.** The job reads back unique receipts and compares claims and
  prior history in one audit snapshot at each check. A wave can partly roll back.
  If a claim remains, inspect the worker and live object. Never replay blindly.
  Explicit recovery requires one table and the interrupted `recover_operation_id`
  on both runs. A verified EXTERNAL rollback can finish without another `UNSET`;
  retry on MANAGED requires fresh consent and all gates.
- **After it.** The table is `ROLLED_BACK` (EXTERNAL again). Rollback clears the table's
  clustering-step stamp (`optimize_run_at`, `optimize_po_declined`), so a re-conversion is offered
  that step again. Converting it again is not an automatic inverse: it goes through a new dry run
  and convert after reassessment.

## What rollback restores

Rollback returns a table to its **exact pre-migration posture**, not just to EXTERNAL. Unfreeze is
forward-only; exact restore belongs to rollback.

**The maintenance state the pre-convert pause changed** (`restore_prior_state=true`, the default).
After a successful `UNSET MANAGED`, rollback re-applies the exact reverse of what the freeze
recorded in `freeze_ledger`: it resumes a paused OPTIMIZE or writer job only if it was unpaused
before, re-enables Predictive Optimization only if it was on, and restarts stopped streams and
pipelines from their checkpoints. Each restore is verified; a verified one stamps the ledger row
`ROLLED_BACK` and retires the paired freeze and unfreeze items, so a rolled-back table shows no
stale pause work in the runbook and a later unfreeze skips it. It touches reversible metadata only —
never a checkpoint, never VACUUM. With `restore_prior_state=false` it only prints the checklist.

**The finish-step changes** (`reconcile_finalize=true`, the default). The clustering step can leave
two one-way changes on a table, and rollback reverses each one independently, only where the audit
trail proves the step applied it and the live table still shows it:

- **Predictive Optimization.** If the step turned PO on for the table (an `ALTER TABLE … ENABLE
  PREDICTIVE OPTIMIZATION` it ran because PO read off), rollback runs `DISABLE PREDICTIVE
  OPTIMIZATION`. PO that was on only by *inheritance* (nothing changed per table) needs no undo, and
  it never hides the clustering reversal.
- **Liquid clustering.** Rollback restores the layout the step **recorded before acting**: the
  `ENABLE_AUTO_LIQUID` audit row's `from_state` for the proven current cycle.
  - No clustering before (a ZORDERed table included, since ZORDER is not clustering) →
    `ALTER TABLE … CLUSTER BY NONE`.
  - Manual clustering keys before (switched to AUTO by the step) → `ALTER TABLE … CLUSTER BY
    (<prior keys>)`, restoring exactly those keys.
  - A failed ZORDER pair whose keys were left behind → those keys are removed too.
  - Partitioned or already on AUTO before, or a live layout that cannot be read → **manual**, left
    for a human (fail-closed).
  - Missing or conflicting cycle evidence requires inspection. A profiler snapshot
    alone cannot authorize reversal.

  A clustering reversal is **verified by a live re-read**: AUTO off and exactly the expected keys.
  `CLUSTER BY NONE` does not remove the `clustering`, `domainMetadata` and `rowTracking` table
  features clustering added.

Both reversals are metadata-only (no data rewrite or delete). Verified reversals mark the paired
`ENABLE_*` items obsolete; unresolved work can leave the table `ROLLING_BACK`. Set
`reconcile_finalize=false` to leave those changes in place. How the step chose each table's
clustering is in [Finish steps](finish_steps.md).

## Day-14 cleanup: how the old data goes away

After a conversion the table's data lives at its managed location, but the old external-location
copy remains through the window. It is removed one of two ways, depending on Predictive
Optimization:

- **Predictive Optimization is on.** It **auto-deletes** the old external-location data roughly 14
  days after the conversion. Nothing needs to be scheduled.
- **Predictive Optimization is off.** There is no automatic delete, so the cleanup stage
  (`job_07_post_convert_cleanup`) runs a VACUUM to remove the old data once the window has closed.

Run now requires one exact `full_name`. Estate scope requires a blank name,
`allow_estate_cleanup=true` and a verified scheduled run, not a repair. The
daily 09:00 America/Chicago schedule is paused by default. `max_tables` (default
50) covers all work. `confirm_vacuum=true` is required even on a schedule.
VACUUM needs an unclaimed `VALIDATED` table past the later deadline, the same
MANAGED object and live PO off with no unresolved freeze. There is no force
option. Verified cleanup publishes `CLEANED`. An uncertain outcome fails the run
and can retain the claim; inspect it instead of retrying.

## Revoking the convert grants at cleanup

Cleanup also closes the **Authorize** step. When the convert identity was missing a privilege it
could grant itself, Authorize granted it and recorded a `GRANT` row with `added=true` in
`ownership_ledger` (how Authorize works is in [Stages and gates](stages_and_gates.md)). Those grants
are held through convert, validate and the whole window, because an in-window rollback needs the
same permission, so they are revoked only once a table is `CLEANED` or `ROLLED_BACK`. Ownership
never changes, so there is no owner to restore.

- The revoke has its own `confirm_execute` (default `false`, a dry run that prints the exact
  `REVOKE`s), independent of the VACUUM.
- It revokes **only** what Authorize added; a privilege the identity held before is never revoked.
- Every covered table must be unclaimed, `CLEANED` or `ROLLED_BACK` and within
  scope and budget, including tables without their own grant rows.
- Each revoke is audited first (`REVOKE_PRIVILEGE`), verified with `SHOW GRANTS`, and only then flips
  the ledger `GRANTED → REVOKED`. An unverified revoke stays `GRANTED` and fails the run.
- The installer separately revokes installer `MANAGE` and records it in the ledger.
  A later `07` reconciles the matching reminder within scope, even with both approvals off.
- Legacy `LEASED` rows lack immutable UC table IDs. The name and recorded owners
  cannot prove which object was leased. `07` leaves these leases and their
  `RESTORE_OWNERSHIP` actions open for manual review; it never transfers ownership.

## The one rule: never VACUUM inside the 14-day window

This is the sharpest safety rule in the migration: **never run `VACUUM` inside the 14-day rollback
window.** VACUUM removes the old data files, and removing them is exactly what makes rollback
impossible. The tooling enforces it — cleanup only touches tables past the window, and no stage ever
runs an ad-hoc VACUUM — and you must not work around it by running VACUUM by hand. The question that
decides whether VACUUM is allowed at all is timing: "is this table still inside its window?". The
post-window VACUUM itself needs the same runtime as `SET MANAGED` (see
[Platform reference](platform_reference.md)).

## Abandoned data after a rollback

When a table is rolled back with `UNSET MANAGED`, it returns to being external, but data written
under the **managed** location while it was MANAGED can be left behind as abandoned data. That data
is cleaned up as a separate, deliberate step; the rollback does not delete it implicitly. As with all
cleanup, data is removed only once it is safe, and never in a way that would compromise an open
rollback window.

## Epistemic rule

The facts behind these decisions — whether PO is on, when a table converted, whether it is still
inside its window — are facts to confirm, not assume. An unknown or absent PO state is **not** "safe
to VACUUM"; when in doubt about a table's window or PO state, treat it as still protected and do not
VACUUM. A rollback reversal the live re-read cannot confirm is surfaced as manual, not reported as
done. Absence of evidence is never a licence to delete.

## Related documents

- [Finish steps](finish_steps.md) — the unfreeze, Predictive Optimization and clustering changes rollback reverses.
- [Freeze, streams and writers](freeze_streams_and_writers.md) — what the pre-convert pause records in `freeze_ledger`.
- [Stages and gates](stages_and_gates.md) — where rollback and cleanup sit, and how Authorize grants.
- [Job commands](job_commands.md) — the exact rollback and cleanup commands.
- [Overview and glossary](overview_and_glossary.md) — the `CONVERTED` → `VALIDATED` → `CLEANED` and `ROLLED_BACK` states.
- [Platform reference](platform_reference.md) — the runtime floor for `UNSET MANAGED` and the post-window VACUUM.
