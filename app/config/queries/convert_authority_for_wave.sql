-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param wave_id STRING = wave-001
-- @param refresh_token STRING
-- Convert permission for one wave: every member still to convert (active and not yet migrated —
-- authority.is_to_convert) with its latest stored convert_authority verdict. A member with no
-- verdict yet comes back with status NULL ("not checked yet"); the convert gate blocks it like any
-- verdict that is not AUTHORIZED (wave_status.open_lease counts exactly these rows).
--
-- The verdict, reason and grant requests are decided by the Python rule (migration.authority) as
-- the convert identity (`actor`) and only READ here. missing / grant_requests are serialized with
-- to_json because the statement API returns complex types as text (convertAuthority.pure.ts
-- parses the *_json columns). Read-only; the convert job re-checks before SET MANAGED.
-- No arbitrary tie-breaker: a tie at the latest instant or an undated
-- observation makes the last verdict unknowable. Keep the member, not a PASS.
WITH latest AS (
  SELECT * FROM (
    SELECT a.*, ROW_NUMBER() OVER (PARTITION BY a.full_name ORDER BY a.evaluated_at DESC) AS rn,
           COUNT(*) OVER (PARTITION BY a.full_name, a.evaluated_at) AS simultaneous,
           MIN(CASE WHEN a.evaluated_at IS NULL THEN 0 ELSE 1 END) OVER (PARTITION BY a.full_name) AS dated
    FROM IDENTIFIER(:catalog || '.' || :schema || '.convert_authority') a
  ) WHERE rn = 1 AND simultaneous = 1 AND dated = 1
)
SELECT
  p.plan_run_id,
  p.wave_id,
  p.full_name,
  m.state,
  CAST(m.state_revision AS STRING) AS state_revision,
  au.status,
  au.actor,
  au.basis,
  au.basis_via,
  to_json(au.missing) AS missing_json,
  to_json(au.grant_requests) AS grant_requests_json,
  to_json(au.grant_sql) AS grant_sql_json,
  au.self_grantable,
  au.metastore_admin,
  au.reason,
  au.reads_ok,
  au.source,
  CAST(au.evaluated_at AS STRING) AS evaluated_at
FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan') p
LEFT JOIN IDENTIFIER(:catalog || '.' || :schema || '.table_manifest') m
  ON m.full_name = p.full_name
LEFT JOIN latest au
  ON au.full_name = p.full_name
  -- Profile and estate checks may be unpinned. A recorded pin must match;
  -- never fall back to a prior verdict from before this observation.
  AND (au.plan_run_id IS NULL OR au.plan_run_id = p.plan_run_id)
  AND (au.wave_id IS NULL OR au.wave_id = p.wave_id)
WHERE :refresh_token IS NOT NULL  -- cache-bust (always true)
  AND p.wave_id = :wave_id
  AND p.plan_run_id = (
    SELECT MIN(plan_run_id) FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan')
    HAVING COUNT(DISTINCT plan_run_id) = 1 AND COUNT(NULLIF(TRIM(plan_run_id), '')) = COUNT(*)
  )
  AND UPPER(COALESCE(m.state, '')) NOT IN ('DROPPED', 'CONVERTED', 'CONVERTED_EXTERNAL', 'VALIDATED', 'CLEANED')
ORDER BY p.full_name
