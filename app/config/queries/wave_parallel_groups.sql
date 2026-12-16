-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param refresh_token STRING
-- Parallel-safe batches for Bulk Convert, PINNED to the current plan. wave_parallel_groups is
-- derived-but-persisted (the planner rewrites it per plan_run_id alongside wave_plan), so an
-- orphaned snapshot can outlive its wave_plan (e.g. after a partial wipe or a re-plan). We derive
-- the current plan_run_id from wave_plan and INNER JOIN on it so:
--   * empty wave_plan  -> current_plan.plan_run_id IS NULL -> the join matches nothing -> batches
--     are hidden (never a ghost plan), and
--   * a stale/orphaned batch snapshot (plan_run_id absent from wave_plan) can never render.
-- A genuinely inconsistent snapshot (>1 distinct plans in wave_plan) fails loud, exactly like
-- current_plan.sql — the planner is the only writer and always rewrites to a single plan.
WITH current_plan AS (
  SELECT CASE
           WHEN COUNT(*) = 0 THEN NULL
           WHEN COUNT(DISTINCT plan_run_id) = 1 AND COUNT(NULLIF(TRIM(plan_run_id), '')) = COUNT(*) THEN MIN(plan_run_id)
           ELSE raise_error('Invalid plan snapshot: ' || CAST(COUNT(DISTINCT plan_run_id) AS STRING) || ' plans found in wave_plan')
         END AS plan_run_id,
         COUNT(DISTINCT wave_id) AS plan_wave_count
  FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan')
)
SELECT
  cp.plan_wave_count, g.group_count,
  g.plan_run_id, g.batch_id, g.batch_order, g.parallel_degree, g.blocked_from_parallel,
  g.conflict_reason, g.wave_id, g.wave_order, g.bucket, g.group_key,
  g.table_count, g.size_bytes, g.est_copy_min, g.max_downtime_min, g.recommended_warehouse,
  g.wave_state, g.fully_migrated, g.open_blocking, g.open_pre_convert, g.open_pre_convert_auto,
  g.open_pre_convert_manual, g.open_pre_convert_lease_unverified, g.open_post_convert, g.open_lease,
  g.total_tables, g.dry_run_ok, g.converting, g.converted, g.validated, g.cleaned, g.converted_external,
  g.rolled_back, g.blocked, g.dropped, g.deferred_post_convert,
  g.open_post_convert_holding, g.open_reshare, g.open_compat, g.optimize_pending,
  g.readers_undecided, g.readers_fgac_required,
  g.wave_writer_verdict, g.wave_next_scheduled_write_at, g.convert_ready,
  g.batch_decision_version, g.batch_as_of, g.batch_disposition, g.batch_rollup, g.batch_next_step,
  g.batch_remaining_reasons, g.batch_evidence_complete, g.batch_plan_finished, g.batch_open_freeze,
  g.batch_explicit_start, g.batch_started, g.batch_all_validated, g.batch_recommended
FROM IDENTIFIER(:catalog || '.' || :schema || '.bulk_decisions') g
JOIN current_plan cp
  ON g.plan_run_id = cp.plan_run_id
WHERE :refresh_token IS NOT NULL  -- cache-bust (always true)
ORDER BY g.batch_order, g.wave_order
