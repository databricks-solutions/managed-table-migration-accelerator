"""The live, read-only bulk decision. One row per wave, one decision per batch.

Keep the generation-wide checks and ranking *inside* the view. A caller may apply
a batch filter or a transport limit outside it, but cannot change the winner or
turn an incomplete membership join into a smaller, apparently finished batch.
"""

from . import actions, audit, executor, producer_evidence, progress, streaming, verifier


def bulk_decisions_view_fqn(catalog, schema):
    return f"{catalog}.{schema}.bulk_decisions"


def _quoted(values):
    return ", ".join(f"'{v}'" for v in sorted(values))


def _cycles(ns):
    """cycles.proven_cycle on the SQL read path, never the most recent success by name."""
    same = " AND ".join(f"trim(i.{k})<>'' AND trim(i.{k})=i.{k} AND i.{k}=s.{k}" for k in (
        "operation_id", "uc_table_id", "plan_run_id", "wave_id", "runtime_version", "sql_command"))
    return f"""
audited AS (
  SELECT full_name,audit_id,action,phase,operation_id,conversion_cycle_id,uc_table_id,
         plan_run_id,wave_id,from_state,to_state,runtime_version,sql_command,start_time,end_time,
         pre_convert_version,pre_convert_num_files,pre_convert_size_bytes,error_class,error_message,detail,operator,created_at,
         count(*) OVER (PARTITION BY audit_id) AS id_count
  FROM {ns}.audit_log
),
events AS (
  SELECT a.*,count(*) OVER (PARTITION BY full_name,conversion_cycle_id) AS cycle_events
  FROM audited a WHERE action='CONVERT'
),
cycles AS (
  SELECT i.full_name,i.conversion_cycle_id,i.uc_table_id,i.operation_id,
         i.plan_run_id,i.wave_id,i.start_time,s.end_time
  FROM events i JOIN events s ON i.full_name=s.full_name AND i.conversion_cycle_id=s.conversion_cycle_id
  WHERE i.cycle_events=2 AND i.phase='STARTED' AND s.phase='SUCCESS'
    AND i.id_count=1 AND s.id_count=1 AND trim(i.audit_id)<>'' AND trim(s.audit_id)<>''
    AND {same}
    AND coalesce(s.error_class,'')='' AND coalesce(s.error_message,'')=''
    AND i.from_state='DRY_RUN_OK' AND i.to_state='CONVERTING'
    AND s.from_state='CONVERTING' AND s.to_state='CONVERTED'
    AND i.pre_convert_version>=0 AND i.pre_convert_num_files>=0 AND i.pre_convert_size_bytes>=0
    AND i.sql_command IN (
      'ALTER TABLE `'||replace(replace(i.full_name,'`','``'),'.','`.`')||'` SET MANAGED;',
      'ALTER TABLE `'||replace(replace(i.full_name,'`','``'),'.','`.`')||'` SET MANAGED TRUNCATE UNIFORM HISTORY;')
    AND i.start_time<=s.start_time AND s.start_time<=s.end_time
    AND NOT EXISTS (
      SELECT 1 FROM events o WHERE o.full_name=i.full_name AND o.phase='SUCCESS'
        AND (o.conversion_cycle_id IS NULL OR o.conversion_cycle_id<>i.conversion_cycle_id)
        AND (o.end_time IS NULL OR o.end_time>=i.start_time))
),"""


def _ascii_json_tuple(keys):
    """Match json.dumps(..., separators=(',', ':'), ensure_ascii=True).

    Work in UTF-16 code units so an astral character yields two lowercase
    surrogate escapes. Never change the already published v2 receipts.
    """
    return f"""'[' || concat_ws(',', transform(array({keys}), field_value ->
      CASE WHEN field_value IS NULL THEN 'null' ELSE '"' || concat_ws('',
        transform(regexp_extract_all(hex(encode(field_value,'UTF-16BE')), '....', 0), unit ->
          CASE unit
            WHEN '0022' THEN chr(92) || '"'
            WHEN '005C' THEN chr(92) || chr(92)
            WHEN '0008' THEN chr(92) || 'b'
            WHEN '0009' THEN chr(92) || 't'
            WHEN '000A' THEN chr(92) || 'n'
            WHEN '000C' THEN chr(92) || 'f'
            WHEN '000D' THEN chr(92) || 'r'
            ELSE CASE WHEN unit BETWEEN '0020' AND '007E' THEN chr(cast(conv(unit,16,10) AS INT))
                      ELSE chr(92) || 'u' || lower(unit) END
          END)) || '"' END)) || ']'"""


