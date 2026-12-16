# 04 - Streaming

A streaming reader or writer of a table cannot be left running across a `SET MANAGED`:
the table's storage location changes, and Databricks requires that streaming jobs and
pipelines touching the table be **restarted** afterward. The tooling detects streaming,
brackets the convert with a stop and a restart, and machine-verifies both ends.

## Detection

Streaming detection is the pure function `streaming.streaming_plan_for_table(...)`
(`backend/src/migration/streaming.py`). It builds the restart-plan rows
for one table from three signals, in strict priority order (first match wins per source):

1. **DLT / Lakeflow pipelines from lineage.** `streaming.is_dlt_entity(entity_type)` over
   `system.access.table_lineage` -> `type = DLT` (constant `TYPE_DLT = "DLT"`), high
   confidence.
2. **`DESCRIBE HISTORY` shows a streaming write.** `streaming.is_streaming_history(...)`
   matches the operation set `STREAMING_HISTORY_OPS = {"STREAMING UPDATE"}` ->
   `type = STRUCTURED_STREAMING` (constant `TYPE_STRUCTURED_STREAMING`), `role = WRITE`, high
   confidence. When possible it is attributed to the non-DLT WRITE lineage entities.
3. **Micro-batch cadence heuristic only.** `streaming.microbatch_cadence(timestamps,
   min_commits=20, max_median_gap_seconds=300.0)`: many commits at a small, regular gap ->
   `type = UNKNOWN` (constant `TYPE_UNKNOWN`), low confidence.

Each relationship is identified within its table by `type`, `job_or_pipeline_id`,
`role` (`READ` / `WRITE`), lineage `entity_type` and `actor_workspace_id`. The
last two are nullable additions; missing legacy values do not prove a local job.
The `stream:v2` receipt covers all five fields and the table name. A new workspace
or entity type is a new relationship, even for the same ID. The manifest's
`has_streaming_writer` flag counts WRITE relationships only. A READ relationship
still requires a restart.

Critically, **`streaming_plan` has no `catalog`/`schema` columns**: it is keyed by
`full_name` only and must be read with `scoping.read_detail_by_full_name`. Applying a
`catalog`/`schema` predicate to it throws and would silently drop every streaming action.

## The history scan (resumable, parallel, filter-aware)

Lineage is always assessed and is cheap. The expensive part is the per-table
`DESCRIBE HISTORY` read, which runs only when `scan_history=true` (default). The profiler edge
makes that scan safe to run over a large estate:

- **Per-run throttle, not a ceiling.** `max_history_tables` (default `1000`; `<=0` means
  unlimited) caps how many tables one run assesses. `history_scanned_at` counts
  for resume only with valid stream and enabled compaction receipts. Repeat with
  `force_rescan=false` to cover the remaining tables.
- **Crash-safe.** Results are written in batches of `history_batch_size` (default `200`). Per
  batch, the edge delete-then-appends that batch's `streaming_plan` rows and merges
  `has_streaming_writer` plus `history_scanned_at`, so an interrupted run keeps every completed
  batch.
- **Parallel.** `DESCRIBE HISTORY` runs on a thread pool sized by `history_parallelism`
  (default `8`); writes stay on the main thread.
- **Filter-aware.** The pass honors `catalog_filter` / `schema_filter` like discovery, so a
  scoped run shrinks the scan and never wipes out-of-scope `streaming_plan` rows.
- **`force_rescan=true`** ignores `history_scanned_at` and re-assesses from the top. Use it
  when lineage or history has moved (the lineage window is ~90 days).

With `scan_history=false` lineage alone cannot certify a streaming publication.
Run `00` with history enabled after upgrading, even for empty pre-v2 results.
The batching helpers (`next_history_batch`,
`delete_streaming_plan_rows_sql`) are pure and unit-tested in `src/tests/test_streaming.py`.
`force_rescan` is a run-now parameter; the other four knobs are deploy-fixed (see
[`backend/docs/contracts/jobs.md`](../backend/docs/contracts/jobs.md)).

## The stop/restart bracket

Streaming brackets the convert as a **`STOP_STREAM` (PRE_CONVERT) + `RESTART_STREAM`
(POST_CONVERT)** action pair, emitted by `actions._restart_actions(...)`. An **unattributed**
stream (no job or pipeline id) stays **MANUAL**: it is surfaced but never auto-operated.

