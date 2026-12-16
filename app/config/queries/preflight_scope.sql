-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param target_full_name STRING =
-- @param target_catalog STRING =
-- @param target_schema STRING =
-- @param target_wave_id STRING =
-- @param refresh_token STRING
-- Resolve a preflight target (a table full_name, a catalog.schema, OR a wave id) to its manifest
-- facts and the wave that contains it. LEFT JOIN wave_plan so a discovered-but-unplanned table
-- still returns (wave_id/plan_run_id/bucket/wave_order NULL); ZERO rows means the target is not discovered.
-- Empty-string ('') is the wildcard sentinel: the handler always binds all four target params
-- as strings, so an unbound :target_* can never error. A table target sets :target_full_name;
-- a schema target sets :target_catalog + :target_schema; a wave target sets :target_wave_id
-- (filters on the joined wave_plan wave_id — exact per-wave scope, no schema→wave first-match).
-- reader_readiness is compat.reader_readiness_sql('m', 'a') VERBATIM over the table's non-obsolete
-- ENABLE_COMPAT action (pinned by backend test_compat): inlined rather than read from the
-- external_reader_readiness view, so an updated app never depends on a view a job has not created.
-- Read publication receipts across the whole wave BEFORE narrowing to the caller's
-- table/schema or applying the statement row limit. Check only the marker format and
-- shared writer/compaction basis from producer_evidence._ok. 04 owns live digest
-- verification and the action gate; an OK receipt does not mean the queue is clear.
-- The review needs both the requested row count (before the Statement API cap)
-- and the planned count (before joins and the target filter). Neither a partial
-- schema nor a dropped manifest join can stand in for an entire wave.
WITH plan_rows AS (
  SELECT plan_run_id, wave_id, bucket, wave_order, full_name,
         COUNT(*) OVER (PARTITION BY plan_run_id, wave_id) AS wave_member_count,
         COUNT(*) OVER (PARTITION BY full_name) AS assignments
  FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan')
), current_plan AS (
  SELECT CASE WHEN COUNT(DISTINCT plan_run_id) = 1 AND COUNT(NULLIF(TRIM(plan_run_id), '')) = COUNT(*)
              THEN MIN(plan_run_id) END AS current_plan_run_id
  FROM plan_rows
), wave_evidence AS (
  SELECT w.plan_run_id, w.wave_id,
    COUNT(DISTINCT w.full_name) = COUNT(*) AND MIN(CASE
      WHEN w.assignments <> 1 OR t.full_name IS NULL OR TRIM(w.full_name) = '' OR t.operation_id LIKE 'profile:%' THEN 0
      WHEN (t.state IN ('CONVERTED', 'CONVERTED_EXTERNAL', 'VALIDATED', 'CLEANED', 'DROPPED')
          OR (t.producer_access REGEXP '^OK:(?:profile:)?[0-9a-f]{32}$'
            AND t.producer_actions REGEXP '^OK:(?:profile:)?[0-9a-f]{32}$'))
        AND t.producer_stream REGEXP '^OK:(?:profile:)?[0-9a-f]{32}:stream:v2:[0-9a-f]{64}$'
        AND t.producer_compaction REGEXP '^OK:(?:profile:)?[0-9a-f]{32}:compaction:[0-9a-f]{64}:[0-9a-f]{64}$'
        AND t.producer_writer REGEXP '^OK:(?:profile:)?[0-9a-f]{32}:writer:v2:[0-9a-f]{64}:[0-9a-f]{64}$'
        AND SUBSTR(t.producer_compaction, -64) = SUBSTR(t.producer_writer, -64) THEN 1
      ELSE 0 END) = 1 AS producer_evidence_ok
  FROM plan_rows w
  LEFT JOIN IDENTIFIER(:catalog || '.' || :schema || '.table_manifest') t ON t.full_name = w.full_name
  GROUP BY w.plan_run_id, w.wave_id
)
SELECT
  m.full_name,
  m.state,
  CAST(m.state_revision AS STRING) AS state_revision,
  m.operation_id,
  m.eligibility,
  m.blockers,
  m.has_streaming_writer,
  m.has_path_based_access,
  m.needs_compatibility_mode,
  m.is_delta_shared,
  m.convert_window_ready,
  m.writer_classes,
  m.has_adhoc_writer,
  m.writer_schedule_verdict,
  m.writer_schedule_reason,
  m.next_scheduled_write_at,
  CASE WHEN (COALESCE(m.access_notes, '') LIKE '%compat_mode_unavailable_rls_cls%') THEN 'FGAC_REQUIRED' WHEN (NOT COALESCE(m.needs_compatibility_mode, FALSE)) THEN 'NONE' WHEN (UPPER(COALESCE(a.status, '')) = 'DONE') THEN 'COMPAT_ON' WHEN (UPPER(COALESCE(a.status, '')) = 'DEFERRED' AND lower(trim(regexp_replace(COALESCE(a.resolution, ''), '[ \t\r\n]+', ' '))) IN ('deferred: readers use uc open apis; compatibility mode not needed', 'deferred:readers use uc open apis; compatibility mode not needed')) THEN 'OPEN_APIS' ELSE 'UNDECIDED' END AS reader_readiness,
  p.wave_id,
  p.plan_run_id,
  p.bucket,
  p.wave_order,
  cp.current_plan_run_id,
  COUNT(*) OVER () AS scope_count,
  p.wave_member_count,
  e.producer_evidence_ok
FROM IDENTIFIER(:catalog || '.' || :schema || '.table_manifest') m
CROSS JOIN current_plan cp
LEFT JOIN plan_rows p
  ON m.full_name = p.full_name
LEFT JOIN wave_evidence e ON e.plan_run_id = p.plan_run_id AND e.wave_id = p.wave_id
LEFT JOIN (
  SELECT full_name, action_key, status, resolution
  FROM IDENTIFIER(:catalog || '.' || :schema || '.migration_actions')
  WHERE action_kind = 'ENABLE_COMPAT' AND status <> 'OBSOLETE'
) a
  ON m.full_name = a.full_name
WHERE :refresh_token IS NOT NULL  -- cache-bust (always true)
  AND (:target_full_name = '' OR m.full_name = :target_full_name)
  AND (:target_catalog = '' OR m.`catalog` = :target_catalog)
  AND (:target_schema = '' OR m.`schema` = :target_schema)
  AND (:target_wave_id = '' OR p.wave_id = :target_wave_id)
ORDER BY m.full_name