def _streams(ns):
    """Sort encoded tuples before the second JSON encoding, as in producer_evidence."""
    keys = ",".join(f"t.{key}" for key in producer_evidence.DETAIL_KEYS["stream"])
    empty = producer_evidence.receipt("0"*32, True, kind="stream", details=[]).rsplit(":", 1)[1]
    return f"""
stream_ids AS (
  SELECT full_name,role,{_ascii_json_tuple(keys)} AS identity_json,actor_workspace_id,job_or_pipeline_id,
    CASE WHEN type='DLT' AND upper(trim(entity_type)) IN ({_quoted(streaming.DLT_ENTITY_TYPES)}) THEN 'STOP_PIPELINE'
         WHEN type='STRUCTURED_STREAMING' AND entity_type IN ('JOB','WORKFLOW') THEN 'STOP_STREAM_JOB' END AS stop_kind
  FROM {ns}.streaming_plan t
),
stream_units AS (
  SELECT DISTINCT full_name,actor_workspace_id,job_or_pipeline_id,stop_kind FROM stream_ids
),
stream_inventory AS (
  SELECT full_name, count(*) AS n, count(DISTINCT identity_json) AS unique_ids,
    count(CASE WHEN role='WRITE' THEN 1 END) AS writers,
    -- The outer Python array uses a space after each comma. An inner
    -- quote is escaped so it cannot be mistaken for a tuple boundary.
    sha2('["stream", ' || replace(to_json(sort_array(collect_list(identity_json))), '","', '", "') || ']',256) AS digest
  FROM stream_ids
  GROUP BY full_name
),
inventory AS (
  SELECT i.*,coalesce(t.n,0)=coalesce(t.unique_ids,0)
    AND i.has_streaming_writer=(coalesce(t.writers,0)>0)
    AND regexp_like(i.producer_stream,'^OK:(profile:)?[0-9a-f]{{32}}:stream:v2:[0-9a-f]{{64}}$')
    AND substr(i.producer_stream,-64)=coalesce(t.digest,'{empty}') AS streams_known,
    -- Match preflight_scope for the entire reviewed batch, including inactive
    -- members on resume. The selector still verifies live workload details.
    (i.state IN ('CONVERTED','CONVERTED_EXTERNAL','VALIDATED','CLEANED','DROPPED')
      OR (regexp_like(m.producer_access,'^OK:(profile:)?[0-9a-f]{{32}}$')
          AND regexp_like(m.producer_actions,'^OK:(profile:)?[0-9a-f]{{32}}$')))
      AND regexp_like(m.producer_compaction,'^OK:(profile:)?[0-9a-f]{{32}}:compaction:[0-9a-f]{{64}}:[0-9a-f]{{64}}$')
      AND regexp_like(m.producer_writer,'^OK:(profile:)?[0-9a-f]{{32}}:writer:v2:[0-9a-f]{{64}}:[0-9a-f]{{64}}$')
      AND substr(m.producer_compaction,-64)=substr(m.producer_writer,-64) AS producers_known
  FROM inventory_input i LEFT JOIN stream_inventory t ON i.full_name=t.full_name
  LEFT JOIN {ns}.table_manifest m ON i.full_name=m.full_name
),"""


def _snapshot_match():
    """Match workload_platform._group and the before-image copied into each ledger row."""
    prior = ("prior_run_id", "prior_pause_status", "trigger_type", "prior_po_enabled", "target_id")
    fields = []
    for key in prior:
        value = f"l.{key}"
        if key == "prior_po_enabled":
            value = "CASE WHEN l.prior_po_enabled THEN 'true' WHEN NOT l.prior_po_enabled THEN 'false' END"
        fields.append(f"array_contains(l.snapshot_keys,'{key}') AND "
                      f"(get_json_object(l.original_json,'$.{key}') <=> {value})")
    return " AND\n      ".join(fields)


