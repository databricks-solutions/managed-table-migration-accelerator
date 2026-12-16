-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param refresh_token STRING
-- @param workspace_id STRING
-- @param job_id STRING
-- @param job_run_id STRING
-- @param repair_count STRING
-- @param stage STRING
-- One run/repair/stage, including every task attempt. Never rank by timestamp,
-- filter to successful children, or replace missing history with a latest snapshot.
-- The reader must check receipt_count and transport completeness before using a seal.
SELECT
  receipt_id, workspace_id, job_id, job_run_id, repair_count,
  task_key, task_run_id, execution_count, stage, receipt_kind,
  child_key, keys_json, target_key, full_name, operation_id, conversion_cycle_id,
  target_id, outcome, reason, check_num, check_name, status, detail,
  evidence_digest, recorded_at, COUNT(*) OVER () AS receipt_count
FROM IDENTIFIER(:catalog || '.' || :schema || '.operation_receipts')
WHERE :refresh_token IS NOT NULL
  AND workspace_id = :workspace_id
  AND job_id = :job_id
  AND job_run_id = :job_run_id
  AND repair_count = :repair_count
  AND stage = :stage
LIMIT 50001
