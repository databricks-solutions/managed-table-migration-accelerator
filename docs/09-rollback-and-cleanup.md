# 09 - Rollback and cleanup

Use **06** to review and, if approved, undo a conversion. Use **07** to remove old
external data **after** the rollback window or to return temporary permissions.
Never hard-delete data or run `VACUUM` inside the rollback window.

> **Live qualification in non-production is still required.** Before **any run, even a
> preview**, check the exact deployed `job_06_rollback` or `job_07_post_convert_cleanup`
> in Jobs. Require `mtm_recovery=cycle-v1`, the [current job definition](../backend/docs/contracts/jobs.md#recovery-deployment-contract)
> including safe defaults and task bindings, matching notebooks and shared code,
> and [upgraded control tables](./08-conversion-and-validation.md#upgrading-an-existing-control-plane).
> A tag alone cannot verify the code. An old job may mutate on what looks like a
> preview. Stop if you cannot verify the deployment. Use Serverless or DBR 17.3 LTS+.

On a compatible deployment, **Advanced → Convert (expert)** offers two independent
reviews. Opening either starts no job. [Activity](./12-using-the-app.md#inspect-a-run)
shows Jobs status, not proof that a table changed or workloads restarted.
`09_cockpit`, `make rollback` and `make cleanup` only direct you to Jobs; they do
not start a preview. [Genie Code tools](./15-genie-code-mcp.md#rollback-and-cleanup)
require their own review and approval.

## Which window is open?

Databricks allows rollback **within 14 days** ([AWS](https://docs.databricks.com/aws/en/tables/convert-to-managed-rollback),
[Azure](https://learn.microsoft.com/en-us/azure/databricks/tables/convert-to-managed-rollback)).
The accelerator uses these conservative bounds in **elapsed UTC hours**, not
calendar dates or rounded days remaining:

- `UNSET MANAGED` only when `now < earliest + 336h` (`rollback_deadline`).
- `VACUUM` only when `now > latest + 336h` (`cleanup_deadline`).
- **Neither** at either deadline or between them. `EXPIRED` for rollback does
  not mean cleanup is allowed.

The earliest bound is the `CONVERT/STARTED` intent's `start_time`; the latest
is the matching verified `CONVERT/SUCCESS` event's `end_time`. For example, if
the bounds are 10:00 and 10:20 UTC, two weeks later `UNSET MANAGED` must be
dispatched **before** 10:00 and VACUUM must wait until **after** 10:20. Starting
a Jobs run before the cutoff is not enough.

Both events must prove the current `table_manifest.conversion_cycle_id` and the same
Unity Catalog object (`audit_log.uc_table_id`), command, operation, plan and wave.
The intent must record the original Delta snapshot. A same-name replacement, a
legacy success alone, ambiguous history, or missing, reversed or future bounds
cannot authorize either command. Never invent a date from discovery or reconciliation.
The jobs claim the selected tables and recheck evidence before acting; a preview
does not reserve time or exclude competing work.

## Rollback (`06_rollback`)

**In the app**, [Review rollback](./12-using-the-app.md#review-rollback) for one
table or the **Original plan ID** and **Original wave ID** together. Check skipped
members too. After coordinating pauses, enter a reason and type the displayed
target. **Roll back N tables** rechecks the impact and sends the selector, reason
and `expected_recovery_digest` only for a matching review.

**In Jobs:**

1. **Preview manually.** In `job_06_rollback`, select one exact `full_name`
   (`catalog.schema.table`) **or** the exact historical `plan_run_id` **and**
   `wave_id`. Leave `expected_recovery_digest` and `recover_operation_id` blank.
   A reason alone does not execute. Wave membership comes from successful conversion
   audits for that pair, never today's `wave_plan` or a recent audit feed.
2. **Review the whole output.** Check `complete`, `evaluated_at`, each member's
   cycle, deadlines, disposition and reason. Only `ELIGIBLE` members can change.
   `SUPERSEDED`, `ALREADY_ROLLED_BACK` and `EXPIRED` members remain in the review
   but are skipped. Stop on `UNVERIFIABLE`, incomplete or truncated output, no
   eligible work or no proposed digest. The review covers at most 10,000 members;
   Jobs output over 512,000 UTF-8 bytes gets no digest. For an oversized review,
   start a new review for one exact table.
3. **Coordinate with workload owners.** Stop affected streams and pause their launch
   triggers, including streams restarted by `05b`. Check the [entire shared
   workload group](./07-freeze-bracket.md) and keep maintenance paused. `06`
   checks for quiescence; it does not stop active streams for you.
4. **Execute only after approval.** Rerun with the same selector, the exact
   `expected_recovery_digest` printed at the end of the preview and a nonblank
   `reason`. `06` recomputes the impact, including skipped members. If it changed,
   stop and review again. The job still checks the owning workspace, live authority,
   current cycle, MANAGED identity, workload state and time before `UNSET MANAGED`.
   A configured workspace ID must match the SDK workspace. A changed actor or
   missing authority evidence stops dispatch.
5. **Verify each outcome.** The job reads back the complete set of fresh intents
   before advancing any table to `ROLLING_BACK`. It rechecks each queued command
   and verifies outcomes before follow-up work and final publication. Each check
   compares claims and history in one audit snapshot. Duplicate IDs, missing rows
   or changed cycle evidence stop progress. Check for `ROLLED_BACK` and the live EXTERNAL object,
   not just a success audit or a refreshed recommendation. A wave can partially
   succeed; a failed or uncertain operation can retain its claim.

`06` ends with a **status-only** `check_outcome` after the conductor refresh.
It checks the rollback task and refresh results, not `operation_receipts`.
Neither a green Jobs run nor an updated recommendation proves that a table
was rolled back or its workloads restored. Missing proof means `UNKNOWN`;
inspect the original operation rather than repeating it for evidence.

Unlike forward-only `05b`, `06` restores the recorded launch settings and configured
Predictive Optimization (PO) from the freeze ledger, including prior pauses and
inheritance. It verifies the restore before marking the ledger `ROLLED_BACK` and
retiring paired open actions. **Restart all affected streaming readers and writers**
from their checkpoints, without full refresh. Verify a new run or update after
rollback; an earlier `05b` restart does not count. Check the post-rollback checklist
for any streams or shares still needing attention.

`06` also [reverses proven 08c changes](./08c-post-convert-maintenance.md#rollback-reverses-these-deltas-rb-m2)
for this cycle only. Missing evidence, drift or unverified work can keep the table
`ROLLING_BACK` even after it became EXTERNAL.

### Recover an interrupted operation

**Inspect original operation** in the app is a handoff to the migration owner.
The browser cannot verify that workers stopped or submit `recover_operation_id`.
Stop overlapping launches, [inspect the original run and claims](./08-conversion-and-validation.md#inspect-an-interrupted-operation)
and verify that every branch has stopped. Do not repair or replay the run, clear
an owner, or issue SQL by hand. For supported `04` or `06` interruptions, have the
owner preview `06` in Jobs with one exact `full_name` and copy
the interrupted `operation_id` into **`recover_operation_id` on both runs**.
Do not use a Jobs run ID or `conversion_cycle_id`. Never recover a wave.
Look for `RECOVERY_PENDING` instead of `ELIGIBLE`. This means “inspect,” not
“safe to retry.”

Execution needs a fresh digest and reason. The job checks the original Jobs run
has ended in the same workspace and matches the claim, revision, audit history,
current cycle and live UC object. Review what you are authorizing:

- Proven conversion success, still MANAGED: finish publishing `CONVERTED` only.
  `RECONCILE` records the observation, not a second conversion or a new deadline.
- Interrupted rollback, already EXTERNAL: finish outstanding restore and bookkeeping
  without another `UNSET MANAGED`. Proven completion work can continue after expiry.
- Interrupted rollback, still MANAGED: approval **can issue a new `UNSET MANAGED`**
  only if no successful rollback conflicts and all live checks including the
  original rollback window still pass.

An interruption after rollback intent but before `ROLLING_BACK`, or a precisely
attributed `rollback_failed` block, may qualify. If proof is missing or
contradictory, stop for manual inspection. This is not a general way to reopen
`BLOCKED` tables or recover an uncertain VACUUM.

## Cleanup (`07_post_convert_cleanup`)

**In the app**, [Review cleanup](./12-using-the-app.md#review-cleanup) checks one
validated candidate, its cycle, UC object and deadline. Type the full name and
approve irreversible VACUUM separately. **Run VACUUM on 1 table** rechecks the
candidate and sends only `full_name` and `confirm_vacuum=true`. There is no cycle
digest or browser job preview. The server checks job compatibility at submission,
not when listing candidates. Never submit to test compatibility.

**In Jobs**, for **Run now**, supply one exact `full_name`, even for preview. Start with
`confirm_vacuum=false` and `confirm_execute=false` (the defaults). Review the
statements and skip reasons. Neither VACUUM nor permission changes run by default,
but `07` can still mark installer rights ready and reconcile runbook items.

- **`confirm_vacuum=true`** approves irreversible VACUUM only. The table must be
  unclaimed, `VALIDATED`, still the same MANAGED object and past the later deadline.
  Live effective PO must be off, with no unresolved schema freeze or ambiguous
  prior cleanup. PO normally handles old external data when enabled. Unknown PO,
  a temporary freeze or a stale manifest flag cannot authorize VACUUM. A skip
  does not mark the table `CLEANED`. Neither `confirm_execute` nor conversion's
  `confirm_vacuum_window` authorizes VACUUM.
- **`confirm_execute=true`** approves only [revoking proven additions by Authorize](./07b-convert-permissions.md#revoke-at-cleanup-not-unfreeze).
  Legacy leases lack an immutable UC table ID. Review them manually; `07` leaves
  the lease and action open and never transfers ownership. A person separately
  [hands back installer `MANAGE`](./00-installation.md#hand-convert-rights-back).
  The installer records the revoke, but a later in-scope `07` closes the reminder
  only after rechecking the grant and its complete membership.

**Estate scope is opt-in.** The daily 09:00 America/Chicago schedule is paused
by default. A blank `full_name` requires `allow_estate_cleanup=true` **and** a
verified periodic Jobs run, not a repair. Unpausing alone authorizes neither estate scope nor
VACUUM. A manual run cannot opt into estate scope. `max_tables` (positive, default
`50`) is one shared budget for VACUUM, revokes, installer readiness, action
reconciliation and legacy lease review.
Approved VACUUM targets take priority.

Shared schema or catalog rights wait until **all** affected tables are unclaimed,
`CLEANED` or `ROLLED_BACK` and fit in the same selected scope and budget. A single
table selection cannot split a shared grant. Missing dependencies, unknown prior
rights and conflicting records hold work back. Inspect the ledger; do not widen
the selector to work around a refusal.

Check `CLEANUP/SUCCESS` and `CLEANED`. A final refusal before dispatch can record
`SKIPPED` and release the unused claim. A failed or uncertain VACUUM can leave
`VALIDATED` **with an owner**. Inspect the original operation; never retry on the
assumption that the data is still there.
