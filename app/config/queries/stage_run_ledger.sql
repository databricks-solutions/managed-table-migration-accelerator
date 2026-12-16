-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param refresh_token STRING
-- @param row_limit INT = 100
-- Best-effort wave and campaign summaries, not operation receipts. Preserve the
-- original status and tallies. Even SUCCESS may include refused targets; this
-- ledger has no repair/task identity and cannot certify a run.
SELECT
  ledger_id,
  stage,
  CASE WHEN stage IN ('CONVERT', 'BULK_CONVERT') AND status = 'SUCCESS'
       THEN 'UNVERIFIED' ELSE status END AS status,
  status AS ledger_status,
  job_id,
  job_run_id,
  plan_run_id,
  wave_id,
  selector,
  workspace_id,
  principal,
  tables_targeted,
  tables_converted,
  tables_failed,
  tables_skipped,
  tables_reconciled,
  no_op,
  started_at,
  finished_at,
  notes
FROM IDENTIFIER(:catalog || '.' || :schema || '.stage_run_ledger')
WHERE :refresh_token IS NOT NULL  -- cache-bust (always true)
ORDER BY started_at DESC, ledger_id DESC
LIMIT :row_limit
