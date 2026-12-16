-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param refresh_token STRING
-- @param scope_catalog STRING =
-- @param scope_schema STRING =
-- Latest per (plan_run_id, wave_id, gate_kind, source), not a specific run's receipt.
-- Wave ids repeat after planning. Coverage rows can lack catalog/schema, so scope by
-- the current wave's members, keeping schema-level checks separate.
WITH members AS (
  SELECT plan_run_id, wave_id, `catalog`, `schema`
  FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan')
), ranked AS (
  -- The view already picks the latest per source. For single-result coverage readers,
  -- choose execution or the newest preview BEFORE checking whether it can be trusted.
  SELECT v.*, ROW_NUMBER() OVER (
    PARTITION BY plan_run_id, wave_id, gate_kind
    ORDER BY CASE WHEN source = '04_convert' THEN 0 ELSE 1 END,
             CASE WHEN evaluated_at IS NULL OR NULLIF(TRIM(evaluation_id), '') IS NULL THEN 0 ELSE 1 END,
             evaluated_at DESC, evaluation_id DESC
  ) AS coverage_rank,
  COUNT(*) OVER (PARTITION BY plan_run_id, wave_id, evaluation_id) AS identity_count
  FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_gate_latest') v
  WHERE v.plan_run_id = (
    SELECT MIN(plan_run_id) FROM members
    HAVING COUNT(DISTINCT plan_run_id) = 1 AND COUNT(NULLIF(TRIM(plan_run_id), '')) = COUNT(*)
  )
)
SELECT
  evaluation_id,
  evaluated_at,
  gate_kind,
  plan_run_id,
  wave_id,
  group_key,
  `catalog`,
  `schema`,
  verdict,
  passed,
  reason,
  item_count,
  detail,
  selector,
  include_streaming,
  source,
  operator,
  job_run_id,
  notes
FROM ranked g
WHERE :refresh_token IS NOT NULL  -- cache-bust (always true)
  AND (
    (g.wave_id IS NULL AND g.gate_kind IN ('CAMPAIGN_GO_NOGO', 'WAVE_TARGET_RESOLUTION')
      AND (:scope_catalog = '' OR g.`catalog` = :scope_catalog)
      AND (:scope_schema = '' OR g.`schema` = :scope_schema))
    OR EXISTS (
      SELECT 1 FROM members p
      WHERE p.plan_run_id = g.plan_run_id AND p.wave_id = g.wave_id AND TRIM(p.wave_id) <> ''
        AND (:scope_catalog = '' OR p.`catalog` = :scope_catalog)
        AND (:scope_schema = '' OR p.`schema` = :scope_schema)
    )
  )
  AND (
    g.gate_kind NOT IN ('COMPACTION_COVERAGE', 'STREAM_STOP_COVERAGE', 'WRITER_STOP_COVERAGE')
    OR (
      g.coverage_rank = 1 AND g.source IN ('03_dry_run', '03c_freeze', '04_convert')
      AND TRIM(g.evaluation_id) <> '' AND g.evaluated_at IS NOT NULL
      AND (
        -- 03/03c may lack a Jobs run id. A unique evaluation identifies the preview,
        -- never an execution. An execution PASS still requires a run id.
        (g.verdict = 'PASS' AND g.passed AND g.item_count = 0 AND g.notes IS NULL
          AND g.identity_count = 1 AND (g.source <> '04_convert' OR TRIM(g.job_run_id) <> ''))
        OR (g.verdict IN ('FAIL', 'UNKNOWN') AND NOT g.passed)
      )
      -- An older view may have hidden 04. Check existence only; never recover
      -- a verdict from history or fall back to a preview in that case.
      AND (g.source = '04_convert' OR NOT EXISTS (
        SELECT 1 FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_gate_evaluation') e
        WHERE e.plan_run_id = g.plan_run_id AND e.wave_id = g.wave_id
          AND e.gate_kind = g.gate_kind AND e.source = '04_convert'
      ))
    )
  )
ORDER BY evaluated_at DESC, evaluation_id DESC
