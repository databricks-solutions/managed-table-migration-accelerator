# 08 - Conversion and validation

This is the core: the dry-run pre-flight, the fail-closed managed-location gate, the atomic
per-wave convert, and post-convert validation. The per-table lifecycle these stages drive is
authoritative in [`backend/docs/state-machine.md`](../backend/docs/state-machine.md).

## Dry run (`03_dry_run`)

`backend/notebooks/03_dry_run.py` (`job_03_dry_run`) runs the gating checks per table and
advances a passing table to `DRY_RUN_OK`, or sets `BLOCKED` with a blocker code that carries a
remediation into the runbook. It never runs `SET MANAGED`. Two checks are worth calling out:

- **Runtime gate.** `SET MANAGED` needs DBR 17.3 LTS+ (or Serverless). The notebook's runtime gate
  explicitly accepts "Serverless"; all stage jobs run serverless, which natively satisfies it.
  Serverless also removes any chance of DBR drift between convert and rollback, because there
  is no per-stage cluster or runtime version to keep in sync. In a classic-cluster workspace,
  give each job a `job_clusters` entry pinned to a single `spark_version` (`17.3.x` or later)
  instead.
- **Managed-location gate (Check 12): fail-closed.** `locations.effective_managed_location(...)`
  resolves the hierarchy **schema -> catalog -> metastore** and returns one of three statuses:

  | Status (`locations.ML_*`) | Meaning | Effect |
  |---|---|---|
  | `CONFIGURED` | a location was found at some scope | passes |
  | `NOT_CONFIGURED` | every scope resolved and none has a location | blocks with `no_managed_location` |
  | `UNRESOLVED` | a lookup errored, so absence could not be proven | blocks with the distinct `managed_location_unresolved` |

  The gate is **fail-closed**: absence of proof is never treated as "configured". Dry-run
  replaces only the blocker codes it owns (`locations.DRY_RUN_OWNED_BLOCKERS` via
  `replace_owned_blockers`), so repairing a location clears the blocker without wiping blockers
  owned by other stages. To clear `no_managed_location`, configure a managed location before
  converting, for example `ALTER CATALOG <catalog> SET MANAGED LOCATION '<url>'` (or the
  equivalent at the schema); `managed_location_unresolved` means a lookup errored (for
  example on missing grants), so fix that access and re-run the dry run.

## Convert (`04_convert` + `04_select_waves`)

`backend/notebooks/04_convert.py` is the only stage that mutates tables. It is deliberately
constrained:

- **No implicit convert-all.** It requires a selector: `target_schema`, `bucket`, or
  `wave_ids` (a selector matching no wave fails). A `select_waves` task
  (`04_select_waves.py`) resolves the selector to an ordered `(plan_run_id, wave_id)` list via
  `lineage.resolve_wave_targets(...)`, and a `for_each` converts each wave at **concurrency 1**
  (the serial `job_04_convert` path). To convert several **non-conflicting** waves at once, the
  bulk `job_11_bulk_convert` fans this same notebook out over a `wave_parallel_groups` batch at
  `concurrency=bulk_max_parallel`. See [Bulk convert](./14-bulk-convert.md).
- **Waves are atomic and resumable.** The converter takes the whole remaining wave
  (`DRY_RUN_OK` + `CONVERTING` members) or fails before mutating anything; an interrupted run
  resumes, and a fully-migrated scope is an idempotent no-op.
- **Gates re-asserted before every mutation.** The convert re-asserts the managed-location gate
  (fail-closed), re-checks for a recent OPTIMIZE/compaction commit (`recent_optimize_minutes`),
  and cross-checks the machine-verified **compaction-coverage**, **stream-stop**, and
  **convert-permission** gates (see [The freeze bracket](./07-freeze-bracket.md) and
  [Streaming](./04-streaming.md)). It also refuses a wave with open **blocking** `PRE_CONVERT`
  actions unless `require_pre_convert_actions_cleared=false`.
