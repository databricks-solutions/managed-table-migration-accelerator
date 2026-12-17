-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param refresh_token STRING
-- @param full_name STRING =
-- @param plan_run_id STRING =
-- @param wave_id STRING =
-- @param recover_operation_id STRING =
-- Review one name or the entire historical success set. A table re-converted after a rollback
-- is one member, judged on its current cycle only (the cycle id is in the digest). A missing/
-- duplicate join, unproven cycle or overflow returns one incomplete receipt, NO members and NO digest.
-- Consumers must also check returned length = member_count (Statement API truncation).
WITH requested AS (
  SELECT :full_name AS full_name
  WHERE :full_name <> '' AND :plan_run_id = '' AND :wave_id = ''
    AND (:recover_operation_id = '' OR :recover_operation_id REGEXP r'(?U)^[^\s,;*?{}\p{Cc}\p{Cs}]+\z')
  UNION ALL
  SELECT a.full_name FROM IDENTIFIER(:catalog || '.' || :schema || '.audit_log') a
  WHERE :full_name = '' AND :recover_operation_id = '' AND a.action = 'CONVERT' AND a.phase = 'SUCCESS'
    AND :plan_run_id REGEXP r'(?U)^[^\s,;*?{}\p{Cc}\p{Cs}]+\z'
    AND :wave_id REGEXP r'(?U)^[^\s,;*?{}\p{Cc}\p{Cs}]+\z'
    AND a.plan_run_id = :plan_run_id AND a.wave_id = :wave_id
    -- A later cycle of the same pair replaces this one. Nulls, ties and two successes in one
    -- cycle are never replaced, so they stay duplicates and fail the membership check.
    AND NOT EXISTS (
      SELECT 1 FROM IDENTIFIER(:catalog || '.' || :schema || '.audit_log') b
      WHERE b.action = 'CONVERT' AND b.phase = 'SUCCESS' AND b.full_name = a.full_name
        AND b.plan_run_id = a.plan_run_id AND b.wave_id = a.wave_id
        AND b.conversion_cycle_id <> a.conversion_cycle_id AND b.end_time > a.end_time)
  LIMIT 10001
), manifest AS (
  SELECT full_name, state, state_revision, operation_id, last_operation_id, blockers, conversion_cycle_id,
         count(*) OVER (PARTITION BY lower(full_name)) AS copies
  FROM IDENTIFIER(:catalog || '.' || :schema || '.table_manifest')
), targets AS (
  SELECT r.full_name, m.state, coalesce(m.state_revision, 0) AS revision,
         m.operation_id, m.last_operation_id, m.blockers, m.conversion_cycle_id
  FROM requested r LEFT JOIN manifest m ON m.full_name = r.full_name AND m.copies = 1
), coverage AS (
  SELECT count(*) AS member_count,
         count(*) BETWEEN 1 AND 10000 AND count(DISTINCT lower(full_name)) = count(*)
         AND min(CASE WHEN full_name REGEXP r'^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+){2}\z'
                       AND state <> '' AND revision >= 0 AND revision < 9223372036854775807
                       AND :refresh_token IS NOT NULL THEN 1 ELSE 0 END) = 1 AS complete
  FROM targets
), audited AS (
  SELECT a.*, count(*) OVER (PARTITION BY audit_id) AS audit_id_count
  FROM IDENTIFIER(:catalog || '.' || :schema || '.audit_log') a
), history_log AS (
  SELECT a.*, min(full_name) OVER (PARTITION BY lower(full_name)) AS first_spelling,
         max(full_name) OVER (PARTITION BY lower(full_name)) AS last_spelling
  FROM audited a WHERE action IN ('CONVERT','ROLLBACK','RECONCILE','CLEANUP')
), events AS (
  SELECT a.*, count(*) OVER (PARTITION BY full_name, conversion_cycle_id) AS cycle_events
  FROM history_log a
  WHERE action = 'CONVERT' AND full_name IN (SELECT full_name FROM targets)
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
), scope_log AS (
  -- Only single-table recovery needs worker/command evidence. Keep other cycles for conflict detection.
  SELECT *,
         'ALTER TABLE `' || replace(full_name, '.', '`.`') || '` ' AS command_prefix,
         job_id REGEXP r'^[1-9][0-9]{0,18}\z' AND job_run_id REGEXP r'^[1-9][0-9]{0,18}\z'
           AND (length(job_id) < 19 OR job_id <= '9223372036854775807')
           AND (length(job_run_id) < 19 OR job_run_id <= '9223372036854775807')
           AND operator REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z' AS worker_ok
  FROM audited
  WHERE :recover_operation_id <> '' AND lower(full_name) = lower(:full_name)
    AND (action IN ('CONVERT','ROLLBACK','CLEANUP','RECONCILE','ENABLE_AUTO_LIQUID','ENABLE_PREDICTIVE_OPTIMIZATION')
         OR (action = 'LIFECYCLE_CLAIM' AND operation_id = :recover_operation_id))
), receipts AS (
  SELECT *, count(*) OVER () AS claims, from_json(detail, 'expected_revision BIGINT').expected_revision AS prior_revision,
         get_json_object(detail,'$.workspace_id') AS origin_id
  FROM scope_log WHERE action = 'LIFECYCLE_CLAIM'
), conversion_worker AS (
  SELECT full_name, conversion_cycle_id, max(created_at) AS published
  FROM scope_log WHERE action = 'CONVERT' AND full_name = :full_name
  GROUP BY full_name, conversion_cycle_id
  HAVING count(*) = 2 AND count(DISTINCT job_id) = 1 AND count(DISTINCT job_run_id) = 1
    AND count(DISTINCT operator) = 1 AND count(CASE WHEN worker_ok AND operation_id LIKE 'convert:%'
      AND sql_command IN (command_prefix || 'SET MANAGED;', command_prefix || 'SET MANAGED TRUNCATE UNIFORM HISTORY;')
      AND ((phase = 'STARTED' AND end_time IS NULL AND created_at >= start_time)
        OR (phase = 'SUCCESS' AND created_at >= end_time)) THEN 1 END) = 2
    AND max(CASE WHEN phase = 'STARTED' THEN created_at END) <= max(CASE WHEN phase = 'SUCCESS' THEN start_time END)
), attempt AS (
  SELECT *, count(*) OVER () AS entries, count(CASE WHEN phase = 'STARTED' THEN 1 END) OVER () AS intents,
         CASE WHEN detail LIKE '{%' THEN get_json_object(detail,'$.reason')
              ELSE regexp_extract(detail, r'(?s)^reason=\x27(.+)\x27(?: days_elapsed=[0-9.]+)?\z', 1) END AS request_reason
  FROM scope_log WHERE operation_id = :recover_operation_id
    AND (action = 'CONVERT' OR (action = 'ROLLBACK' AND sql_command = command_prefix || 'UNSET MANAGED;'))
), changes AS (
  -- Only a unique verified 08c delta can explain a non-UNSET rollback pair.
  SELECT a.*, count(*) OVER (PARTITION BY action) AS writes,
         from_json(from_state, 'po_enabled BOOLEAN, cluster_by_auto BOOLEAN, clustering_columns ARRAY<STRING>') AS pre,
         from_json(to_state, 'po_enabled BOOLEAN, cluster_by_auto BOOLEAN, clustering_columns ARRAY<STRING>, verified BOOLEAN') AS post
  FROM scope_log a WHERE action IN ('ENABLE_AUTO_LIQUID','ENABLE_PREDICTIVE_OPTIMIZATION')
    AND coalesce(phase,'') <> 'SKIPPED' AND (coalesce(trim(conversion_cycle_id),'') = ''
      OR conversion_cycle_id IN (SELECT conversion_cycle_id FROM targets))
), deltas AS (
  SELECT s.conversion_cycle_id, s.uc_table_id,
         CASE WHEN s.action = 'ENABLE_AUTO_LIQUID' THEN 'REVERSE_AUTO_LIQUID' ELSE 'REVERSE_PO' END AS kind,
         'ALTER TABLE ' || s.full_name || ' ' AS prefix, i.sql_command AS planned, s.sql_command AS applied,
         get_json_object(s.from_state,'$.po_setting') AS prior_po,
         get_json_object(s.to_state,'$.po_setting') AS next_po,
         s.pre.po_enabled AS was_on, s.post.po_enabled AS enabled,
         s.pre.cluster_by_auto AS was_auto, s.post.cluster_by_auto AS automatic,
         s.pre.clustering_columns AS old_keys, s.post.clustering_columns AS new_keys,
         get_json_object(s.from_state,'$.partition_columns') AS old_parts,
         get_json_object(s.to_state,'$.partition_columns') AS new_parts
  FROM changes i JOIN changes s ON i.action = s.action AND i.operation_id = s.operation_id
    AND i.conversion_cycle_id = s.conversion_cycle_id AND i.uc_table_id = s.uc_table_id
  WHERE i.writes = 2 AND i.phase = 'STARTED' AND s.phase = 'SUCCESS' AND i.from_state = s.from_state
    AND s.operation_id REGEXP r'(?U)^optimize:.*\S.*\z' AND s.post.verified
    AND coalesce(s.error_class,'') = '' AND coalesce(s.error_message,'') = ''
    AND get_json_object(s.from_state,'$.source') = 'live' AND get_json_object(s.to_state,'$.source') = 'live'
), expected AS (
  SELECT *, CASE
    WHEN kind = 'REVERSE_PO' AND NOT was_on AND enabled AND prior_po IN ('INHERIT','DISABLE') AND next_po = 'ENABLE'
      AND planned = applied AND applied = prefix || 'ENABLE PREDICTIVE OPTIMIZATION;'
      THEN prefix || prior_po || ' PREDICTIVE OPTIMIZATION;'
    WHEN kind = 'REVERSE_AUTO_LIQUID' AND NOT was_auto AND automatic AND old_parts = '[]' AND new_parts = '[]'
      AND size(old_keys) BETWEEN 0 AND 4 AND size(new_keys) BETWEEN 0 AND 4
      AND size(array_distinct(transform(old_keys, k -> lower(k)))) = size(old_keys)
      AND size(array_distinct(transform(new_keys, k -> lower(k)))) = size(new_keys)
      AND forall(old_keys, k -> length(trim(k)) > 0) AND forall(new_keys, k -> length(trim(k)) > 0)
      AND ((old_keys = new_keys AND applied = prefix || 'CLUSTER BY AUTO;'
            AND (planned = applied OR (size(old_keys) = 0 AND instr(planned, prefix || 'CLUSTER BY (') = 1
              AND substr(planned, -length(applied)-3) = ');' || char(10) || applied)))
        OR (size(old_keys) = 0 AND size(new_keys) > 0 AND planned = applied
          AND applied = prefix || 'CLUSTER BY (' || concat_ws(', ', transform(new_keys, k -> concat('`', replace(k,'`','``'), '`')))
            || ');' || char(10) || prefix || 'CLUSTER BY AUTO;'))
      THEN prefix || CASE WHEN size(old_keys) = 0 THEN 'CLUSTER BY NONE;'
        ELSE 'CLUSTER BY (' || concat_ws(', ', transform(old_keys, k -> concat('`', replace(k,'`','``'), '`'))) || ');' END
    END AS reversal_sql
  FROM deltas
), reversal_rows AS (
  SELECT t.audit_id AS terminal_id, d.kind, x.phase, x.created_at, x.start_time, x.end_time, x.detail,
         count(*) OVER (PARTITION BY t.audit_id, d.kind) AS pair_size
  FROM attempt t JOIN expected d ON t.conversion_cycle_id = d.conversion_cycle_id AND t.uc_table_id = d.uc_table_id
  JOIN scope_log x ON x.operation_id = t.operation_id AND x.sql_command = d.reversal_sql AND x.action = 'ROLLBACK'
  WHERE t.phase = 'SUCCESS' AND t.to_state = 'ROLLED_BACK' AND x.conversion_cycle_id = t.conversion_cycle_id
    AND x.uc_table_id = t.uc_table_id AND x.runtime_version = t.runtime_version AND x.operator = t.operator
    AND x.job_id = t.job_id AND x.job_run_id = t.job_run_id AND x.created_at >= t.created_at
    AND (x.plan_run_id = t.plan_run_id OR (x.plan_run_id IS NULL AND t.plan_run_id IS NULL))
    AND (x.wave_id = t.wave_id OR (x.wave_id IS NULL AND t.wave_id IS NULL))
    AND x.from_state IS NULL AND x.to_state IS NULL AND coalesce(x.error_class,'') = '' AND coalesce(x.error_message,'') = ''
    AND (x.start_time IS NULL OR x.start_time >= t.created_at)
), verified AS (
  SELECT i.terminal_id, count(*) * 2 AS accounted, max(s.created_at) AS published
  FROM reversal_rows i JOIN reversal_rows s ON i.terminal_id = s.terminal_id AND i.kind = s.kind
  WHERE i.pair_size = 2 AND i.phase = 'STARTED' AND s.phase = 'SUCCESS' AND i.end_time IS NULL AND s.start_time IS NULL
    AND i.start_time <= i.created_at AND i.created_at <= s.end_time AND s.end_time <= s.created_at
    AND instr(i.detail, 'finalize-reconcile ' || i.kind || ' reason=' || char(39)) = 1
    AND instr(s.detail, 'finalize-reconcile ' || i.kind || ' verified=True :: ') = 1
  GROUP BY i.terminal_id
  HAVING count(*) = 1 OR max(CASE WHEN i.kind = 'REVERSE_AUTO_LIQUID' THEN s.created_at END)
                         <= min(CASE WHEN i.kind = 'REVERSE_PO' THEN i.start_time END)
), inspection AS (
  SELECT i.full_name, i.conversion_cycle_id AS recovery_cycle_id, i.uc_table_id AS recovery_uc_table_id,
         i.operation_id AS recovery_operation_id, c.prior_revision AS claim_revision,
         i.from_state AS intent_state, i.plan_run_id AS intent_plan, i.wave_id AS intent_wave,
         unix_micros(c.start_time) AS claim_us, unix_micros(coalesce(f.published,o.created_at,i.created_at)) AS published_us,
         CASE WHEN i.action = 'CONVERT' AND o.phase = 'SUCCESS' AND r.rollback_events = 0
                   AND i.operation_id LIKE 'convert:%' THEN 'CONVERT_SUCCESS'
              WHEN i.action = 'ROLLBACK' AND r.rollback_events = i.entries + coalesce(f.accounted,0)
                   AND i.operation_id LIKE 'rollback:%' AND coalesce(i.error_class,'') = '' AND coalesce(i.error_message,'') = ''
                   AND c.start_time >= v.published AND i.sql_command = i.command_prefix || 'UNSET MANAGED;'
                   AND i.runtime_version REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z'
                   AND i.request_reason REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z'
                   AND (i.entries = 1 OR i.request_reason = o.request_reason)
                   AND c.conversion_cycle_id = i.conversion_cycle_id AND i.from_state IN ('CONVERTED','VALIDATED')
                   AND i.to_state = 'ROLLING_BACK' THEN CASE
                WHEN i.entries = 1 THEN 'ROLLBACK_STARTED'
                WHEN o.phase = 'SUCCESS' AND o.to_state = 'ROLLED_BACK' THEN 'ROLLBACK_SUCCESS'
                WHEN o.phase = 'FAILED' AND o.to_state = 'BLOCKED' THEN 'ROLLBACK_BLOCKED'
                WHEN o.phase = 'FAILED' AND o.to_state = 'ROLLING_BACK' THEN 'ROLLBACK_FAILED' END
         END AS recovery_kind
  FROM attempt i JOIN receipts c ON i.full_name = c.full_name AND i.operation_id = c.operation_id
  JOIN conversion_worker v ON i.full_name = v.full_name AND i.conversion_cycle_id = v.conversion_cycle_id
  JOIN rollbacks r ON i.full_name = r.full_name AND i.conversion_cycle_id = r.conversion_cycle_id
  LEFT JOIN attempt o ON o.operation_id = i.operation_id AND o.phase IN ('SUCCESS','FAILED')
  LEFT JOIN verified f ON f.terminal_id = o.audit_id
  WHERE r.conflicts = 0 AND c.claims = 1 AND c.phase = 'STARTED' AND c.from_state = i.from_state
    AND c.end_time IS NULL AND c.sql_command IS NULL AND coalesce(c.error_class,'') = '' AND coalesce(c.error_message,'') = ''
    AND (r.observations = 0 OR (r.observations = 1 AND i.action = 'ROLLBACK' AND r.observation_us <= unix_micros(c.start_time)))
    AND NOT EXISTS (
      SELECT 1 FROM scope_log x WHERE x.full_name <> :full_name OR x.audit_id_count <> 1
        OR x.audit_id IS NULL OR NOT (x.audit_id REGEXP r'(?U)^\S(?:[\s\S]*\S)?\z'))
    AND i.worker_ok AND c.origin_id REGEXP r'^[1-9][0-9]{0,18}\z'
    AND (length(c.origin_id) < 19 OR c.origin_id <= '9223372036854775807')
    AND get_json_object(c.detail,'$.kind') = 'claim_requested' AND c.prior_revision >= 0
    AND (c.conversion_cycle_id IS NULL OR c.conversion_cycle_id = i.conversion_cycle_id)
    AND (c.uc_table_id IS NULL OR c.uc_table_id = i.uc_table_id)
    AND c.job_id = i.job_id AND c.job_run_id = i.job_run_id AND c.operator = i.operator
    AND c.start_time <= c.created_at AND c.created_at <= i.start_time AND i.start_time <= i.created_at
    AND i.intents = 1 AND i.phase = 'STARTED' AND i.end_time IS NULL
    AND (i.entries = 1 OR (i.entries = 2 AND o.action = i.action AND o.full_name = i.full_name
      AND o.conversion_cycle_id = i.conversion_cycle_id AND o.uc_table_id = i.uc_table_id
      AND o.from_state = i.to_state AND o.job_id = i.job_id AND o.job_run_id = i.job_run_id AND o.operator = i.operator
      AND o.sql_command = i.sql_command AND o.runtime_version = i.runtime_version
      AND (o.plan_run_id = i.plan_run_id OR (o.plan_run_id IS NULL AND i.plan_run_id IS NULL))
      AND (o.wave_id = i.wave_id OR (o.wave_id IS NULL AND i.wave_id IS NULL))
      AND i.created_at <= o.start_time AND o.start_time <= o.end_time AND o.end_time <= o.created_at
      AND (o.phase = 'FAILED' OR (coalesce(o.error_class,'') = '' AND coalesce(o.error_message,'') = ''))))
), facts AS (
  SELECT t.*, p.uc_table_id, p.convert_operation_id, p.plan_run_id, p.wave_id, p.start_us, p.end_us,
         e.recovery_operation_id, e.recovery_kind, e.recovery_uc_table_id, e.recovery_cycle_id,
         e.claim_revision, e.intent_state, e.intent_plan, e.intent_wave, e.claim_us, e.published_us,
         r.rollback_events, r.observations, r.observation_us, r.conflicts, unix_micros(current_timestamp()) AS now_us
  FROM targets t CROSS JOIN coverage c
  LEFT JOIN proven p ON t.full_name = p.full_name AND t.conversion_cycle_id = p.conversion_cycle_id
  LEFT JOIN rollbacks r ON t.full_name = r.full_name AND t.conversion_cycle_id = r.conversion_cycle_id
  LEFT JOIN inspection e ON t.full_name = e.full_name AND t.conversion_cycle_id = e.recovery_cycle_id
  WHERE c.complete
), bounds AS (
  -- Absolute UTC microseconds, not calendar arithmetic. No invented deadline on invalid evidence.
  SELECT *,
    CASE WHEN end_us <= now_us AND end_us <= 253401091199999999 THEN start_us + 1209600000000 END AS rb_us,
    CASE WHEN end_us <= now_us AND end_us <= 253401091199999999 THEN end_us + 1209600000000 END AS clean_us
  FROM facts
), decisions AS (
  SELECT *, CASE
    WHEN uc_table_id IS NULL THEN 'unproven_cycle'
    WHEN end_us > now_us THEN 'future_conversion'
    WHEN rb_us IS NULL THEN 'deadline_overflow'
    WHEN :full_name = '' AND (plan_run_id <> :plan_run_id OR wave_id <> :wave_id) THEN 'different_current_cycle'
    WHEN state = 'ROLLED_BACK' THEN 'already_rolled_back'
    WHEN :recover_operation_id <> '' THEN CASE
      WHEN recovery_operation_id = :recover_operation_id AND recovery_uc_table_id = uc_table_id
        AND published_us BETWEEN -62135596800000000 AND now_us
        AND (operation_id = :recover_operation_id OR
             (state = 'BLOCKED' AND operation_id IS NULL AND last_operation_id = :recover_operation_id))
        AND ((convert_operation_id = :recover_operation_id AND recovery_kind = 'CONVERT_SUCCESS'
              AND ((state = 'CONVERTING' AND revision - claim_revision = 2)
                OR (state = 'BLOCKED' AND revision - claim_revision = 3 AND blockers = 'VERIFICATION_FAILED')))
          OR (convert_operation_id <> :recover_operation_id AND claim_us >= end_us
              AND ((intent_plan IS NULL AND intent_wave IS NULL) OR (intent_plan = plan_run_id AND intent_wave = wave_id))
              AND ((state = intent_state AND revision - claim_revision = 1 AND recovery_kind = 'ROLLBACK_STARTED')
                OR (state = 'ROLLING_BACK' AND revision - claim_revision = 2
                    AND recovery_kind IN ('ROLLBACK_STARTED','ROLLBACK_FAILED','ROLLBACK_BLOCKED','ROLLBACK_SUCCESS'))
                OR (state = 'BLOCKED' AND revision - claim_revision = 3 AND blockers = 'rollback_failed'
                    AND recovery_kind = 'ROLLBACK_BLOCKED'))))
        THEN 'inspect_operation'
      ELSE 'operation_mismatch' END
    WHEN operation_id IS NOT NULL THEN 'active_claim'
    WHEN state NOT IN ('CONVERTED', 'VALIDATED') OR rollback_events IS NULL OR rollback_events > 0 OR conflicts > 0
      OR observations > 1 OR (observations = 1 AND (observation_us IS NULL OR observation_us > now_us)) THEN 'conflicting_state'
    WHEN now_us < rb_us THEN 'before_rollback_deadline'
    WHEN now_us > clean_us THEN 'after_cleanup_deadline'
    WHEN now_us IN (rb_us, clean_us) THEN 'at_deadline'
    ELSE 'uncertainty_gap' END AS reason
  FROM bounds
), members AS (
  SELECT *, CAST(revision AS STRING) AS state_revision, CAST(rb_us AS STRING) AS rollback_deadline_us,
         CAST(clean_us AS STRING) AS cleanup_deadline_us, CASE reason
           WHEN 'before_rollback_deadline' THEN 'ELIGIBLE'
           WHEN 'different_current_cycle' THEN 'SUPERSEDED'
           WHEN 'already_rolled_back' THEN 'ALREADY_ROLLED_BACK'
           WHEN 'inspect_operation' THEN 'RECOVERY_PENDING'
           WHEN 'after_cleanup_deadline' THEN 'EXPIRED'
           WHEN 'at_deadline' THEN 'EXPIRED'
           WHEN 'uncertainty_gap' THEN 'EXPIRED'
           ELSE 'UNVERIFIABLE' END AS disposition
  FROM decisions
), review AS (
  -- rollback_impact._digest: compact UTF-8 JSON [selector, sorted member tuples]. No moving clock.
  SELECT count(*) AS reviewed_count, sha2(concat('[',
    to_json(array('recovery-v1', :full_name, :plan_run_id, :wave_id, :recover_operation_id)), ',',
    to_json(sort_array(collect_list(array(full_name, state, state_revision, operation_id,
      conversion_cycle_id, uc_table_id, rollback_deadline_us, cleanup_deadline_us, disposition)))), ']'), 256)
    AS recovery_digest
  FROM members
)
SELECT c.complete AND c.member_count = r.reviewed_count AS complete, c.member_count,
       CASE WHEN c.complete AND c.member_count = r.reviewed_count THEN r.recovery_digest END AS recovery_digest,
       m.full_name, m.state, m.state_revision, m.operation_id, m.conversion_cycle_id, m.uc_table_id,
       m.last_operation_id, m.blockers, m.convert_operation_id, CAST(m.claim_revision AS STRING) AS claim_revision,
       m.recovery_operation_id, m.recovery_kind, m.recovery_cycle_id, m.recovery_uc_table_id, m.intent_state,
       m.disposition, m.reason, current_timestamp() AS evaluated_at,
       timestamp_micros(m.rb_us) AS rollback_deadline, timestamp_micros(m.clean_us) AS cleanup_deadline,
       m.rollback_deadline_us, m.cleanup_deadline_us
FROM coverage c CROSS JOIN review r LEFT JOIN members m ON c.complete AND c.member_count = r.reviewed_count
ORDER BY m.full_name
