# 14 - Bulk convert (converting non-conflicting waves in parallel)

Converting one wave at a time can be slow for a large estate. This chapter is the
operator recipe for converting a whole **parallel-safe batch** of waves at once.
On a compatible deployment, use **Advanced → Bulk convert** (`/bulk`), the app-free
`11_bulk_cockpit` or the `job_11*` bulk jobs. **Live non-production qualification
is still required.**

> **Same engine, more throughput.** The bulk path does not reimplement conversion. It fans the
> *unchanged* single-wave stage notebooks (`03c` / `04` / `05` / `05b`) out over a batch of
> waves. Every wave still re-asserts its own gates at mutation time. Bulk changes how many
> waves run at once, never what each conversion is allowed to do.

## What a "parallel-safe batch" is

When the wave planner (stage `02`) runs, it also colors waves into batches that can convert
**concurrently** without stepping on each other, and writes them to the `wave_parallel_groups`
control table (`parallelism.py` owns the table, the conflict model, and the pure
`safe_batches` / `batch_readiness` / `next_bulk_step` functions). Two waves are kept in
**different** batches whenever they could contend:

- their actual **member schemas** overlap, including at catalog planning grain
  (Predictive Optimization is schema-wide);
- they share a **job**, even across roles: a writer in one wave can be a
  maintenance job in another. A history job ID with no proven workspace
  conflicts with that ID anywhere. Known workspace IDs distinguish namesakes;
- they share a **stream**. Job and pipeline IDs use separate namespaces.

The planner also applies these limits:

- **One risk tier per batch.** The planner groups waves by bucket and orders
  pilot batches before large batches. The selector rejects mixed buckets.
- **Streaming is always isolated.** A streaming wave is never placed in a multi-wave batch; it
  stays a serial singleton and goes through the ordinary single-wave Freeze → Convert →
  Unfreeze bracket ([chapter 7](./07-freeze-bracket.md), [chapter 8](./08-conversion-and-validation.md)).
- **Unknown is not independent.** The planner checks `compaction_sources`,
  `streaming_plan` and `writer_sources` against their publication receipts.
  Unverifiable attribution yields a serial singleton (`attribution_unavailable`),
  not a conflict-free result.
- **Bounded fan-out.** Batch size is capped by `bulk_max_parallel` (default `4`) so a campaign
  never spins up more serverless converts at once than you intend.