- **Convert-permission gate: fail-closed.** `SET MANAGED` needs the job's `run_as` to hold
  `USE CATALOG` / `USE SCHEMA`, ownership or `MANAGE`, and `SELECT` / `MODIFY` (unless it owns
  the table). `require_ownership_leased` (default `true`; the name is kept from the lease)
  re-reads the permission live for every table the wave will convert, stores the verdicts in
  `convert_authority`, and stops before any change unless each table is `AUTHORIZED`. On a gap
  the convert writes a `GATE_OWNERSHIP_COVERAGE` evaluation, prints each missing `GRANT` and who
  can run it, and suggests Authorize (`03d_lease_ownership`); it never auto-runs it. It is
  skippable with `require_ownership_leased=false`. See [Convert permissions and Authorize](./07b-convert-permissions.md).
- **Streaming stays isolated.** A `target_schema` / `bucket` scope skips streaming waves unless
  `include_streaming=true` (or `bucket=streaming`); the converter fails loud if a streaming
  table ever appears in a non-streaming wave.
- **Fail loud, audit first.** If any `SET MANAGED` fails, the stage raises **after persisting
  all state and audit rows**, so the `for_each` stops rather than marching on green; re-running
  resumes `CONVERTING`. Terminal **audit rows are written before the terminal manifest state**,
  so a converted table always already has its rollback history.

The per-table state path is `DRY_RUN_OK -> CONVERTING -> CONVERTED` (or `BLOCKED` on failure).
A table already found `MANAGED` is reconciled straight to `CONVERTED` via the audit log without
re-running `SET MANAGED`.

## Two migration modes: copy and in place

`job_04_convert` (and `job_11_bulk_convert`) takes a `migration_mode` parameter that picks the
command for every wave it converts:

- **`COPY` (default).** The existing path: `ALTER TABLE ... SET MANAGED` (or `... SET MANAGED
  TRUNCATE UNIFORM HISTORY` for UniForm tables) copies the data into the managed location.
  Nothing about this path changes.
- **`IN_PLACE` (opt-in, Private Preview / Beta).** `ALTER TABLE ... SET MANAGED IN PLACE`
  converts without copying data. The table's current path becomes its managed path, and Unity
  Catalog takes over commit coordination (a Catalog Commits v2 upgrade). It takes seconds,
  whatever the table size.

The tool never picks `IN_PLACE` for you. You choose it for a run, and it applies to the whole
wave (waves stay atomic).

| | `COPY` (`SET MANAGED`) | `IN_PLACE` (`SET MANAGED IN PLACE`) |
|---|---|---|
| Runtime | DBR 17.3 LTS+ or Serverless | Same |
| Table format | Delta | Delta |
| Data copy | Full copy to the managed location | None |
| Downtime | Minutes, grows with size | Seconds, size-independent |
| Path after convert | New managed path | Unchanged |
| Managed location required | Yes (Check 12, fail-closed) | No |
| External location and credential | Can be retired after cleanup | **Must stay configured** |
| UniForm / Iceberg reads | Supported (`TRUNCATE UNIFORM HISTORY`) | Not supported: use `COPY` |
| Pause OPTIMIZE / VACUUM, stop writers | Required | Required |
| Restart streams after convert | Required | Required |
| Rollback | `UNSET MANAGED` within 14 days | `UNSET MANAGED` within 14 days (no copy-back) |
| Cleanup at day 14 | VACUUM if PO is off | No VACUUM; closed out as `CLEANED` |

**Prerequisites for `IN_PLACE`.**

- The workspace is enrolled in the preview, and the bundle is deployed with
  `in_place_enabled=true`. This is a deploy variable, not a run-now parameter.
- Every table in the wave is Delta and has no UniForm / Iceberg reads.
- No external shallow clones. These are not detected ahead of time. If one exists, the convert
  fails with `DELTA_ALTER_TABLE_SET_MANAGED_IN_PLACE_EXTERNAL_SHALLOW_CLONE` and the table can
  still use `COPY`.
- Every gate that applies to `COPY` still applies: path-based access, compaction, VACUUM and
  writer activity, streams stopped, convert permission and workspace ownership. Only the
  managed-location gate is skipped.

**How to run it.**