def _workloads(ns):
    """Match by physical scope, not the possibly superseded plan on the ledger.

    A preview is not work. Pending, legacy and interrupted closeouts are work
    for inspection, never an instruction to replay a Jobs API call. A terminal
    stream restart must be bound to this conversion, not just to this name.
    """
    binding = ("element_at(from_json(get_json_object(l.evidence, '$.conversion_cycles'), "
               "'MAP<STRING,STRUCT<conversion_cycle_id:STRING,uc_table_id:STRING,operation_id:STRING>>'), l.full_name)")
    kinds = " ".join(f"WHEN '{op}' THEN '{kind}'" for op, kind in executor._OP_FREEZE_ACTION_KIND.items())
    return f"""
ledger AS (
  SELECT l.*, count(*) OVER (PARTITION BY l.ledger_key) AS copies,
    count(*) OVER (PARTITION BY l.resource_key) AS resource_members,
    count(*) OVER (PARTITION BY l.resource_key,l.operation_id,l.original_json,l.status,
                   l.verified_at,l.restore_operation_id,l.restore_started_at,l.restore_verified_at,l.restart_id) AS agreeing,
    get_json_object(l.original_json,'$.digest') AS snapshot_digest,
    json_object_keys(l.original_json) AS snapshot_keys,
    get_json_object(l.evidence,'$.workspace_id') AS origin_workspace,
    {binding}.conversion_cycle_id AS restored_cycle,
    {binding}.uc_table_id AS restored_uc_id,{binding}.operation_id AS restored_op
  FROM {ns}.freeze_ledger l
  WHERE CASE WHEN l.status='PLANNED' AND l.dry_run=true THEN false ELSE true END
),
resource_ops AS (
  SELECT resource_key,to_json(sort_array(collect_set(op_kind))) AS op_kinds
  FROM ledger GROUP BY resource_key
),
claims AS (
  SELECT resource_key, operation_id, status, ledger_keys, pins, restore_operation_id, restore_from, revision, write_id,
         count(*) OVER (PARTITION BY resource_key) AS copies
  FROM {ns}.migration_resource_claims
),
claim_keys AS (
  SELECT resource_key,operation_id,status,explode(ledger_keys) AS ledger_key FROM claims
),
unpublished AS (
  -- A process may stop after claiming a resource but before publishing the
  -- corresponding ledger. The claim still names the affected logical scope.
  SELECT k.ledger_key,split_part(k.ledger_key,'|',2) AS scope_ref
  FROM claim_keys k LEFT JOIN ledger l ON k.resource_key=l.resource_key
    AND k.operation_id=l.operation_id AND k.ledger_key=l.ledger_key
  WHERE l.ledger_key IS NULL AND coalesce(k.status,'') NOT IN ('UNFROZEN','ROLLED_BACK')
),
proof AS (
  SELECT l.*,
    min(CASE WHEN l.copies=1 AND l.resource_members=l.agreeing AND l.dry_run=false AND l.verified_at <= current_timestamp()
      -- workload_recovery persists the canonical, sorted compact JSON. Remove
      -- its digest field to hash exactly the bytes workload_platform signed.
      AND regexp_like(l.snapshot_digest,'^[0-9a-f]{{64}}$')
      AND sha2(replace(l.original_json,'"digest":"' || l.snapshot_digest || '",',''),256)=l.snapshot_digest
      AND trim(get_json_object(l.original_json,'$.snapshot_id'))<>''
      AND get_json_object(l.original_json,'$.target_kind')=l.target_kind
      -- get_json_object alone cannot distinguish an array from a string
      -- containing that same array. Check the canonical field types too.
      AND instr(l.original_json,'"op_kinds":' || ops.op_kinds || ',')>0
      AND {_snapshot_match()}
      AND get_json_object(l.evidence,'$.ledger_key')=l.ledger_key
      AND regexp_like(l.origin_workspace,'^[1-9][0-9]*$')
      AND get_json_object(l.evidence,'$.origin.workspace_id')=l.origin_workspace
      AND get_json_object(l.evidence,'$.origin.workspace_decision')='local'
      AND get_json_object(l.evidence,'$.origin.requires_confirmation')='false'
      AND regexp_like(get_json_object(l.evidence,'$.origin.origin_digest'),'^[0-9a-f]{{64}}$')
      AND c.revision>0 AND trim(c.write_id)<>''
      AND trim(l.operation_id) <> '' AND l.operation_id=c.operation_id AND c.copies=1
      AND array_contains(c.ledger_keys, l.ledger_key) AND size(c.ledger_keys)=l.resource_members
      AND size(c.pins)=0 AND c.status=l.status
      AND ((l.plan_run_id IS NULL AND l.wave_id IS NULL)
           OR (trim(l.plan_run_id)<>'' AND trim(l.wave_id)<>''))
      AND l.ledger_key=l.op_kind || '|' || coalesce(l.full_name, l.catalog || '.' || l.schema) || '|' || coalesce(l.target_id,'-')
      AND l.action_key=(CASE l.op_kind {kinds} END) || '|' || coalesce(l.full_name, l.catalog || '.' || l.schema)
          || '|' || coalesce(l.target_id,'-')
      AND ((l.scope='TABLE' AND trim(l.target_id) <> '' AND trim(l.full_name)<>''
            AND instr(l.original_json,'"target_id":"' || l.target_id || '"')>0
            AND l.resource_key=to_json(array(l.origin_workspace,l.target_kind,l.target_id))
            AND json_array_length(get_json_object(l.original_json,'$.active_run_ids'))>=0
            AND ((l.op_kind IN ('PAUSE_JOB','PAUSE_WRITER_JOB','STOP_STREAM_JOB') AND l.target_kind='JOB'
                  AND trim(l.trigger_type)<>'' AND json_object_keys(get_json_object(l.original_json,'$.trigger_settings_json')) IS NOT NULL
                  AND regexp_like(l.target_id,'^[1-9][0-9]*$'))
              OR (l.op_kind='STOP_PIPELINE' AND l.target_kind='PIPELINE' AND l.trigger_type IN ('RUNNING','IDLE')
                  AND regexp_like(l.target_id,'^[a-zA-Z0-9_-]+$')
                  AND regexp_like(get_json_object(l.original_json,'$.pipeline_last_modified'),'^[1-9][0-9]*$'))))
        OR (l.scope='SCHEMA' AND l.op_kind='DISABLE_PO' AND l.full_name IS NULL AND l.target_id IS NULL
            AND l.target_kind='NONE'
            AND trim(get_json_object(l.original_json,'$.schema_id'))<>'' AND l.prior_po_enabled IS NOT NULL
            AND get_json_object(l.original_json,'$.prior_po_setting') IN
                ('INHERIT', CASE WHEN l.prior_po_enabled THEN 'ENABLE' ELSE 'DISABLE' END)
            AND get_json_object(l.original_json,'$.catalog')=l.catalog AND get_json_object(l.original_json,'$.schema')=l.schema
            AND l.resource_key=to_json(array('PO',l.catalog,l.schema))))
      AND ((l.status='FROZEN' AND l.restore_operation_id IS NULL AND c.restore_operation_id IS NULL AND c.restore_from IS NULL
            AND l.restore_started_at IS NULL AND l.restore_verified_at IS NULL AND l.restart_id IS NULL)
        OR (l.status IN ('UNFROZEN','ROLLED_BACK') AND trim(l.restore_operation_id) <> ''
            AND (c.restore_from='FROZEN' OR (l.status='ROLLED_BACK' AND c.restore_from='UNFROZEN'))
            AND l.restore_operation_id=c.restore_operation_id AND l.restore_operation_id<>l.operation_id
            AND l.restore_started_at>=l.verified_at AND l.restore_verified_at>=l.restore_started_at
            AND try_cast(get_json_object(l.evidence,'$.restore_started_at') AS TIMESTAMP)=l.restore_started_at
            AND l.restore_verified_at<=current_timestamp()
            AND (l.op_kind NOT IN ('STOP_STREAM_JOB','STOP_PIPELINE') OR trim(l.restart_id)<>'')))
      THEN 1 ELSE 0 END) OVER (PARTITION BY l.resource_key) AS verified
  FROM ledger l LEFT JOIN claims c ON c.resource_key=l.resource_key
  LEFT JOIN resource_ops ops ON ops.resource_key=l.resource_key
),
table_work AS (
  SELECT p.plan_run_id,p.wave_id,l.ledger_key,l.status,
    CASE WHEN l.verified=1 AND l.scope='TABLE' AND p.catalog=l.catalog AND p.schema=l.schema
      AND (p.state NOT IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL')
           OR l.op_kind NOT IN ('STOP_STREAM_JOB','STOP_PIPELINE') OR t.full_name IS NOT NULL)
      AND (l.status='FROZEN' OR p.state NOT IN ('CONVERTED','VALIDATED','CLEANED')
           OR (l.status='UNFROZEN' AND l.restored_cycle=p.conversion_cycle_id
               AND l.restored_uc_id=p.uc_table_id AND l.restored_op=p.convert_op
               AND l.plan_run_id=p.convert_plan AND l.wave_id=p.convert_wave
               AND l.verified_at<=p.start_time AND p.end_time<l.restore_started_at))
      THEN 1 ELSE 0 END AS verified
  FROM members p JOIN proof l ON p.full_name=l.full_name
  LEFT JOIN stream_units t ON l.full_name=t.full_name AND l.target_id=t.job_or_pipeline_id
    AND l.origin_workspace=t.actor_workspace_id AND l.op_kind=t.stop_kind
  UNION ALL
  SELECT p.plan_run_id,p.wave_id,l.ledger_key,l.status,l.verified
  FROM (SELECT DISTINCT plan_run_id,wave_id,catalog,schema FROM members) p
  JOIN proof l ON p.catalog=l.catalog AND p.schema=l.schema AND l.full_name IS NULL
  UNION ALL
  SELECT DISTINCT p.plan_run_id,p.wave_id,u.ledger_key,'MISSING',0
  FROM members p JOIN unpublished u
    ON u.scope_ref=p.full_name OR u.scope_ref=p.catalog || '.' || p.schema
),
work AS (
  SELECT plan_run_id,wave_id, count(CASE WHEN status='FROZEN' AND verified=1 THEN 1 END) AS frozen,
         count(CASE WHEN verified=0 THEN 1 END) AS uncertain
  FROM table_work GROUP BY plan_run_id,wave_id
),
restart AS (
  SELECT p.plan_run_id,p.wave_id,
         max(CASE WHEN l.verified=1 AND p.convert_op IS NOT NULL AND (l.status='FROZEN'
               OR (l.status='UNFROZEN' AND l.restored_cycle=p.conversion_cycle_id
                 AND get_json_object(l.evidence,'$.restore.policy')='prefer_po')) THEN 0 ELSE 1 END) AS missing
  FROM members p LEFT JOIN stream_units t ON p.full_name=t.full_name
  LEFT JOIN proof l ON p.full_name=l.full_name AND l.target_id=t.job_or_pipeline_id
    AND l.origin_workspace=t.actor_workspace_id AND l.op_kind=t.stop_kind
  WHERE p.state IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL')
    AND (p.has_streaming_writer OR p.bucket='streaming' OR t.full_name IS NOT NULL)
  GROUP BY p.plan_run_id,p.wave_id
),"""