`wave_parallel_groups` is *derived* metadata; `wave_plan` remains the single source of truth
for which tables belong to which wave. Re-planning rewrites both. See the
[`wave_parallel_groups` column contract](../backend/docs/contracts/control-tables.md) and
[wave planning](./06-wave-planning.md#parallel-safe-bulk-batches).

## Read the batch decision

Use the **`bulk_decisions` view** for advice, not a local calculation from
`wave_status`, a percentage or the number of open freezes. It returns one row
per wave. Read the whole current plan together. The rows for a batch must agree
on `batch_decision_version` (`bulk-v1`), `batch_as_of`, membership and decision.
Do not sum the repeated batch totals.

- `ACTIVE`: review `batch_next_step` and `batch_remaining_reasons`. Only a
  unique `batch_recommended` batch is the default. `batch_explicit_start`
  requires a deliberate isolated streaming selection, never an automatic start.
  Validation and restart are still owed once conversion starts.
- `REVIEW`: inspect blocked or held tables, manual actions, uncertain restores,
  interrupted work or claims. There is no `bulk_resume` recommendation. For a
  rollback, `bulk_dry_run` means reassess the affected schemas with `03`,
  not permission to convert.
- `FINISHED`: `batch_plan_finished` applies to this batch only. Check the
  [estate disposition](./10-cockpit-and-conductor.md#read-the-conductor-disposition)
  separately.
- `UNKNOWN`: missing, stale, mixed, incomplete or unreadable evidence. If
  `batch_evidence_complete` is not true, do not substitute another batch or
  treat missing counts as zero. Inspect the plan and refresh the scorecard.

For a producer evidence gap, re-profile the affected external tables. Review
missing evidence on migrated or dropped members with the migration owner.
Never recreate a receipt from a sibling. Validation and workload restoration
can still be owed. Before calling a batch finished, verify each required
external-reader decision, including the audit for an explicit deferral.

## The bulk jobs

A batch is converted by the `11*` family. Each job first runs `11_select_batch.py`, which
**re-verifies the batch is still conflict-free and fails closed on drift** before fanning the
stage out at `concurrency=bulk_max_parallel`:

| Job | Fans out | Class | Notes |
|---|---|---|---|
| `job_11b_bulk_freeze` | `03c_freeze` | gated-execute | Freezes every wave in the batch. Dry-run by default. |
| `job_11_bulk_convert` | `04_convert` | **mutating** | `SET MANAGED` over the batch (the only mutating bulk job). |
| `job_11c_bulk_validate` | `05_validate` | read-only | Validate each distinct schema. Check the verdicts before unfreeze. |
| `job_11d_bulk_unfreeze` | `05b_unfreeze_verify` | gated-execute | Verifies and restores original physical groups under the forward `prefer_po` policy. |
| `job_11e_bulk_cockpit` | none | read-only | App-free reflect + launch cockpit (the bulk twin of `09_cockpit`). |

The selector checks the original multi-wave batch for positive conflicts and
mixed risk tiers **before** filtering out finished waves. Unverified attribution
blocks a remaining multi-wave launch. Serial execution is still subject to all
single-wave gates. For recovery use `05b` one scope at a time after checking
dependencies. Refresh discovery and replan before attempting parallel work again.

An open convert-permission action also holds a wave before convert, but only Authorize closes
it, so the journey recommends Bulk authorize for it, never Bulk freeze; Bulk freeze is recommended
only while a member owes a real freeze or stop. Manual holds require review.

Authorize and the finish steps are not `11*` jobs. They are the single-wave jobs run with the
batch selector (`plan_run_id` + `batch_id`), which expands to every member wave's tables. Each
audit row, action write, and `optimize_run_at` stamp keeps the member's own `wave_id`:

| Job (with `batch_id`) | Step | Class | Notes |
|---|---|---|---|
| `job_03d_lease_ownership` | authorize | gated-execute | Optional, before convert: grants the convert `run_as` only the privileges it is missing and can grant itself. Ownership never changes. Dry-run by default. |
| `job_08_reshare` | re-share | gated-execute | Removes and re-adds each converted table to its D2D shares `WITH HISTORY`. Dry-run by default. |
| `job_08b_enable_compat` | Compat | gated-execute | Enables Compatibility Mode. Needs one **empty** location per table (`compat_location_map`). Dry-run by default. |
| `job_08c_enable_optimization` | optimize ("Turn on liquid clustering") | gated-execute | With `enable_po_on_convert=true` and `auto_liquid_policy=enable_eligible`, enables automatic liquid clustering where eligible. With `auto_liquid_policy=recommend`, records each table's statements on the runbook but changes no table. With the job default `false` / `off`, an executed run records "operator declined" or leaves clustering alone. Dry-run by default. |

## The operator flow (SR11: separate, deliberate launches)

There is **no single "bulk migrate" button**, exactly as there is none for a single wave.
Nothing auto-sequences; you advance between steps. A batch walks the one-wave journey, one
launch per step for the whole batch:

1. **Preview and freeze** for required workload pauses or stops.
2. **Authorize** (optional), when a member that still has tables to convert has tables the
   convert `run_as` is not authorized for.
3. **Review and convert** only when the current decision permits it. A fresh
   review never releases an interrupted claim.
4. **Validate** and inspect each table verdict.
5. **Preview and unfreeze** when any member owes restoration. Inspect pending work first.
6. **Re-share**, when any member has open D2D re-share actions.
7. **Compat**, when any member has open Compatibility Mode actions.
8. **Optimize**, when any member's converted tables have not had the optimize pass.

Steps 5 to 8 are the finish steps. The batch's step is the earliest one any member still owes;
members that don't need it are no-ops for that job. A `DONE` rollup or
zero open-freeze count does not prove that pending claims have closed.

**Step 1 — maintenance workspace.** Preview `job_11b_bulk_freeze` directly in
Jobs with `confirm_execute=false`. Check **every** wave's output. A positive
single-workspace inventory requires no extra consent. For multiple or unknown
workspaces, verify each listed maintenance job belongs to the SDK workspace.
If foreign or uncertain, stop and coordinate. Otherwise pass every required
preview digest joined with `;` (no spaces) in `confirm_maintenance_workspace`
and set `confirm_execute=true` for that same plan and batch. The parameter is
forwarded unchanged; each branch checks its own obligations. The app, MCP
and `11e` cannot send it. Neither `owning_workspace` nor VACUUM approval
substitutes. See [workspace checks](./07-freeze-bracket.md#verify-the-workspace-before-freezing).

**Step 3 — review the full batch.** Use [the app](./12-using-the-app.md#conversion-preflight)
or [cockpit `11e`](#the-app-free-cockpit). Inspect every wave, its members and its
actionable tables. For direct launches, copy `plan_run_id`, `batch_id` and
`batch_digest` from one review, passing the digest unchanged as `expected_batch_digest`.
It covers **even completed waves**; only waves with remaining work reach `04`.
`job_11_bulk_convert` always requires all three values, including on
direct CLI launches. There is no `allow_unreviewed`, list of wave IDs or single-wave
digest substitute. If the scope changes, inspect any started work and review again.

Before launching, a human must check **every reviewed wave**. In the CLI example
below, replace `<pause>` and `<window>` separately with `true` only after verifying
both conditions. Both job parameters default to `false`:

- `confirm_compaction_paused` (`<pause>`): compaction is paused.
- `confirm_vacuum_window` (`<window>`): across all clients, no VACUUM ran in the prior lookback
  (default 120 minutes) and none is active or scheduled through the end of conversion.
  This neither runs nor authorizes VACUUM.

Each `04` worker blocks a recorded VACUUM, a history error or an incomplete scan. A complete
scan with no recorded hit still requires verified current maintenance suspension and the human
confirmation. The audit records client logging as `UNVERIFIED`.

```bash
# 1. Preview the batch. Review every branch, then execute separately in Jobs as above.
databricks bundle run job_11b_bulk_freeze -t <target> \
  --params plan_run_id=<id>,batch_id=<id>,confirm_execute=false

# 2. (Optional) Authorize the convert for the batch.
databricks bundle run job_03d_lease_ownership -t <target> \
  --params plan_run_id=<id>,batch_id=<id>,confirm_execute=true

# 3. After reviewing the entire batch, convert. Per-wave gates still apply.
databricks bundle run job_11_bulk_convert -t <target> \
  --params "plan_run_id=<plan_run_id>,batch_id=<batch_id>,expected_batch_digest=<batch_digest>,confirm_compaction_paused=<pause>,confirm_vacuum_window=<window>"

# 4. Validate the batch and inspect each verdict …
databricks bundle run job_11c_bulk_validate -t <target> \
  --params plan_run_id=<id>,batch_id=<id>

# 5. … then unfreeze + verify under the forward policy, after preview.
databricks bundle run job_11d_bulk_unfreeze -t <target> \
  --params plan_run_id=<id>,batch_id=<id>,confirm_execute=true

# 6. Re-share the batch's D2D-shared tables.
databricks bundle run job_08_reshare -t <target> \
  --params plan_run_id=<id>,batch_id=<id>,confirm_execute=true

# 7. Compat: one EMPTY path per table in compat_location_map. A map with more than one entry
#    contains commas, which collide with the --params delimiter, so launch it from the Jobs UI or a
#    run_now JSON body with compat_location_map='{"<cat.sch.t1>": "<path1>", "<cat.sch.t2>": "<path2>"}'.

# 8. Turn on liquid clustering: apply automatic clustering where eligible.
databricks bundle run job_08c_enable_optimization -t <target> \
  --params plan_run_id=<id>,batch_id=<id>,enable_po_on_convert=true,auto_liquid_policy=enable_eligible,confirm_execute=true
```

Before direct launch, [verify the deployed job](./08-conversion-and-validation.md#upgrading-an-existing-control-plane).
The selector checks the entire batch before fan-out. Each worker rechecks its wave
before claim and dispatch; the batch is not a transaction. Preview reversible steps
with `confirm_execute=false`; this is **not** a dry-run switch for conversion.
Full parameters and gates: [contracts/jobs.md](../backend/docs/contracts/jobs.md)
and [integration/job-api.md](../backend/docs/integration/job-api.md).

**After each launch:** [verify the parent run](./08-conversion-and-validation.md#verify-a-run).
Compare `EXPECTED` with every sealed child in `operation_receipts`: selected
waves for `11`, distinct catalog/schema pairs for `11c`, waves for `11d`.
One successful child cannot prove the run. Verify actual restarts separately
from data validation. `11b` is outside this receipt contract.

**Before unfreeze:** check every branch and dependent table. Ensure no resumed
trigger can run VACUUM during any table's 14-day rollback window. The bracket
does not delay a scheduled launch for you.

**Partial failure:** a sibling can already have acted when another branch
refuses. Inspect every original Jobs run, logical ledger row and physical
claim before proceeding. A run marked failed does not mean nothing changed.
Never replay pending work. See
[interrupted brackets](./07-freeze-bracket.md#recover-an-interrupted-bracket).

**Compat needs one empty path per table.** Compatibility Mode writes to an EMPTY external
location that no other table has used in the last 7 days, so one path can't serve a batch.
Supply `compat_location_map` (`{full_name: path}`) with an entry for every table. A single
`compat_location` is only a default for tables with no map entry, and a location that more than
one table resolves to sends all of them to MANUAL (`shared_location`): the reason is saved on
each action, and an executed run fails after saving everything else. A table you can't place
yet can be deferred per action (`08b` `finish_action=defer`).

**Where to launch the finish steps.** The bulk cockpit and **Bulk convert** support
Authorize and the finish steps for the selected `plan_run_id` and `batch_id`.
For external readers, check Unity Catalog open APIs first. The app takes one
empty path per table that needs read-only Compatibility Mode and offers the
option to skip clustering for now; the cockpit sends `enable_po_on_convert=true`.

## The app-free cockpit

`notebooks/11_bulk_cockpit.py` (deployed as `job_11e_bulk_cockpit`) is the bulk twin of
`09_cockpit`. Run `action=show` to read [the batch decision](#read-the-batch-decision).
A blank `batch_id` shows the recommendation if there is one. `action=advance`
requires an explicit batch and rechecks the decision before launching a job.
Check the ledger and physical claims first. The cockpit never runs `SET MANAGED`
itself. See [cockpit and conductor](./10-cockpit-and-conductor.md).
Each run ends with a JSON summary (the recommended batch, and each batch's rollup and next step),
which `databricks jobs get-run-output` returns for the task run.

For conversion:

1. Run `action=show` with an explicit `batch_id`. A blank `plan_run_id` can discover
   the current plan for display only. When `bulk_convert` is next, inspect the full
   review in Cell 4 (`conversion_review` in the task output), not just the scorecard.
2. Copy `plan_run_id`, `batch_id` and `expected_batch_digest` into `11e`. As in `09`,
   set `confirm_convert=true` only after verifying the compaction pause and separately
   set `confirm_vacuum_window=true` for the entire batch. Both default to `false`.
3. Run `action=advance` once. `11e` checks the review and deployed child before
   launching `11`. Check Jobs if the outcome is uncertain; do not replay. Clear
   `expected_batch_digest`, reset both confirmations and return to `action=show`.

Three other widgets (also `job_11e_bulk_cockpit` parameters, blank by default) feed the new steps:

- `compat_location_map`: JSON `{full_name: path}`, one empty path per table, forwarded to `08b`.
  With a multi-entry map, launch the job from the Jobs UI or a `run_now` JSON body, not
  `databricks bundle run --params` (the map's commas collide with the delimiter).
- `compat_location`: a single path, forwarded to `08b`. Useful only when one table needs Compat.
  With both Compat widgets blank, the cockpit prints guidance and launches nothing.
- `convert_run_as`: the convert identity for the permission count. Blank uses the `run_as_user_name`
  of the deployed `job_11_bulk_convert`.

**The permission count is run_as-aware.** Before the rollup, the cockpit counts the tables still
to convert that the convert identity is not `AUTHORIZED` for, from `convert_authority`, as the
single-wave conductor does (it re-checks live when it runs as that identity, else it reads the
stored verdicts). An unresolved identity is not authorization. If the refreshed
count disagrees with the view, stop and check the identity and evidence.

## The app's Bulk convert screen

The card reflects the [published batch decision](#read-the-batch-decision).
Check marks show reported readiness or step order, not verified results.
Review **Serial waves**, including streaming waves, one at a time in **Waves**.
The estimated table switch does not tell you how long workloads will stay paused.

1. Before **Pause jobs**, use **Plan the pause (dry run)** and check shared
   workloads. If maintenance workspace confirmation is needed, follow the
   [Jobs procedure](./07-freeze-bracket.md#verify-the-workspace-before-freezing).
   **Authorize** is a separate approval.
2. When `bulk_convert` is the current step, **Review conversion of N tables**
   opens a read-only review of the complete parallel batch. Compare the plan,
   all waves (including finished ones), exclusions, deferred work and reader
   warnings. Only tables marked **Convert** are targets.
   **Inspect individual wave checks** is optional and capped. These previews
   cannot be combined into batch approval. Stored permissions are not live proof.
   A truncated or inconsistent batch review, an interrupted member or an
   incompatible job stops submission. Do not substitute a smaller batch.
3. [Confirm the review](./12-using-the-app.md#conversion-preflight) with the
   exact batch ID and both maintenance confirmations. **Convert N tables**
   rereads the entire batch before sending `expected_batch_digest` with the
   plan, batch and confirmations. A changed review requires fresh approval.
   The server rejects gate overrides.
4. [Activity](./12-using-the-app.md#inspect-a-run) shows Jobs status only.
   Verify each branch. A timeout or interruption is not permission to retry.
   There is no resume button. **Check converted tables** runs separately, once
   per distinct schema. After validation, use **Plan the restart (dry run)**
   before **Restart jobs**. A restored schedule does not prove a workload ran.
   Review [finish steps](./12-using-the-app.md#finishing-a-wave) for the whole batch.

The browser's batch review does not expose bulk tools in [Genie Code](./15-genie-code-mcp.md).
`mtm_get_bulk_status` and the four bulk launch tools remain withheld.

The 2026-10-01 end-to-end batch and rollback predate the VACUUM confirmation and do not
qualify this release.

## Concurrency safety under the hood

Batch grouping alone cannot coordinate independent launches. `migration_resource_claims`
holds one owner and the complete set of logical obligations per physical resource.
Each conversion pins the verified freeze. `05b`/`11d` cannot restore while a pin
or active dependent remains. Claims and pins do not expire.

Multiple jobs also write the shared control tables concurrently:

- `concurrency.run_with_conflict_retry` retries transient conditional write
  conflicts, never a workload call or a table conversion.
- **Deletion vectors** are enabled on `freeze_ledger`, `migration_actions`, and
  `validation_results` (as on `table_manifest`), so disjoint-row writers rely on Delta
  **row-level concurrency** instead of failing on a `ConcurrentAppendException`.

Ownership is unchanged: bulk fan-out reuses the same single-wave writers, so the action
queue's generator/operator column split ([chapter 10](./10-cockpit-and-conductor.md)) is
untouched.

## Related pages

- [06 - Wave planning](./06-wave-planning.md): how batches are colored.
- [08 - Conversion and validation](./08-conversion-and-validation.md): the single-wave convert the bulk jobs fan out.
- [10 - Cockpit and conductor](./10-cockpit-and-conductor.md): the recommend/launch loop and the bulk cockpit.
- [12 - Using the app](./12-using-the-app.md): the `/bulk` screen.
- [contracts/jobs.md](../backend/docs/contracts/jobs.md) / [contracts/control-tables.md](../backend/docs/contracts/control-tables.md): the authoritative job and column contracts.
