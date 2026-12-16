-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param refresh_token STRING
-- Focus mode: the conductor's per-scope recommendations (migration_next_actions_by_scope), one
-- row per scope (group_key) from the LATEST batch only. The columns are a superset of
-- migration_next_actions.sql (same names and types), so one row type drives the guided card in
-- both modes. In this table the estate_* columns hold the SCOPE's own rollup. Read-only.
-- Scope publication is best-effort. An independently "latest" scoped row may predate
-- the estate decision, even in the same plan. Never return it or choose between duplicates.
WITH newest AS (
  SELECT as_of AS estate_as_of, snapshot_id AS estate_snapshot, plan_run_id AS estate_plan,
         evidence_complete AS estate_complete, scope_key AS estate_key, estate_discovered_tables AS estate_discovered,
         disposition AS estate_disposition, next_step_kind AS estate_kind, next_wave_id AS estate_wave,
         next_group_key AS estate_group, next_bucket AS estate_bucket, next_selector AS estate_selector
  FROM IDENTIFIER(:catalog || '.' || :schema || '.migration_next_actions')
  ORDER BY as_of DESC NULLS FIRST LIMIT 2
), latest AS (
  SELECT newest.*, COUNT(*) OVER (PARTITION BY estate_as_of) AS publication_count
  FROM newest ORDER BY estate_as_of DESC NULLS FIRST LIMIT 1
), generation AS (
  SELECT MIN(plan_run_id) AS current_plan_run_id
  FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan')
  -- A table in two different waves can pass both per-wave counts.
  HAVING COUNT(*) = 0 OR (COUNT(DISTINCT plan_run_id) = 1 AND COUNT(plan_run_id) = COUNT(*)
    AND MIN(plan_run_id) <> '' AND MIN(plan_run_id) = TRIM(MIN(plan_run_id))
    AND COUNT(DISTINCT full_name) = COUNT(*))
), manifest_names AS (
  -- Match wave_plan_status before any joins. Test Python strip characters only
  -- at component edges, including on dropped rows outside the current plan.
  SELECT full_name, catalog, `schema`, table_name, state, updated_at, operation_id, optimize_run_at,
    ' 09 0A 0B 0C 0D 1C 1D 1E 1F 20 C285 C2A0 E19A80 E28080 E28081 E28082 E28083 E28084 E28085 '
      || 'E28086 E28087 E28088 E28089 E2808A E280A8 E280A9 E280AF E2819F E38080 ' AS whitespace
  FROM IDENTIFIER(:catalog || '.' || :schema || '.table_manifest')
), inventory AS (
  SELECT COUNT(CASE WHEN state <> 'DROPPED' THEN 1 END) AS active_count, MAX(updated_at) AS last_changed,
         COUNT(operation_id) AS claims, MAX(optimize_run_at) AS last_optimization,
         COUNT(CASE WHEN state IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL') THEN 1 END) AS terminal_count,
         COUNT(CASE WHEN state IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL') AND optimize_run_at IS NOT NULL THEN 1 END) AS finished_count
  FROM manifest_names
  HAVING COUNT(state) = COUNT(*) AND COUNT(DISTINCT CASE
    WHEN HEX(full_name) = HEX(catalog || '.' || `schema` || '.' || table_name)
      AND catalog <> '' AND `schema` <> '' AND table_name <> ''
      AND INSTR(catalog, '.') = 0 AND INSTR(`schema`, '.') = 0 AND INSTR(table_name, '.') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(catalog, 1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(catalog, -1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(`schema`, 1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(`schema`, -1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(table_name, 1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(table_name, -1, 1)) || ' ') = 0
    THEN LOWER(full_name) END) = COUNT(*)
), profiles AS (
  SELECT MAX(finished_at) AS last_profile
  FROM IDENTIFIER(:catalog || '.' || :schema || '.profiler_run_ledger')
), changes AS (
  -- as_of precedes 08's reads. Its authority, gate and PIN_AUTO_CLEARED facts are not mutations.
  SELECT (SELECT MAX(updated_at) FROM IDENTIFIER(:catalog || '.' || :schema || '.migration_actions')) AS last_action,
         (SELECT MAX(updated_at) FROM IDENTIFIER(:catalog || '.' || :schema || '.freeze_ledger')) AS last_freeze,
         MAX(created_at) AS last_audit, MAX(start_time) AS last_started, MAX(end_time) AS last_ended
  FROM IDENTIFIER(:catalog || '.' || :schema || '.audit_log')
  WHERE action IN ('LIFECYCLE_CLAIM','CONVERT','VALIDATE','ROLLBACK','CLEANUP','RECONCILE',
    'FREEZE','UNFREEZE','STOP_STREAM','RESTART_STREAM','SKIP_DELETED_JOB','RESHARE','ENABLE_COMPAT',
    'DEFER_ACTION','REOPEN_ACTION','ENABLE_PREDICTIVE_OPTIMIZATION','ENABLE_AUTO_LIQUID','RETIRE_MAINTENANCE_JOB',
    'PATH_ACCESS_CLEAN','PATH_REDIRECT_OPT_IN','PATH_REDIRECT_REVOKE','PATH_REDIRECT_OPT_IN_LAPSED',
    'GRANT_PRIVILEGE','REVOKE_PRIVILEGE','LEASE_OWNERSHIP','RESTORE_OWNERSHIP','PIN_SCOPE','UNPIN_SCOPE','MOVE_PIN','CLEAR_PINS')
), plan_waves AS (
  SELECT p.plan_run_id, p.wave_id, p.group_key, p.bucket, COUNT(*) AS member_count,
    COUNT(CASE WHEN m.state = 'DROPPED' THEN 1 END) AS dropped_count,
    COUNT(CASE WHEN m.state IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL') THEN 1 END) AS planned_terminal,
    COUNT(m.state) = COUNT(*) AND COUNT(p.planned_table_count) = COUNT(*)
      AND MIN(p.planned_table_count) = COUNT(*) AND MAX(p.planned_table_count) = COUNT(*)
      -- The plan's own catalog/schema must match byte-for-byte; group_key is the catalog or catalog.schema.
      AND COUNT(CASE WHEN HEX(p.catalog) = HEX(m.catalog) AND HEX(p.`schema`) = HEX(m.`schema`)
        AND (HEX(p.group_key) = HEX(m.catalog) OR HEX(p.group_key) = HEX(m.catalog || '.' || m.`schema`))
        THEN 1 END) = COUNT(*) AS intact,
    COUNT(CASE WHEN m.state <> 'DROPPED' AND m.optimize_run_at IS NULL THEN 1 END) AS unstamped,
    COUNT(CASE WHEN m.state IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL','DROPPED') AND m.operation_id IS NULL
      THEN 1 END) = COUNT(*) AS settled
  FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan') p
  LEFT JOIN IDENTIFIER(:catalog || '.' || :schema || '.table_manifest') m ON m.full_name = p.full_name
    AND HEX(m.full_name) = HEX(p.full_name)
  GROUP BY p.plan_run_id, p.wave_id, p.group_key, p.bucket
), finish AS (
  -- Keep failed joins visible. One exact status per wave is required before filtering by scope.
  SELECT w.wave_id, w.group_key, w.bucket, w.unstamped, v.wave_id AS matched_wave,
    CASE WHEN w.settled AND v.open_post_convert_holding = 0 AND v.open_reshare = 0 AND v.open_compat = 0
      AND v.wave_state = 'DONE' AND v.optimize_pending = FALSE THEN TRUE ELSE FALSE END AS complete,
    w.settled AND v.open_post_convert_holding = 0 AND v.open_reshare = 0 AND v.open_compat = 0
      AND v.wave_state = 'AWAITING_ACTIONS' AND v.fully_migrated AND v.optimize_pending AS pending
  FROM plan_waves w
  LEFT JOIN IDENTIFIER(:catalog || '.' || :schema || '.wave_status') v
    ON v.plan_run_id = w.plan_run_id AND v.wave_id = w.wave_id AND v.bucket = w.bucket AND v.plan_stale = FALSE
    AND w.intact AND w.dropped_count = v.dropped AND w.member_count = v.total_tables + v.dropped
    AND TRIM(w.wave_id) <> '' AND TRIM(w.group_key) <> '' AND TRIM(w.bucket) <> ''
), scoped AS (
  SELECT s.*, estate_snapshot, estate_plan, COUNT(*) OVER (PARTITION BY scope_key) AS scope_count
  FROM IDENTIFIER(:catalog || '.' || :schema || '.migration_next_actions_by_scope') s
  JOIN latest ON s.as_of = estate_as_of
  CROSS JOIN inventory CROSS JOIN profiles CROSS JOIN changes
  WHERE publication_count = 1 AND estate_key = '*' AND estate_complete AND TRIM(estate_snapshot) <> ''
    AND (estate_disposition <> 'FINISHED' OR estate_plan IS NOT NULL)
    -- Check the reverse membership across the estate before filtering to a scope.
    AND (estate_plan IS NULL OR terminal_count = (SELECT SUM(planned_terminal) FROM plan_waves))
    AND (SELECT COUNT(*) FROM plan_waves) = (SELECT COUNT(*) FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_status'))
    AND NOT EXISTS (SELECT wave_id FROM finish GROUP BY wave_id HAVING COUNT(*) <> 1 OR COUNT(matched_wave) <> 1)
    AND (estate_wave IS NULL OR EXISTS (SELECT 1 FROM plan_waves w WHERE w.wave_id = latest.estate_wave
      AND w.bucket = latest.estate_bucket AND w.group_key = latest.estate_group AND w.group_key = latest.estate_selector))
    AND estate_discovered = active_count
    AND (last_changed IS NULL OR last_changed <= estate_as_of)
    AND (last_profile IS NULL OR last_profile <= estate_as_of)
    AND (last_action IS NULL OR last_action <= estate_as_of) AND (last_freeze IS NULL OR last_freeze <= estate_as_of)
    AND (last_optimization IS NULL OR last_optimization <= estate_as_of)
    AND (last_audit IS NULL OR last_audit <= estate_as_of) AND (last_started IS NULL OR last_started <= estate_as_of)
    AND (last_ended IS NULL OR last_ended <= estate_as_of)
    AND (estate_disposition NOT IN ('FINISHED','EMPTY') OR (claims = 0 AND active_count = finished_count
      AND NOT EXISTS (SELECT 1 FROM finish WHERE NOT complete OR unstamped > 0)))
    AND (estate_kind <> 'optimize' OR EXISTS (SELECT 1 FROM finish WHERE pending AND unstamped > 0
      AND wave_id = latest.estate_wave AND group_key = latest.estate_group AND bucket = latest.estate_bucket))
)
SELECT
  as_of,
  plan_run_id,
  snapshot_id,
  disposition,
  evidence_complete,
  plan_finished,
  remaining_reasons,
  estate_total_schemas,
  estate_pct_migrated,
  estate_pct_validated,
  schemas_done,
  schemas_in_progress,
  schemas_blocked,
  prev_summary,
  next_step_kind,
  next_step_title,
  next_wave_id,
  next_group_key,
  next_bucket,
  next_selector,
  next_selector_kind,
  next_job_alias,
  mutates,
  reversible,
  eta_copy_min,
  max_downtime_min,
  recommended_warehouse,
  recommended_cores,
  remaining_tables,
  downstream_count,
  owners,
  needs_streaming_restart,
  needs_reshare,
  needs_compat,
  below_floor_consumers,
  ready_now_tables,
  min_slack_min,
  resume_needed,
  blockers_summary,
  next_next_preview,
  CASE WHEN evidence_complete AND resume_needed = false
    AND plan_finished IS NOT NULL AND TRIM(remaining_reasons) <> ''
    AND ((disposition IN ('NOT_ASSESSED', 'NEEDS_PLAN') AND next_step_kind = 'replan' AND next_wave_id IS NULL)
      OR (disposition = 'ACTIVE' AND NOT plan_finished AND plan_run_id IS NOT NULL
        AND TRIM(next_wave_id) <> '' AND next_selector = next_group_key
        AND next_step_kind IN ('prep', 'validate', 'freeze', 'lease', 'unfreeze', 'reshare', 'compat', 'optimize')))
    THEN exact_command END AS exact_command,
  directive,
  readiness_evaluated,
  estate_total_tables,
  estate_migrated_tables,
  estate_converted,
  estate_validated_tables,
  estate_remaining_tables,
  estate_blocked_tables,
  estate_discovered_tables,
  estate_ineligible_tables,
  estate_open_pre_convert,
  focus_pins,
  pin_applied_scope,
  scope_key,
  scope_status,
  wave_index,
  wave_count,
  held_streaming_waves,
  rolled_back_waves,
  held_review_tables,
  held_blocked_tables,
  unplanned_tables,
  plan_stale_waves,
  pin_rank
FROM scoped CROSS JOIN generation
WHERE :refresh_token IS NOT NULL
  AND scope_count = 1 AND TRIM(scope_key) <> '' AND scope_key <> '*'
  AND snapshot_id = estate_snapshot
  AND (plan_run_id = estate_plan OR (plan_run_id IS NULL AND estate_plan IS NULL))
  AND (plan_run_id = current_plan_run_id OR (plan_run_id IS NULL AND current_plan_run_id IS NULL))
  AND (next_wave_id IS NULL OR (next_group_key = scope_key AND next_selector = scope_key
    AND EXISTS (SELECT 1 FROM plan_waves w WHERE w.wave_id = scoped.next_wave_id
      AND w.bucket = scoped.next_bucket AND w.group_key = scoped.scope_key)))
  AND (disposition NOT IN ('FINISHED','EMPTY') OR (
    EXISTS (SELECT 1 FROM finish WHERE group_key = scoped.scope_key)
    AND NOT EXISTS (SELECT 1 FROM finish WHERE group_key = scoped.scope_key AND (NOT complete OR unstamped > 0))))
  AND (next_step_kind <> 'optimize' OR EXISTS (SELECT 1 FROM finish WHERE pending AND unstamped > 0
    AND wave_id = scoped.next_wave_id AND group_key = scoped.scope_key AND bucket = scoped.next_bucket))
ORDER BY scope_key