1. Preview the wave: `databricks bundle run job_03_dry_run -t <target> --params
   schema_filter=<schema>,migration_mode=IN_PLACE`. Check 9 prints the `SET MANAGED IN PLACE`
   command, Check 10 the size-independent estimate, and Check 16 any in-place blocker.
2. Convert: `databricks bundle run job_04_convert -t <target> --params
   target_schema=<catalog.schema>,confirm_compaction_paused=true,migration_mode=IN_PLACE`.

`04_convert` refuses the whole wave before any change if the preview flag is off or any table is
not in-place eligible. It also refuses when an interrupted (`CONVERTING`) table started with the
other mode, because `SET MANAGED` resumes only by re-running the same command.

**What gets recorded.** The mode is stamped on `table_manifest.migration_mode` and on every
convert `audit_log` row, along with the pre-convert path (`audit_log.pre_convert_location`).
Validate, rollback and cleanup branch on that recorded mode. In-place-specific convert errors
are classified like the others:

| Error class | Meaning | Disposition |
|---|---|---|
| `DELTA_ALTER_TABLE_SET_MANAGED_IN_PLACE_NOT_ENABLED` | Workspace not enrolled | Terminal: enroll or use `COPY` |
| `DELTA_ALTER_TABLE_SET_MANAGED_IN_PLACE_UNSUPPORTED` | Table has an unsupported feature | Terminal: use `COPY` |
| `DELTA_ALTER_TABLE_SET_MANAGED_IN_PLACE_EXTERNAL_SHALLOW_CLONE` | External shallow clones exist | Terminal: remove them or use `COPY` |
| `DELTA_ALTER_TABLE_SET_MANAGED_IN_PLACE_COPY_IN_PROGRESS` | A copy-based `SET MANAGED` is running | Wait, then retry |

**Still open for in-place.** These are confirmed with the product team before anything is
relaxed:

- Path-based access still holds an in-place table, exactly as for `COPY`.
- Delta Sharing recipients still get the re-share action.
- There is no proactive shallow-clone detection.

## Advisory cluster sizing

Per Databricks guidance, size the convert compute to the table being copied. The planner maps
each size band to a recommendation (`eligibility.recommended_cores` /
`recommended_warehouse`):

| Table size | Recommended compute | Est. data-copy time | Est. reader/writer downtime |
|---|---|---|---|
| 100 GB or less | 32-core / X-Large SQL warehouse | ~6 min or less | ~1-2 min or less |
| 1 TB | 64-core / 2X-Large SQL warehouse | ~30 min | ~1-2 min |
| 10 TB and above | 256-core / 4X-Large SQL warehouse | ~1.5 hrs at 10 TB | ~1-5 min |

The per-table estimates behind these figures are described in
[Discovery and signals](./03-discovery-and-signals.md#size-and-effort-estimates).

`04_convert` detects the running cluster's cores and compares them to the wave's
`recommended_cores` via `eligibility.cluster_size_status(...)`, stamping `actual_cores` /
`recommended_cores` / `cluster_size_status` on the audit row. Undersized compute produces a
**warning only**: it never blocks a conversion (serverless / unknown cores -> INFO). Wave
sizing treats unknown-size members conservatively (top band), never as 0 bytes.

## Validate (`05_validate`)

`backend/notebooks/05_validate.py` (`job_05_validate`) selects `CONVERTED` tables, runs the
post-conversion checks, writes `validation_results`, and advances a full pass to `VALIDATED`.
For a table converted `IN_PLACE` it adds check 9, `location_unchanged`: the live path must
equal the path recorded before the convert (FAIL if it changed, WARN if it was not recorded). A
failed check leaves the row at `CONVERTED` and records the failure; it does not roll back. It
is read-only with respect to table data.

Once a wave is validated, the next steps are the optional right bracket
(`05b_unfreeze_verify`), post-convert papercuts (`08_reshare` / `08b_enable_compat`), and,
after 14 days, cleanup. See [Rollback and cleanup](./09-rollback-and-cleanup.md).

Full parameter truth for these stages (all knobs, defaults, gates) is in
[`backend/docs/contracts/jobs.md`](../backend/docs/contracts/jobs.md).
