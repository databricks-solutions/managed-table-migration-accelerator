# Backend hardening: qualification and rollout

**Release gate: closed.** This is a procedure for a human operator, not evidence of a
deployment or a successful migration. Local tests exercise the real decision code,
generated SQL through adapters, notebook cells, recorded API responses and workflow
definitions. They cannot establish Spark analysis, Delta isolation, Jobs behavior,
storage visibility, or a workload's actual recovery.

Use the [job contract](../contracts/jobs.md), [column contract](../contracts/control-tables.md)
and [reader contract](../integration/control-tables.md) from **the same candidate**.
Record the candidate revision and clean build, environment class, cloud, runtime,
UTC observation times, named operator and independent reviewer, expected and
observed results, effect counts and evidence references per case. Keep raw run
IDs, query results, internal URLs and storage paths in the operator's restricted
evidence system, not in this repository. Never record credentials.

## Conditions for starting

1. Obtain separate authorization for validation, deployment and each operational
   exercise. Use isolated, non-production UC catalogs and synthetic external
   Delta tables, first on AWS S3 and separately on Azure ADLS Gen2. No production
   jobs, shared customer workloads, real recipients or production data. Use
   Serverless or DBR 17.3 LTS+ for the mutation stages. Preserve the normal run-as
   identity, network boundaries, permissions and telemetry settings. Missing
   permissions are a test result, not a request to grant more.
2. Have the storage owners verify the intended external and managed locations,
   separation from other tests, storage access and retention, and absence of
   lifecycle deletion, out-of-band maintenance and interfering schedules through
   the exercise. Inspect S3 lifecycle policies and ADLS lifecycle rules separately.
   Confirm recovery capacity and an on-call workload owner. Never change retention,
   enable logging, grant rights or modify a checkpoint to make a case pass.
