-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param refresh_token STRING
-- Latest audit event for display only. Wave ordinals are reused; an event without
-- this plan's generation cannot establish progress for any current wave.
SELECT
  wave_id,
  action,
  phase,
  from_state,
  to_state,
  operator,
  start_time,
  end_time,
  created_at,
  error_class,
  error_message,
  plan_run_id,
  audit_id
FROM IDENTIFIER(:catalog || '.' || :schema || '.audit_log')
WHERE :refresh_token IS NOT NULL  -- cache-bust (always true)
  -- Fail closed if the plan snapshot is invalid, before scoping.
  AND plan_run_id = (
    SELECT CASE
             WHEN COUNT(DISTINCT plan_run_id) = 1 AND COUNT(NULLIF(TRIM(plan_run_id), '')) = COUNT(*) THEN MIN(plan_run_id)
             ELSE raise_error('Invalid plan snapshot: ' || CAST(COUNT(DISTINCT plan_run_id) AS STRING) || ' plans found in wave_plan')
           END
    FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan')
  )
  AND wave_id IN (SELECT wave_id FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan'))
QUALIFY ROW_NUMBER() OVER (PARTITION BY plan_run_id, wave_id, action ORDER BY created_at DESC, audit_id DESC) = 1
ORDER BY wave_id, created_at