def _finish_work(ns, *, share):
    """Mirror recommendations._finish_accounted_for for each explicit obligation.

    08 writes one receipt per share at a common instant, including SUCCESS
    for an unverified re-add. 08b writes one receipt for the table. Action
    completion retains only whole seconds.
    A deliberate, still-current deferral may predate the conversion.
    """
    if share:
        prefix, signal, target = "share", "is_delta_shared", actions.TARGET_SHARE
        kind, event = actions.KIND_RESHARE_D2D, audit.ACTION_RESHARE
        proof = """regexp_like(e.detail,'^re-shared to ([^ ](?:.*[^ ])?) verified=True :: present_in_share=True after re-add to ' || chr(92) || '1$')"""
    else:
        prefix, signal, target = "compat", "needs_compatibility_mode", actions.TARGET_TABLE
        kind, event = actions.KIND_ENABLE_COMPAT, audit.ACTION_ENABLE_COMPAT
        # The verifier checks a comma-separated token, not a substring.
        proof = """e.simultaneous=1
          AND e.detail='Compatibility Mode enabled verified=True :: enabledFormats='
              || chr(39) || split_part(e.detail,chr(39),2) || chr(39)
          AND regexp_like(lower(split_part(e.detail,chr(39),2)), '(^|,)[ \\t\\r\\n]*compatibility[ \\t\\r\\n]*(,|$)')"""
    verified = verifier.resolve_action(kind, True)[1]
    instant = f"CASE WHEN action='{event}' THEN end_time ELSE created_at END"
    return f"""
{prefix}_queue AS (
  SELECT a.*,count(*) OVER (PARTITION BY full_name) AS entries
  FROM {ns}.migration_actions a WHERE action_kind='{kind}'
),
{prefix}_events AS (
  SELECT a.*,rank() OVER (PARTITION BY full_name,action='{event}'
    ORDER BY {instant} DESC NULLS FIRST) AS recency,
    count(*) OVER (PARTITION BY full_name,action='{event}',{instant}) AS simultaneous,
    count(*) OVER (PARTITION BY full_name,action,end_time,detail) AS copies,
    id_count=1 AND trim(audit_id)<>'' AND audit_id=trim(audit_id) AND phase='SUCCESS'
      AND trim(operator)<>'' AND operator=trim(operator) AND error_class IS NULL AND error_message IS NULL AS succeeded
  FROM audited a
  WHERE coalesce(phase,'')<>'SKIPPED' AND (action='{event}' OR
    (action IN ('DEFER_ACTION','REOPEN_ACTION') AND instr(detail,'{kind}|' || full_name || '|-: ')=1))
),
{prefix}_work AS (
  SELECT m.plan_run_id,m.wave_id,
    count(CASE WHEN a.status IN ('OPEN','IN_PROGRESS') THEN 1 END) AS pending,
    min(CASE WHEN a.entries=1 AND a.action_key='{kind}|' || m.full_name || '|-'
      AND a.scope='TABLE' AND a.phase='POST_CONVERT' AND a.target_kind='{target}' AND a.target_id IS NULL
      AND (a.status IN ('OPEN','IN_PROGRESS')
        OR (a.status='DEFERRED' AND instr(a.resolution,'deferred: ')=1 AND substr(a.resolution,11)<>''
          AND NOT regexp_like(substr(a.resolution,11), '^' || chr(92) || 's|' || chr(92) || 's$')
          AND e.simultaneous=1 AND e.action='DEFER_ACTION' AND e.succeeded
          AND e.created_at<=current_timestamp() AND e.detail=a.action_key || ': ' || a.resolution)
        OR (a.status='DONE' AND a.resolution='{verified}' AND e.succeeded AND e.copies=1 AND e.operator=a.completed_by
          AND e.created_at=e.end_time AND e.end_time>m.end_time AND e.end_time<=current_timestamp()
          AND a.completed_at=date_trunc('SECOND',e.end_time)
          AND (e.conversion_cycle_id IS NULL OR e.conversion_cycle_id=m.conversion_cycle_id)
          AND (e.uc_table_id IS NULL OR e.uc_table_id=m.uc_table_id)
          AND (e.plan_run_id IS NULL OR e.plan_run_id=m.convert_plan)
          AND (e.wave_id IS NULL OR e.wave_id=m.convert_wave)
          AND {proof}))
      THEN 1 ELSE 0 END) AS accounted
  FROM members m LEFT JOIN {prefix}_queue a ON a.full_name=m.full_name
  LEFT JOIN {prefix}_events e ON e.full_name=m.full_name AND e.recency=1
    AND ((a.status='DONE' AND e.action='{event}') OR (a.status='DEFERRED' AND e.action<>'{event}'))
  WHERE m.{signal} AND m.state IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL')
  GROUP BY m.plan_run_id,m.wave_id
),"""


