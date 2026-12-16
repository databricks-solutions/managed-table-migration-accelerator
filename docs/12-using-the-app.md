# 12 - Using the app

The second way to use the repo: the `app/` Databricks App is a UI over the same control tables
and the same jobs. Its guiding principle is "the app reflects; the job enforces": it
reads control views and triggers at most one job per click, and the job re-checks every gate
independently. The browser keeps approval only for the current review. It never runs `SET MANAGED`. The full
functional/journey spec is [`app/docs/control_plane.md`](../app/docs/control_plane.md); the
deliberate divergences from the mockup are in
[`app/docs/design-deltas.md`](../app/docs/design-deltas.md).

> **The app can submit one reviewed wave or one complete parallel batch** on a
> compatible deployment. [Reviewing conversion](#conversion-preflight) starts no job.
> [Rollback and cleanup](#rollback-and-cleanup) require separate reviews and approvals.
> Live non-production qualification is still required before rollout.

**Checking progress:** [inspect the original run](#inspect-a-run). Check the
[conductor disposition](./10-cockpit-and-conductor.md#read-the-conductor-disposition)
or [bulk decision](./14-bulk-convert.md#read-the-batch-decision) separately.
If a card disagrees, appears stale or suggests resuming interrupted work,
stop and inspect the original run. Do not retry from the UI.

## Read the guided status

Start on **Migration** (`/overview`). Check the current focus, running jobs and recorded pauses
before opening the recommended review. The five stages (Discover → Prepare →
Convert → Verify → Finish) describe **one group**, not the whole migration.
**Why this group?** explains the choice. Open **Technical details** for evidence.
Expand **Review related work** for additional workstreams. Required warnings
and approvals do not depend on opening secondary details.

For example, **132 discovered** can mean **121 planned** and **11 held**.
If **2** of the 121 have migrated, **119** remain to convert. That does not
mean 119 are ready. **Review conversion of 1 table** opens a read-only review
for just that target. Review held tables separately.

If you see **Status not confirmed**, choose **Refresh status**.
This reads the current results without starting a job. If a scan just finished and
no current recommendation exists, **Recompute recommendation** starts a separate
job after confirmation. It does not rescan or replan. Check **Connection & policy →
Query health** if the required tables are unavailable.

**Review assessment setup** and **Review planning** are different steps.
Assessment writes migration records only, not source tables. Planning groups
eligible tables and replaces the shared plan, invalidating earlier reviews.
An empty result applies only to the assessed scope. Check coverage if you expected
more tables.

**Plan finished · 4 tables still held** means those four tables still need review.
Inspect outstanding work, especially interrupted operations and workload restarts.
Deferred items are listed separately. A focused result applies only to that scope.
**Past checks for this wave** distinguishes execution from previews and shows when
each was observed. Past results are not permission to proceed now.

**How it works → Run it directly** provides preparation examples and previews.
Follow the linked procedures for conversion, rollback or cleanup. An example
cannot verify your deployment or approve a change.

## Tech and entry point

Databricks AppKit + React + TypeScript + Tailwind. The AppKit plugins are Analytics (over the
SQL warehouse), Genie, Jobs, and Server (Express). The server entry is `app/server/server.ts`
(it reads the `migration_control_config` handshake once before `createApp`, conditionally
registers the Genie plugin only when a `genie_space_id` exists, then registers the custom
Express routes). Read queries live as `.sql` files in `app/config/queries/`.

## Pages

The four main destinations are **Migration** (`/overview`) for the recommended
step, **Tables** (`/tables`) for [one table or group](#find-a-table-by-full-name),
**Needs attention** (`/blocked`) for [issues and follow-up](#resolve-an-issue)
and **Activity** (`/runs`) for run history.

**Advanced** opens automatically on a deep link. It includes Waves (`/waves`),
Convert (expert) (`/convert`), Bulk convert (`/bulk`), Workload inspection (`/freeze`),
Coverage (`/coverage`), Estate dashboard (`/dashboard`), Do by hand (`/runbook`)
and Workstreams (`/workstreams`). Existing links, including workstream details
and focused views, still work. A visible link does not grant access.

**Support** includes How it works (`/how-it-works`) and Connection & policy
(`/settings`). The tour starts only when you request it.

**Ask Genie** in the header (the sparkles icon on narrow screens) opens a read-only
panel on any page. Press Escape to return to the button. Genie cannot submit jobs.
If recommendations disagree, stop and inspect the current plan and outstanding work.
Do not treat a completion message alone as proof or retry from another surface.

The app is also an **MCP server** at `POST /mcp` (`app/server/mcp/`). Connected to Genie Code as
a custom MCP server, it exposes the same reads and job triggers as tools, so the migration can be
driven in plain language from the workspace assistant. It adds no authority: mutating tools need
`confirm=true`, and `mtm_convert` additionally needs the exact reviewed wave and both operator attestations. The job re-checks
every gate. See [Genie Code MCP](./15-genie-code-mcp.md).

**Focus mode** (`/overview?focus=<catalog.schema>`) shows that scope's recommendation.
If the scope no longer matches the plan, inspect the discrepancy rather than
acting on a different group. Focus is personal. **Team priorities** changes
the recommendation order for everyone, not the checks. A team pin needs a reason.

## Finish setup

The app cannot install itself. For a first install, use the [workspace notebook](./00-installation.md#install-from-the-workspace-recommended-no-local-cli)
or the [CLI](./00-installation.md#install-with-the-cli). The default `data_mode=real`
already assesses, plans and recommends a step. Allow 30–45 minutes for infrastructure
and processing, not hands-on work.

After installation or when taking over, open **Connection & policy → Finish setup** (`/settings`).
**Continue migration** opens the current plan on Migration. With reliable reads but
no plan, **Review assessment** opens Migration to distinguish no assessment, an
empty assessment and unplanned tables. Neither link starts a job.

Wait while checks run. For denied reads, **Review app access** with the installer.
For unavailable or conflicting results, **Review migration status** and expand
**Query health**. Missing columns or views, a wrong catalog or schema, or mixed job
identities call for [deployment review](./08-conversion-and-validation.md#upgrading-an-existing-control-plane),
not another grant or scan. Successful reads cannot certify job compatibility.
Activity and Workload inspection remain accessible. Genie is optional.

### Choose scope and review permissions

- **Permissions:** start with a small named schema. Blank `scopes` keeps stored
  scopes or, on first use, includes all grantable scopes with visible external
  tables. Review catalog-wide access. `convert_rights=all_at_once` includes
  `MANAGE` now; `per_wave` defers it. Neither choice filters discovery or planning.
- **Assessment:** for a [narrower first scan](./00-installation.md#assess-one-schema),
  install with `data_mode=none`, then set `catalog_filter` and `schema_filter`
  on the profiler. The shared inventory and plan can include other schemas.
- **Pilot and conversion:** start with one small group. A pilot is not approval.
  Only a separately reviewed wave or complete batch selects conversion targets.

In **Permissions** (`/settings#permissions`), compare the signed-in installer,
the app identity that reads migration records and the deployed job identity.
Stop on identity drift. Do not grant access to a second identity. **Not checked**
means unverified, not missing. Use **Copy request** for a confirmed gap.
Review each statement and the exact `plan_id` before **Grant**. Grants run as
the installer, never the app identity. Check the live read-back.

**[Hand back](./00-installation.md#hand-convert-rights-back)** requires separate
approval of `handback.plan_id`. Cleanup does not revoke installer permissions.
Check **Waiting** and **Refused** across the full shared scope. Every covered
table must be unclaimed and cleaned or rolled back. An empty or incomplete
scope is not proof of readiness. See [installation examples](./00-installation.md#carry-on-in-the-app).

![Example installer grant preview with the deployed job identity and proposed scopes](images/install/app/settings-permissions.png)

![Example permission summary before assessment. Check scope before running the profiler](images/install/app/convert-rights-empty.png)

## Find a table by full name

On **Tables**, enter the exact `catalog.schema.table` from the migration records
and choose **Find table**. Typing or opening a URL does not submit a lookup.
Blank parts, partial names and wildcards are not supported. If lookup is
unavailable, try **Planned groups → Show tables**. Members load on expansion.

- **Not found** means no matching migration record. Check spelling and assessment
  coverage. An ambiguous result or a failed read is not a missing table.
- Check recorded state and issues. A table can be unplanned, held, converted
  outside this migration or dropped. No listed blockers does not prove readiness.
- **View group** requires a matching current plan. Check other members before
  any conversion: a single match is not a group review. Incomplete lists are withheld.
- **Inspect Activity** opens run history. **Inspect rollback options**, when
  available, only highlights the name. [Review historical impact](#review-rollback)
  separately. Neither a lookup nor a link approves a change.

## Resolve an issue

Open **Needs attention** from Migration. The old blocker list now separates four
questions:

- **Held before planning:** Which tables did assessment hold? Two reasons for
  one table count once. An unavailable read is not a count of zero.
- **Problems in the plan:** Which group needs review? Expand it to see members.
  A failed group check alone does not identify a failed table.
- **Required follow-up:** What still needs verification? Check published work,
  shared workloads and manual steps even when there is no open action.
- **Advisories and deferred decisions:** What was warned about, previewed or
  set aside? None of these proves the work ran.

Follow the issue to its evidence and contacts. **Workstreams** covers streaming
readers and writers, external writers, path-based access, external readers,
older runtimes, concurrent writer jobs, convert permission and post-conversion
maintenance. Counts overlap. A highlighted table does not narrow a workspace-wide
scan or a schema-wide permission review.

Check **Previous evidence** against the original run in Activity. For missing
discovery evidence, review the exact assessment scope for external tables.
For migrated or dropped tables, get the original records from their owners.
For recent VACUUM, wait the full lookback. For incomplete history, repair the
read. Confirm the window with every client even when history is quiet.

Inspect pending changes in **Workload inspection** before repeating any work.
Use **Do by hand** for manual instructions. After verifying the result, choose
**Refresh evidence** and review remaining reasons. This starts no job.
**Return to this group** requires a verified match in the same plan. Otherwise
choose **View current recommendation** and review the new scope.

## Analytics reads: always through `useMigrationQuery`

Every analytics read goes through the `useMigrationQuery` hook, which wraps AppKit's Analytics query and
injects `catalog` / `schema` / `refresh_token` from `/api/config`. Calling `useAnalyticsQuery`
directly is lint-banned: a direct call would run against an unscoped catalog and ignore
the central cache-bust. (See design-delta D1 for why tables are hand-built on `useMigrationQuery`
rather than AppKit's `DataTable`.) Query booleans are coerced once in `useMigrationQuery`
(`coerceQueryBooleans`) because AppKit's JSON delivery serializes every scalar as a string.

## Writes: narrow, and triggers

The app has one narrow action edit and a trigger surface. The signed-in
[installer's permission changes](#choose-scope-and-review-permissions) are separate.

- **The one write:** `POST /api/actions/update` (`app/server/routes/action-write.ts`) does an
  idempotent MERGE-UPDATE on `migration_actions` keyed by `action_key`, writing only `notes`
  and `assignee` (the `WRITABLE_COLUMNS` allowlist). It does not write `audit_log`, flip
  a lifecycle state, or run `SET MANAGED`. A cleared signal is never deleted; it flips to
  `OBSOLETE` by the engine.
- **Triggers:** `POST /api/jobs/:alias/trigger` (`app/server/routes/job-trigger.ts`) uses the
  SDK `jobs.runNow` with Zod-validated params, a client `request_id` idempotency token, and a
  409 active-run guard (it refuses a second launch while one is in flight). The plain
  `/api/jobs/:alias/run` plugin route rejects `convert`, `bulk_convert`, `rollback`
  and `cleanup` even with valid trigger parameters. It is not a fallback.
  The per-alias parameter schemas in `app/server/jobs/job-params.ts` reject
  deploy-fixed and widget-only parameters. This includes the four
  bulk aliases (`bulk_freeze`, `bulk_convert`, `bulk_validate`, `bulk_unfreeze`) that power
  the Bulk convert screen. Conversion aliases reject gate overrides and use the job's
  safe defaults. Job IDs come from the bundle env `DATABRICKS_JOB_*` bindings declared in
  [`app/resources/app.yml`](../app/resources/app.yml).

Because the app only reflects and triggers, every safety gate is re-enforced by the job at
mutation time: the app reflects; the job enforces.

## Conversion preflight

1. **Choose the group.** Open the recommendation on **Migration** (including Focus),
   select one wave in **Waves**, **Convert (expert)** or **Workstreams → Streaming**,
   or choose a parallel batch on `/bulk`. A link, schema or bucket helps find a wave;
   it never selects all matching tables for conversion. Select streaming waves
   individually. Stop affected streams first and restart all readers and writers
   from their checkpoints afterward, without a full refresh.
2. **Review conversion of N tables** is read-only. Check the plan, names, exclusions
   and warnings. The final count is the number selected, not the whole group.
   Inspect permission or pause gaps separately, resolve them and review again.
   If the plan is stale, choose **Review plan**. For an unfinished operation,
   check **Activity** (`/runs`) and verify who owns the operation before
   proceeding. There is no **Resume** or override.
3. **Confirm this review only.** Type the exact wave or batch ID. Acknowledge recent
   maintenance and, if prompted, that you notified affected external reader teams.
   Both confirmations start unchecked and apply to **every reviewed table**:
   - Compaction, including OPTIMIZE, ZORDER and liquid clustering, is paused through conversion.
   - Across **all clients**, no VACUUM ran during the lookback (default 120 minutes)
     and none is active or scheduled through conversion. Logging can be incomplete
     even when history is quiet. This does **not** authorize VACUUM.
4. **Convert N tables** checks the review again before submitting once. A changed
   group, impact or warning, a failed check or an intervening run invalidates consent.
   Choose **Review updated group** when offered and confirm afresh. Closing or
   cancelling a review cannot recall a request already sent.

**Submitted** means the response matched the job, request and run, not that tables
changed. An active run (`409`) may be someone else's. For **Submission uncertain —
inspect Activity** (timeout, lost or inconsistent reply), check `/runs` and Jobs
before taking further action. The app does not retry. For refused inputs (`400`),
correct and review again; for a missing binding (`404`) or unverifiable evidence
or job (`503`), check the [deployment](./08-conversion-and-validation.md#upgrading-an-existing-control-plane).

**Other actions have their own scope.** Campaign checks readiness for one schema.
Dry run and validation can include matching tables in other waves; choose one
schema per check. Pause, Authorize, restart and finish are separate jobs
for the indicated wave or supported batch. Shared jobs and schema-wide pauses
can affect other tables. A job preview (`confirm_execute=false`)
can record a plan; it neither executes that plan nor approves conversion.

### What the app sends

- **Wave:** `GET /api/convert/preflight?target=wave:<id>` must offer `READY_TO_CONVERT`
  with a matching conversion proposal. `convert` sends one `wave_ids` value,
  `expected_plan_run_id` and `expected_scope_digest`.
- **Batch:** `GET /api/convert/preflight?target=batch:<id>&for=bulk_convert` must
  return the complete batch and matching `bulk_convert` decision and proposal.
  `bulk_convert` sends `plan_run_id`, `batch_id` and `expected_batch_digest`.

The browser takes those values from one complete review, never from counts or
suggested arguments. Its `/trigger` body contains only a fresh `request_id` and
`params`: the three fields above plus `confirm_compaction_paused=true` and
`confirm_vacuum_window=true`. Recency and reader acknowledgements stay in the UI.
The server checks job compatibility at review and submission. The job rechecks
scope and live gates, including maintenance history and suspension.

## Inspect a run

Open **Activity** (`/runs`). Match the job alias and parent run ID you
saved at submission. **Job finished** describes Jobs status only. A failed or
cancelled job may have changed tables. **Current table state**, stage counts
and audit events do not tell you what this attempt did.

If you see **Submission uncertain**, save the job alias and request ID before
reloading or leaving the app. Activity keeps them while you navigate, but a
full reload or a change of user, workspace or control schema clears this list.
Ask the operator to check whether Jobs accepted the request. Do not assume
the most recent run was yours. Dismissing the notice does not cancel a job
or make it safe to submit again.

**Operation not verified here · Inspect run** links to Jobs when available.
The browser cannot certify the operation, data validation or workload restoration.
[Verify the exact run](./08-conversion-and-validation.md#verify-a-run) or follow
the optional [Genie Code instructions](./15-genie-code-mcp.md#check-an-exact-run)
with both `alias` and `run_id`. The app does not call MCP. Missing evidence
means unknown, not “no changes.” Never repair or repeat work to get evidence.

A failed required data check leaves the table `CONVERTED`. Warnings can leave
it `VALIDATED` with a restart still due. Check sharing, external readers and
optimization separately.

## Inspect workload changes

Follow **Inspect workloads** from the notice on any page, or open **Advanced →
Workload inspection** (`/freeze`). This read-only page shows records across plans, not
live job status. A schema link adds possible impact without hiding earlier
work. **Preview only** needs no restoration. **Pause recorded** is not proof
that a workload is still idle. **Cannot verify workload status** means the
evidence is missing or conflicting, not that there is nothing to do.

1. **Before pausing**, preview the wave or batch. Check every dependent table,
   shared job, pipeline and schema setting with its owner. Pausing can cancel
   active runs. A parallel copy estimate can be too short for one large table.
   Neither copy time nor the estimated table switch predicts how
   long workloads stay paused. If maintenance ownership is unclear,
   [verify the workspace in Jobs](./07-freeze-bracket.md#verify-the-workspace-before-freezing).
2. **If a pause or restore is pending, failed or timed out**, do not repeat it.
   [Inspect the original worker and all branches](./07-freeze-bracket.md#recover-an-interrupted-bracket)
   and verify live state. A claim can outlive its record and never expires.
3. **After conversion**, validate and restart separately. A restored schedule
   does not prove a run started. Restart every affected streaming reader and
   writer from its checkpoint, never with a full refresh.
   [Verify each new run or pipeline update](./04-streaming.md#verification).
   Rollback requires fresh restart evidence.

[Forward restoration](./07-freeze-bracket.md#verify-then-restore) preserves
earlier pauses. A previously enabled maintenance-only job may stay paused for
retirement only if all dependent tables migrated and use Predictive Optimization.
Never retire a shared writer or stream. Keep resumed triggers from running VACUUM
inside any affected table's 14-day rollback window.

## Rollback and cleanup

Use **Convert (expert)** on a [verified deployment](../backend/docs/contracts/jobs.md#recovery-deployment-contract).
The `mtm_recovery=cycle-v1` tag alone is not enough. Check the bound jobs,
notebooks and control tables with the deployment owner first.

**Two UTC deadlines apply to new commands.** Rollback must start strictly before
the proven conversion intent start plus 336 hours. Cleanup must start strictly
after the proven success end plus 336 hours. Neither is allowed at either
deadline, between them or without proven times. Submitting a job does not
reserve the window.

### Review rollback

1. Choose one table **or** enter both the original plan ID and original wave ID
   from the conversion run. Today's plan may reuse the wave ID. A table link
   only highlights a candidate.
2. Choose **Review rollback**. Check every member, including skipped tables,
   its reason, cycle, object and both deadlines. Only eligible tables count
   toward **Roll back N tables**. An incomplete review or missing server digest
   cannot authorize rollback.
3. [Coordinate with workload owners](./09-rollback-and-cleanup.md). Stop streams
   and pause triggers and maintenance first. Give a reason and type the displayed
   target. The app checks the impact again before sending the original table
   or historical pair, reason and `expected_recovery_digest`. A changed review
   needs new approval. A wave can partially succeed: verify each live EXTERNAL
   table, restored settings and fresh stream restart.

**Inspect original operation** is an operator handoff, not a retry.
For `RECOVERY_PENDING`, stop overlapping launches and have the owner verify
the original worker and all tasks have stopped. The browser cannot prove this
or send `recover_operation_id`. Follow the [one-table Jobs procedure](./09-rollback-and-cleanup.md#recover-an-interrupted-operation).
It can publish an already proven conversion, finish restoration for an EXTERNAL
table or, if still MANAGED, issue a new rollback within the original window.

### Review cleanup

Choose one validated table. **No VACUUM** for recorded Predictive Optimization
does not prove files were removed. **Review cleanup** checks for a fresh eligible
record with the same table, cycle, object and deadline. Type the full name and
approve **irreversible VACUUM** independently of the conversion window.

The picker can omit a table with a cleanup audit event, even if the earlier job
skipped it before dispatch. Absence is not proof of cleanup. Have the operator
inspect the original audit and job outcome; do not broaden the selection.

**Run VACUUM on 1 table** rechecks the candidate and sends only `full_name` and
`confirm_vacuum=true` as parameters. There is **no cycle digest**. The server
checks job compatibility only on submission. The job rechecks live identity,
timing, authority, ownership, Predictive Optimization and unresolved operations.
The app offers no cleanup preview, estate cleanup or permission handback here.
Even a [Jobs preview](./09-rollback-and-cleanup.md#cleanup-07_post_convert_cleanup)
can update installer readiness and runbook items. If the outcome is uncertain,
inspect the original operation and do not retry.

## A representative page: Waves

Expand a wave under **Available groups** to inspect members, plan drift and past checks. The board links to
Migration for the recommendation. It offers the same single-wave review as expert
Convert, separate schema checks, and follow-up work where applicable. Replanning
replaces the plan; an old selection cannot approve a reused wave ID.

## Finishing a wave

A validated wave is not finished until its post-convert steps are done. The conductor recommends
them, one at a time and only where they apply, before it suggests a new wave (see
[Cockpit and conductor](./10-cockpit-and-conductor.md#one-wave-end-to-end)):

```
validate → [unfreeze] → [re-share] → [compat] → [optimize] → next wave
```

- **Where they appear.** Check Migration or the Waves board. Migration separates
  **Preview restart** from **Restart and verify**. Wave actions require both
  `plan_run_id` and `wave_id`. A recommendation can refresh after a failed
  worker, so [inspect the outcome](#inspect-workload-changes) before moving on.
- **Compat** needs a concrete empty external-location path typed in; placeholders are rejected.
- **Scheduled writer example:** job, group and table schedule estimates are
  advisory. `MUST_STOP` can still appear after a recorded pause. Inspect the
  original run and current workload before acting. Do not repeat a pause
  based on an estimate. Pause the affected workloads if needed, review conversion,
  then **Verify results**. If **Restart and verify** is outstanding, address it
  first. A restored schedule does not prove the writer ran. Once that obligation
  clears, **1 table validated · 0 left to convert** can still mean **Review optimization**.
- **Review optimization** offers **Turn on liquid clustering**, which requests
  Predictive Optimization where off and automatic clustering for eligible tables (`enable_po_on_convert=true`,
  `auto_liquid_policy=enable_eligible`), **Review plan** (a dry-run that does not finish the step),
  and **Skip clustering for now** (`enable_po_on_convert=false`, `auto_liquid_policy=recommend`;
  keeps clustering statements on the runbook but changes no table). See
  [Post-convert maintenance policy](./08c-post-convert-maintenance.md).
- **Defer / Reopen.** Under re-share and Compat, each open action has a **Defer** button (a
  reason is required) and each deferred one a **Reopen** button. They fire `08` / `08b` with
  `finish_action=defer|reopen` narrowed by `action_keys` to that one action, so the app still
  writes no status itself: the job audits first, then flips the action to `DEFERRED` (or back to
  `OPEN`). A deferred action stops holding the wave, renders with a distinct *Deferred* badge,
  and stays in the Runbook.

## Bulk convert (`/bulk`)

The card shows the [published batch decision](./14-bulk-convert.md#read-the-batch-decision).
When the current step is conversion, review **all** waves, including completed
ones. Only tables marked **Convert** are targeted. **Inspect individual wave checks**
adds context but cannot approve a batch. Missing or inconsistent evidence stops review.

Freeze, Authorize, conversion, validation, unfreeze and finish are separate launches
for the same plan and batch. Bulk validation checks distinct member schemas.
A rolled-back wave may need a separate dry run per schema. Streaming starts stay serial.

## Deploy

Deploy with `databricks bundle deploy`; the one root bundle owns the app lifecycle. Do
not run standalone `databricks apps deploy`, and do not restart the app with
`databricks apps stop/start` (that drops the bundle's `config.env` and the app crashes at boot
on `MIGRATION_CATALOG`). To restart, re-run `databricks bundle deploy -t <target>`. A freshly
written `genie_space_id` needs no restart: the app looks it up per request.

The root `databricks.yml` intentionally has no `artifacts:` block: the Apps platform rebuilds
`dist/`. See [Architecture](./02-architecture.md#one-bundle-two-directories).

For the full page-by-page reads/writes/triggers, the safety requirements (SR1-SR14), and the
convert-gate spec, read [`app/docs/control_plane.md`](../app/docs/control_plane.md).
