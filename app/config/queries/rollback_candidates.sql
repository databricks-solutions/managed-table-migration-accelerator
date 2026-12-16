-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param refresh_token STRING
-- Picker only. Keep closed windows visible; a launch requires a fresh complete rollback_impact.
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
), proven AS (
  SELECT p.* FROM pairs p
  WHERE NOT EXISTS (
    SELECT 1 FROM events o WHERE o.full_name = p.full_name AND o.phase = 'SUCCESS'
      AND (o.conversion_cycle_id IS NULL OR o.conversion_cycle_id <> p.conversion_cycle_id)
      AND (o.end_time IS NULL OR unix_micros(o.end_time) < -62135596800000000 OR unix_micros(o.end_time) >= p.start_us)
  )
), targets AS (
  SELECT m.*, count(*) OVER (PARTITION BY lower(full_name)) AS copies
  FROM IDENTIFIER(:catalog || '.' || :schema || '.table_manifest') m
), rollback_history AS (
  SELECT a.full_name, a.conversion_cycle_id, min(a.start_time) AS began, max(a.end_time) AS completed,
         min(a.operation_id) AS converting, min(a.uc_table_id) AS object_id,
         min(a.plan_run_id) AS original_plan, min(a.wave_id) AS original_wave
  FROM history_log a JOIN targets t ON a.full_name = t.full_name AND a.conversion_cycle_id = t.conversion_cycle_id
  WHERE a.action = 'CONVERT' GROUP BY a.full_name, a.conversion_cycle_id
), rollbacks AS (
  SELECT v.full_name, v.conversion_cycle_id,
    count(CASE WHEN z.conversion_cycle_id = v.conversion_cycle_id AND z.action = 'ROLLBACK' THEN 1 END) AS rollback_events,
    count(CASE WHEN z.conversion_cycle_id = v.conversion_cycle_id AND z.action = 'RECONCILE' THEN 1 END) AS observations,
    max(CASE WHEN z.conversion_cycle_id = v.conversion_cycle_id AND z.action = 'RECONCILE'
      AND z.phase = 'SUCCESS' AND z.from_state = 'CONVERTING' AND z.to_state = 'CONVERTED'
      AND z.start_time IS NULL AND z.sql_command IS NULL AND z.uc_table_id = v.object_id
      AND z.plan_run_id = v.original_plan AND z.wave_id = v.original_wave
      AND z.operation_id REGEXP r'(?U)^convert:\S(?:[\s\S]*\S)?\z' AND z.operation_id <> v.converting
      AND z.job_id REGEXP r'^[1-9][0-9]{0,18}\z' AND z.job_run_id REGEXP r'^[1-9][0-9]{0,18}\z'
      AND (length(z.job_id) < 19 OR z.job_id <= '9223372036854775807')
      AND (length(z.job_run_id) < 19 OR z.job_run_id <= '9223372036854775807')
      AND z.operator REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z'
      AND coalesce(z.error_class,'') = '' AND coalesce(z.error_message,'') = ''
      AND v.completed <= z.end_time AND z.end_time <= z.created_at
      AND instr(z.detail, 'RECONCILE_CONVERT: observed MANAGED; prior operation=' || v.converting || '; reason=' || char(39)) = 1
      AND z.detail REGEXP r'(?U); reason=\x27\S(?:[\s\S]*\S)?\x27\z' THEN unix_micros(z.created_at) END) AS observation_us,
    count(CASE WHEN z.audit_id_count <> 1 OR z.audit_id IS NULL OR NOT (z.audit_id REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z')
      OR (z.conversion_cycle_id = v.conversion_cycle_id AND z.action = 'CLEANUP')
      OR ((z.conversion_cycle_id IS NULL OR z.conversion_cycle_id <> v.conversion_cycle_id)
        AND (z.created_at IS NULL OR z.created_at >= v.began OR z.start_time >= v.began OR z.end_time >= v.began
          OR z.operation_id = v.converting)) THEN 1 END) AS conflicts
  FROM rollback_history v JOIN history_log z ON z.full_name = v.full_name
  GROUP BY v.full_name, v.conversion_cycle_id
), candidates AS (
  SELECT m.full_name, m.`catalog`, m.`schema`, m.table_name, m.state, m.size_band,
         m.table_size_bytes, m.po_enabled, p.conversion_cycle_id, p.uc_table_id, p.end_us,
         unix_micros(current_timestamp()) AS now_us, p.start_us + 1209600000000 AS rb_us,
         p.end_us + 1209600000000 AS clean_us
  FROM targets m JOIN proven p ON m.full_name = p.full_name AND m.conversion_cycle_id = p.conversion_cycle_id
  JOIN rollbacks r ON r.full_name = p.full_name AND r.conversion_cycle_id = p.conversion_cycle_id
  WHERE m.copies = 1 AND m.operation_id IS NULL AND m.state IN ('CONVERTED', 'VALIDATED')
    AND coalesce(m.state_revision, 0) BETWEEN 0 AND 9223372036854775806
    AND m.full_name REGEXP r'^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+){2}\z'
    AND p.end_us <= unix_micros(current_timestamp()) AND p.end_us <= 253401091199999999
    AND r.rollback_events = 0 AND r.conflicts = 0
    AND (r.observations = 0 OR (r.observations = 1 AND r.observation_us <= unix_micros(current_timestamp())))
)
SELECT full_name, `catalog`, `schema`, table_name, state, timestamp_micros(end_us) AS converted_at,
       floor((now_us - end_us) / 86400000000) AS days_since_convert,
       now_us < rb_us AS within_window,
       CASE WHEN now_us < rb_us THEN floor((rb_us - now_us + 86399999999) / 86400000000) ELSE 0 END AS days_left,
       conversion_cycle_id, uc_table_id, current_timestamp() AS evaluated_at, timestamp_micros(rb_us) AS deadline_at,
       CASE WHEN now_us < rb_us THEN 'ELIGIBLE' ELSE 'EXPIRED' END AS disposition,
       CASE WHEN now_us < rb_us THEN 'before_rollback_deadline'
            WHEN now_us > clean_us THEN 'after_cleanup_deadline'
            WHEN now_us IN (rb_us, clean_us) THEN 'at_deadline' ELSE 'uncertainty_gap' END AS reason
FROM candidates
ORDER BY within_window DESC, deadline_at, full_name