def create_bulk_decisions_view_sql(catalog, schema):
    from . import parallelism as pl

    ns = f"{catalog}.{schema}"
    projection = ",\n    ".join(f"{expr} AS {alias}" for expr, alias, _ in pl.WAVE_INPUT_COLUMNS)
    state_columns = ("dry_run_ok", "converting", "converted", "validated", "cleaned",
                     "converted_external", "rolled_back", "blocked", "dropped")
    counts = ",\n    ".join(f"count(CASE WHEN state='{s.upper()}' THEN 1 END) AS {s}" for s in state_columns)
    equal = " AND ".join(f"s.{k}=p.{k}" for k in state_columns)
    valid_counts = " AND ".join(f"s.{k}>=0" for expr, k, typ in pl.WAVE_INPUT_COLUMNS
                                if expr.startswith("s.") and typ == "INT")
    tier = " ".join(f"WHEN '{k}' THEN {v}" for k, v in pl._DEFAULT_TIER_RANK.items())
    # JVM (?U) makes \s Unicode-aware. Python str.strip() also removes U+001C–U+001F.
    whitespace = "'[' || chr(92) || 's' || chr(28) || chr(29) || chr(30) || chr(31) || ']'"
    return f"""CREATE OR REPLACE VIEW {bulk_decisions_view_fqn(catalog, schema)} AS
WITH inventory_input AS ({progress.recommendation_inventory_sql(catalog, schema)}),
manifest_identity AS (
  -- Like recommendations._index, check even dropped and unplanned rows.
  -- Fold only for collision detection; membership joins remain exact.
  SELECT count(*)>0 AND count(DISTINCT nullif(lower(trim(full_name)),''))=count(*)
    AND count(CASE WHEN full_name=catalog || '.' || schema || '.' || table_name
      AND catalog<>'' AND schema<>'' AND table_name<>''
      AND instr(catalog,'.')=0 AND instr(schema,'.')=0 AND instr(table_name,'.')=0
      AND NOT regexp_like(full_name,'(?U)(^|[.])' || {whitespace} || '|' || {whitespace} || '([.]|$)')
      THEN 1 END)=count(*) AS valid
  FROM {ns}.table_manifest
),
{_cycles(ns)}
{_streams(ns)}
members AS (
  SELECT p.plan_run_id,p.wave_id,p.wave_order,p.bucket,p.group_key,p.full_name,p.catalog,p.schema,
    p.planned_table_count,p.wave_seq_in_group,p.wave_count_in_group,p.state,p.operation_id,p.eligibility,
    p.conversion_cycle_id,p.has_streaming_writer,p.is_delta_shared,p.needs_compatibility_mode,p.optimize_run_at,
    CASE WHEN p.streams_known AND p.producers_known THEN NULL
         WHEN p.state IN ('CONVERTED','CONVERTED_EXTERNAL','VALIDATED','CLEANED','DROPPED') THEN 'inactive'
         ELSE 'active' END AS producer_gap,
    c.uc_table_id,c.operation_id AS convert_op,
    c.plan_run_id AS convert_plan,c.wave_id AS convert_wave,c.start_time,c.end_time,
    count(*) OVER (PARTITION BY lower(p.planned_name)) AS copies,
    CASE WHEN p.full_name=p.planned_name AND p.catalog=p.planned_catalog AND p.schema=p.planned_schema
      AND p.has_streaming=(p.bucket='streaming')
      AND (p.group_key=p.catalog OR p.group_key=p.catalog || '.' || p.schema)
      AND p.state IN ({_quoted(audit._TRANSITIONS)}) AND p.eligibility IN ('ELIGIBLE','BLOCKED','NEEDS_REVIEW')
      AND (p.state_revision IS NULL OR p.state_revision>=0)
      AND p.deferred_count=p.valid_deferrals
      AND (p.state NOT IN ('CONVERTED','VALIDATED','CLEANED') OR trim(p.conversion_cycle_id)<>'')
      AND (p.state NOT IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL') OR p.streams_known)
      AND (p.state<>'CONVERTED_EXTERNAL' OR p.table_type='MANAGED')
      AND (p.state NOT IN ('VALIDATED','CLEANED') OR (trim(p.validation_operation_id)<>'' AND p.validation_failed=false
        AND p.validation_cycles=1 AND p.validation_verdicts=1 AND p.validation_successes=1
        AND p.validation_uc_id=c.uc_table_id AND p.validation_conversion_op=c.operation_id))
      THEN 1 ELSE 0 END AS valid_member
  FROM inventory p LEFT JOIN cycles c ON p.full_name=c.full_name AND p.conversion_cycle_id=c.conversion_cycle_id
  WHERE p.planned_name IS NOT NULL OR p.wave_id IS NOT NULL OR p.plan_run_id IS NOT NULL
),
planned AS (
  SELECT plan_run_id,wave_id,count(*) AS members_count,
    min(wave_order) AS first_order,max(wave_order) AS last_order,
    min(group_key) AS first_key,max(group_key) AS last_key,min(bucket) AS first_bucket,max(bucket) AS last_bucket,
    min(planned_table_count) AS min_size,max(planned_table_count) AS max_size,
    count(CASE WHEN copies=1 AND valid_member=1 AND wave_order>=0 AND planned_table_count>0
        AND wave_seq_in_group>0 AND wave_count_in_group>0
        AND trim(group_key)<>'' AND bucket IN ({_quoted(pl._DEFAULT_TIER_RANK)}) THEN 1 END) AS valid_count,
    count(operation_id) AS claimed,
    count(CASE WHEN producer_gap='active' THEN 1 END) AS active_gaps,
    count(CASE WHEN producer_gap='inactive' THEN 1 END) AS inactive_gaps,
    count(CASE WHEN state IN ('DRY_RUN_OK','ROLLED_BACK') AND eligibility<>'ELIGIBLE' THEN 1 END) AS held,
    min(wave_seq_in_group) AS seq,max(wave_seq_in_group) AS last_seq,
    min(wave_count_in_group) AS chunks,max(wave_count_in_group) AS last_chunks,
    count(CASE WHEN state IN ('VALIDATED','CLEANED','CONVERTED_EXTERNAL') AND optimize_run_at IS NULL THEN 1 END) AS optimize,
    {counts}
  FROM members GROUP BY plan_run_id,wave_id
),
ordered AS (
  SELECT p.*,row_number() OVER (ORDER BY first_order)-1 AS expected_order,
    row_number() OVER (PARTITION BY first_key,first_bucket ORDER BY seq) AS expected_seq,
    count(*) OVER (PARTITION BY first_key,first_bucket) AS expected_chunks
  FROM planned p
),
generation AS (
  -- wave_plan is replaced; wave_parallel_groups retains historical generations.
  -- Resolve the pin over the entire plan before counting any group or batch.
  SELECT min(plan_run_id) AS plan_run_id, count(DISTINCT wave_id) AS plan_wave_count
  FROM {ns}.wave_plan
  HAVING count(DISTINCT plan_run_id)=1 AND count(nullif(trim(plan_run_id),''))=count(*)
    AND count(nullif(trim(wave_id),''))=count(*)
),
{_workloads(ns)}
{_finish_work(ns, share=True)}
{_finish_work(ns, share=False)}
action_evidence AS (
  SELECT p.plan_run_id,p.wave_id,count(*) AS n,count(DISTINCT a.action_key) AS unique_actions,
    count(CASE WHEN a.status='DEFERRED' THEN 1 END) AS deferred_count,
    count(CASE WHEN a.action_kind='ENABLE_COMPAT' AND a.status IN ('OPEN','IN_PROGRESS') THEN 1 END) AS open_compat,
    count(CASE WHEN trim(a.action_key)<>'' AND a.scope='TABLE' AND a.catalog=p.catalog AND a.schema=p.schema
      AND a.action_kind IN ({_quoted(actions.ALL_KINDS)})
      AND a.phase IN ('PRE_CONVERT','POST_CONVERT','POST_ROLLBACK')
      AND (a.status IN ('OPEN','IN_PROGRESS','DONE','OBSOLETE')
        OR (a.status='DEFERRED' AND a.phase='POST_CONVERT' AND a.action_kind IN ({_quoted(actions.DEFERRABLE_KINDS)})
            AND trim(a.resolution)<>'')) THEN 1 END) AS valid
  FROM members p JOIN {ns}.migration_actions a ON a.full_name=p.full_name
  GROUP BY p.plan_run_id,p.wave_id
),
waves AS (
  SELECT {projection},
    cp.plan_wave_count, count(*) OVER () AS group_count,
    count(*) OVER (PARTITION BY g.wave_id) AS copies,
    count(*) OVER (PARTITION BY g.batch_id) AS degree,
    coalesce(w.frozen,0) AS frozen, coalesce(w.uncertain,0)+coalesce(r.missing,0) AS uncertain,
    CASE WHEN sh.accounted=0 OR sh.pending>s.open_reshare THEN 1 ELSE 0 END AS missing_reshare,
    -- The wave count also includes actions on members not yet converted.
    CASE WHEN cm.accounted=0 OR (cm.accounted IS NOT NULL AND d.open_compat<>s.open_compat)
         THEN 1 ELSE 0 END AS missing_compat,
    p.active_gaps,p.inactive_gaps,
    p.claimed,p.held,p.optimize,s.blocked,s.dropped,s.deferred_post_convert,
    CASE WHEN trim(g.batch_id)<>'' AND trim(g.wave_id)<>'' AND g.batch_order>=0
      AND NOT regexp_like(g.batch_id || g.wave_id || g.plan_run_id,'[ ,;]')
      AND g.blocked_from_parallel=(g.parallel_degree=1) AND (g.bucket<>'streaming' OR g.parallel_degree=1)
      AND g.table_count=p.members_count AND g.table_count=p.valid_count AND g.table_count=p.min_size AND g.table_count=p.max_size
      AND g.wave_order=p.first_order AND g.wave_order=p.last_order AND g.wave_order=s.wave_order AND g.wave_order=p.expected_order
      AND p.seq=p.last_seq AND p.seq=p.expected_seq AND p.chunks=p.last_chunks AND p.chunks=p.expected_chunks
      AND g.bucket=p.first_bucket AND g.bucket=p.last_bucket AND g.bucket=s.bucket
      AND g.group_key=p.first_key AND g.group_key=p.last_key
      AND s.wave_state=CASE
        WHEN s.total_tables=s.validated+s.cleaned+s.converted_external THEN
          CASE WHEN s.open_post_convert_holding>0 OR p.optimize>0 THEN 'AWAITING_ACTIONS' ELSE 'DONE' END
        WHEN s.total_tables=s.rolled_back THEN 'ROLLED_BACK'
        WHEN s.blocked>0 AND s.converting+s.converted+s.converted_external=0 THEN 'BLOCKED'
        WHEN s.converting+s.converted+s.converted_external+s.validated+s.cleaned>0 THEN 'IN_PROGRESS'
        WHEN s.dry_run_ok>0 AND s.open_pre_convert>0 THEN 'AWAITING_ACTIONS'
        WHEN s.dry_run_ok>0 THEN 'READY' ELSE 'PLANNED' END
      AND NOT coalesce(s.plan_stale,true) AND s.total_tables+s.dropped=g.table_count
      AND {equal}
      AND {valid_counts}
      AND s.open_pre_convert_auto+s.open_pre_convert_manual+s.open_pre_convert_lease_unverified<=s.open_pre_convert
      AND s.open_blocking<=s.open_pre_convert+s.open_post_convert_holding
      AND s.open_reshare+s.open_compat<=s.open_post_convert_holding AND s.open_post_convert_holding<=s.open_post_convert
      AND s.deferred_post_convert=coalesce(d.deferred_count,0)
      AND (d.n IS NULL OR (d.n=d.unique_actions AND d.n=d.valid))
      AND s.fully_migrated=(s.total_tables>0 AND s.total_tables=s.validated+s.cleaned+s.converted_external)
      AND s.optimize_pending=(s.fully_migrated AND p.optimize>0)
      THEN 1 ELSE 0 END AS valid_wave
  FROM {ns}.wave_parallel_groups g JOIN generation cp ON g.plan_run_id=cp.plan_run_id
  LEFT JOIN ordered p ON g.plan_run_id=p.plan_run_id AND g.wave_id=p.wave_id
  LEFT JOIN {ns}.wave_status s ON g.plan_run_id=s.plan_run_id AND g.wave_id=s.wave_id
  LEFT JOIN work w ON g.plan_run_id=w.plan_run_id AND g.wave_id=w.wave_id
  LEFT JOIN restart r ON g.plan_run_id=r.plan_run_id AND g.wave_id=r.wave_id
  LEFT JOIN share_work sh ON g.plan_run_id=sh.plan_run_id AND g.wave_id=sh.wave_id
  LEFT JOIN compat_work cm ON g.plan_run_id=cm.plan_run_id AND g.wave_id=cm.wave_id
  LEFT JOIN action_evidence d ON g.plan_run_id=d.plan_run_id AND g.wave_id=d.wave_id
),
batches AS (
  SELECT plan_run_id,batch_id,min(batch_order) AS batch_order,min(bucket) AS bucket,count(*) AS degree,
    max(CASE WHEN bucket='streaming' OR instr(conflict_reason,'streaming_isolated')>0 THEN 1 ELSE 0 END) AS streaming,
    CASE WHEN min(batch_order)=max(batch_order) AND min(bucket)=max(bucket)
      AND min(CASE WHEN valid_wave=1 AND group_count=plan_wave_count AND copies=1 AND degree=parallel_degree
                   THEN 1 ELSE 0 END)=1 THEN 1 ELSE 0 END AS valid_batch,
    sum(total_tables) AS active_count,sum(validated+cleaned+converted_external) AS finished_count,
    sum(converting+claimed) AS interrupted,sum(held) AS held,sum(blocked) AS blocked,sum(rolled_back) AS rolled_back,
    sum(dry_run_ok) AS ready,sum(converted) AS to_validate,sum(frozen) AS frozen,sum(uncertain) AS uncertain,
    sum(missing_reshare) AS share_gaps,sum(missing_compat) AS compat_gaps,
    sum(active_gaps) AS active_gaps,sum(inactive_gaps) AS inactive_gaps,
    sum(CASE WHEN dry_run_ok>0 THEN open_pre_convert_auto ELSE 0 END) AS freeze_needed,
    sum(CASE WHEN dry_run_ok>0 THEN open_pre_convert ELSE 0 END) AS pre_actions,
    sum(CASE WHEN dry_run_ok>0 THEN open_pre_convert_manual ELSE 0 END) AS manual,
    sum(CASE WHEN dry_run_ok>0 THEN open_lease+open_pre_convert-open_pre_convert_auto-open_pre_convert_manual ELSE 0 END) AS lease,
    sum(open_post_convert_holding-open_reshare-open_compat) AS restart_needed,
    sum(open_reshare) AS reshare,sum(open_compat) AS compat,sum(optimize) AS optimize,
    min(CASE wave_writer_verdict WHEN 'MUST_STOP' THEN 0 WHEN 'WARN_WINDOW' THEN 1
         WHEN 'SAFE_NOW' THEN 3 ELSE 2 END) AS safety,min(wave_next_scheduled_write_at) AS fire
  FROM waves GROUP BY plan_run_id,batch_id
),
checked AS (
  SELECT b.*,i.valid AND min(valid_batch) OVER ()=1 AS complete,
    active_count=finished_count AS validated_all,
    finished_count+to_validate>0 AS started,
    active_count>finished_count+to_validate+ready+rolled_back+blocked AS incomplete
  FROM batches b CROSS JOIN manifest_identity i
),
proposed AS (
  SELECT c.*,
    CASE WHEN interrupted>0 OR held>0 OR blocked>0 OR incomplete THEN NULL
         WHEN rolled_back>0 THEN 'bulk_dry_run'
         WHEN manual>0 THEN NULL
         WHEN freeze_needed>0 THEN 'bulk_freeze'
         WHEN lease>0 THEN 'bulk_lease'
         WHEN ready>0 THEN 'bulk_convert'
         WHEN to_validate>0 THEN 'bulk_validate'
         WHEN NOT validated_all THEN NULL
         WHEN frozen>0 THEN 'bulk_unfreeze'
         WHEN restart_needed>0 THEN NULL
         WHEN reshare>0 THEN 'bulk_reshare'
         WHEN compat>0 THEN 'bulk_compat'
         WHEN optimize>0 THEN 'bulk_optimize'
         ELSE 'bulk_done' END AS candidate
  FROM checked c
),
stage_evidence AS (
  -- Discovery receipts are not prerequisites for validation or restoration.
  -- A later reader decision must never strand an actionable frozen workload.
  SELECT p.*,CASE
    WHEN NOT complete OR uncertain>0 OR share_gaps>0 THEN false
    WHEN candidate IN ('bulk_validate','bulk_unfreeze') THEN true
    WHEN compat_gaps>0 THEN false
    WHEN ready>0 AND (candidate='bulk_convert' OR candidate IS NULL) AND active_gaps+inactive_gaps>0 THEN false
    ELSE true END AS evidence_complete
  FROM proposed p
),
decided AS (
  SELECT e.*,CASE WHEN evidence_complete THEN candidate END AS step FROM stage_evidence e
),
classified AS (
  SELECT d.*,
    CASE WHEN NOT complete THEN 'UNKNOWN' WHEN step IS NULL OR rolled_back>0 THEN 'REVIEW'
         WHEN step='bulk_done' THEN 'FINISHED' ELSE 'ACTIVE' END AS disposition,
    CASE WHEN NOT complete OR blocked>0 OR held>0 OR step IS NULL THEN 'BLOCKED'
         WHEN rolled_back>0 THEN 'ROLLED_BACK' WHEN step='bulk_done' THEN 'DONE'
         WHEN validated_all OR pre_actions>0 THEN 'AWAITING_ACTIONS'
         WHEN NOT started THEN 'READY' ELSE 'IN_PROGRESS' END AS rollup,
    streaming=1 AND step IN ('bulk_convert','bulk_freeze','bulk_lease') AS explicit_start,
    trim(
      CASE WHEN NOT complete THEN 'Incomplete or stale batch evidence. Review the current plan. ' ELSE '' END ||
      CASE WHEN interrupted>0 THEN 'Inspect interrupted CONVERTING or claimed operations before retrying. ' ELSE '' END ||
      CASE WHEN uncertain>0 THEN 'Inspect pending or unverified workload restart evidence. ' ELSE '' END ||
      CASE WHEN share_gaps>0 THEN 'Review missing or unverified D2D re-share evidence. ' ELSE '' END ||
      CASE WHEN compat_gaps>0 THEN 'Review missing or unverified Compatibility Mode decisions. ' ELSE '' END ||
      CASE WHEN ready>0 AND active_gaps>0 THEN 'Missing or inconsistent producer evidence. Re-profile affected external tables before conversion. ' ELSE '' END ||
      CASE WHEN ready>0 AND inactive_gaps>0 THEN 'Review missing workload evidence on migrated or dropped members with the migration owner. ' ELSE '' END ||
      CASE WHEN blocked+held>0 THEN 'Clear blocked or held tables and reassess. ' ELSE '' END ||
      CASE WHEN rolled_back>0 THEN 'Reassess rolled-back tables before conversion. ' ELSE '' END ||
      CASE WHEN incomplete AND interrupted=0 THEN 'Review incomplete dry runs or recovery in progress. ' ELSE '' END ||
      CASE WHEN manual>0 THEN 'Resolve manual pre-convert actions. ' ELSE '' END ||
      CASE WHEN freeze_needed>0 THEN 'Freeze outstanding. ' ELSE '' END ||
      CASE WHEN lease>0 THEN 'Convert permission outstanding. ' ELSE '' END ||
      CASE WHEN to_validate>0 THEN 'Validation is outstanding. ' ELSE '' END ||
      CASE WHEN frozen>0 OR restart_needed>0 THEN 'Workload restart or restore is outstanding. ' ELSE '' END ||
      CASE WHEN streaming=1 AND ready>0 THEN 'Explicitly review an isolated streaming start. '
           WHEN streaming=1 AND coalesce(step,'')<>'bulk_done' THEN 'Streaming wave. ' ELSE '' END ||
      CASE WHEN reshare>0 THEN 'Re-share outstanding. ' ELSE '' END ||
      CASE WHEN compat>0 THEN 'External reader decision outstanding. ' ELSE '' END ||
      CASE WHEN optimize>0 THEN 'Optimization outstanding. ' ELSE '' END
    ) AS reasons
  FROM decided d
),
eligible AS (
  SELECT x.*,
    CASE WHEN disposition='ACTIVE' AND NOT explicit_start AND (degree>1 OR streaming=1)
         THEN CASE WHEN started THEN 0 WHEN rollup='READY' THEN 1 ELSE 2 END ELSE 2 END AS priority
  FROM classified x
),
ranked AS (
  SELECT e.*,row_number() OVER (ORDER BY priority,
      CASE WHEN priority=0 THEN batch_order END,
      CASE bucket {tier} ELSE 99 END,safety DESC,fire DESC NULLS FIRST,batch_order,batch_id) AS position
  FROM eligible e
)
SELECT {', '.join('w.' + alias for _, alias, _ in pl.WAVE_INPUT_COLUMNS)},
  w.blocked,w.dropped,w.deferred_post_convert,w.plan_wave_count,w.group_count,
  'bulk-v1' AS batch_decision_version,current_timestamp() AS batch_as_of,
  b.disposition AS batch_disposition,b.rollup AS batch_rollup,b.step AS batch_next_step,
  b.reasons AS batch_remaining_reasons,b.evidence_complete AS batch_evidence_complete,
  b.disposition='FINISHED' AS batch_plan_finished,b.frozen AS batch_open_freeze,
  coalesce(b.explicit_start,false) AS batch_explicit_start,b.started AS batch_started,
  b.complete AND b.validated_all AS batch_all_validated,
  b.priority<2 AND b.position=1 AS batch_recommended
FROM waves w JOIN ranked b ON w.plan_run_id=b.plan_run_id AND w.batch_id=b.batch_id"""
