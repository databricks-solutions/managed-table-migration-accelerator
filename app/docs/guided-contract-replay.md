# Guided migration: offline contract replay

**December 16 UTC qualification update — NO-GO.** All 21 shared cases have offline observations. None has independent cloud qualification. H7 is unsigned. The individual PASS labels below apply only to their stated tests.

## Cross-surface stop findings

**P6 replay, December 16 UTC — no offline contradiction; rollout still stopped.**
After the approved P6a–c corrections, the full offline `make -j1 ci` passed
(7,947 backend and 7,392 application tests). The parity suites, 25 explicit-wave
and batch preflight cases over HTTP and both MCP handlers, 28 estate and focus
screens, 25 review entries in Chromium and 26 capability and limit cases were
repeated. Zero submissions. The cross-surface check found no contradiction:

- Each wave plan row's own catalog, schema and group key must now match the
  manifest exactly. With a case-only change to the plan's catalog or schema, all
  five publication queries, both AppKit and MCP reads, wave proof, bulk,
  recalculation and both cockpits withhold completion. Explicit wave review is
  `BLOCKED` and no confirmation checklist opens. A legal catalog-level group and
  names with internal spaces still finish.
- A dropped member stays in the reviewed membership and digest but no longer
  counts as remaining work. A wave with one validated and one dropped member is
  `BLOCKED` until a finish decision is published; one converted and one dropped
  member is `NEEDS_VALIDATE`. Neither proposes a schema dry run. A scope with no
  active member is `BLOCKED` without a proposal.
- The P4 malformed-inventory and missing-component controls below also agree now.
  The same checks find 24 contradictions in the earlier P5 recordings.

These are SQLite dialect adapters and recording boundaries, not Spark, a warehouse
or a deployed service. Real collation, the extra scan cost, concurrent and stale
reads, and live parity on each cloud remain unverified. This clears the offline stop
finding only; it is not H7 acceptance.

### P4 replay (historical)

**P4 replay, December 16 UTC — G6 FAIL, release stopped.** The focused run passed
4,096 backend and 1,961 application tests. All 21 shared fixtures were repeated.
Two original disagreements are corrected in local SQL execution:

- An unplanned dropped alias of an active member now yields dashboard `UNKNOWN`,
  bulk `UNKNOWN` without a step and incomplete wave membership. An unrelated
  dropped name still permits genuine completion. Repeated assignments across
  waves are rejected even with a single-wave pin.
- When a whole terminal wave and its status vanish, the dashboard now checks the
  full manifest against the remaining exact joins. Intact `VALIDATED`, `CLEANED`
  and `CONVERTED_EXTERNAL` controls still finish. Swapping active and dropped
  counts while preserving their sum no longer passes.

**New negative controls outside the original pairs:**

1. Keep a valid finished plan. Add a dropped `cat..U`, or keep `cat.sch.U`
   with its separate `table_name` missing. The producer, cockpit 09, dashboard
   and bulk view withhold completion. Both AppKit publications, both curated
   Genie SQL examples and both MCP next-step reads still say `FINISHED`.
   Wave status rejects the malformed string but accepts the missing component.
   Chromium therefore rejects the former but incorrectly shows completion for
   the latter, on both Migration and the focused scope. A client cannot reconstruct
   excluded manifest rows from the published decision.
2. With a ready wave, either a dropped alias or the wrong declared count makes
   membership incomplete. Checked HTTP preflight and two explicit-wave MCP
   handlers still propose conversion. Three coverage-gap variants propose a
   schema freeze. Six conversion and nine freeze proposals, **zero submissions**.
   Checked batch review and the client decoder withheld action. This is not
   evidence of a worker bypass. The P2 lifecycle-refusal controls still block.

These additional comparisons used recording boundaries, SQLite dialect adapters
and an isolated production-mode client, not Spark or a deployed service. Require
separate authorization for the remaining reader changes and repeat the same
negative and positive controls. Neither CI nor a successful batch is estate proof.

### Historical results before P4