3. Use an explicitly selected non-production profile. From the bundle root run
   `databricks bundle validate --strict -t dev --profile <approved-profile>`
   with the approved `warehouse_id` (required by the dashboard) and numeric
   `workspace_id` supplied as temporary bundle variables. Inspect the resolved
   target, deployment root, identities, job graph and bindings. Verify the
   profiler's **job parameter default**, not just its task reference. Check the
   app environment, dashboard and jobs all resolve to the intended namespace.
   For a parallel rehearsal, require an unused `mcp-` app name, separate bundle
   state, fresh control schema and filters restricted to synthetic sources.
   Validation does not detect every collision and grants no deployment approval.
   A separately authorized release operator uses only the root bundle deployment.
   Verify the active app deployment after a code change. With CLI 1.28.0,
   a source-only upload can leave the previous build serving requests even with
   `lifecycle.started: true` ([CLI fix in 1.31.0](https://github.com/databricks/cli/releases/tag/v1.31.0)).
   Do not qualify a stale build. No new job binding is required.
4. Keep cleanup schedules paused. **No live VACUUM**, teardown, reset, checkpoint
   manipulation, full refresh or destructive fault injection. Test time boundaries
   and irreversible calls only with synthetic clocks and recording adapters.
   Do not run historical `.e2e` drivers (including `e2e_mcp.py` and
   `e2e_streaming.py`) as this rehearsal: older launches need new review and
   consent inputs. Do not fill those automatically. Never repair a failed mutation
   task to produce missing evidence.
5. Prepare separate fixture sets: an empty installation, a synthetic pre-upgrade
   control plane, and a pilot with two disjoint schemas, a shared maintenance/writer
   job, an initially paused job, a stream reader and writer, and a separate pipeline.
   Use harmless workload bodies with no scheduled VACUUM. For deliberate missing
   or conflicting evidence use an isolated test control plane and a recording
   effect boundary, never edit genuine history. If that boundary is not available,
   leave the case unverified. Qualify real platform behavior separately.

**Stop rule:** any unexplained change of object, owner, scope, run identity or
effect count, unreadable mandatory proof, unverified restart or irreversible action
ends the exercise. Stop launches, drain outstanding work, preserve evidence and
use the [rollout stop procedure](#stop-or-reverse-the-release).

## 1. Fresh install, upgrade and compatibility — G8

- Before upgrade, pause launchers and drain old Jobs tasks, queued work, campaigns,
  notebook sessions and other workspaces sharing these control tables. Inventory
  `operation_id`, `freeze_ledger`, claims, pins, installer/ownership records,
  in-flight states and successful audit history. Compare old bracket snapshots
  with the live workload owner before switching versions. An unresolved old
  bracket is a stop, not permission to adopt or supersede it.
- On the empty environment run `bootstrap.ensure_control_plane` twice with the
  approved control namespace and no grant path. Repeat on the legacy fixture with
  null revisions, a legacy frozen group, an interrupted operation and prior audit
  events. Record schemas, table identities, properties, row counts and a comparison
  of the original named columns before/after. Check a single claims registrar,
  append-only Serializable operation receipts, action views before `wave_status`,
  then `bulk_decisions`. Query each view via Spark **and** the target warehouse.
  Expect additive evolution without control-table recreation, changed historical
  facts, extra grants or an empty-estate success from an unassessed estate.
- Check the install **preview** against existing and named scopes; no silently
  added scope, identity switch or grant. Retain original leases for manual review
  when immutable identity is missing. Check the v3 installer plan identity and
  reject an earlier preview. Do not execute handback in this exercise.
- Compare complete Jobs Get responses and deployed notebooks with the candidate.
  Require `mtm_review=scope-v1` on `04/11`, `mtm_recovery=cycle-v1` on `06/07`,
  exact defaults, fixed control namespace, selector/worker/task inputs, matching
  conductor and leaf dependencies, and no retries or serverless auto-optimization
  on table mutation tasks. A tag is insufficient. Check the existing `workspace_id`
  setting against the workspace, including the app's `DATABRICKS_WORKSPACE_ID`.
- Test mixed versions **without launching old writers**: present legacy or
  incomplete job metadata to the new adapter and assert zero submissions;
  exercise an old reader against additive columns read-only. The old UI cannot
  supply the new conversion, rollback or cleanup contract; verify rejection
  before Jobs submission, including the AppKit `/run` route. Do not enable an
  older writer or rely on it rejecting unknown parameters.
- Qualify the [AppKit query registry](#appkit-query-registry) on the candidate
  schema. A passing app typecheck against old declarations is insufficient.
- Re-profile current external tables with history, writer/stream, compaction
  and action discovery enabled before planning. Legacy null revision can mean
  zero; legacy null evidence never means safe. Missing history on migrated
  members requires owner review. Do not copy receipts or derive a cycle from
  discovery time.

### AppKit query registry

1. Use a disposable copy of the **complete** candidate, including new SQL files,
   with no prior AppKit cache. First verify honest missing-source behavior on
   fresh bootstrap. Two [stage-owned sources](../integration/control-tables.md#created-lazily-by-their-producing-stage)
   used by the queries are not bootstrapped: `consumer_runtime_plan` and
   `path_access_locations`. For a schema-only test on an isolated fixture,
   obtain approval to create the empty definitions using
   `consumer_runtime.create_consumer_runtime_table_sql` and
   `source_scan.create_path_access_locations_table_sql`. No scanning or data
   insertion is needed for type discovery. Empty definitions are not evidence
   of successful scans. Do not use the installer or setup job for this step.
   Keep a schema-only fixture separate from the actual bootstrap and upgrade
   fixtures. **Never run jobs against a type-only schema.** In particular, an
   empty claims table lacks the registrar created by normal bootstrap; creating
   the table again with `IF NOT EXISTS` will not seed it.
2. AppKit substitutes the SQL `-- @param catalog STRING = ...` and
   `-- @param schema STRING = ...` **samples** for `DESCRIBE QUERY`. Setting
   the app runtime environment does not override those samples. In the disposable
   copy only, set both samples in each query to the approved bare identifiers.
   Verify that only these comment values changed. Never publish that copy or
   create objects in the default namespace to satisfy type generation.
3. With explicit approval for warehouse use, set `APPKIT_DEV_PROFILE` and
   `DATABRICKS_WAREHOUSE_ID` to the approved values. `--wait` can start compute.
   From `app/` run `npm run typegen -- . shared/appkit-types/analytics.h7.d.ts --wait --no-cache`
   with that output path **absent** at the start. Require a freshly created
   file, a successful describe for every SQL file and no degraded results.
   A skipped invocation or warning that retains an older file is not a pass.
4. Compare the fresh file with `analytics.d.ts`, including `rollback_impact`,
   `run_receipts`, `wave_members.state_revision` and the recommendation
   disposition and remaining reasons. Check names, booleans, decimal strings,
   nulls and timestamp precision against the server adapters. Review the diff
   before adopting generated output; never hand-edit it. AppKit 0.89.0 also
   replaces `metric-views.ts` with `metric-views.d.ts` and emits
   `config/metric-views/metadata.generated.json`, even for an empty registry.
   Check both outputs. Use a separate clean candidate copy with the reviewed
   declarations for `make typegen-check` (same approved samples and warehouse),
   then run `make ci` with the original SQL and no duplicate declarations.
   Record the result against that revision.

## 2. Competing writers — C01–C02, G7

Use two independent Spark sessions against the same **synthetic** Delta control
tables. Adapt `test_lifecycle_claims.py`, `test_resource_claims.py` and
`test_operation_dispatch.py`: use real SQL writes, but replace platform effects
with counters. Do not dispatch conversion, rollback or cleanup in a race.

1. Read the same eligible row in A and B. Pause A after selection. In B claim
   the row, record the new revision and owner, then permit A to claim its stale
   selection. Repeat after B releases back to the original state. Expect A to
   refuse both times, with no replacement of accepted evidence.
2. Select two rows in A; acquire only the second in B before A's conditional
   write. A must dispatch zero effects, release only its own unused rows and
   leave B's claim intact. Repeat with disjoint rows and verify both advance.
3. Synchronize overlapping writes to provoke a real Delta conflict on a claim
   and on a receipt. Capture query history, Delta versions, MERGE metrics and
   readback. Only a conditional control write may retry. Race two first-time
   acquisitions of the same physical key; require one owner, no duplicate key.
   Repeat simultaneous final receipt publication and require one identical seal.
   No observed conflict means that part is still unverified.
4. Interrupt between intent, claim, effect observation, terminal audit, cache
   projection and release in the recording harness. Verify no takeover by age,
   no replay, no earlier accepted check erased and no stale `FINISHED` advice.
   Check visibility during an overlapping conductor read, including a writer
   whose statement started before that read but committed afterward.

## 3. Required evidence and cloud differences — E01–E02, G1

- Compare a successful empty producer with denied, failed, skipped, stale and
  truncated reads for actions, streams, writers, compaction, live maintenance,
  authority, managed location and history. Use approved restricted test identities
  or recording readers, not permission changes. Capture the source error, prior
  rows, publication digest, gate and audit. Under the standard enabled checks,
  expect unknown/refusal, zero table effects and no fabricated zero-gap result.
- Using retained synthetic history, place a recent maintenance event behind
  more than 50 newer commits. Compare with full covered history without an
  event and with an incomplete horizon. Test equality using synthetic clocks.
  A hit or incomplete evidence must block even with consent.
- Verify logging visibility independently on [AWS S3](https://docs.databricks.com/aws/en/delta/vacuum)
  and [Azure](https://learn.microsoft.com/en-us/azure/databricks/tables/operations/vacuum#audit-information).
  Check the [ADLS external location](https://learn.microsoft.com/en-us/azure/databricks/connect/unity-catalog/cloud-storage/external-locations-adls)
  separately. Defaults differ; neither proves that every client logged activity.
  Record the observed configuration and any existing events without running
  maintenance. With no logged activity the audit must retain `UNVERIFIED`
  client logging. Require verified suspension **and** independent human
  `confirm_compaction_paused` and `confirm_vacuum_window` decisions across the
  full selected scope. Check omission of each in single and bulk job requests.
  Neither authorizes cleanup.

## 4. Workloads and physical isolation — W01–W04, G3

1. Preview exact `03c` wave and `11b` batch targets with `confirm_execute=false`.
   Save the complete job configuration, current runs, pipeline updates and
   effective PO. Check [workspace origin](../../../docs/07-freeze-bracket.md#verify-the-workspace-before-freezing):
   one consistent running workspace needs no extra confirmation. For ambiguous
   maintenance require independent confirmation of local ownership and the
   exact preview digests in Jobs. A foreign or unresolved target gets no local
   operation. A local job with the same numeric ID is not proof.
2. With owner approval on harmless jobs, exercise scheduled, event and continuous
   triggers, multiple active runs and delayed cancellation. Check preview,
   actual API counts, intent, pending status, verified state and saved original
   settings. Delay readback in the harness; pending must not become `FROZEN`
   on request acceptance. A missing/deleted job and a failed lookup must differ.
   Confirm that failed `03c` work and an unsuccessful `11b` selector or loop
   fail the read-only status check even after a successful conductor refresh.
3. Test two schemas with PO on only one, one job shared across roles and waves,
   and distinct jobs in disjoint schemas. Inspect `wave_parallel_groups`, the
   physical `resource_key`, individual ledger keys and pins. Require serialized
   shared work, bounded parallel disjoint work, no sibling PO coverage and
   no restore while a dependent operation is active.
4. Preview `05b/11d` against the complete dependent group. After approval check
   that originally paused blocks remain paused, shared writers are not retired,
   and streams resume from their existing checkpoints. Verify the **specific**
   fresh run or pipeline update and live progress, not a prior run, a terminal
   failure or an accepted start request. No full refresh. If verification was
   interrupted, prove the original worker terminal before a matching verification
   re-entry. Compare `VERIFICATION`, the ledger and the physical claim. Unresolved
   groups remain for [manual inspection](../../../docs/07-freeze-bracket.md#recover-an-interrupted-bracket).

## 5. Reviewed selection — S01–S02, G2

Use `09` to review a whole wave and `11e` to review a whole batch. Capture the
full generation, memberships, revisions, inactive members and digest. Compare
the single-wave server/MCP review with the notebook. Check exact task values
and nested parameter expansion using an inert test harness first.

- Hold the request before selection. Publish a different plan reusing the wave
  ID, then release the old request. Repeat with a changed table, bucket,
  revision or dropped member in the synthetic fixture. Test drift after
  selection and after a wait but before dispatch. Expect no stale dispatch,
  no widened request and no fallback to `allow_unreviewed`.
- Check `04` pins `wave_ids`, `expected_plan_run_id`, `expected_scope_digest`;
  `11` pins `plan_run_id`, `batch_id`, `expected_batch_digest`. Compare
  `reviewed_selection` with `wave_targets` and each `selected_*` input.
  Exercise overflow, incomplete Jobs metadata, task override, partial repair,
  missing consent and ambiguous membership. A repair cannot borrow an earlier
  attempt's proof. Record any already in-flight work separately.
- Use the reviewed path only for the live pilot. Expert-only unreviewed `04`
  must stay absent from app/MCP and bulk launches; test it with counters only.

## 6. Human pilot, provenance and recovery — R01–R04, G4

Only a separately authorized human operates deployed jobs. Start with one
small, disposable external table after `00`, `02`, `03` and any needed verified
freeze and existing authorization. Check the [conversion gates](../../../docs/08-conversion-and-validation.md)
and fresh review immediately before launch. Stop on any discrepancy. Repeat
with the approved synthetic streaming cohort, and separately with two disjoint
bulk waves using distinct human launches; no chained migration.

1. Compare live UC ID, name, type and Delta version before/after with `STARTED`,
   `SUCCESS`, operation, cycle and terminal manifest. Inspect validation and
   restore independently. Record what actually happened if a task failed.
2. Use a recording boundary to interrupt after intent, after command return,
   after audited success and during restore. Compare a same-name replacement,
   missing or duplicate proof and an already rolled-back/reconverted table.
   Review historical wave membership against the successful audit, not
   `wave_plan`. No inference of success or timestamps from current type.
3. Preview `06` with a blank `expected_recovery_digest`. Compare
   `rollback_impact.sql`, `mtm_get_rollback_impact` and Jobs for **every** member,
   including skips. For an actual supported interruption, inspect the drained
   original Jobs run and use one `full_name` and the same `recover_operation_id`
   for review and any separately authorized execution. Proven conversion can
   reconcile; an already external rollback can finish restoration without a
   second command. Still managed can mean another rollback command: require a
   fresh review, reason, live gates and an open window. Never clear ownership.
4. For an independently authorized rollback rehearsal, first stop affected
   workloads with their owners, review the complete physical group and repeat
   the approved selector with the exact digest and reason in `06`. Verify the
   original topology, fresh stream restart and cycle-specific audit. If no real
   interrupted case was observed, mark that integration case unverified.
5. [AWS](https://docs.databricks.com/aws/en/tables/convert-to-managed-rollback)
   and [Azure](https://learn.microsoft.com/en-us/azure/databricks/tables/convert-to-managed-rollback)
   say **within 14 days**. Use `recovery_age_cases.json` to check the stricter
   accelerator policy: only before intent start + 336 UTC hours for rollback,
   only after verified success end + 336 hours for cleanup. Test one microsecond
   either side, both equalities, uncertainty, invalid bounds and DST. Simulate
   competing `06/07`, PO unknown or temporarily frozen, partial grants and
   exhausted budgets. No live `07` execution: even a preview can reconcile
   reminders and mark installer rights ready. Never execute VACUUM.

## 7. Outcomes and remaining work — O01–O02, D01–D04, G5–G6

- Compare Jobs parent, repair history, resolved task values and iterations
  against `operation_receipts` and `mtm_get_run_status(alias, run_id)`.
  Include zero work, refusal, mixed success/refusal, a failed child followed by
  successful refresh, cancellation, a later attempt and a missing child.
  Verify `11c` children are distinct schemas. Bind each target to the correct
  cycle or physical ledger key. Compare the body count and seal against the
  [receipt contract](../contracts/control-tables.md#operation-receipts).
  Check actual `result_state` casing and nested task IDs. Validate the 1,000
  child and 50,000 row bounds and a clipped warehouse response with fixtures.
  Missing, conflicting or truncated evidence must not certify success.
- Contrast failed row count with a warning-only restart. Check all eight
  validation rows, accepted pointer, mutable cache and unchanged prior receipt.
  `CONVERTED` remains after failure; `VALIDATED` may still owe a restart.
  `06` checks task status, not a conversion-style seal.
- Compare refreshed estate and focused publications with `bulk_decisions`,
  cockpit `09/11e`, app SQL, MCP, Genie and dashboard. Test never assessed vs
  successfully empty, interrupted streaming with opt-out, one blocked of
  3,000, a completed plan with four held, rollback, stale scope, missing
  external-reader proof, valid deferral and pending restoration without an
  open action. Change one input after publication and require stale advice
  to be withheld. No completion from rounded progress, no automatic resume,
  no optimization ahead of an owed restart. Compare actual effects after a
  partial failure with the explicit review of **remaining** work.

## Stop or reverse the release

Rehearse this before a wider rollout. Pause all entry points and schedules,
drain every workspace and record active run/claim/pin IDs privately. Compare
live state and audit per operation. Keep append-only evidence, table schemas,
pending effects and original snapshots intact. Use only a reader demonstrated
compatible with the upgraded schema. Never return to a writer that ignores
claims, digests, pending verification or recovery. Forward-fix and repeat failed
cases; a software rollback is not a table rollback. Do not revert data, unpause
workloads indiscriminately, or replay jobs. Restore launch access one limited
cohort at a time only after independent review and owner approval.

## Sign-off and downstream consumers

**Local UX development.** On 2026-12-15 the owner approved local development
against the current hardening candidate after checking its contracts, generated
declarations and shared fixtures. Use synthetic data and mocked launches. Open H7
exercises do not block this work. If a required contract is missing or changes,
pause the dependent work and review it with the owner. This decision does not
approve protected code changes, workspace access, deployment or release.

**Rollout.** For each G1–G8 record **PASS**, **FAIL** or **NOT VERIFIED**, the case IDs,
reviewed revision, cloud/runtime matrix, automated and integration evidence,
observed effects, outstanding limits, reviewer and date. All eight must pass
and the owner must explicitly accept H7 before rollout. Local development
approval does not certify a live reader/job version pair or waive any exercise.

Use these candidate interfaces for local development:

- `preflight_scope.sql`, `current_plan.sql`, `wave_members.sql` and
  `wave_parallel_groups.sql` for review. Use returned review pins, not a
  digest generated by the UI. `wave_gate_latest.sql` is historical evidence.
- `rollback_impact.sql` for the complete current-cycle decision, and
  `run_receipts.sql` for an exact attempt. Use the server's verified result,
  not samples, recent Jobs history or `stage_run_ledger` as a verdict.
- `migration_next_actions.sql`, `migration_next_actions_by_scope.sql` and the
  batch publication via `wave_parallel_groups.sql` for disposition, scope,
  freshness, remaining reasons and completion. Never reconstruct the next
  step locally. `freeze_ledger_open.sql` is not proof of successful restore.
- Reuse [shared fixtures](../../src/tests/fixtures/): `hardening_cases.json`,
  `reviewed_scope_cases.json`, `recovery_age_cases.json`, `rollback_impact_cases.json`,
  `operation_receipt_cases.json`, `operation_receipt_rows.json` and `provision_cases.json`.
  Preserve explicit authorization, request identity and independent confirmations.
  Do not enable unavailable tools, older job paths or UI actions as a fallback.
