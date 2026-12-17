# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is `0.x`, a minor
release may change job parameters or control-table columns; every such change is called out under
**Changed** with the matching contract in `backend/docs/contracts/`.

## [Unreleased]

### Changed

- Dashboard and bulk recommendations now check for ambiguous manifest names
  even on dropped rows. The dashboard also withholds completion if an entire
  terminal wave disappears. Wave reviews flag ambiguous names and repeated
  assignments across waves. See the [remaining reader discrepancies](app/docs/guided-contract-replay.md#cross-surface-stop-findings).
- Recommendations, the dashboard, Genie and wave reviews now also require each
  plan row's own catalog, schema and group to match the manifest exactly. A
  case-only change to the plan no longer reports a finished migration or a
  conversion proposal. A wave whose remaining members are validated, converted
  or dropped is no longer sent back to a schema dry run. Its dropped members
  stay in the reviewed membership, and validation is still offered when owed.
  A plan written before the pilot used its real `catalog.schema` group key
  (literal `pilot`) now reads as incomplete; run the wave planner again.
- Historical rollback review now works against a real SQL warehouse. The
  warehouse shows deadlines to the millisecond while the review keeps exact
  microseconds, and both the app and MCP rejected every review as incomplete.
  A shown deadline must now match the exact value to the digits it displays;
  the digest still binds the exact microseconds.
- A table can now be converted again after a verified rollback. Rollback retires
  the table's freeze and restore actions, and `03c_freeze` refused to start a new
  pause for them, so the second conversion could never pass its writer check.
  `03c` now reopens a bracket that a verified rollback retired, audit row first.
  Any other retired action stays closed.
- Freeze, stream and writer coverage now reads only the wave's current
  conversion cycle. Coverage recorded before the wave's latest successful
  rollback no longer counts, so a rolled-back wave no longer reads "ready,
  writer stop verified" while its writer runs again. Within a cycle a
  `04_convert` pass still outranks a newer preview, but an older `04_convert`
  refusal no longer hides a newer freeze: after a refused convert and a
  successful `03c_freeze`, the review stops asking for the freeze again.
  The convert job still re-checks every gate live.
- A wave converted again after a rollback can now be rolled back by plan and
  wave. Each table is reviewed on its latest cycle only, and the cycle ID stays
  in the review digest. A tie, a missing cycle or end time, or two successes in
  one cycle still leaves the review incomplete.
- The rollback dialog and MCP rollback instructions now say up front that every
  writer job and stream on the tables must be stopped, with schedules paused,
  before you submit. Previously you learned it only when the job refused.
- Rollback and cleanup deadlines, and the workload notice, now show warehouse
  times in one UTC form with only the digits the warehouse sent. A
  millisecond value no longer appears padded to six digits (`.569000`).
- A fresh install no longer shows query errors before the first profile.
  Bootstrap now creates `consumer_runtime_plan` and `path_access_locations`
  empty, so the consumer runtime and path-access reads return no rows instead
  of failing.
- An existing plan now opens as **Current migration** in setup. Batch cards
  distinguish planned capacity from remaining work and show different warehouse
  sizes by wave. Loading has a status label, and long query errors put recovery
  instructions before expandable diagnostics.
- App and curated Genie recommendations now withhold a step when planned
  membership is missing, duplicated or inconsistent with the declared count,
  including when an entire finished wave disappears from the current plan.
  Conversion reviews report refusals by table even if assessment still says
  eligible. One refused member prevents a conversion proposal for the wave
  or batch; a completed sibling does not. An incomplete wave review no longer
  suggests freezing the entire schema.
- Setup now explains the migration goal. Needs attention names external writer
  holds in plain language. Conversion review separates job, group and table
  schedule estimates from pause status. The header keeps **Ask Genie** clear of
  workload warnings. Schema, wave and table searches now have accessible names.
  Expert schema filters add numeric wave counts instead of joining text, and
  show an unknown total if a count is missing or invalid.
  Keyboard navigation, dialog focus, text contrast, expert filters and Re-plan
  on short screens have been corrected. No job or permission change.
  [Offline qualification](app/docs/guided-contract-replay.md) found
  inconsistent completion and maintenance advice; rollout remains blocked.

- **[Migration](docs/12-using-the-app.md#read-the-guided-status)** loads secondary
  workstream counts on demand. Required warnings remain visible. Activity keeps
  uncertain submissions identifiable across navigation until dismissal or session
  reset. [Offline replay](app/docs/guided-contract-replay.md) covers the reviewed
  requests; browser usability and live release qualification remain open.

- **[Finish setup](docs/12-using-the-app.md#finish-setup)** now offers a next
  review instead of leaving operators to interpret query rows. Continue an
  existing plan without rescanning. Installer grants and hand-back use separate
  approvals. [Offline cases](app/docs/design-deltas.md#installation-handoff)
  cover incomplete reads and identity drift, not live job compatibility.

- **[Needs attention](docs/12-using-the-app.md#resolve-an-issue)** replaces the
  blocker list with assessment holds, plan problems, required follow-up and
  advisories or deferred decisions. All eight workstreams include verification
  guidance. [Offline tests](app/docs/design-deltas.md#resolve-issues-without-losing-context)
  cover returning to the same group without carrying approval.

- **[Navigation](docs/12-using-the-app.md#pages)** now leads with Migration,
  Tables, Needs attention and Activity. Existing links still work. Bulk convert
  moves from URL-only access to Advanced. [Tables](docs/12-using-the-app.md#find-a-table-by-full-name)
  lets you look up an exact `catalog.schema.table` or browse planned groups.
  A match neither reviews the whole group nor approves a change.

- **[Guided migration](docs/12-using-the-app.md#read-the-guided-status)** now
  separates estate progress from one group's next review. With 132 discovered,
  121 planned, 2 migrated and 11 held, the review can target just one table.
  [Offline cases D01–D04 and a scheduled writer](app/docs/design-deltas.md#current-guided-overview-supersedes-older-landing-and-completion-descriptions)
  cover inspection instead of launch and restart work before optimization.
  Direct Path links to reviews instead of building commands for those changes.

- **[Inspect a run](docs/12-using-the-app.md#inspect-a-run)** by alias and parent
  run ID. The browser reports Jobs status without certifying the operation,
  validation or restart. **Convert (expert)** now supports [reviewed rollback
  and cleanup](docs/12-using-the-app.md#rollback-and-cleanup): one table or an
  original plan/wave pair for rollback, separate irreversible VACUUM approval
  for one table without a cycle digest. Interrupted recovery stays with the
  operator. [Mock tests](app/docs/design-deltas.md#run-inspection-and-recovery)
  do not qualify live execution.

- **[Inspect workload changes](docs/12-using-the-app.md#inspect-workload-changes).**
  The app now keeps pending pauses, restarts and manual work visible across
  pages and plans. Pause and restart confirmations recheck shared workloads.
  A recorded pause, restored schedule or validated table is not restart proof.
  [Offline cases W01–W04](app/docs/design-deltas.md#current-workload-inspection)
  cover active, interrupted and shared workloads.

- **[Review conversion in the app](docs/12-using-the-app.md#conversion-preflight).**
  Review one wave or a complete parallel batch, including exclusions. Type its ID
  and confirm the compaction pause and VACUUM window separately. The app checks
  the review again before submitting once. Changed reviews require new approval;
  an uncertain submission directs you to Activity, without retrying.

- **[Guided migration status](docs/12-using-the-app.md#read-the-guided-status).**
  Migration distinguishes missing evidence, an empty assessment, unfinished work
  and a finished migration. A finished plan can still have held tables. Focused
  results no longer clear the estate or fall back to a different recommendation.

- **[Writer discovery](docs/03-discovery-and-signals.md).** Direct statements with
  positive SQL evidence and a present, all-null entity metadata record now appear
  as `SQL_STATEMENT` (`USER`). Reprofile to refresh the writer list. Other unknown
  writes still block publication; scheduled writers still need verified pauses.

- **[Isolated AWS rehearsal](backend/.e2e/README.md#aws-single-table-pilot).**
  `e2e_all.py pilot` exercises one reviewed table and a scheduled writer without
  running the estate population, VACUUM, rollback or teardown. It checks the
  conductor deployment and app/MCP writer evidence, then matches the submitted
  review to the conversion claim and verifies the exact validation and restore runs.

- **[Upgrade and qualification](backend/docs/operations/backend-qualification.md).**
  Drain all writers sharing a control plane before additive bootstrap. Verify
  matching job and reader versions, including the existing `workspace_id` setting
  for exact MCP results. Keep scheduled cleanup paused; qualify AWS S3 and Azure
  ADLS Gen2 separately before rollout.

- **[Jobs status and operation outcomes](docs/08-conversion-and-validation.md#verify-a-run)
  are separate.** `04`/`11`, `05`/`11c` and `05b`/`11d` require append-only
  `operation_receipts`: `EXPECTED` children, exact targets, per-child results
  and a verified `RUN` seal. Bulk validation selects distinct schemas, not waves.
  Data checks never prove workload restarts. A read-only `check_outcome` follows
  the conductor refresh; `03c`, `11b` and `06` check task status only.
  Freeze workers no longer retry automatically. Missing or inconsistent
  evidence means `UNKNOWN`, never a reason to retry. Use the exact `alias`
  and `run_id` for [MCP status](docs/15-genie-code-mcp.md#check-an-exact-run).
  If Jobs omits resolved parameters from a run summary, MCP reads the exact
  task attempts to verify the original receipts without rerunning the job.

- **[Conductor decisions](docs/10-cockpit-and-conductor.md#read-the-conductor-disposition)
  distinguish plan progress from completion.** Estate and focus rows share
  `snapshot_id`, `as_of` and plan identity. Check `disposition`, `remaining_reasons`,
  `evidence_complete` and `plan_finished`. Only `FINISHED` proves completion
  for that scope. The [`bulk_decisions` view](docs/14-bulk-convert.md#read-the-batch-decision)
  supplies batch advice. Stale or missing decisions mean `UNKNOWN`; inspect
  interrupted work instead of resuming automatically. Dashboard queries guard
  against stale recommendations. Dry-run and dashboard guidance now states
  DBR 17.3 LTS+ or Serverless. Live non-production
  qualification is still required.

- **[Rollback and cleanup](docs/09-rollback-and-cleanup.md) require proof of the
  current conversion.** `04` must bind each attempt to the original UC table and
  Delta snapshot. New nullable [columns](backend/docs/contracts/control-tables.md#conversion-proof-and-deadlines):
  `table_manifest.conversion_cycle_id`, `audit_log.conversion_cycle_id` and
  `audit_log.uc_table_id`. Validation, restart evidence and `08c` reversal use
  the same cycle. Rollback requires UTC time **before** intent start + 336 hours;
  VACUUM requires **after** verified success end + 336 hours. Neither at equality,
  between cutoffs or on ambiguous legacy history.

- **`04` and `06` verify persisted audit evidence.** Missing, duplicate or
  conflicting receipts stop progress. `04` requires one stable Delta version
  through dispatch. `06` compares claims and outcomes in the same audit snapshot.
  Live authority and workspace checks reject changed actors and mismatched workspace IDs.

- **Review `06` before execution.** One exact table or historical plan/wave pair
  with blank `expected_recovery_digest` previews only. Review all members, then
  supply the digest and a nonblank reason. Explicit recovery also requires
  `recover_operation_id` on both single-table runs. Reconciliation never renews
  the window. `09_cockpit` and Make now direct operators to Jobs without launching
  `06` or `07`, even for preview.

- **`07` separates VACUUM from permission handback.** `confirm_vacuum` and
  `confirm_execute` default to `false`. Run now requires one `full_name`; estate
  scope requires `allow_estate_cleanup=true` and a verified scheduled run.
  `max_tables` covers all effects. Shared grants wait for the complete terminal
  scope. Legacy leases lack immutable UC table IDs and require **manual review**;
  cleanup never transfers ownership. Installer handback and uninstall recheck
  dependencies; refresh old `plan_id` values. The installer records revocation
  without writing actions. A later in-scope `07` reconciles the reminder.

- **Verify the [recovery deployment](backend/docs/contracts/jobs.md#recovery-deployment-contract)
  before any preview.** `06` and `07` require `mtm_recovery=cycle-v1`. HTTP and
  [MCP](docs/15-genie-code-mcp.md#rollback-and-cleanup) add historical impact review
  and checked launches. The legacy AppKit `/run` route rejects `convert`,
  `bulk_convert`, `rollback` and `cleanup`.
  Live non-production qualification is still required.

- **Conversion approval now covers the exact reviewed scope.** `04` requires one
  `wave_ids` value plus `expected_plan_run_id` and `expected_scope_digest`. Only
  direct expert Jobs/CLI calls to `04` may set `allow_unreviewed=true` with both
  review fields empty (default `false`, never a fallback). `11` always requires
  `plan_run_id`, `batch_id` and `expected_batch_digest`, including for a partially completed batch.
  Review in `09` or `11e` with `action=show` or use [server preflight](docs/12-using-the-app.md#conversion-preflight).
  Both human confirmations still apply. Older app dialogs cannot launch. Drain
  queued and running work before upgrading jobs, notebooks and server together;
  [unverified deployments](backend/docs/contracts/jobs.md#reviewed-conversion-launches)
  block launch. No new grants.

- **Single and bulk conversion require a separate `confirm_vacuum_window`**
  (default `false`). Requests without this confirmation are rejected.
  [Conversion gates](docs/08-conversion-and-validation.md#convert-04_convert--04_select_waves)
  combine complete history reads, verified maintenance suspension and operator
  confirmation. They do not assume all clients log VACUUM on S3 or ADLS. Recent
  activity, incomplete reads, unknown live type or UniForm settings and changes to
  the authorized command still block. A required refusal fails the conversion task
  even when no command ran. No change to default windows or cloud settings.
  Both cockpits re-read conversion and window consent at launch. The worker
  refuses changed maintenance obligations and checks effective PO on the target
  even when a sibling supplied the schema-wide signal.

- **Verify workload origin before freezing.** `streaming_plan` adds nullable
  `entity_type` and `actor_workspace_id`; `writer_sources` adds nullable
  `actor_workspace_id`. Re-profile for `stream:v2` and `writer:v2` receipts,
  even for empty results. Job IDs are workspace-local. For maintenance jobs,
  positive single-workspace inventory requires no extra approval. Otherwise
  a human must preview `03c` or `11b` in Jobs, verify locality and supply
  [`confirm_maintenance_workspace`](backend/docs/contracts/jobs.md#maintenance-workspace-confirmation)
  (default blank, semicolon-separated scoped digests). No app or MCP field.
  A foreign job requires coordination, not confirmation.

- **Freeze and restore now track physical workloads.** `freeze_ledger` and
  `freeze_ledger_open` add eight nullable fields: `resource_key`, `operation_id`,
  `original_json`, `verified_at`, `restore_operation_id`, `restore_started_at`,
  `restart_id` and `restore_verified_at`. `migration_resource_claims` coordinates
  shared jobs, pipelines and schema PO, including conversion pins. Execution
  requires Jobs worker identity. `FREEZE_PENDING` and `RESTORE_PENDING` require
  verification, never blind retry. Inspect legacy obligations before switching
  writers. See [recovery](docs/07-freeze-bracket.md#recover-an-interrupted-bracket)
  and the [column contract](backend/docs/contracts/control-tables.md#workload-identity-and-recovery).
  Bulk planning and launch check actual schemas and jobs shared across roles;
  missing attribution prevents parallel fan-out.

- **Drain older writers before upgrading.** Lifecycle writes now compare state, revision
  and owner. Conversion and rollback do not automatically resume interrupted operations or infer success
  from live table type. Failed or uncertain calls retain their claims for
  [operator inspection](docs/08-conversion-and-validation.md#inspect-an-interrupted-operation).
  Dry-run and validation publish accepted checks from append-only `VALIDATE` events.
  The [column contract](backend/docs/contracts/control-tables.md) adds nullable
  `table_manifest.state_revision`, `operation_id`, `last_operation_id`, `dry_run_operation_id`,
  `validation_operation_id` and `audit_log.operation_id`. No new job parameters.

- **[Re-profile after upgrading](docs/03-discovery-and-signals.md#checking-discovery-before-conversion).**
  Five nullable `table_manifest` strings record discovery outcomes: `producer_access`,
  `producer_stream`, `producer_compaction`, `producer_writer` and `producer_actions`.
  Old rows and disabled scans do not establish coverage. Conversion refuses missing
  required evidence, including an unreadable action queue. Compaction, stream and writer
  checks now distinguish `UNKNOWN` from `FAIL`; `item_count` is NULL when the total is
  unknown. `wave_gate_latest` keeps each source separately. App and MCP coverage readers
  prefer `04_convert` over newer previews for the same plan, wave and gate.

### Fixed

- **A failed convert, rollback or cleanup no longer turns green on retry.** Serverless
  auto-optimization retries a failed task by default. After `job_04_convert` failed loud, the retry
  found the wave's tables already `BLOCKED`, did nothing, and the run reported success. The
  table-changing tasks in `job_04_convert`, `job_11_bulk_convert`, `job_06_rollback` and
  `job_07_post_convert_cleanup` now set `max_retries: 0` and `disable_auto_optimization: true`. A
  failed run stays failed for inspection. No job parameter or column changes in this retry fix.

- **A dry run no longer resets converted tables.** `job_03_dry_run` re-checked every eligible
  table in its scope, whatever its state. Run on a schema that held converted tables, it set them
  back to `DRY_RUN_OK`, and it could reset an interrupted `CONVERTING` table. It now skips tables
  that are converting, converted, validated, cleaned, rolling back, converted outside the tool or
  dropped, and prints them. Rolled-back and blocked tables are still checked again. No job
  parameter or column changes.

- **Deleted jobs require local origin and typed Jobs API evidence.** The profiler excludes proven deleted
  writers (`writer_job_deleted`). An executed `job_03c_freeze` audits `SKIP_DELETED_JOB`
  before closing eligible table-scoped job brackets. `04_convert` independently checks
  deletion for coverage. Message text, denied reads and timeouts never excuse a job,
  and a Jobs lookup cannot excuse a pipeline.

- **Dependency security updates (2026-12-01 Dependabot alerts).** App: `react-router` 8.5.3 (route-matching
  denial of service, prototype pollution), `hono` 4.13.23 and `@hono/node-server` 2.1.11 (via the MCP SDK),
  `body-parser` 1.20.9 / 2.4.0, and the `typescript-eslint` packages 8.74.0 (dev only; pulls `minimatch`
  11). Docs site: `joi` 17.13.9, `follow-redirects` 1.16.3, `body-parser` 1.20.9 and the
  `serialize-javascript` override 7.1.4. Backend CI: `pyasn1` 0.6.5. The OpenTelemetry instrumentation
  alerts and one `minimatch` copy need the AppKit upgrade and stay open.

## [0.2.0] - 2026-11-04

Adds the installer and permissions engine (notebook, `databricks bundle run install`, the app's
Settings → Permissions page and MCP), the public docs site, Genie Code guidance, the AppKit 0.89
upgrade and dependency security updates. Contract changes: a new `migration_scope` control table,
an additive control-table column, and the jobs' identity variable `jobs_run_as` replaces
`prod_run_as_sp` (see `backend/docs/contracts/`).

### Added

- **One permissioning engine for every install door.** `migration.provision` (pure) holds the
  install options, the rights and coverage report, the four-set grant plan (Control / Look /
  Read / Change) with its `plan_id` fingerprint, read-back verification, and the hand-back and
  uninstall plans; `migration.provision_io` is the thin edge the notebook and the CLI share. New
  control table `migration_scope` (which scopes the jobs' identity was granted, by whom, through
  which door; flagged on removal, never deleted). New `audit_log` actions `INSTALL_GRANT`,
  `INSTALL_GRANT_SKIPPED` and `INSTALL_REVOKE`, and installer `INSTALL|…` rows in
  `ownership_ledger` that `07` never revokes (contract change: see
  `backend/docs/contracts/control-tables.md`).
- **`installer_group` bundle variable.** `job_99_setup` grants that group read access to the
  control schema and `MODIFY` on the install records, so installers never grant themselves.
  Blank (the default) keeps today's behavior: each installer grants themselves that access.
- **The install notebook checks your rights and shows the grant plan.** Its widgets now come from
  the shared option list (`action`, `confirm_grants`, `jobs_identity`, `scopes`, `convert_rights`,
  `wave_id`, `plan_id`, `grantee_group`, plus the existing ones). A default run still runs setup,
  data and verify; it now also prints the rights and coverage report and the grant plan, and
  applies the grants (each audited first, then read back) only with `confirm_grants=true`.
  `action=check`, `grant_convert`, `revoke_convert` and `uninstall` cover the rest of the journey.
  Run as a job, it keeps what it printed: a cell that prints a plan or a fix and then stops hands
  its exit to the next cell, so the run output still shows the plan. It checks this deployment's
  own app, named by the `99 setup` job's `app_name` parameter.
- **An install CLI.** `databricks bundle run install -t <target>` runs the same engine from a
  terminal or a pipeline: options as `MTM_*` environment variables through the bundle (a bundle
  script takes no arguments) or as flags when run directly, `MTM_OUTPUT=json` for one document
  with the rights, the plan and its `plan_id`, an interactive scope picker, and exit codes 0–5.
  A dry run runs nothing. `make install` is the shortcut.
- **Read-backs see privileges held through groups.** A grant held through one of the grantee's
  groups (or `account users`) now reads as present instead of missing.
- **Choose who the jobs run as.** New complex bundle variable `jobs_run_as`, set as `run_as` on
  all 24 stage jobs (default: the deployer, on every target). The installer's
  `jobs_identity` option writes it to `variable-overrides.json`, and the CLI offers to redeploy
  (`--yes` skips the prompt). The grant plan gains a line that gives the jobs' identity
  `CAN_MANAGE_RUN` on every job, so the cockpits and conductor tails can start other jobs. New
  `prod_root_path` variable (default unchanged) and a WARN when every workspace user can edit
  the deployment folder. Deploying as a service principal: set `jobs_run_as`, since the default
  names a user. Moving the jobs to a service principal needs the deployer to hold its Service
  principal: User role (workspace admins too). The installer says so before it redeploys, and
  names the fix when the deploy is refused for it. The dev-only `e2e` helper jobs are not counted
  in the "all jobs agree" check. When the jobs' identity is not the owner of the deployment folder
  (on `dev` and `e2e` it sits in the deployer's home), the plan adds a bootstrap line that gives
  it `CAN_READ` on that folder, so setup can open its notebooks. The app cannot grant it and
  shows the two CLI commands instead.
- **Install records follow the account group.** The `installer_group` membership check uses
  `is_account_group_member`, so an account group not assigned to the workspace still counts
  (the workspace group list is the fallback).
- **Convert rights are handed back at the end.** `07` now marks the installer's schema `MANAGE`
  `HANDBACK_READY` once every table in the schema is `CLEANED` or `ROLLED_BACK`, and opens a
  schema-scoped `RESTORE_OWNERSHIP` action with the exact `REVOKE` (in dry-run too: it changes no
  grant). The installer's `revoke_convert` runs it and closes the action. New installer option
  `plan_run_id` pins `grant_convert` to the wave plan you reviewed: a newer plan stops it before
  any grant.
- **Hand-back rules.** A hand-back or uninstall plan has its own `plan_id`, so a grant plan id can
  never apply a revoke. A re-install keeps `added = true` on a grant the tool already added, so it is
  still handed back. Re-running `07` reopens a closed hand-back action when a schema is ready again.
  An empty hand-back now names what is still held and why ("Still held, not ready yet"), with a
  new `waiting` list on `provision.handback_plan` and one line in Settings → Permissions.
- **Grant permissions from the app.** Settings → Permissions shows your rights, who the jobs run as,
  the schemas in scope, and how convert rights are given, then grants the plan as the signed-in
  admin (their forwarded token, never the app's identity) after a preview pinned by `plan_id`. The
  convert gate offers **Grant convert rights for this wave**, and Do by hand offers **Hand back** on
  the installer's hand-back rows. New routes `GET /api/permissions`, `POST /api/permissions/grant`
  and `POST /api/permissions/hand-back`. The app now writes the installer's `INSTALL_*` audit rows,
  `migration_scope` and `INSTALL|…` ledger rows (safety rules SR15–SR17 in
  `app/docs/control_plane.md`). Job permissions and a jobs identity change stay CLI or notebook
  steps; the app shows the commands.
- **Permissions over MCP.** `mtm_get_permissions` (v1 and v2) reads the same plan as the Settings
  page, as the caller. The v2 tools `mtm_grant_permissions` and `mtm_hand_back_convert_rights`
  run it as the caller too, behind `confirm=true` and the previewed `plan_id`. With no sign-in they
  answer with the CLI command. `backend/.e2e/e2e_mcp.py --permissions` checks them live.
- **One deploy.** The app looks the Genie space up per request instead of once at boot, so the
  space the installer creates works without a second deploy. The install notebook's "deploy
  again" step is gone, and every installer run (notebook or CLI) now ends with the conductor, so
  the app's views and next step reflect it. To upgrade, deploy again and run `job_08_conductor`
  once.
- **An under-privileged banner on every page.** When the jobs are missing permissions, every page
  says so ("The migration is missing permissions on 2 schemas.") and links to Settings →
  Permissions. It reads the same plan as that page and never grants.
- **The Settings grants panel addresses schema grants to the jobs' identity.** Step 2 now reads
  who the deployed jobs run as (`jobs_identity` on `GET /api/grants/plan`), instead of assuming the
  app service principal.
- **A documentation site.** `docs/site/` is a Docusaurus site built from the existing `docs/`
  pages plus six backend reference pages (the two contracts, architecture, state machine, install
  and permissions, privileges), with search, Mermaid diagrams and image zoom. The markdown is
  unchanged: links that leave a page's folder are rewritten at build time to a site page or to the
  file on GitHub, and a broken link fails the build. Run it with `make docs-dev`; `make ci` now
  builds it too.
- **CI and the docs site deploy run on GitHub Actions.** `ci.yml` runs the `make ci` checks on
  every pull request and push to `main` (secretless, read-only, every action pinned to a commit
  SHA, installs without install scripts, Python dependencies hash-locked and wheel-only in
  `backend/requirements-ci.txt`); `deploy-docs.yml`
  publishes the docs site to GitHub Pages. Dependabot watches the actions, npm and pip
  dependencies. Releases are still cut locally with `make release`.

### Fixed

- **The docs site deploy reaches GitHub Pages.** The `databricks-solutions` IP allow list refused the
  Pages deployment from GitHub-hosted runners (HTTP 403), so the deploy job now runs on IT's
  public-repos runner group; the build job and CI stay on GitHub-hosted runners.

- **Dependency security updates (2026-10-28 advisories):** `@hono/node-server` 2.1.5 (via the MCP
  SDK; `serveStatic` path decoding) and `systeminformation` 5.33.16 (via OpenTelemetry host
  metrics; prototype pollution and path traversal in `networkStats()`, and a Windows-only command
  injection in `services()`). `systeminformation` is
  pinned in the app's `overrides`, so the pin itself moves. `npm audit` is back to its earlier
  13 findings, 0 critical.

- **MCP `tools/list` advertised two tools twice.** Each deprecated tool name (`mtm_lease_ownership`,
  `mtm_get_ownership_gap`) is kept callable by mapping it to its replacement, and the list showed
  that replacement once per name, so `mtm_authorize_convert` and `mtm_get_convert_permissions`
  appeared twice (some MCP clients reject duplicate names). Each tool is now listed once; the old
  names still dispatch.

- **Settings → Permissions reads the jobs' access lists again.** The live check of the app's
  `CAN_MANAGE_RUN` on each job called a `permissions` service the AppKit client does not have, so
  it always failed and the jobs line fell back to the install record or the deployer. It now reads
  `GET /api/2.0/permissions/jobs/{id}`. Where the app may not read the lists (it holds
  `CAN_MANAGE_RUN`, not `CAN_MANAGE`), the line still falls back as before.

- **CI's workflow file parses again, and Dependabot can update the app.** The pip line in
  `ci.yml` had an unquoted `:all: `, which made the whole file invalid YAML, so GitHub could not
  load the workflow. The app's `zod` and `vite` overrides repeated the direct version, so npm
  refused any change to it (`EOVERRIDE`); they now reference the direct dependency (`$zod`,
  `$vite`). A new backend test parses every workflow and `dependabot.yml`.

- **Docs match the current code.** The app's page list now includes Coverage and says Bulk
  Convert is opened by URL; the MCP tier is set with the `mcp_tier` bundle variable; the playbook's
  first step points to the installer; `warehouse_id` is described as required, with
  `ensure_genie=false` to skip Genie; upgrading means deploy, then run `job_08_conductor` once
  (the installer notebook said to re-run it); who receives the Control grants is corrected; and the
  READMEs describe CI and the docs site.

- **Dependency security updates.** The app moves to `@modelcontextprotocol/sdk` 1.32.1,
  `react-router` 7.18.4, `zod` 4.6.7 and `vitest` 4.1.12, and overrides the copies of
  `dompurify`, `js-yaml`, `echarts`, `drizzle-orm`, `qs` and `@opentelemetry/propagator-jaeger`
  that `@databricks/appkit` pins. The docs site moves to Docusaurus 3.10.2 and overrides
  `tinypool`, `serialize-javascript` and `sockjs`'s `uuid`. This clears every critical advisory.

- **A fresh install recommends the profiler, not "Plan the waves again".** Before the first
  profile the conductor's `replan` row (no planned schema, no discovered table) is now titled
  **Run the profiler first**, with the `job_00_profiler` command and the `profiler` alias; the kind
  stays `replan`. The Overview shows the first-run card for that row instead of 0 of 0 tables, the
  `09` cockpit's `advance` launches the profiler, and Genie Code's `mtm_get_next_step` returns
  `mtm_run_profiler`. All three re-check the manifest, so once a profile has found tables they
  plan the waves.
- **Settings no longer reports "0 of 0" or asks for permissions it can't see.** Convert rights
  says **No tables profiled yet** (with **Run the profiler**) on an empty manifest and **No tables
  left to convert** once everything is converted. The Plan counts `missing` and `not checked`
  apart; not-checked lines get their own box and a dry-run CLI check, and **Copy request** and the
  downloaded plan ask only for missing lines. The jobs-permission line is one shell loop plus the
  Jobs UI path, labelled "Not SQL". Because the app can't read the jobs' access lists, it now
  treats that line as held when a notebook or CLI install recorded it for the current jobs, or
  when the jobs' identity created every job, and says which. `audit_log.detail` gains `job_ids`
  on a jobs-permission line, and `GET /api/grants/plan` `authority_summary` gains `profiled`
  (additive; see `backend/docs/contracts/control-tables.md`).
- **The install commands work as written.** The README passed `--var warehouse_id` only to
  `bundle deploy`, so every `bundle run install` after it failed with `dashboard warehouse_id is
  required`: `bundle run` resolves the variables again. The instructions now set them once for
  every command. The installer (CLI and notebook) also stops, naming the deployed control schema,
  when a run resolves a different `manifest_catalog` / `manifest_schema` from the deploy, instead
  of working on the wrong control plane. From a Git folder, the notebook now resolves its own
  target's jobs (the `target` widget), not the first deployment it finds.

- **The e2e control-plane wipe empties every control table.** `--wipe-control-plane` now also
  empties `convert_authority` and `migration_scope`, so a fresh install no longer shows old convert
  rights or old stored scopes.
- **Settings → Permissions explains a sign-in with no SQL access.** When your sign-in to the app
  has no `sql` scope (it predates the app asking for it), the panel now says so and how to fix it
  (open the app in a new private window and approve the prompt). It no longer shows `can't read` on
  grants you already hold or names guessed grantors: every line reads "not checked". Its CLI
  command is a dry run without a `plan_id`, because a plan built from failed reads is not the plan
  the CLI computes and the CLI would refuse it.
- **A sequence diagram in the install and permissions design did not render.** A `;` in a message
  ends the statement in Mermaid; it now reads "Writes control tables, app reads them back".

- **The `prod` target validates.** A target-level `run_as` also applied to the app, which the
  Apps platform refuses ("apps do not support a setting a run_as user that is different from the
  owner"), and the e2e DLT pipeline pinned `development: true`, which production mode rejects.
  `run_as` now sits on each job, and the pipeline takes development mode from its target.

- **A fresh install's control config is complete before the first profile.** `job_99_setup` now
  writes `migration_control_config.warehouse_id` from the deploy's `warehouse_id`, so the install
  check no longer reports it missing until the profiler runs.

- **The profiler skips `information_schema`.** An unfiltered profile listed each catalog's
  `information_schema` views (reported as `EXTERNAL`, format `UNITY_CATALOG`) as tables to
  migrate. Both discovery queries now exclude that schema.

- **The `prod` target deploys.** It set `host: ${var.prod_host}`, which the CLI refuses
  ("Variable interpolation is not supported for fields that configure authentication"), so
  `-t prod` could neither validate nor deploy. The workspace now comes from `--profile`, as on
  `dev` and `e2e`: `databricks bundle deploy -t prod --profile <prod-profile>`. The `prod_host`
  variable is gone (remove it from any `BUNDLE_VAR_prod_host` export), and `make deploy-prod`
  requires `PROFILE=`.

- **Settings → Permissions reads more accurately.** A saved `catalog.*` scope covers every schema
  of that catalog in **Add schemas**, so they are not offered again. Convert rights says "All N
  tables still to convert are authorized" when none is blocked, instead of empty counts. The toast
  after **Grant** counts the lines the app cannot read as not checked, apart from missing ones.

### Changed

- **App major-version updates:** `react-router` 8.4, `lucide-react` 1.48, `react-resizable-panels`
  4.14 and `vitest` 5.0.5 (5.0.5 rather than Dependabot's 5.0.2, which carried two `@vitest/mocker`
  advisories). Verified on the `e2e` deploy: the UI checks and the app contract snapshot are
  unchanged.

- **The app moves to AppKit 0.89** (`@databricks/appkit` / `appkit-ui` 0.57 → 0.89,
  `@databricks/sdk-experimental` 0.18, React 19.3, Tailwind 4.3, typescript-eslint 8.72 and the
  rest of the grouped minor/patch updates). AppKit 0.89's workspace client is the modular SDK
  (camelCase fields, bigint ids, a raw-request seam, no permissions service). Every SDK call now
  goes through one adapter, `app/server/sdk/`, which keeps the app's own field names and number ids
  (a bigint beyond 2^53 fails loud instead of rounding), so no route, MCP tool or UI read changes.
  `sdk/consumers.test.ts` pins what each route and tool returns and passes unchanged on both
  versions; new guards check every plugin-required env var is bound in `app.yml` and that no
  plugin route overlaps an app route. `backend/.e2e/e2e_app_contract.py` snapshots a deployed app
  before and after (`capture` / `compare`) to prove it end to end.

- **The jobs run as you on every target, prod included.** The `prod` target no longer overrides
  `jobs_run_as`, and the `prod_run_as_sp` variable is gone (contract change: see
  `backend/docs/contracts/jobs.md` and `backend/docs/integration/job-api.md`). A person-run install
  says so on the jobs' identity line ("Anyone who can start these jobs runs them with your
  access") and in the grant plan's header, with the switch: `jobs_identity=sp:<application-id>`,
  then redeploy. An upgrade that moves the jobs off the identity holding this install's grants
  stops with NO-GO and both fixes (keep the old identity, or move to the new one), instead of
  granting a second identity silently. If your prod jobs ran as a service principal, keep it with
  `jobs_identity=sp:<application-id>` before you redeploy.
- **Settings → Permissions → Where the jobs have access** (was Migration scope). The part lists
  where the jobs can read and convert, and now says that this grants access only: the profiler
  finds the tables, and nothing converts until you launch a wave. A line under it points to Waves.
- **Blank scopes cover your catalogs.** `scopes` takes the new token `all`, and a blank value with
  no stored scopes now means `all`: every catalog with external tables you can grant on, as
  `catalog.*`, or the schemas you can grant on where you cannot grant on the whole catalog
  (`system`, `hive_metastore`, `samples` and shared or foreign catalogs are left out). Stored scopes
  still win, so an earlier narrowing is never widened. Every door prints a note on catalog-level
  grants and how to narrow (`scopes=<catalog.schema,...>` or `convert_rights=per_wave`). The CLI no
  longer refuses a non-interactive install without scopes, the notebook no longer asks you to
  paste a list, and Settings → Permissions starts with the expansion as removable rows.
  `GET /api/permissions` and `mtm_get_permissions` gain `scopes_from: "all"` and `scope_note`, the
  CLI's JSON gains both, and `PLAN_RULES_VERSION` is `2`, so a `plan_id` reviewed before this
  release is re-reviewed.
- **Recommended installer.** [Installation](docs/00-installation.md#recommended-installer) and
  the README now recommend installing as a workspace admin who is also a metastore admin, say what
  each role covers and that account admin is not needed, and correct "creating the app needs
  workspace admin": any user can create an app, but binding the jobs and the warehouse to it needs
  Can Manage on each.
- **Clearer install instructions.** The README and [Installation](docs/00-installation.md) now
  separate the deploy from the installer, give the workspace path first and the CLI second, and
  say what you see at each step (the GO / WARN / NO-GO lines, the app's sign-in prompt, how long
  profiling takes). The app's Permissions page is described as what carries on after the first
  install, not a way to do it. New: an Upgrade section and troubleshooting by the exact message.
- **The `dev` target has no placeholder host.** The workspace comes from `--profile`, or from the
  Git folder you deploy from, so no tracked file needs editing for the host. The warehouse ID is
  the one setting you add (`targets.dev.variables.warehouse_id`). `dataset_catalog` /
  `dataset_schema` now default to `manifest_catalog` / `manifest_schema`, so the dashboard and
  Genie follow the control schema without setting both.
- **Your own bundle targets stay local.** The bundle includes an optional, git-ignored
  `databricks.local.yml` for targets such as a long-lived demo deployment, and `.gitignore` now
  ignores every `.env.<name>` file except the tracked `*.example` templates.
- **Settings has one grant panel per identity.** "Permissions the app needs" is now **The app's
  own access**: the app service principal's control-table grants, checked and copyable. Its
  copy-paste grants for the jobs identity duplicated the Permissions plan and are gone; its schema
  picker moved into Permissions → Where the jobs have access, where a ticked schema joins the plan directly,
  and the per-table convert permission summary and script moved into Convert rights. Picks are no
  longer saved in the browser. `GET /api/grants/plan` takes `tier2=0` to skip the per-schema reads;
  without it the response is unchanged (the MCP tool `mtm_get_grants_plan` still gets Tier 2).
- **The profiler preflight no longer offers `READ METADATA` for enrichment.** A live test showed
  `DESCRIBE DETAIL` and `DESCRIBE HISTORY` still need `SELECT` with `READ METADATA` held on the
  metastore or catalog. An enrichment gap with no known catalogs now prints `USE CATALOG`,
  `USE SCHEMA` and `SELECT` on a `<catalog>` placeholder, and the broad alternatives are labelled
  discovery-only. `backend/docs/operations/privileges.md` records the result, and the new design
  note `backend/docs/install-and-permissions.md` plans notebook and CLI installs over one
  permissioning engine.

- **Shorter README, fuller docs.** `README.md` is now a short front door: what the tool does, how it
  works (a lifecycle diagram and app screenshots), prerequisites, the corrected convert
  permissions (ownership **or** `MANAGE`, plus `SELECT` + `MODIFY`; ownership never changes), two
  install paths with a success check, a first migration, and rollback. The detail moved into
  `docs/`, including two new pages: `docs/00-installation.md` (install, permissions, configuration,
  troubleshooting) and `docs/16-dashboard-and-genie.md`. `app/docs/app-sp-grants.md` drops the
  stale claim that `SET MANAGED` requires table ownership.
- **Permissions, pictured.** The README's permissions section is now a one-glance diagram and three
  bullets. `docs/00-installation.md` adds a diagram of which identity acts on what and a
  step-by-step table of what each step needs; `docs/07b-convert-permissions.md` adds the lifecycle
  of an Authorize grant through the 14-day window to its revoke at cleanup.
- **Settings → "What you can see" now generates grants.** Tick a discovered schema, or type one,
  and its Tier 2 grant SQL appears before the first profiler run. Previously "Add scope" only
  added a badge. Discovered schemas are unticked suggestions (Tier 2 includes `MANAGE`), and the
  selection is kept in the browser. The scan lists each catalog's table summaries eight at a time
  within a 20-second deadline instead of walking every schema one call at a time; a stopped scan
  says how much it covered instead of looking complete. "No scopes yet." no longer shows while
  the scan is still running, invalid typed names explain why, and typed scopes can be removed.
- **Settings → "What you can see" marks schemas the profiler already lists.** Their chips read
  "already covered by the scan" instead of offering a tick that changed nothing, because their
  grants are already in Step 2. "Select all" and the selected count skip them.
- **Settings → "Permissions the app needs" stays usable on large estates.** Step 2 opens on a
  summary and shows only missing grants by default, grouped by catalog with `USE CATALOG` once per
  catalog, and **Copy all missing**, **Copy all** and **Download .sql** take the whole list. The
  schema picker is grouped by catalog with a tick-all per catalog, has a filter, lists the
  schemas the scan does not cover by default, and scrolls inside a fixed height. The grant check
  reads each catalog and schema once, at most eight at a time, and reuses a result for a minute
  (Refresh checks again), so a 400-schema estate costs about 430 reads instead of 1,600.
  `GET /api/grants/plan` accepts an optional `scopes` parameter (validated server-side, max 50).
- **Install docs, with screenshots.** The README's Install section and `docs/00-installation.md`
  now walk the three front doors (notebook, CLI, Settings → Permissions) and Genie Code, with
  redacted screenshots under `docs/images/install/` from a live install. `docs/07b`, `docs/11`,
  `docs/12`, `docs/15`, `app/docs/app-sp-grants.md` and `backend/docs/contracts/jobs.md` (new
  section 26) cover the installer, and the design note records where the build differs.
- **Genie Code, front and center.** The README gains a "Drive it with Genie Code" section (what the
  app's MCP server is, how to connect it, example prompts, the `confirm=true` safety model).
  `docs/15-genie-code-mcp.md` adds a "What you can ask" table mapping prompts to tools; the
  overview, app, installation (connect step and the `mcp_tier` variable) and Genie knowledge
  pages now name Genie Code as the third way to drive the migration and separate it from the
  app's Ask Genie button.

## [0.1.0] - 2026-10-22

First public release of the Unity Catalog EXTERNAL → MANAGED table migration accelerator, packaged
as one Databricks Asset Bundle.

### Added

- **Manifest-driven stage jobs** (`backend/`): profiler (`00`), optional source scan (`01`), wave
  planner (`02`), dry run (`03`), convert (`04`, `ALTER TABLE ... SET MANAGED`, selector-pinned per
  wave), validate (`05`), rollback (`06`, `UNSET MANAGED` within the 14-day window) and cleanup
  (`07`), all driven by the `table_manifest` control table with a full `audit_log`.
- **Pre-convert safety gates**: name-based-access holds (path-based access with per-consumer
  remediation and an eligibility-gated redirect opt-in), recent OPTIMIZE / VACUUM / write
  recency checks, machine-verified compaction and stream stop coverage, a fail-closed
  managed-location gate, and convert-authority checks with an optional, verified Authorize step
  (`03d`).
- **Freeze / unfreeze bracket** (`03c` / `05b`) with a never-deleted `freeze_ledger`, exact
  restore on rollback and forward-only unfreeze.
- **Action queue and runbook**: `migration_actions` work queue (15 action kinds), the
  `migration_runbook` view, and a read-only cockpit export.
- **Finish steps**: Delta Sharing re-share (`08`), external readers / Compatibility Mode (`08b`),
  and Predictive Optimization plus liquid clustering (`08c`).
- **Wave planner v2** with risk buckets, a capped pilot, and parallel-safe batches for the bulk
  campaign (`11*` jobs, `11e` app-free cockpit).
- **Read-only conductor** (`08_conductor`) that recommends the next step after every stage, with
  per-scope focus and team pins.
- **Admin control-plane app** (`app/`, Databricks App on AppKit) over the same control tables, plus
  a Genie Code MCP server at `POST /mcp`.
- **AI/BI scoping dashboard and Genie space**.
- **Opt-out usage telemetry** with a closed vocabulary (no names, paths, IDs or SQL).
- **Generic `e2e` bundle target** and environment-driven live e2e drivers (`.env.e2e.example`).
- Local release tooling: `make ci` (backend pytest, app typecheck / tests / lint) and
  `make release TAG=vX.Y.Z` (`scripts/release.py`), which checks the tag matches the version in
  every versioned file and publishes the GitHub Release from this changelog.

[Unreleased]: https://github.com/databricks-solutions/managed-table-migration-accelerator/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/databricks-solutions/managed-table-migration-accelerator/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/databricks-solutions/managed-table-migration-accelerator/releases/tag/v0.1.0