**Review follow-up (December 16 UTC).** Repeated the 21 cases and prior controls; 4,032 backend and 1,911 application tests passed in the focused selection. Two additional comparisons exposed gaps:

- **P2:** Failed coverage on one wave previously produced a schema-wide freeze proposal even with a refused sibling in another wave. HTTP and MCP now require evidence of a complete wave before suggesting a freeze. With either the refused sibling or a clipped scope, all three coverage gaps (compaction, streams and writers) returned `BLOCKED` without a proposal or digest. Complete single-wave controls retained their existing guidance. Nine paired reads, zero submissions.
- **P1:** Removing an entire wave and its status previously left `FINISHED` in both estate and focus publications. Surviving joins still matched. With a current plan, both AppKit and curated Genie queries now check for terminal manifest members missing from that plan before filtering by scope. The intact two-wave control finished; with one wave missing the publications were withheld, MCP and cockpit 09 returned `UNKNOWN`. **G6 remains FAIL**: the unchanged dashboard still reported `FINISHED` on the latter input, in addition to the case-only collision below. No live effects were tested.

**After the approved P1–P3 corrections (December 16 UTC).** The 21 synthetic cases were repeated, with 4,026 backend and 1,903 app tests in the focused selection. These are offline checks, not deployed compatibility evidence.

- **P1:** Both original malformed plans now suppress the estate and focus publications in AppKit and curated Genie SQL. The MCP reads return `UNKNOWN`. Chromium rendered neither completion label from those query results. Intact estate and focused controls still finished.
- **P2:** HTTP and MCP now return `BLOCKED` and the same member-specific `recent_vacuum_activity` evidence for both refused members in E02 and for the one refusal beside a ready sibling. The complete two-member digest still agrees. The ready sibling is a hint, not a proposal. With a stale ready summary and the corrected checked response, Chromium displayed the reason without a confirmation. Zero submissions.
- **P3:** The reviewed-launch and member-limit contracts now distinguish current requests from legacy behavior, independent maintenance confirmations, and the 10,000-member review limit plus one overflow probe from ordinary reads.
- **G6 still FAILS.** With validated `cat.sch.t`, an unrelated dropped `cat.sch.U` permits completion. Change just the dropped name to `cat.sch.T`: the case-insensitive identity collides. Recalculation and cockpit 09 withhold completion; the corrected publications are absent and MCP returns `UNKNOWN`. But dashboard `next_action` and the dynamic `bulk_decisions` SQL still report `FINISHED`; the wave projection says membership is complete. This is a reader contradiction in local SQL emulation, not evidence of a live job or a false guided screen. Keep rollout stopped pending a separately authorized correction and repeat on the same inputs.

### Original observations before P1–P3

The local evidence packet contains the complete initial and final working-tree manifests, per-case limitations and counts (`parity.md`, `parity-probe.json`), automated test indexes and browser traces. The additional checks used the existing Python and TypeScript readers, recording edges, SQLite dialect adapters and synthetic responses. No live user, cloud, Spark session, warehouse, dashboard rendering, Genie conversation or Jobs run was involved.

1. **G6 FAIL: completion disagreement.** Starting with one validated, optimized member and a matching `FINISHED` publication, change only its declared count to two, or repeat the member in the same plan. Both times `membership_complete=false`. Recomputed decisions, cockpit 09 and dashboard withheld completion. The AppKit estate and focus SQL, curated Genie SQL and MCP returned `FINISHED`. The guided screen's separate snapshot check rejected both. No proposal or submission. This is a positive contradiction, unlike missing scope evidence (focus withheld) or a later action (stale advice withheld). Stop rollout pending protected-reader correction and replay.
2. **G1/G2 maintenance evidence and advice disagree.** The recording worker refused recent VACUUM activity behind 50 newer commits: two skips, zero dispatches. The refusal retained `eligibility=ELIGIBLE` with `state=BLOCKED`. The preflight scope retained the reason but the assessment-only blocker query returned neither row. HTTP and MCP reported no blockers and `NEEDS_DRY_RUN`. In an additional mixed-wave control with one ready sibling they proposed conversion for one of two; the client permitted inspection only. Zero submissions. This is not evidence of unsafe execution. Resolve the policy and convey the blocker without merging in-plan refusals into the count of holds outside the plan.
3. **Not contradictions:** browser Activity is intentionally inspection-only. With simulated Jobs success, the exact-run MCP reader returned `PARTIAL` for O01 and `FAILED` for O02, and `UNKNOWN` without each seal. Bulk MCP tools are withheld; a completed batch is not an estate verdict. No browser outcome API is requested.

