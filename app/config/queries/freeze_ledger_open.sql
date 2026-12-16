-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param refresh_token STRING
-- Keep the existing projection: older consumers treat any literal FROZEN as applied.
-- This is recorded evidence only. The conversion gate rechecks live suspension.
WITH work AS (
  SELECT *, get_json_object(resource_key, '$[0]') AS workspace
  FROM IDENTIFIER(:catalog || '.' || :schema || '.freeze_ledger_open')
  WHERE :refresh_token IS NOT NULL
)
SELECT
  ledger_key,
  action_key,
  op_kind,
  scope,
  `catalog`,
  `schema`,
  table_name,
  full_name,
  target_kind,
  target_id,
  prior_pause_status,
  prior_po_enabled,
  prior_run_id,
  trigger_type,
  checkpoint_location,
  freeze_run_id,
  plan_run_id,
  wave_id,
  dry_run,
  CASE
    WHEN status <> 'FROZEN' THEN status
    WHEN verified_at IS NULL OR resource_key IS NULL OR operation_id IS NULL THEN 'LEGACY_FROZEN'
    WHEN dry_run = false AND trim(operation_id) = operation_id AND operation_id <> ''
      AND trim(`catalog`) <> '' AND trim(`schema`) <> ''
      AND instr(`catalog`, '.') = 0 AND instr(`schema`, '.') = 0
      AND ((plan_run_id IS NULL AND wave_id IS NULL)
        OR (trim(plan_run_id) <> '' AND trim(wave_id) <> ''))
      AND (
        (op_kind = 'DISABLE_PO' AND scope = 'SCHEMA' AND target_kind = 'NONE'
          AND full_name IS NULL AND target_id IS NULL
          AND ledger_key = 'DISABLE_PO|' || `catalog` || '.' || `schema` || '|-'
          AND resource_key = to_json(array('PO', `catalog`, `schema`)))
        OR (scope = 'TABLE' AND trim(target_id) <> '' AND target_id = trim(target_id)
          AND instr(full_name, `catalog` || '.' || `schema` || '.') = 1
          AND length(trim(full_name)) > length(`catalog`) + length(`schema`) + 2
          AND instr(substr(full_name, length(`catalog`) + length(`schema`) + 3), '.') = 0
          AND ledger_key = op_kind || '|' || full_name || '|' || target_id
          AND try_cast(workspace AS BIGINT) > 0
          AND cast(try_cast(workspace AS BIGINT) AS STRING) = workspace
          AND resource_key = to_json(array(workspace, target_kind, target_id))
          AND ((op_kind = 'STOP_PIPELINE' AND target_kind = 'PIPELINE')
            OR (op_kind IN ('PAUSE_JOB','PAUSE_WRITER_JOB','STOP_STREAM_JOB') AND target_kind = 'JOB'
              AND try_cast(target_id AS BIGINT) > 0 AND cast(try_cast(target_id AS BIGINT) AS STRING) = target_id)))
      ) THEN 'FROZEN'
    ELSE 'UNKNOWN'
  END AS status,
  frozen_at,
  frozen_by,
  evidence,
  notes,
  updated_at
FROM work
ORDER BY CASE WHEN status IN ('FREEZE_PENDING', 'RESTORE_PENDING', 'FAILED', 'LEGACY_FROZEN', 'UNKNOWN')
              THEN 0 WHEN status = 'FROZEN' THEN 1 ELSE 2 END, updated_at DESC, ledger_key
