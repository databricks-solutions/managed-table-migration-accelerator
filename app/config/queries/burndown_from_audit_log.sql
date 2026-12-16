-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param refresh_token STRING
-- Sparse estate history, not the current eligibility set. Keep the FIRST proven app conversion
-- per name across plans, even after rollback/reconversion. Never count a reconcile observation.
WITH audited AS (
  SELECT a.*, count(*) OVER (PARTITION BY audit_id) AS audit_id_count
  FROM IDENTIFIER(:catalog || '.' || :schema || '.audit_log') a
), history_log AS (
  SELECT a.*, min(full_name) OVER (PARTITION BY lower(full_name)) AS first_spelling,
         max(full_name) OVER (PARTITION BY lower(full_name)) AS last_spelling
  FROM audited a WHERE action IN ('CONVERT','ROLLBACK','RECONCILE','CLEANUP')
), events AS (
  SELECT a.*, count(*) OVER (PARTITION BY full_name, conversion_cycle_id) AS cycle_events
  FROM history_log a
  WHERE action = 'CONVERT' AND :refresh_token IS NOT NULL
), pairs AS (
  -- cycles.proven_cycle: two events, same command/identity, original snapshot, ordered bounds.
  SELECT i.full_name, i.conversion_cycle_id, i.uc_table_id, i.operation_id AS convert_operation_id,
         i.plan_run_id, i.wave_id, unix_micros(i.start_time) AS start_us, unix_micros(s.end_time) AS end_us
  FROM events i JOIN events s ON i.full_name = s.full_name AND i.conversion_cycle_id = s.conversion_cycle_id
  WHERE i.cycle_events = 2 AND i.phase = 'STARTED' AND s.phase = 'SUCCESS'
    AND i.first_spelling = i.last_spelling AND i.audit_id_count = 1 AND s.audit_id_count = 1
    AND i.audit_id REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z' AND s.audit_id REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z'
    AND coalesce(s.error_class,'') = '' AND coalesce(s.error_message,'') = ''
    AND i.from_state = 'DRY_RUN_OK' AND i.to_state = 'CONVERTING'
    AND s.from_state = 'CONVERTING' AND s.to_state = 'CONVERTED'
    AND i.pre_convert_version >= 0 AND i.pre_convert_num_files >= 0 AND i.pre_convert_size_bytes >= 0
    AND i.conversion_cycle_id REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z'
    AND i.operation_id = s.operation_id AND i.operation_id REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z'
    AND i.uc_table_id = s.uc_table_id AND i.uc_table_id REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z'
    AND i.plan_run_id = s.plan_run_id AND i.plan_run_id REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z'
    AND i.wave_id = s.wave_id AND i.wave_id REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z'
    AND i.runtime_version = s.runtime_version AND i.runtime_version REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z'
    AND i.full_name REGEXP r'(?U)^[^\s.](?:[^.]*[^\s.])?(?:\.[^\s.](?:[^.]*[^\s.])?){2}\z'
    AND i.sql_command = s.sql_command AND i.sql_command IN (
      'ALTER TABLE `' || replace(replace(i.full_name, '`', '``'), '.', '`.`') || '` SET MANAGED;',
      'ALTER TABLE `' || replace(replace(i.full_name, '`', '``'), '.', '`.`') || '` SET MANAGED TRUNCATE UNIFORM HISTORY;')
    AND i.start_time <= s.start_time AND s.start_time <= s.end_time
    AND unix_micros(i.start_time) >= -62135596800000000 AND unix_micros(s.end_time) <= 253402300799999999
), converted AS (
  SELECT full_name,
         date_add(DATE '1970-01-01', CAST(floor(min(end_us) / 86400000000) AS INT)) AS converted_date
  FROM pairs
  WHERE end_us <= unix_micros(current_timestamp())
  GROUP BY full_name
),
daily AS (
  SELECT
    converted_date AS event_date,
    COUNT(*) AS converted_tables
  FROM converted
  GROUP BY converted_date
)
SELECT
  event_date,
  converted_tables,
  SUM(converted_tables) OVER (
    ORDER BY event_date
    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
  ) AS cumulative_converted
FROM daily
ORDER BY event_date