The [qualification procedure](../../backend/docs/operations/backend-qualification.md) and Plan 1 Readiness gate govern closure. Do not work around a disagreement using a different reader, retry or local recommendation.

## Browser evidence

Playwright drove the actual compiled client in offline Chromium. Before any approval control, six negative probes covered two Jobs URLs, permission changes, action updates, MCP and a foreign origin. All were blocked. A synthetic origin served local assets and allowlisted reads; only a one-use, alias-specific recording boundary could accept a trigger. No passthrough. Analytics POSTs were reads.

**35 intent traces:** four deliberate double-clicks, one exact mocked POST and UUID apiece (wave, batch, historical rollback and simulated cleanup). Two additional deliberately confirmed error cases made one request apiece with no retry. The other 29 traces made zero submissions. Invalid or incomplete consent, changing plans, same-size swaps, capped batches, conflicting or streaming members, active claims, changed digests and cycles were not accepted. A separate real-tab pass exercised blur and focus on each dialog without submission; tab visibility suspension is not established. No effects outside the recorder. See [interaction limits](guided-usability-review.md#interaction-and-accessibility-checks-still-to-run) and [browser timing](guided-performance.md).

## Earlier Task 9 record

**2026-12-15 · Task 9 · local candidate only. Rollout blocked.** All 21 shared cases are accounted for.
The focused checks passed against synthetic data. H7 is **NOT ACCEPTED**: G1–G8 are not fully verified,
no live reader/job combination is certified and there is no owner sign-off for release.

## What the evidence means

- **Engine** means the `decision` / `reason` pair in [hardening_cases.json](../../backend/src/tests/fixtures/hardening_cases.json).
  These are expected backend decisions, not new engine runs. Each **Forbidden** list is the backend contract;
  a client refusal proves no submission on that path, not a count of Delta writes, claims or external effects.
- **Render** means text or links asserted in React static markup with simulated reads and UI dependencies.
  **Model** means a real client helper's return value, not a literal screen. **HTTP** means calls captured at
  mocked `fetch` through real controllers or `useJobTrigger`. AppKit query mocks are separate, not HTTP counts.
  Server tests use recording fakes. No live URLs, operator data, credentials, run links or production digests here.
- **PASS** below refers only to the named assertions. The replay uses existing client fixture builders and
  the [shared fixture directory](../../backend/src/tests/fixtures/), not a second decision engine.
  [replayRecord.test.ts](../client/src/qualification/replayRecord.test.ts) checks the case inventory and tokens only.

## Four reviewed requests — PASS

[reviewedBoundary.test.tsx](../client/src/qualification/reviewedBoundary.test.tsx) captures two independent
hook callbacks competing before the active-run poll. For **each** alias: rendering alone made zero calls;
one approved intent produced exactly one `POST /api/jobs/<alias>/trigger`, JSON content type, redirects rejected,
and exactly `{request_id: <one generated UUID>, params: <below>}`. The accepted result matched alias, `requestId`
and parent run; one activity update and one refresh. A duplicate or reused callback added no request or ID.
The direct hook tests do not perform a preview. The separate controller traces below include the reads.

`A` and `B` stand for 64 lowercase `a` and `b` characters respectively. IDs are fixed test UUIDs
(wave suffix `0004`, cleanup `0007`; batch and historical rollback use the exact independent
[request fixture](../client/src/lib/reviewedRequests.fixture.json) in the boundary suite).
The assertions compare the complete decoded body, not a subset.

- **`convert`** — two `GET /api/convert/preflight?target=wave%3Aw`, one `POST /api/jobs/convert/trigger`.
  Params: `{wave_ids:"w", expected_plan_run_id:"p", expected_scope_digest:A, confirm_compaction_paused:true, confirm_vacuum_window:true}`.
  No schema expansion. `ConvertGateDialog.test.tsx`, `reviewWaveIntent.test.ts`, `reviewScope.pure.test.ts`, `waveReplay.test.tsx`.
- **`bulk_convert`** — two `GET /api/convert/preflight?target=batch%3Ab1&for=bulk_convert`, one `POST /api/jobs/bulk_convert/trigger`.
  Params: `{plan_run_id:"p1", batch_id:"b1", expected_batch_digest:A, confirm_compaction_paused:true, confirm_vacuum_window:true}`.
  One whole batch per read, not combined wave advisories. `batchReviewSession.test.tsx`, `batchReview.pure.test.ts`.
- **`rollback`** — two `GET /api/rollback/impact?plan_run_id=past&wave_id=w1`, one `POST /api/jobs/rollback/trigger`.
  Params: `{plan_run_id:"past", wave_id:"w1", reason:"Restore external table", expected_recovery_digest:B}`.
  Separate table case: two GETs with `?full_name=c.s.%C3%A9`, one POST with only
  `{full_name:"c.s.é", reason:"Undo table", expected_recovery_digest:B}`. `useRollbackImpact.test.tsx`.
- **`cleanup`** — `cleanup_candidates` AppKit review and one confirmation recheck, no HTTP preview,
  one `POST /api/jobs/cleanup/trigger`. Params: `{full_name:"c.s.t", confirm_vacuum:true}`.
  No conversion consent, digest, estate scope or hand-back. `CleanupCard.test.tsx`, `cleanupReview.pure.test.ts`.

Negative HTTP controls (`reviewedBoundary.test.tsx`, `useJobTrigger.test.tsx`): adding `confirm_vacuum` to wave,
`wave_ids` to batch, `recover_operation_id` to historical rollback or `confirm_vacuum_window` to cleanup
gave **zero calls, zero UUIDs**. A mismatched response UUID or deployment `503` after a valid request gave
**one exact POST, one UUID, zero retries**, no accepted activity. The former reports uncertain submission with
the original ID; the latter points to the deployment owner. Neither a submitted job nor a `200` proves an effect.

## Shared case replay

### Claims, evidence and scope — PASS

[waveReplay.test.tsx](../client/src/qualification/waveReplay.test.tsx) exercises each **changed review** below:
initial and confirmation wave GETs as above, **2 GET / 0 POST / 0 UUID**, then the stale callback is inert even
with matching data. The controller returned `changed`. A separate render of that state asserted
“Your confirmations have been cleared.”, “Review updated group” and “Inspect Activity”, with no consent or
conversion controls. This is not a claim that each raw backend reason appeared in a dialog.
`attention.pure.test.ts` supplies the separately labelled model guidance.

- **C01** `REFUSED` / `stale_lifecycle_snapshot` — `c.s.t` revision 3 becomes owned at 4 or returns to `DRY_RUN_OK` at 5. Changed review in both cases; inspect ownership and review afresh. Forbidden: `manifest_update`, `replace_results`, `convert`.
- **C02** `REFUSED` / `incomplete_lifecycle_claim` — `c.s.t` has a legacy null revision; sibling `c.s.u` acquires another owner. Changed review for the entire pair; inspect that owner, not a smaller wave. Null alone was not the refusal. Forbidden: `convert`, `release_other_claims`.
- **E01** `UNKNOWN` / `required_evidence_unavailable` — required producer evidence fails for `c.s.t`. Changed review. Model: “Cannot verify a check” → `/runs`; repair external discovery via `/coverage`, escalate migrated history to its owner. Forbidden: `claim`, `convert`, `report_zero_gaps`.
- **E02** `REFUSED` / `recent_vacuum_activity` — `VACUUM END` inside 120 minutes behind 50 newer commits (S3/ADLS fixture). Changed review on the returned blocker. Model: wait and coordinate maintenance; missing history and missing all-client confirmation have different remedies. No history scan here. Forbidden: `convert`, `change_logging_policy`.
- **E02_WINDOW** `ALLOW_WINDOW_ONLY` / `covered_history_pause_and_operator_confirmation` — quiet recorded history is not proof of client logging. Render: “Compaction paused”, “VACUUM window”, “Across all clients”, “120 minutes”, “Logging can be incomplete”, “does not authorize VACUUM”. Neither box preselected. One-table writer trace below: 3 GET / 1 POST only after independent consent and recheck. Forbidden: `infer_client_logging`, `auto_confirm`, `authorize_cleanup`.
- **S01** `REFUSED` / `reviewed_plan_changed` — `p/w` replaced by `next/w` in streaming. Changed review; model “Plan changed” → `/waves`. The old link cannot select the replacement. Forbidden: `publish_wave_targets`, `claim`, `convert`.
- **S02** `REFUSED` / `reviewed_membership_changed` — `p/w` still has one member, but `c.s.u` replaces `c.s.t`. Changed review; inspect the current names and approve only a new review. Forbidden: `convert`, `fallback_to_unreviewed`.

### Workloads and parallelism — PASS

`reviewEntry.test.tsx`, `WorkloadNotice.test.tsx`, `WorkloadReview.test.tsx`, `IssueHandoffs.test.tsx`,
`workloadReview.pure.test.ts`, `restartEvidence.pure.test.ts` and
[continuityReplay.test.tsx](../client/src/qualification/continuityReplay.test.tsx).
The UI consumes projected evidence; it does not enumerate live runs, determine physical conflicts or verify pauses.

- **W01** `REFUSED` / `active_workload` — continuous launch unpaused, two runs, no reliable single previous run. Render: “Preview only” and cancellation of active runs; preview the writer pause, verify triggers and all runs. Zero fetches on render; no execution tested. Forbidden: `convert`, `mark_frozen`.
- **W02** `PENDING` / `freeze_verification_pending` — real `FREEZE_PENDING` record, not a dry run. Render: “Pause pending”, “Restart not verified”; inspect the original worker via `/freeze` and confirm termination before verification. Zero fetches on guided render, no executable restore or repeat from the pending record. Forbidden: `repeat_effect`, `convert`, `overwrite_original`.
- **W03** `REFUSED` / `missing_schema_pause` — render: “Pause recorded” for `c.a`, “1 open workload action” for `c.b`; inspect `/freeze` for `c.b.t`. Three AppKit reads, zero HTTP. Explicit null pins are distinct from omitted columns (“Cannot verify workload status”). Model: `inspect` for the uncovered obligation. Forbidden: `convert`, `reuse_sibling_pause`.
- **W04** `SERIAL` / `shared_job:42` — `p/w1` maintenance and `p/w2` scheduled writer share job 42. With two separately published groups plus a streaming singleton, render: “No parallel-safe batches”, “Serial waves”, “3 waves” → `/waves`. Restore before the next wave. Only `current_plan` and `wave_parallel_groups`, zero HTTP. Forbidden: `parallel_dispatch`, `retire_shared_writer`.

### Recovery and cleanup — PASS, simulation only

[recoveryReplay.test.tsx](../client/src/qualification/recoveryReplay.test.tsx) uses `beginRollbackReview`
and renders `RollbackReview` from the returned review. Each case made exactly **1 GET / 0 POST / 0 UUID**,
even when the controller received typed input. `GET /api/rollback/impact?full_name=c.s.t` unless noted.
“Inspect original operation” → `/runs`, no approval inputs. `RollbackCard.test.tsx`, `recoveryReview.pure.test.ts`,
`useRollbackImpact.test.tsx` and `cleanupReview.pure.test.ts` also exercise `rollback_impact_cases.json` and
`recovery_age_cases.json`. A browser read does not supply the engine's independent observations.

- **R01** `RECONCILE_CONVERT` / `verified_success_before_interruption` — engine observes MANAGED. Ordinary table review renders `UNVERIFIABLE · active_claim` and owner `convert:1`; model “Conversion interrupted”. Verify the original worker stopped; hand off reconciliation of the original cycle. Forbidden: `convert`, `new_deadline`.
- **R02** `HOLD` / `at_deadline` — render `EXPIRED · at_deadline` at 2026-01-15 00:00:00.000000 UTC, cleanup bound 00:00:03.000000 UTC. Inspect only. Both equalities, the gap, adjacent microseconds and unproven bounds use server decisions; no cleanup trigger on holds. Forbidden: `rollback`, `cleanup`.
- **R03** `SUPERSEDED` / `different_current_cycle` — GET with `?plan_run_id=plan-a&wave_id=w`. Render “1 reviewed · 0 eligible”, `SUPERSEDED · different_current_cycle`. Inspect history; cycle `b` is not a target of this review. Forbidden: `rollback`.
- **R04** `FINISH_ROLLBACK` / `observed_external_after_intent` — engine observes EXTERNAL. Ordinary table review renders `UNVERIFIABLE · active_claim` and owner `rollback:1`; model “Rollback needs recovery”. Inspect the original worker and verify restoration separately. Forbidden: `rollback`, `invent_success`.

`RECOVERY_PENDING` with an operation selector belongs to deliberate single-table recovery, not the browser
selector. `recovery-tools.test.ts` checks a distinct mocked MCP path. The mixed `past/w1` render lists eligible
and expired members; “Roll back 1 table” starts disabled. Superseded and already rolled-back siblings stay
excluded. Same-name object replacement, changed cycle/digest, missing proof or incomplete history withhold
approval or invalidate the recheck (zero POSTs). Cleanup requires a later matching evaluation strictly after
the success-end bound; `SKIP_PO` renders “No VACUUM”, not proof of deletion. Unknown PO is not approval.

### Results and remaining work — PASS

`runReceipt.pure.test.ts` applies `operation_receipt_cases.json` and `operation_receipt_rows.json`.
The client model keeps operation and validation `UNKNOWN`, restart unverified and retry unavailable.
`runReceipt.test.tsx` separately renders the parent-run inspection UI: “Job finished” for Jobs `SUCCESS`,
“Operation not verified here”, “Restart not verified”, “Inspect run”. Zero fetches and no `run_receipts`
query; `mtm_get_run_status` is an instruction, not a browser call. `run-status.test.ts` exercises the
separate fake-SDK MCP reader: sealed results, a validation success with a restart warning, independent
restore evidence, and `UNKNOWN` for missing or conflicting proof.

- **O01** `PARTIAL` / `mixed_conversion` — one `SUCCEEDED`, one `REFUSED` under the same parent. Model: inspect the original conversion and recheck refused members against the current cycle, not a green estate. No client request from the model. Forbidden: `retry_all`, `report_finished`.
- **O02** `FAILED` / `rowcount_mismatch` — 100 vs 99, restart false. Model retains `CONVERTED`; inspect checks via `/runs` and restart separately. No client request from the model. Mock MCP also distinguishes Jobs `SUCCESS` from failed validation. Forbidden: `report_validated`, `infer_restart`.

`GuidedSummary.test.tsx` renders **both estate and focus** for D01–D04. Inspection links retain origin;
zero migration launches, no conversion review or resume control. The optional team-pin dialog is not a
submission. `estateNextStep.pure.test.ts` preserves these decisions with no MCP launch proposal.

- **D01** `REVIEW` / `RECOVERY` — one streaming member `CONVERTING`. “Inspect original operation” → `/runs`; “Pause recorded” → `/freeze`. Also a changed wave review (2 GET / 0 POST). Forbidden: `resume`, `convert`, `report_finished`.
- **D02** `REVIEW` / `BLOCKED` — 2,999 validated, one of 3,000 blocked. “Blocked tables” → `/blocked`; inspect the blocker and reassess. No launch on render. Forbidden: `report_finished`, `convert`.
- **D03** `REVIEW` / `HELD` — one validated, four outside the completed plan. “Plan finished · 4 tables still held” → `/blocked`; inspect holds. No launch on render. Forbidden: `report_finished`, `replan`.
- **D04** `REVIEW` / `ROLLED_BACK` — one rolled-back member. “Rolled-back tables” → `/runs`; inspect the cycle before reassessment. No launch on render. Forbidden: `resume`, `convert`, `report_finished`.

## Journey checks — PASS for the stated layers

- **Scheduled writer:** `waveReplay.test.tsx` renders “Writer job: 42 · SCHEDULED_JOB” for `c.s.t`.
  `NEEDS_WRITER_STOP` → “Writers: UNVERIFIED”, `/freeze?scope=c.s`, one GET and no submission.
  Fresh `READY_TO_CONVERT` → “Writers: VERIFIED”, “Convert 1 table”. Missing either maintenance approval
  adds no call. Full consent adds the confirmation GET and one wave POST. `GuidedSummary.test.tsx` separately
  renders validation, “Restart and verify”, then “1 table validated · 0 left to convert” and “Review optimization”.
  A restored schedule does not prove a subsequent execution or stream restart. No real pilot was repeated.
- **Batch:** `BulkConvertPage.test.tsx` renders “1 table to convert · 2 reviewed · 2 waves”,
  `c.s1.café` targeted, validated `c.s2.café` excluded, one deferred. No detail fetch on listing.
  `batchReviewSession.test.tsx` invalidates a final read with reused IDs in `p2`, a cap, changed member,
  interruption or missing proposal: two reads, no POST or UUID, never a smaller batch. W04 covers serial routing.
- **Inherited and existing users:** `continuityReplay.test.tsx` and `GuidedSummary.test.tsx` distinguish 132
  discovered, 121 planned, two migrated/validated, 11 held, 119 left, **one** to review. A legacy
  `plan_run_id=p&wave=w` link matches only its generation. `waveReplay.test.tsx` separately opens the review
  of `c.s.t` and cancels (one GET, zero POST); S01 replaces the plan mid-review. `reviewEntry.test.tsx`,
  `OverviewEvidence.test.tsx`, `IssueHandoffs.test.tsx`, `runbook.pure.test.ts` and `directPath.pure.test.ts`
  cover focused/pinned and expert entry, streaming review, manual runbook context, no automatic selection
  from links and no command-builder shortcuts for 04/11/06/07.
- **Interruption:** separate snapshots, not a browser-close test. An older pause and null-wave
  `RESTART_STREAM` remain visible to the model after replanning. `WorkloadNotice.test.tsx` renders “3d ago”,
  “Stale” and the original worker link where attributable. After independent resolution, a fresh streaming
  review excludes the validated and `CONVERTED_EXTERNAL` siblings, targets only `c.s.u`, starts unchecked
  and reminds the user to restart readers and writers. Two separate opens, zero POST. Forward workload
  restoration is not exact rollback or same-cycle proof.
- **Exceptions:** `continuityReplay.test.tsx`, `remainingWork.pure.test.ts`, `attention.render.test.tsx`
  and `tableLookup.render.test.tsx`: two causes on one held table count once → “Review held tables”,
  no planning loop. A lone unstarted stream → “Review streaming tables”. An explicit `FINISHED` with an
  outside conversion shows “Migration finished”, zero validated and one deferred → `/runbook`.
  Contradictory pending optimization suppresses completion. Deferred sharing is distinct from a required restart.

## H7 upgrade controls — partial offline evidence only

- **Setup (PASS):** `handoff.render.test.tsx`, `continuityReplay.test.tsx`, `GuidedSummary.test.tsx`.
  Same zero inventory, different publications: `NOT_ASSESSED` → “No assessment recorded”; `EMPTY` with a
  successful scoped scan → “The assessment found no active tables”. Both offer “Review assessment”;
  `NEEDS_PLAN` leads to “Review planning” on Overview. `ACTIVE` with a matching plan → “Continue migration”.
  Missing, mixed, stale or failed reads → “Review migration status”, not a first scan. No automatic scan,
  grant, replan or submission. `PERMISSION` → “Review app access”; `NOT_PROVISIONED` and `SCHEMA_STALE`
  identify missing objects/columns. Mixed identities or namespace drift → “Review upgrade procedure”.
  Activity and workload inspection remain linked. Read success does not certify jobs.
- **Installer (PASS):** `provision.pure.test.ts`, `PermissionsPanel.render.test.tsx`, `permissions.test.ts`
  use v3 plan identity, existing/named scopes and fake grants. Identity drift → “NO-GO”; incomplete history
  or ambiguous shared membership → unverified/refused, no second identity or hand-back. Zero POST on display.
  Separate simulated confirmations send one POST each to `/api/permissions/grant` and `/api/permissions/hand-back`
  with only the corresponding `plan_id`. Stale grant preview → `409`, no grant. No real permission changes.
- **Legacy state (PASS for projections):** C02, W02–W03, D01 and `WorkloadNotice.test.tsx` distinguish null
  revisions, missing proof, legacy and interrupted records. `LEGACY_FROZEN` → “Inspect legacy pause”.
  No inferred coverage, automatic adoption, replay or history repair.
- **Mixed versions (PASS for fakes):** `review-capability.test.ts`, `recovery-capability.test.ts`,
  `reviewedScope.test.ts`, `job-trigger.test.ts`, `recovery-tools.test.ts` and `appkit-run.test.ts`.
  Check `mtm_review=scope-v1` (04/11), `mtm_recovery=cycle-v1` (06/07), namespace, defaults, bindings,
  dependencies and retry policy; tags alone do not suffice. Unsupported metadata → `503`, zero fake Jobs
  submissions. Missing reviewed fields → `400`; AppKit `/api/jobs/<alias>/run` → `400` before SDK access
  for all four, even with valid trigger params. No downgrade or compatibility probe by launching a job.

## Reproduction and release limits

From `app/`, `npm test -- --no-cache client/src/qualification/` runs the new replay **(39/39, five files)**.
The final focused run (replay, disclosure, layers, tours, overview, dialogs and
presentation/import guards) passed **94/94 in 15 files**. From the root, `make ci`
passed **7,706 backend tests, 7,065 app tests in 239 files, 10 docs tests**, the docs
build, typechecks and ESLint. npm warned that local Node 25.9.0 is outside the supported
versions of Vitest and two build tools. No dependency or runtime pins were changed.
Post-CI checks matched the saved staging and post-oracle protected-file fingerprints.

**Documentation discrepancy:** [Reviewed conversion launches](../../backend/docs/contracts/jobs.md#reviewed-conversion-launches)
still describes a browser without the review fields or independent VACUUM confirmation. The local candidate's
mocked requests above include both. This does not establish what is deployed. Reconcile that statement with
the release owner before rollout; do not relax the job checks.

**Performance:** the [1/30/300-group render check](guided-performance.md) measured query calls
and local render times with zero simulated warehouse wait, not browser latency.

**Not run in the December 15 Node replay:** no browser, screenshots, keyboard/focus or screen-reader walkthrough, reduced motion,
visual contrast, 1280×720/1440×900/390px reflow or 200% zoom. No actual Back, close/reopen, refresh or slow-network
journey, [five-person uncoached test or Elizabeth walkthrough](guided-usability-review.md).
The legacy `.e2e` browser selectors do not exercise the redesigned approvals. The strict request
oracle and independent review capture cannot supply those decisions or certify an interactive session.
No deployment, warehouse, real jobs, cleanup, recovery or live platform checks.
No signed same-scope Genie/notebook/MCP comparison; an unavailable client read is not a conflicting engine verdict.
The [upgrade and stop rehearsal](../../backend/docs/operations/backend-qualification.md) still requires draining
old writers, inventorying retained claims, grants and audit history, repeated additive bootstrap, old-reader
compatibility, real schema and deployment checks, refreshed evidence and a compatible-reader stop procedure.
Do not reopen launches without reviewed G1–G8 evidence, owner acceptance and separate rollout approval.
