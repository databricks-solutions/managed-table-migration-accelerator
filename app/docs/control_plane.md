# Migration Control Plane — Functional & Journey Specification

**Original specification** 1.0 · 27 Aug 2026

**Guided UX update** 15 Dec 2026 · Local candidate, not qualified for rollout.

**Supersedes** the mockups in `Migration Control Plane App v4 AppKit.dc.html` as the written record. Where this document and a mockup disagree, this document wins.

For current behavior see the [guided design changes](design-deltas.md) and
[operator guide](../../docs/12-using-the-app.md). On Migration, the next review
and urgent evidence stay visible. Optional disclosures can defer secondary reads
until first opened, but never withhold a required check or approval. Changing
workspace, control namespace or user discards transient activity and approvals.
An uncertain request stays visible across page navigation in the same session;
it is not a record of a Jobs run. Preserve its ID before leaving the app.

The [contract replay](guided-contract-replay.md) and [render samples](guided-performance.md)
use mocks. [Interaction and usability checks](guided-usability-review.md) and
[H7 acceptance](../../backend/docs/operations/backend-qualification.md#sign-off-and-downstream-consumers)
remain outstanding.

---

## PART 0 — THE CONTRACT

Read this part before building anything. Every screen in Part 3 is an application of it, and every ambiguity elsewhere is resolved by returning here.

### 0.1 What the app is

A **stateless UI over a Databricks control plane**. The browser keeps transient
reviews and confirmations, never the authoritative migration state.

Every element on every screen resolves to exactly one of two things:

1. **A read** of control data, preflight or job status.
2. **A trigger** of one deployed Databricks job via the checked route (§2.7).

Plus **notes and assignee on `migration_actions`** (§1.3) and the separate installer flow (SR17).

That is the whole surface. If a proposed feature needs anything else — an app-side calculation of readiness, a background sequencer, a state flip, a send transport — it is out of scope, and the correct response is to add a column to a control view or a step to a job.

### 0.2 What the app is not

| Not | Because |
|---|---|
| An orchestrator | One click = one job. No chaining, no waiting, no background sequencing (**SR11**). |
| A safety layer | Every gate is re-asserted inside the job, which fails closed (**SR1/SR10**). The app's checklist is a *preview* of a decision the job makes independently. |
| A calculator | The app never derives readiness, verdicts, or coverage. Those are columns. It does not import `conductor`, `executor`, or `lineage` logic. |
| A state machine | The app never flips a wave to READY. Readiness appears only after the producing job rewrites the control tables (**SR13**). |
| A messenger | No email, Slack, or PR transport. "Delivery" is the clipboard or a browser download (**SR12**). |
| A SQL runner | It runs no `SET MANAGED`, no `UNSET MANAGED`, no `VACUUM`. |

### 0.3 The one sentence to keep in mind

**The app reflects; the job enforces.**

Every piece of copy, every disabled button, every green check has to be truthful under that sentence. A green check means "a control table says this is satisfied," never "the app has verified this" and never "this will succeed."

### 0.4 Safety requirements (normative)

| ID | Requirement |
|---|---|
| **SR1** | The app never authorizes a mutation. It surfaces the gate verdict; the job decides at mutation time. |
| **SR2** | Review one current wave or full parallel batch. Type its exact ID, acknowledge recency and applicable reader warnings, and confirm compaction and VACUUM separately for this submission (§2). No resume or override. |
| **SR3** | Executors (`freeze`, `unfreeze`, `reshare`, `compat`) default to **dry-run**. Execute is a separate, deliberate selection. |
| **SR4** | Compatibility Mode never invents a storage location. Execute stays disabled until a human supplies one. |
| **SR5** | Rollback needs a complete historical impact review, server digest, exact typed target and reason. Interrupted operations require operator inspection, not a browser launch. |
| **SR6** | Cleanup requires one eligible table, its typed name and independent irreversible VACUUM approval. A quiet-window confirmation never authorizes cleanup. |
| **SR7** | Every data surface has explicit loading / empty / not-available-yet / error states. "No evidence" is never rendered as "safe." A fabricated zero is a defect. |
| **SR8** | Advisory data (convert window, cluster sizing, blast radius) is styled as a hint and never gates a control. |
| **SR9** | Mutating actions are visually distinct (danger red) from non-mutating (green/teal). Mutation is encoded on the next-step card's border. |
| **SR10** | The app shows compaction, stream and writer coverage; `job_04_convert` enforces the live gates. |
| **SR11** | Freeze and convert are always **separate launches**. There is no "Freeze & convert" button and nothing auto-releases. |
| **SR12** | No send transport. Owner hits are copied or downloaded; the operator carries them. |
| **SR13** | The app never flips wave, table or gate state. The signed-in installer records scopes, `INSTALL\|…` ownership records and `INSTALL_*` audit rows under SR17. Hand-back records revocation; a later `07` can close the reminder. |
| **SR14** | Stream-stop coverage checks attributed streams. Unattributed streams require manual inspection, never a covered label. An unidentifiable workload can prevent pause or restart confirmation (§3.8). |
| **SR15** | The app's own identity never grants. Its service principal never issues `GRANT` or `REVOKE` and never changes an owner. A signed-in admin may grant *through* the app with their own forwarded token (SR17). Unity Catalog checks the admin's rights, not the app's, so this adds no authority to the app. |
| **SR16** | The convert identity grants only through Authorize (`job_03d`): only what it may grant itself, each recorded in `ownership_ledger`, revoked by `07` only where it was added. |
| **SR17** | The installer may grant, under seven conditions: (1) as the human installer (notebook session, CLI profile, or the admin's forwarded token in the app; never a job `run_as`, never the app SP); (2) from the closed plan `provision.grant_plan` builds (never `ALL PRIVILEGES`, never an owner change); (3) to the grantee rule's principal (the jobs' identity as deployed, the deployer by default; a person is named before you confirm, and a deployed identity other than the one holding this install's grants stops the install); (4) on the resolved scopes only: named, else stored, else `all` (grantable scopes with visible external tables, at catalog level where possible), listed with how to narrow before you confirm; (5) dry run by default, with execution behind `confirm_grants=true`, `--confirm-grants`, or **Grant** after a preview carrying the same `plan_id`; (6) an `INSTALL_GRANT` / `INSTALL_REVOKE` audit row before each statement, a live `SHOW GRANTS` read-back for grants, and a fresh eligibility check before each app revocation; (7) a grant the installer cannot issue is printed with its grantor and never retried under another identity. The app door never changes the jobs identity (a redeploy) and never runs uninstall. Full design: [`install-and-permissions.md`](../../backend/docs/install-and-permissions.md) §9. |

---

## PART 1 — THE DATA & JOB CONTRACT

### 1.1 The twenty-one jobs

Bundle keys. These are the only jobs that exist; a trigger surface that does not name one of these is a specification defect.

| Key | Stage | Mutates | Purpose |
|---|---|---|---|
| `job_00_profiler` | Discover | no | Scans Unity Catalog, builds `table_manifest`, classifies EXTERNAL tables, captures size / lineage / streaming / compaction signals, seeds `migration_actions`. |
| `job_01_source_scan` | Discover (tier 2) | no | Scans the code corpus. Turns a flag into a file, a line, a job id, an owner. Populates `path_access_locations`, `streaming_plan`, `consumer_runtime_plan`. |
| `job_02_wave_planner` | Plan | no | Buckets tables, slices into waves, writes `wave_plan` / `wave_status`, pins a `plan_run_id`. |
| `job_03_dry_run` | Assess | no | Per-table eligibility. Writes `DRY_RUN_OK` or `BLOCKED` + a blocker code with a remediation in `migration_runbook`. |
| `job_03b_compaction_scan` | Assess | no | Attributes OPTIMIZE / Predictive Optimization actors so freeze knows what to pause. Unattributed compaction stays MANUAL. |
| `job_03c_freeze` | Freeze (left bracket) | metadata, reversible | Pauses attributed compaction jobs, disables PO, stops attributed streams. Records prior state in `freeze_ledger`. Dry-run by default. |
| `job_04_convert` | **Convert — the one gate** | **yes** | `ALTER TABLE … SET MANAGED`. Verifies every gate and fails closed. Never pauses anything. |
| `job_05_validate` | Validate | no | Compares post-convert state against the pre-convert snapshot. → `VALIDATED`. |
| `job_05b_unfreeze_verify` | Unfreeze (right bracket) | metadata, reversible | Restarts streams from existing checkpoints and verifies restoration. Redundant maintenance can stay paused. Dry-run by default. |
| `job_06_rollback` | Rollback | **yes** | Rechecks the reviewed table or historical wave before `UNSET MANAGED`. |
| `job_07_post_convert_cleanup` | Cleanup | **yes, irreversible** | Rechecks one validated table, including live Predictive Optimization and the later cleanup deadline. |
| `job_08_conductor` | Recommend | no | Writes the `migration_next_actions` snapshot. |
| `job_08_reshare` | Post-convert | no | REMOVE + ADD each converted table back into its D2D share WITH HISTORY. Dry-run by default. |
| `job_08b_enable_compat` | Post-convert | no | Enables Compatibility Mode. Requires a human-supplied empty external location. Dry-run by default. |
| `job_09_get_started` | Get started (orchestrator) | no | Non-mutating discover→plan→conduct chain: runs `job_00_profiler` then `job_02_wave_planner` (which tails the conductor) via `run_job_task`. One click takes a fresh estate to a recommended next step. Exposes only `catalog_filter` / `schema_filter`. Never runs `SET MANAGED`. App alias `get_started`. |
| `job_10_campaign` | Prep | no | Per-schema campaign: dry run + scans + conductor. Advances a schema to DRY_RUN_OK or BLOCKED. Never converts. |
| `job_11b_bulk_freeze` | Bulk freeze (left bracket) | metadata, reversible | Freezes attributed compaction + streams across every wave in a parallel `batch_id`. Dry-run by default. |
| `job_11_bulk_convert` | **Bulk convert — the one gate, per wave** | **yes** | Reviews bind the full batch. Only waves with remaining targets run; each worker rechecks its gates. |
| `job_11c_bulk_validate` | Bulk validate | no | Checks converted tables by distinct member schema. |
| `job_11d_bulk_unfreeze` | Bulk unfreeze (right bracket) | metadata, reversible | Restarts and verifies workloads for the batch. Dry-run by default. |
| `job_e2e_seed_stream` | Test fixture | yes | **No operator-facing surface, by design.** Not in the UI. |

Job availability in the bundle does not imply a browser launch. The bindings
are in `app/resources/app.yml`; see §2 for reviewed submissions and §3.5 for exclusions.

### 1.2 Selected queries

All live in `config/queries/`. Column lists are the minimum the UI consumes.

| Query | Feeds | Key columns |
|---|---|---|
| `migration_progress` | Estate KPIs | `external_total`, `total_size_bytes`, `eligible_count`, `blocked_count`, `review_count`, `converted_count`, `converting_count`, `est_copy_minutes_total` |
| `estate_discovery` | Migration first-run landing + current table state + read-location footer | `tables_discovered` (`COUNT(*)`), `schemas_discovered` (`COUNT(DISTINCT catalog.schema)`), `last_assessed_at` (`MAX(assessed_at)`) — one row over `table_manifest`; counts are `0` (not NULL) on an empty manifest, `last_assessed_at` is NULL until the profiler stamps a row |
| `estate_rollup_by_size_band` | Size-band bars | `size_band`, `table_count`, `total_size_bytes`, `total_copy_minutes`, `total_copy_seconds`, `total_downtime_minutes` — whole-estate inventory (all states), canonical band order |
| `migration_next_actions` | Guided recommendation card | `snapshot_id`, `as_of`, `plan_run_id`, `disposition`, `remaining_reasons`, `next_step_kind`, `next_wave_id`, `next_bucket`, `next_selector`, `next_job_alias` |
| `wave_plan_status` | Wave selection | `plan_run_id`, `wave_id`, `bucket`, `group_key`, `wave_state`, `membership_complete`, `plan_stale`, `claimed`, `rolling_back`, `converting`, `total_tables`, `dropped`, `remaining_tables`, `dry_run_ok` |
| `wave_members` | Member list and review cross-check | `plan_run_id`, `wave_id`, `wave_member_count`, `bucket`, `full_name`, `eligibility`, `state`, `state_revision`, `operation_id`, `drift_kind` |
| `preflight_scope` | Wave evidence cross-check and exact table lookup | `current_plan_run_id`, `scope_count`, `producer_evidence_ok`, member identity, revisions, workload and reader evidence |
| `schema_locations` | Source→managed roots panel (`LocationPlanPanel`) in ConvertGateDialog + Waves detail + Migration prep look-ahead | `wave_id`, `wave_order`, `wave_label`, `catalog`, `schema`, `table_count`, `source_root` (DISTINCT parent of `table_manifest.storage_location`; NULL when >1), `source_root_count`, `managed_location`, `managed_scope_type` (`SCHEMA`/`CATALOG`/`METASTORE`), `region`, `cloud`, `managed_status` (`CONFIGURED`/`NOT_CONFIGURED`/`UNRESOLVED`/`NOT_EVALUATED`) — read-only; scope ROOTS only, never per-table paths; managed resolution mirrors `locations.effective_managed_location`, `NOT_EVALUATED` = the dry-run hasn't written `location_map` for the scope yet |
| `wave_action_status` | "Waves this can unlock", per-wave prereqs | `wave_id`, `action_key`, `kind`, `phase`, `blocking`, `status` |
| `wave_parallel_groups` | Current `bulk_decisions` publication | `plan_run_id`, `group_count`, `plan_wave_count`, `wave_id`, `bucket`, `batch_id`, `batch_decision_version`, `batch_as_of`, `batch_disposition`, `batch_evidence_complete`, `batch_plan_finished`, `batch_next_step`, `batch_recommended`, `batch_explicit_start`, `batch_remaining_reasons`, wave counts and workload evidence |
| `action_queue_open` | Papercut queue, workstream actions | `action_key`, `action_id`, `kind`, `scope_ref`, `target`, `title`, `phase`, `blocking`, `status`, `assignee`, `notes`, `opened_at`, `age_days`, `owner_team`, `evidence` |
| `table_manifest_flagged` | Workstream counts + risk rollups | `full_name`, `eligibility`, `state`, `size_band`, `blockers`, `has_path_based_access`, `has_streaming_writer`, `has_external_non_databricks_writer`, `has_below_floor_consumer`, `needs_compatibility_mode`, `is_delta_shared`, `uniform_iceberg_enabled` |
| `path_access_locations` | Path-access evidence | `full_name`, `source_path`, `cell_or_line`, `matched_path`, `owner` |
| `streaming_plan` | Streaming evidence | `full_name`, `job_or_pipeline_id`, `stream_type` (`DLT`/`STRUCTURED_STREAMING`/`UNKNOWN`), `role` (`READ`/`WRITE`), `owner`, `confidence` |
| `consumer_runtime_plan` | Old-runtime evidence | `consumer_name`, `consumer_type`, `dbr_version`, `tables_read`, `owner`, `last_seen_at` |
| `blocked_and_review` | Needs attention | `full_name`, `eligibility`, `state`, `blockers`, `remediation`, `stuck_kind`, `open_blocking_actions` |
| `reconciled_manifest` | Coverage → Reconciled tables | `full_name`, `catalog`, `schema`, `table_name`, `state`, `disposition` (`converted_external`/`dropped`/`stale_unexplained`), `workspace_id`, `last_seen_at`, `reconciled_at`, `reconcile_detail` — out-of-band conversions/drops the profiler reconcile pass explained (cause-known rows; the card filters out `stale_unexplained`, which the `stale_manifest` card owns) |
| `freeze_ledger_open` | Workload inspection | `ledger_key`, `action_key`, `status`, `op_kind`, `scope`, `catalog`, `schema`, `full_name`, `target_kind`, `target_id`, `prior_pause_status`, `prior_po_enabled`, `prior_run_id`, `trigger_type`, `checkpoint_location`, `freeze_run_id`, `plan_run_id`, `wave_id`, `dry_run`, `frozen_at`, `updated_at`, `evidence` |
| `migration_runbook` | Do by hand | `phase`, `blocking`, `title`, `statement`, `source_kind`, `order_key`, `action_key` |
| `audit_log_feed` | Recorded actions | `audit_id`, `created_at`, `full_name`, `detail`, `wave_id`, `job_run_id` |
| `stage_run_ledger` | Stage records, not operation results | `ledger_id`, `stage`, `job_run_id`, `started_at`, `tables_converted`, `tables_failed`, `tables_skipped`, `tables_reconciled` |
| `rollback_candidates` | Table discovery only | `full_name`, `state`, `conversion_cycle_id`, `uc_table_id`, `deadline_at` (rollback) |
| `cleanup_candidates` | One-table cleanup review | `full_name`, `conversion_cycle_id`, `uc_table_id`, `deadline_at` (cleanup), `evaluated_at`, `po_enabled`, `disposition`, `reason` |
| `burndown_from_audit_log` | Burn-down chart | `day`, `converted_cumulative`, `remaining` — **a computed projection over CONVERT events, not a stored series** |
| `comms_feed` | Owner-hit export | `owner`, `action_key`, `full_name`, `evidence`, `remediation` |

### 1.3 The one write

`migration_actions`, operator-owned columns only:

`assignee` · `notes` only. Status, resolution and evidence are engine-owned.

**Never** identity or generator-owned columns. **Never** a delete — a cleared signal flips to `OBSOLETE`.

Behaviour: **optimistic**. The edit paints immediately, reconciles on the next read, and on failure reverts the row and raises a toast carrying the verbatim SDK error.

### 1.4 Static client content (not queries)

Deliberately hardcoded in the client, because it is editorial rather than data:

- Group stage names and review labels
- Preparation examples and review links
- Per-workstream "what usually goes wrong here" copy
- Genie suggested questions
- Setup guidance and links on Connection & policy (not the diagnostic results)
- The How-it-works page in its entirety

### 1.5 Vocabulary

**`next_step_kind`** describes the published recommendation (§3.1), not permission
to execute a job. `lease` means Authorize; it does not change ownership.

**`action_key`** — `kind|scope_ref|target`, e.g. `FIX_PATH_ACCESS|edp_brz_dev.risk_models|`. Actions are identified by `action_key` or UUID `action_id`. **Never a synthetic `ACT-####`.**

**`ledger_key`** — `op_kind|scope_ref|target`. One table or schema obligation, not a unique physical workload.

**Table states** describe individual members. `DRY_RUN_OK` is not a wave verdict.

Two **out-of-band** states are written only by the `job_00_profiler` reconcile pass, on proven live
evidence (never by the app): `CONVERTED_EXTERNAL` (found live `MANAGED` — converted outside this
tooling; counts as migrated) and `DROPPED` (a positive `NOT_FOUND` probe — left the active universe).
The Coverage page's **Reconciled tables** card surfaces them; progress views count
`CONVERTED_EXTERNAL` as migrated and exclude `DROPPED` from denominators.

**Wave buckets** (planner order): `streaming` isolated → `compat` → `share` → `final_large` → `pilot` → `normal`.

**Wave states:** `PLANNED` · `READY` · `AWAITING_ACTIONS` · `BLOCKED` · `IN_PROGRESS` · `DONE` · `ROLLED_BACK`.

Counts and state labels can identify a group to inspect. `CONVERTING`, `ROLLING_BACK`,
an active claim or a legacy `resume` recommendation never authorizes a launch.

---

## PART 2 — THE CONVERT GATE

The single most important mechanism in the product. Everything else is navigation.

### 2.1 What `job_04_convert` verifies

The [reviewed launch contract](../../backend/docs/contracts/jobs.md#reviewed-conversion-launches)
applies to `04` and each `11` worker. Plan, membership, revisions, operation ownership,
eligibility, access, location, workload coverage and maintenance history are checked
by the jobs. A dry run, past `GO`, review digest or quiet activity log is not permission.
The server checks job compatibility at review and submission; no legacy fallback.

### 2.2 Freeze is not part of convert

- Freeze covers supported maintenance jobs, schema Predictive Optimization, attributed streams and scheduled/event writer jobs. Shared jobs and schema settings can affect other tables.
- `job_04_convert` **verifies** freeze coverage. It pauses nothing.
- Nothing auto-releases. `job_05b_unfreeze_verify` is a separate operator step.
- There is no combined button. Ever.

**Read-only during copy is an expectation, not a lock.** Coordinate manual and
unattributed work separately. An estimated table switch is not the time workloads stay paused.

### 2.3 Review one wave

Migration (including Focus), Waves, Convert (expert) and Streaming use `ConvertGateDialog`.
Require exactly one summary for the selected current plan, wave and bucket. A link,
filter or count locates a candidate, not a launch. Never substitute a newer plan.

**Review conversion of N tables** reads `GET /api/convert/preflight?target=wave:<id>`.
Require `resolved_as=wave`, the matching plan, wave and bucket, `READY_TO_CONVERT`,
a matching `mtm_convert` proposal and a complete `scope_digest`, `members` and
nonempty `actionable_members`. Show names, exclusions and counts from that response.
Cross-check `wave_members` and `preflight_scope` for completeness, exact names,
eligibility, state, decimal-string or null revisions and operation ownership.
`schema_locations` supplies known roots, not per-table destinations. Both wave
and batch digests must be 64 lowercase hex characters supplied by the server.
Never assemble a review from pages, historical checks or a client-computed digest.

### 2.4 Review one parallel batch

`BatchReviewDialog` requires a complete current `bulk-v1` publication with an
`ACTIVE`, unfinished `bulk_convert` decision. Each review reads one focused
`GET /api/convert/preflight?target=batch:<id>&for=bulk_convert`. Require `scope=bulk`,
`verdict=FOCUSED`, matching plan, batch, `batch_digest`, all `waves`, matching
`batches[]` summary and top-level `next_step.step` and `next_step.alias` both `bulk_convert`
with matching pins. Individual wave checks are optional context only.

Keep migrated siblings and deferred warnings visible. Only eligible `DRY_RUN_OK`
targets count toward **Convert N tables**. A recommendation badge, `resume_convert`,
`FOCUSED` or a digest alone is insufficient. Never substitute another batch.

### 2.5 Inspection instead of conversion

Missing, capped, stale or contradictory evidence, unsupported deployments, mixed
batch risk, active claims and interrupted members prevent submission. Inspect the
original operation in Activity, including any `CONVERTING` member even if listed
as actionable. Only a fresh review after resolution can target remaining work.
Validation, finish and already-done verdicts do not offer conversion.

### 2.6 Confirm once

Type the exact wave or batch ID. All boxes start unchecked. Acknowledge recent
maintenance and, when warned, notification of external reader teams (UI only).
Confirm independently for **all reviewed tables**:

- Compaction, including OPTIMIZE, ZORDER and liquid clustering, is paused through conversion.
- Across all clients, no VACUUM ran during the lookback (default 120 minutes)
  and none is active or scheduled through conversion. A quiet log can be incomplete.
  This does not authorize VACUUM.

**Convert N tables** consumes the review before awaiting a fresh read. Compare the
same scope, digest, membership, impact and warnings. A failed or changed check,
intervening run, target change or close clears approval. **Review updated group**
starts over. Review, refresh, focus, navigation, cancel and Escape never submit.
Cancelling a pending check cannot recall an already submitted job.

### 2.7 Checked submission

At most one `POST /api/jobs/:alias/trigger` per confirmation, with exactly
`{request_id: <fresh UUID>, params}`. Both aliases require literal boolean
`confirm_compaction_paused=true` and `confirm_vacuum_window=true` plus only:

- `convert`: `wave_ids` (one ID), `expected_plan_run_id`, `expected_scope_digest`.
- `bulk_convert`: `plan_run_id`, `batch_id`, `expected_batch_digest`.

Use the approved identifiers and digest. Never forward suggested tool arguments,
`confirm`, `confirm_execute`, `operator`, `include_streaming`, tuning or gate overrides.
The generic job dialog cannot launch conversions. No `/run` fallback.

### 2.8 Coverage and follow-up

The wave review shows blockers, permission, writer schedules, pause coverage,
reader cautions and post-convert work. Distinguish `VERIFIED`, `NOT_REQUIRED`,
`UNVERIFIED` and unknown. A pause or permission gap leads to separate review,
not an override. Show grant requests as supplied; Authorize can address the
whole gap only when `authorize_can_close` says so. Ownership does not change.
Select a streaming wave explicitly and restart all affected readers and writers
from checkpoints afterward, without full refresh.

### 2.9 Trigger guard and replies

Lock before dispatch and reject duplicate pending submissions. Team-pin changes
can queue behind the conductor; they are not a conversion exception. **Submitted**
requires a matching alias, request ID and valid run identity. It proves no outcome.
For `400`, correct and review; for `404` or a missing binding, check configuration;
for `409`, inspect the active run, which may belong to someone else; for `503`,
check evidence and deployment. A timeout, `502`, lost or malformed reply or
mismatched receipt means **Submission uncertain — inspect Activity**. Never retry
automatically or issue another request ID for that confirmation.

### 2.10 Advisory data — how to phrase it

**Writer schedule.** An estimated next write is not a lock or a safe start time.
Keep other writers off the reviewed tables, including external and ad hoc writers.

**Blast radius.** Lineage-derived, a floor.

- Label: *"~3 downstream consumers"*
- Tooltip: *"From Unity Catalog lineage (sampled, ~90-day). A floor, not an exact count — 'no evidence' ≠ 'no consumers'."*

**Cluster sizing.** Advisory. Styled as a hint.

---

## PART 3 — SCREENS

`components/nav.ts` groups the routes registered in `client/src/App.tsx`:

- **Primary** — Migration (`/overview`), Tables (`/tables`), Needs attention (`/blocked`), Activity (`/runs`).
- **Advanced** — Waves, Convert (expert), Bulk convert, Workload inspection, Coverage, Estate dashboard, Do by hand, Workstreams.
- **Support** — How it works, Connection & policy.

Advanced opens for its deep links, including `/workstreams/:workstream`.
Keep query parameters and fragments on the current URL. This bundle binds
all four bulk jobs; showing `/bulk` grants no access. Neither the displayed
identity nor a URL supplies a role. Tours are opt-in. Ask Genie stays in the header.

---

### 3.1 Migration (`/overview`)
`pages/overview/OverviewPage.tsx`
**Reads** `migration_next_actions` · `migration_next_actions_by_scope` · `estate_discovery` · `coverage_report` · `blocked_and_review` · `freeze_ledger_open` · `current_plan` · `wave_plan_status` · `wave_gate_latest` · `migration_progress` · `estate_rollup_by_size_band` · `burndown_from_audit_log`

**One recommendation, not an estate stage.** Show purpose and focus even without
the tour, then running work and recorded pauses, one review or inspection path,
held work and optional evidence. Only a matching `ACTIVE` group and applicable
step get a rail: Discover → Prepare → Convert → Verify → Finish. Highlight the
current stage without declaring earlier ones complete. Neither `done` nor
legacy `resume` is a stage or launch.

**Before opening details**, name the target, impact, approval and uncertainty.
Distinguish copy time, the estimated switch and unknown pause duration. Show the
rollback limit before conversion (§2.3). **Why this group?** explains bucket,
size, dependencies and sampling limits. **Technical details** holds identifiers,
history and sizing. Only a matching single-schema preparation command may appear.

**Offline examples.** Of 132 discovered, 121 are planned, including 2 migrated.
That leaves 119 to convert, 11 held outside the plan and one table under review.
D01–D04 require inspection in both estate and focus: interrupted, blocked despite
rounding, held after plan completion, or rolled back. For a scheduled writer,
validation does not clear outstanding restart work. Restoring a schedule is not
run proof. Offer **Review optimization** only on the matching recommendation
without conflicting obligations.

**Estate burn-down** — `burndown_from_audit_log`. Labelled as **derived from audit_log CONVERT events over time — a computed projection, not a stored series.** The audit projection is SPARSE (zero-conversion days are absent), so the client **gap-fills to a dense daily series** (`burndown.pure.ts::burndownDailySeries`) before charting — the even-spaced sparkline then reads as a true day-scaled axis and idle stretches show as plateaus, not a smooth climb. (A projected completion date, styled as a projection, is still a follow-up — the burn-down query carries no `remaining` series to anchor it.)

**Estate by size band** — `estate_rollup_by_size_band`. A whole-estate INVENTORY (every lifecycle state, not remaining-only — titled "Estate", not "Effort", to avoid implying work-left). Copy time is derived from the SECONDS sum (`total_copy_seconds`) so sub-GB bands that round to `0.00` minutes still show `<1 min` instead of `0`, and reader/writer **downtime** (`total_downtime_minutes`) is shown alongside as the SET MANAGED-relevant number. Bars are canonically band-ordered.

**Landing context is not a decision.** `NEVER_PROFILED`, `PROFILED_UNPLANNED`,
`ZERO_DISCOVERY` and `READY` describe successful reads only. `OverviewEvidence`
preserves `DataSurface` startup, readiness and error states. A missing publication
does not request profiling or planning. **Refresh status** reads the results again;
**Recompute recommendation** confirms a separate estate-wide job.

**Published decision.** `NOT_ASSESSED` reviews assessment setup, `EMPTY` shows the
assessed scope, and `NEEDS_PLAN` reviews planning. `REVIEW` lists issues without
a launch. `UNKNOWN` offers inspection. `FINISHED` needs a current, complete
publication and no conflicting evidence. Plan completion alone does not clear
held tables. Focus requires one matching scope, raw timestamp, snapshot, plan
and pin status. A missing focused result never selects the estate instead.
Show the published reasons and recorded deferred actions separately. Historical
checks carry their source and timestamp and cannot establish present safety.

**Read-location footer** (`ReadLocationFooter`) — a diagnostic that
reads the server-authoritative `catalog.schema` from `useCatalog()` (the `CatalogProvider` fed by
`/api/config`) plus the `estate_discovery` row count, rendering *"Reading `cat.schema` — N
discovered rows"*. It makes an otherwise-inexplicable "succeeded but empty" screen a one-line fix
when the app reads a different location than the jobs wrote (`manifest_catalog`/`manifest_schema`
mismatch). It uses `useCatalog()`, **not** a raw fetch, and required **no** change to
`/api/diag/readiness`.

---

### 3.1b Tables (`/tables`)

Read-only. Start with `wave_plan_status`. Fetch `wave_members` only when a
group opens. Withhold partial, duplicate or drifting lists. Check plan, wave,
bucket and `wave_member_count` against the summary, including dropped members.

Only explicit submission of an exact `catalog.schema.table` calls `preflight_scope`
via `useMigrationQuery`. Bind `target_full_name` and send empty strings for
`target_catalog`, `target_schema` and `target_wave_id`. Never send all four empty.
Reject blank parts and wildcards. Editing clears the previous result.

Require one matching `full_name` and `scope_count=1`. Distinguish not found,
ambiguous and unavailable; browsing is independent. Only link a matching
current group (`current_plan_run_id = plan_run_id`, wave, bucket, scope and
size agree). Explain sibling impact. A match is not a conversion review.
Activity opens without an inferred run. `/convert?table=…` only highlights
the name for a separate historical review.

### 3.2 Workstreams (index)
`pages/workstreams/WorkstreamsPage.tsx`
**Reads** `workstream_counts`
**Triggers** none

Eight categories: streaming readers and writers, external writers, path-based
access, external readers, older runtime, concurrent writer jobs, convert
permission and post-conversion maintenance. Counts overlap. Maintenance counts
recommendations, not tables. Never sum the cards or treat zero as coverage.
Re-sharing goes to the group's finish review, not a ninth category.

---

### 3.3 Workstream detail — a lens, not a convert surface (except Streaming)
`pages/workstreams/WorkstreamDetailPage.tsx`
**Streaming reads** `streaming_waves` · `current_plan` · `wave_plan_status` · `wave_members` · `wave_gate_latest` · `streaming_plan` · `action_queue_open` · `freeze_ledger_open`
**Streaming triggers** `job_03_dry_run` · `job_04_convert` · `job_05_validate` · `job_05b_unfreeze_verify`

Only Streaming can open the shared conversion review from a workstream.

Each category explains what to verify. Highlight exact matches without hiding
peers. An external writer can block conversion even without an action. Review
the recorded permission request verbatim and preview the full Authorize scope.
Workload stops and restores lead to Workload inspection. Preserve manual and
unmapped work in Do by hand. Editing an assignee or notes never clears a hold.

**Workstream-specific corrections:**

- **External readers (Compat Mode)** — post-convert and non-blocking. Those tables convert normally. The preferred exit is the UC open APIs (Unity REST / Iceberg REST + credential vending): the operator copies the schema's `GRANT EXTERNAL USE SCHEMA` and presses **Mark open APIs**, which runs the `08b` defer with the fixed reason, and the row then reads *Not needed: readers use UC open APIs* (T49). Compatibility Mode is the fallback for a reader that cannot. For those tables, the supplied **empty** external location (empty, not reused in the last 7 days; per-table via `compat_location_map`) gates the **ENABLE_COMPAT executor**, which runs *after* conversion. No location ⇒ the table still converts (MANAGED) but a path-based external reader stops until it moves to the open APIs or compat is enabled, and ENABLE_COMPAT stays MANUAL. Compat is read-only for external clients — it does **not** rescue external writers. Do not imply compat blocks or precedes convert. The readers are still **warned before** the convert, with a UI-only acknowledgement on the convert gate and bulk-convert dialog (T50).
- **Streaming** — a link locates a wave; the operator selects it. Check manual stream records and outstanding actions. Schema checks, wave review and restart are separate; a missing list proves nothing. See CUJ-7.
- **Concurrent writer jobs** — preview only, for one whole schema including streams and maintenance. Executing a pause elsewhere can cancel active runs.
- **Path-based access** — use table names first. The workspace-wide scan must recheck previously located references. Zero hits alone prove nothing. Offer only supported redirect opt-in or revocation, never a generic manual clearance.
- **Old runtimes** — *"'No evidence' is not 'safe': a consumer that has not run inside the lookback window shows as absent. Check staleness before concluding a reader is gone."*

---

### 3.4 Waves
`pages/waves/WavesPage.tsx`
**Reads** `current_plan` · `wave_plan_status` · `wave_members` · `wave_gate_latest` · `schema_locations`

Expand a wave under **Available groups** to inspect members, drift and historical evidence. The board
links to Migration for the recommendation; it does not pick the first runnable row.
Replanning is guarded during active work. A verified selection can open §2.3 or
show the wave's finish step. `dry_run` and `validate` use `catalog_filter` and
`schema_filter`, one schema per check, including siblings in other waves.

---

### 3.5 Convert (Expert)
`pages/convert/ConvertPage.tsx`
**Reads** `current_plan` · `wave_plan_status` · `wave_gate_latest` · `schema_locations` · `rollback_candidates` · `cleanup_candidates` · `GET /api/rollback/impact`
**Triggers** `job_10_campaign` · `job_03_dry_run` · reviewed `job_04_convert` · `job_06_rollback` · `job_07_post_convert_cleanup`

Filter by schema, bucket or wave, then select one wave. No schema, bucket, CSV
or tuning controls reach conversion. Campaign checks one exact `target_schema`;
its streaming option affects the verdict only. Where campaign cannot target a
name literally (e.g. `_` in a LIKE pattern), offer a separate exact schema dry run.

**Rollback and cleanup are separate decisions.** Candidate lists are for
discovery. New rollback commands require a time strictly before proven conversion
intent start + 336 hours; cleanup strictly after proven success end + 336 hours.
Neither at equality, in the gap or with unproven bounds. Use server evidence,
not a countdown. Focus changes discard consent. Confirmation re-reads before
at most one checked `/trigger` request (§2.9).

- **Rollback:** review one `full_name` or both original IDs (`plan_run_id`,
  `wave_id`), never today's wave number alone. Display every member including
  skipped siblings, reason, disposition, evaluation time, both UTC deadlines,
  exact microseconds, cycle, object and revision. Require complete matching
  evidence, eligible work and `expected_recovery_digest`. Recheck all members
  and the digest; a later evaluation alone is not drift. A boundary refresh
  clears consent. Send only the reviewed target, digest and nonblank `reason`
  after the user types the target. `RECOVERY_PENDING` leads to **Inspect original
  operation**; the browser never requests or submits `recover_operation_id`.
- **Cleanup:** require a newer `ELIGIBLE` read of the same name, cycle, object
  and deadline. `SKIP_PO` offers no VACUUM and does not prove files were removed.
  Send only `full_name` and `confirm_vacuum=true` as parameters. The request
  has **no cycle digest**. The app offers no cleanup preview, estate scope or
  permission handback here. The server checks cleanup compatibility only on
  submission; the job rechecks live conditions.

---

### 3.5b Bulk convert
`pages/bulk/BulkConvertPage.tsx`
**Reads** `wave_parallel_groups` · `current_plan` · batch-scoped action queues for finish steps
**Triggers** `job_11b_bulk_freeze` · `job_03d_lease_ownership` (`plan_run_id` + `batch_id`) · `job_11_bulk_convert` · `job_11c_bulk_validate` · `job_11d_bulk_unfreeze` · the finish jobs `job_08_reshare` · `job_08b_enable_compat` · `job_08c_enable_optimization` (each with `plan_run_id` + `batch_id`)

Route `/bulk`. Runs a **parallel-safe batch** of non-conflicting waves as a bounded campaign — the app twin of the `11_bulk_cockpit` notebook. **Read + trigger only:** the planner computes the batches, the jobs enforce every gate; this screen only reflects and launches (SR11/SR13).

- **Decision** — read the complete unfiltered `bulk_decisions` publication through `wave_parallel_groups` for one current plan. Check group and plan counts; do not sum repeated totals, infer a step from counts or replace the published recommendation. Batch reasons are plain text.
- **One launch per step** — pause, Authorize, reviewed conversion (§2.4), validation by distinct schema, restart and finish. Each uses the plan and batch. For pause, Authorize and restart, preview (`confirm_execute=false`) and execution (`true`, type the batch ID) are separate. A `bulk_dry_run` recommendation offers separate schema checks, not a batch dry-run job.
- **Finish steps and lease truth (M6.2).** After validate, the card renders the batch's re-share / Compat / optimize through the shared `FinishStepCta`, scoped by `plan_run_id` + `batch_id` (`08` / `08b` / `08c`; Compat takes one empty path per table; optimize offers the PO decline). A batch's unfreeze stays on the bulk-unfreeze buttons. The Authorize (lease) count is `wave_status.open_lease` as stored: the tables still to convert whose latest `convert_authority` verdict is missing or not AUTHORIZED. See design-deltas T45 and T51.
- **Streaming starts stay serial.** Keep validation and restart work visible even when a parallel start is not available.

---

### 3.6 Needs attention
`pages/blocked/BlockedPage.tsx`
**Reads** `blocked_and_review` · `wave_plan_status` · `migration_next_actions` · `wave_gate_latest` · `action_queue_open` · `freeze_ledger_open` · `action_queue_deferred_for_wave` · `convert_authority_for_plan`
**On demand** `table_manifest_flagged` · `wave_members` · `preflight_scope`
**Triggers** none

The former blocker list is now four separate views:

1. **Held before planning** counts distinct named tables from a successful assessment-holds read. Keep every reason in grouped and flat views. Failed reads are unknown.
2. **Problems in the plan** expands affected members. Do not attribute a group check to a specific member without evidence.
3. **Required follow-up** retains published obligations even without queue rows, including shared, manual and schema work.
4. **Advisories and deferred decisions** separates warnings, previews and decisions from execution.

Show the affected scope, contacts, reason, evidence, instructions and verification
where available. A failed scan can leave previous evidence. **Refresh evidence**
reads again without retrying, replanning or converting. Encoded, allow-listed
links carry `fromPlan`, `fromWave`, `fromFocus` and `table` as display context
only. Offer **Return to this group** only for a unique, complete, non-stale
group in the same current plan. Otherwise explain why and link to the current
recommendation. See [offline cases](design-deltas.md#resolve-issues-without-losing-context).

---

### 3.7 Activity
`pages/runs/RunsPage.tsx`
**Reads** active and recent Jobs runs · `estate_discovery` · `stage_run_ledger` · `audit_log_feed`
**Triggers** none

- **Inspect Activity** keeps the submitted alias, parent run ID and link when
  available. A conflict or the latest run for that alias cannot replace it.
  Failed reads are not empty histories. Failed or cancelled jobs may have changed tables.
- **Jobs status** is independent of **Operation outcome**, **Data validation**
  and **Workload restoration**. A green Jobs result reads **Job finished**.
  **Current table state**, stage counts and audit samples certify none of the
  three outcomes. Missing evidence does not mean no work.
- **Operation not verified here · Inspect run** directs the operator to Jobs
  and optional [exact-run instructions](../../docs/12-using-the-app.md#inspect-a-run).
  The browser neither calls MCP nor interprets raw receipts. See the
  [offline cases](design-deltas.md#run-inspection-and-recovery).

---

### 3.8 Workload inspection

**Read-only `/freeze`.** The shell notice and page share `freeze_ledger_open`,
`action_queue_open` and `migration_next_actions` (`PENDING_RESTART` / `RECOVERY`).
The notice is nonblocking. Keep records across plans, manual actions and earlier
observations marked as such during a failed refresh. Display **Cannot verify
workload status** on incomplete evidence, not zero. `?scope=catalog.schema`
adds `freeze_plan_for_scope` and compares it with open actions without filtering
the history or selecting a job.

**Recorded status, not live state.** `PLANNED` → Preview only (no restore owed);
`FREEZE_PENDING` → Pause pending; `FROZEN` → Pause recorded; `RESTORE_PENDING` →
Restore pending; `FAILED` → Inspect failure; `LEGACY_FROZEN` → Inspect legacy pause.
Unknown or conflicting evidence → Unknown — inspect. Show scope, update time,
prior settings and a worker link when identifiable in this workspace. Flag a
pause at 72 hours for inspection, never takeover. The projection lacks the full
claim, original snapshot, restart ID and verification timestamps. Claims may
outlive records. Inspect the original worker and all branches before recovery;
never repeat an uncertain effect.

**Separate execution review.** Pin the current plan and wave or batch. Check
complete membership, open records and `action_queue_open_for_wave` against
member tables and schemas, not an action's optional wave ID. For pause, compare
each schema plan with its actions. Count obligations by job, pipeline and schema
setting, not unique resources. Guided pause requires a single verified schema;
multi-schema waves link to inspection. Manual holds link to the runbook.
Re-read on confirmation. Changed, incomplete or unbounded impact stops submission.
`confirm_maintenance_workspace` belongs only in Jobs after independent verification.

**Restart not verified — inspect the run.** `05b` preserves prior pauses. It can
leave a maintenance-only job paused for retirement only when every dependent
table has migrated and uses Predictive Optimization. Never retire a shared
writer or stream. A restored trigger is not a running stream. Verify new
runs or updates from existing checkpoints for all readers and writers, never a
full refresh. Only `06` attempts exact rollback restoration and needs fresh
restart proof. See [operator steps](../../docs/12-using-the-app.md#inspect-workload-changes)
and [offline W01–W04 cases](design-deltas.md#current-workload-inspection).

---

### 3.9 Do by hand
`pages/runbook/RunbookPage.tsx`
**Reads** `migration_runbook` · `action_queue_open`
**Job triggers** none

List recorded instructions and deferred work. Pending workload changes are
inspect-only. Keep contacts on their own action keys, not inferred by table or
kind. A schema filter changes the view only. **Hand back** previews the full
installer grant scope and requires separate confirmation. Removing Authorize
grants requires separate approval in Jobs.

---

### 3.10 Estate dashboard
`pages/dashboard/DashboardPage.tsx`
**Reads** `migration_progress` · `table_manifest_flagged` · `wave_plan_status`
**Triggers** none

An embedded AI/BI dashboard iframe (`dashboardsv3/<id>`), runs-as-the-user, with a dashboard picker and **Open in Databricks ↗**. The app supplies no numbers of its own here.

---

### 3.11 How it works
`pages/how/HowItWorksPage.tsx`
**Reads** none · **Triggers** none

The hub and examples teach schema checks, group reviews and separate workload
changes. Direct Path offers preparation examples and previews. Conversion,
rollback and cleanup link to review procedures without carrying approvals or
sample targets. Interrupted recovery belongs in Jobs with the operator.

---

### 3.12 Connection & policy
`pages/settings/SettingsPage.tsx`

**Finish setup** at `/settings` uses selected reads, app access, `/api/diag/control-read`
and the landing evidence (§3.1). Expand **Query health** for details. Read plan
views only when a valid recommendation names a plan. Skip group-specific probes.
Navigation starts no job and grants nothing. Profiler controls elsewhere on this
page require a separate decision.

- Wait during checks or warehouse startup. A denied read or confirmed gap
  leads to **Review app access**. Missing columns, missing objects, a namespace
  mismatch or mixed job identities lead to **Review upgrade procedure**.
- Warehouse failure or inconclusive results lead to **Review migration status**.
  With consistent evidence, **Continue migration** opens the existing plan;
  **Review assessment** opens the no-plan landing on Migration. No redirect.
- Activity and Workload inspection remain available. Genie is optional.
  These reads cannot certify job compatibility. The server checks bindings
  and task graphs as well as `mtm_review: scope-v1` (04/11) or
  `mtm_recovery: cycle-v1` (06/07). Cleanup checks only on submission.
  Never submit to test compatibility. Follow the [upgrade procedure](../../docs/08-conversion-and-validation.md#upgrading-an-existing-control-plane).

**Permissions** keeps the app reader, signed-in installer and deployed job
identity distinct (SR15–17). Rule version `3` pins the grant preview, not
assessment filters, pilot or conversion targets. Stop on identity drift.
Unchecked lines are not known gaps. **Hand back** submits `handback.plan_id`
as `plan_id`, not the grant ID. The picker does not narrow this separate plan.
Keep waiting and refused scopes visible. Cleanup cannot revoke installer grants.

---

### 3.13 Genie (header, all routes)

**Ask Genie** opens a read-only AppKit sheet. It answers from the control views and shows the SQL it ran. **It cannot trigger a job or change a table**, and the panel says so. Suggested questions are static client content. No direct room link is available. Escape returns focus to the trigger.

---

## PART 4 — USER JOURNEYS

### CUJ-1 · First run — the estate is unknown

**Situation.** An install without an assessment, for example `data_mode=none`.
The default `data_mode=real` already requests assessment and planning. Check
the [setup handoff](../../docs/12-using-the-app.md#finish-setup) first.

1. A published `NOT_ASSESSED` offers **Review assessment setup**, without empty charts.
2. Confirm the scope before starting the profiler. Assessment writes migration records only, not source tables.
3. Inspect the run and check coverage. An empty assessment shows the assessed scope.
   `NEEDS_PLAN` offers **Review planning**; it does not start planning automatically.

### CUJ-2 · Guided convert (the vanilla path)

**Situation.** The estate is planned. Nothing converted.

1. **Migration** names the pilot wave. **Review conversion of 1 table** opens the review without launching a job.
2. Check the selected and excluded tables, storage roots, permissions, workloads and cautions. Type the wave ID and complete §2.6.
3. **Convert 1 table** rechecks the review. A changed revision requires new consent even if the count stays one.
4. Inspect the submitted run. Validation and restart require separate decisions and evidence.

### CUJ-2b · Expert convert

1. Filter **Convert (expert)** to a schema containing two waves. A readiness check covers the schema, not just one wave.
2. Select one named wave for the same review as CUJ-2. Only that wave can be submitted. A stale selection returns to plan inspection.

### CUJ-3 · A wave is blocked

Expand the blocked wave, inspect the runbook and **Needs attention**, resolve
the cause, then recheck the affected schema. Editing notes does not clear a gate.

### CUJ-4 · Path-based access (long-lead, parallel)

1. Open **Workstreams → Path-based access**. Inspect the files, lines and path literals where available.
2. Coordinate name-based changes with each consumer team.
3. Confirm the workspace-wide scan separately. Check its verdict, inaccessible sources and remaining reasons (§3.3).

### CUJ-5 · The freeze bracket

1. Recommendation: *freeze* — `job_03c_freeze`, **dry-run by default**. A preview can record a plan but does not pause workloads.
2. Review the planned ops: which jobs, which schema PO, which streams — each with its prior state.
3. Confirm **Pause workloads** separately for the named wave. Verify the result before opening conversion review.
4. Review and confirm conversion independently. Validate, then restart and verify separately. Redundant maintenance can stay paused.

### CUJ-6 · Convert refused on a coverage gap

Inspect the missing pause or stop coverage. The review links to workload details,
without a conversion action. Resolve the gap separately and review again. If the
job refuses after submission, inspect what ran before taking another action.

### CUJ-7 · Streaming endgame

1. In **Workstreams → Streaming**, select the isolated wave, even after following a deep link. Identify unattributed readers and writers manually.
2. Check the schema, stop workloads and check permissions before the single-wave review.
3. After conversion, validate by schema and restart by wave. Neither validation nor an empty action list proves a restart.

### CUJ-8 · External readers (warned before, decided after)

1. External reader warnings are advisory to the job. Review the warned tables and notify the reader teams before conversion.
2. When prompted, acknowledge notification in the wave or batch review. The acknowledgement is UI-only; it does not replace either maintenance confirmation.
3. Readers with no decision (`UNDECIDED`) are told to move to the UC open APIs **before** the window. Unity REST reads external tables, so the open-APIs decision can be recorded early, and that clears the warning.
4. Tables with row filters or column masks (`FGAC_REQUIRED`) cannot use Compatibility Mode. Their readers stop at convert and need cross-engine ABAC after it. The workstream's "Row filters or column masks" panel lists them with the advisory catalog-commits statement. The app never runs it.
5. After conversion, a path-based external reader stops until it moves to the UC open APIs or compat is enabled.
6. **Preferred:** the reader moves to the UC open APIs. The operator marks those tables **open APIs** (the `08b` defer with the fixed reason), and they read *Not needed: readers use UC open APIs*. `Reopen` undoes it.
7. **Fallback only:** **ENABLE_COMPAT** requires an **empty** external location the operator supplies (empty, unused in the last 7 days; per-table via `compat_location_map`). Execute stays disabled without it (SR4).
8. No location ⇒ the action stays MANUAL. Never silently skipped, never silently converted.

### CUJ-9 · Rollback under pressure

Inspect the original run. Use **Review rollback** for a table or historical
wave (§3.5). Hand interrupted operations to the owner for
[independent verification](../../docs/09-rollback-and-cleanup.md#recover-an-interrupted-operation).

### CUJ-10 · Inspect an issue

Follow a reason from Migration to **Needs attention** (§3.6). Inspect the source
run, verify the remedy and refresh evidence. Return to the verified group or
review the current recommendation. Navigation carries no approval.

### CUJ-11 · Reading the board

Inspect the selected wave, checks, blockers and follow-up work. Use Migration for
the recommendation. Expansion and navigation never start jobs.

### CUJ-12 · Cleanup after day 14

Use **Review cleanup** only after the later deadline. Type the full table name
and approve irreversible VACUUM separately (SR6). Inspect uncertain results;
do not repeat the request.

---

## PART 5 — STATES, WRITES, TIMING

### 5.1 Four states, every data surface (SR7)

| State | Treatment |
|---|---|
| **Loading** | Skeleton, shaped like the content it replaces. |
| **Warehouse cold start** | *"Starting the SQL warehouse. The warehouse was stopped. First query on a cold warehouse takes 30–90 seconds; everything after it is fast. Nothing is wrong and nothing needs retrying."* Spinner, info-coloured, names the query. |
| **Empty** | *"Nothing here yet. The query returned zero rows. That is a real answer, not a failure — this panel never fabricates a zero. Run the stage that populates it."* |
| **Not available yet** | *"Not available yet — run stage X."* Names the job that populates it. |
| **Error** | The **verbatim** SDK error in a code block. Retry + Copy error. Also a Toaster toast so the failure is visible from any route. No paraphrase, no silent retry, no stale fallback. |
| **Degraded** | e.g. `history_unavailable`, lineage gaps. Say what is missing. Never a green check on absent evidence. |

**MANUAL — needs a human** is a reusable state chip.

**Failed reads.** A generic `BAD_REQUEST` proves neither a first install nor a
permission gap. `GET /api/diag/readiness` probes required control objects as the
app service principal. `DataSurface` distinguishes `NOT_PROVISIONED` (missing
object) from `SCHEMA_STALE` (missing column). `PERMISSION`, `OTHER` and a
successful probe that does not explain the original failure leave the read in
error. Check deployment compatibility before drawing conclusions (§3.12).

### 5.2 Write-back

Only `assignee` and `notes` are editable. The engine records progress and marks cleared signals `OBSOLETE`.

### 5.3 Timing

| Surface | Behaviour |
|---|---|
| Briefing, waves, workstreams | Load + manual refresh |
| Active runs | Poll 5–10 s |
| Recommendation | Read from `migration_next_actions`, with an `as_of` stamp |
| Confirm | Recheck review → at most one submission → inspect receipt or uncertainty (§2.9) |
| Errors | Verbatim, in a toast |
| Action edits | Optimistic, reconciled on next read |

### 5.4 Run links

Use the matching `run_page_url` when available. A missing link is not evidence
that the request failed. Keep the run ID or the uncertain request ID for inspection.

---

## PART 6 — VISUAL SUBSTRATE

### 6.1 Tokens only

**No hex literals.** Colour, radius, spacing and type all resolve through CSS custom properties. Two layers: the Databricks palette (`--db-*`) and semantic tokens re-valued onto it.

Nine tokens beyond the stock shadcn set, all required:

`--surface-deep` (Navy 900) · `--surface-deep-2` (Navy 700) · `--muted-foreground-2` (third muted step) · `--label-on-dark` · `--brand-deep` (Lava 800) · the `--info` family (`--info`, `--info-foreground`, `--info-bg`, `--info-border`) · `--code-on-dark` · `--font-sans` (DM Sans) · `--font-mono` (DM Mono).

**`--brand` is separate from `--destructive`.** Same hex today; they will diverge, and renaming later is a find-and-replace across every component.

### 6.2 Colour language

| Meaning | Token |
|---|---|
| Mutating / destructive | `--destructive` |
| Non-mutating / covered / safe | `--success` |
| Blocked | `--destructive` |
| Open papercuts / at-risk / caution | `--warning` |
| In-flight / informational | `--info` |
| Planned / neutral | `--muted-foreground` |
| Streaming bucket | `--accent-maroon` |

Mutation is encoded on the next-step card's border.

### 6.3 Components

AppKit `@databricks/appkit-ui` throughout. Notable mappings: `DataTable` for every table · `AlertDialog` for every mutation gate · `ToggleGroup` for dry-run ⇄ execute (two named modes, not a Switch) · `Popover` for every knob ⓘ · `Empty` / `Skeleton` / `Alert` / `Toaster` for the Part 5.1 states · `GenieChat` in a `Sheet`.

**`<Stepper>`** at `client/src/components/Stepper.tsx` takes `steps`, `variant` and an optional accessible label. The guided `group` variant marks only the active step with `aria-current="step"`.

| Variant | Use | Steps | minCell |
|---|---|---|---|
| `group` | Current guided group | 5 | min(100%, 7rem) |
| `phases` | Phase overview | 5 | 150 |
| `pipeline` | Wave process tracker | 8 | 84 |
| `bracket` | Freeze bracket | 3 | 140 |

### 6.4 Layout rules learned the hard way

1. **Never scroll a stepper — wrap it.** `auto-fit` + a real `minmax` floor.
2. **Flex items need a real basis**, not a collapsing `min-width: 0`, or they starve to unreadable widths.
3. **Truncate with ellipsis + `title`**, don't `overflow-wrap: anywhere` — per-character breaking is worse than a clipped word.
4. **`align-items: start`** on unequal-height columns. Stretching dumps the difference inside one card as dead space.
5. **A chrome bar must never starve the content region.** Cap its height and let it degrade.
6. **Identifiers (`action_key`, job names) go in bordered mono chips**, never as a heading — they wrap into three lines and destroy the hierarchy.

### 6.5 Copy discipline

Dense, declarative, NYT-infographic over Bloomberg-terminal. Sentence case except product nouns. No emoji. Short sentences; verbs do the work. Every number paired with what to do about it. Never a claim the data cannot support — "no evidence" is not "safe."

---

## PART 7 — OPEN ITEMS

Things this spec deliberately does not settle.

| # | Item | Needs |
|---|---|---|
| 1 | **Write-back mechanism** | `migration_actions` writes need a path: the `lakebase` plugin, or a custom Express route via the `server` plugin issuing a UC `MERGE`. Not currently enabled. The design assumes it works. |
| 2 | **Twenty job aliases** | The scaffold declares one `DATABRICKS_JOB_ID`. All twenty need configuring in `jobs({ jobs: { … } })`. |
| 3 | **Expandable `DataTable` rows** | The wave risk panel needs them. If `DataTable` does not support expansion, fall back to an `Accordion` outside the table or a `Sheet`. |
| 4 | **Dashboard embed** | No AppKit component. Raw iframe + the dashboard id as config. |
| 5 | **`index.css`** | Every token is currently commented out; the live theme is stock shadcn zinc. Uncomment and re-value, and add the DM Sans / DM Mono TTFs to `client/public/fonts/`. |
| 6 | **Profiler scope in the app** | The PRD lists profiling as out of scope (N4, one-time bootstrap). This spec puts it in. An operator who cannot re-scan from the app returns to a notebook the first time a number looks stale. Needs a decision. |
| 8 | **`job_e2e_seed_stream`** | Confirmed as having no operator surface. Flagged here so the omission is deliberate and reviewable. |
| 9 | **App access and attribution** | Superseded by SR15–17 and §3.12. Operator attribution does not determine the deployed job identity. |