Before any local lookup the workload's namespace and lineage workspace must
match the target and SDK workspace. Foreign, conflicting or missing origin for
an identified stream blocks local operation; coordinate with the owner. A Jobs
not-found cannot excuse a pipeline, a foreign job or a notebook with a numeric ID.
An attributed local action becomes:

- `STOP_STREAM_JOB`: snapshot all supported launch blocks and active runs,
  pause the blocks, then cancel **every** captured active run.
- `STOP_PIPELINE`: capture the pipeline revision, state and active update, and
  stop a running pipeline. An unreadable, unsupported or transitioning original
  is not a safe starting point.

One physical job or pipeline can serve several tables. Preserve every table's
obligation, but restart the physical stream once. For an originally unpaused
continuous job, restoring the continuous setting **is** the launch; never issue
a fallback `run_now` because it is slow. Other job streams use `run_now` under
the pause and restore only previously unpaused blocks. Pipelines start with
`full_refresh=False`. Never reset, move or delete a checkpoint.

## The convert-time gate

`04_convert` does not trust an operator's word that streams are stopped: it machine-verifies
coverage with the pure `executor.stream_stop_coverage_gap(...)` (the streaming mirror of the
compaction gate). Every **attributed** stream in the wave (`DLT` -> `OP_STOP_PIPELINE`,
`STRUCTURED_STREAMING` -> `OP_STOP_STREAM_JOB`, scoped by `full_name`) needs a
verified `FROZEN` (`dry_run=false`) `STOP_*` row in `freeze_ledger` with matching
origin, owner and physical claim. Conversion pins the freeze and rechecks live
suspension before dispatch. This gate defaults on (`require_streams_stopped`).

The stop gate cannot verify a genuinely unattributed stream with no ID. It
prints a caution; a human must arrange stop and restart. This does not waive
the separate requirement for restart instructions for every streaming-wave
target. `STOP_STREAM` itself stays non-blocking.

## Verification

- **Stop:** require complete launch settings, every present block paused and
  a successful read of **all** active runs returning none. No cron schedule
  does not exclude an event trigger or continuous job. A pipeline must be
  `IDLE`, with the same configuration revision and no active update.
- **Restart:** require the recorded `restart_id` on the correct job or pipeline,
  distinct from prior IDs and the sole active run/update, live `RUNNING`. The
  job start or incremental whole-pipeline update creation time must be strictly
  after `restore_started_at` and no later than observation (UTC). For a converted
  table the restore intent must follow the current conversion and match its
  cycle, UC object and operation in `freeze_ledger.evidence` (`conversion_cycles`).
  A returned ID, an old event or another successful run does not suffice.
- **Run evidence:** `05`/`11c` validate data, not restarts. Check the
  [sealed `05b`/`11d` outcome](./08-conversion-and-validation.md#verify-a-run)
  and the `VERIFICATION` for each stopped stream. An isolated streaming
  start needs explicit selection; withholding that selection never waives
  a restart already owed.
- **After rollback:** a verified `05b` restart does not count twice. Coordinate
  a fresh stop with the owners before `06`, then verify a different run or
  incremental update after the new restore intent. See [Rollback and cleanup](./09-rollback-and-cleanup.md).
- **Uncertain outcome:** `FREEZE_PENDING` or `RESTORE_PENDING` is verification
  work. An applied but unverified action stays `IN_PROGRESS`; do not start a
  second run. See [interrupted brackets](./07-freeze-bracket.md#recover-an-interrupted-bracket).

## Timeline

```mermaid
sequenceDiagram
  participant Profiler
  participant Freeze03c
  participant Convert04
  participant Unfreeze05b
  participant Verifier
  Profiler->>Profiler: Detect stream, write streaming_plan
  Freeze03c->>Freeze03c: Record original state and intent, then stop and verify
  Convert04->>Convert04: stream_stop_coverage_gap must be clear
  Convert04->>Convert04: SET MANAGED
  Unfreeze05b->>Unfreeze05b: Restart from existing checkpoint, full refresh false
  Verifier->>Verifier: Verify the specific live restart after restore intent
```

Streaming tables are also **always isolated into their own waves** by the planner (see
[Wave planning](./06-wave-planning.md)). Column truth for `streaming_plan` and the action rows
is in
[`backend/docs/contracts/control-tables.md`](../backend/docs/contracts/control-tables.md).
