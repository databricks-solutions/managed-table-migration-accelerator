"""The freeze_plan_by_scope control view — per-entity planned-freeze rows with a safety class.

Unions the three attribution surfaces (compaction_sources + read/write streaming_plan +
writer_sources) into one per-entity list scoped by catalog/schema, and classifies each row's safety
with a CASE that mirrors freeze_downtime.classify_freeze_entity (the pure source of truth). The app
reads this through app/config/queries/freeze_plan_for_scope.sql; the dashboard and MCP reuse it too.

No Spark at import — this module only builds the DDL string (like progress.create_wave_status_view_sql).
"""
from __future__ import annotations

# Safety-class literals mirror freeze_downtime's constants so the CASE arms below are guaranteed
# to match the pure classifier (asserted by test_freeze_views.test_safety_class_case_mirrors_...).
# Imported at module top (not called at import) so the linter is happy and the f-string resolves.
from migration.freeze_downtime import (
    SAFETY_DOWNTIME as _SAFETY_DOWNTIME,
    SAFETY_MANUAL as _SAFETY_MANUAL,
    SAFETY_SAFE_WINDOW as _SAFETY_SAFE_WINDOW,
    SAFETY_UNKNOWN as _SAFETY_UNKNOWN,
    SAFETY_WONT_RUN as _SAFETY_WONT_RUN,
)

FREEZE_PLAN_BY_SCOPE_VIEW = "freeze_plan_by_scope"


def freeze_plan_by_scope_view_fqn(catalog: str, schema: str) -> str:
    return f"{catalog}.{schema}.{FREEZE_PLAN_BY_SCOPE_VIEW}"


def create_freeze_plan_by_scope_view_sql(catalog: str, schema: str) -> str:
    """Return CREATE OR REPLACE VIEW DDL for freeze_plan_by_scope in <catalog>.<schema>."""
    fqn = freeze_plan_by_scope_view_fqn(catalog, schema)
    cs = f"{catalog}.{schema}.compaction_sources"
    sp = f"{catalog}.{schema}.streaming_plan"
    tm = f"{catalog}.{schema}.table_manifest"
    aq = f"{catalog}.{schema}.action_queue_open"
    ws = f"{catalog}.{schema}.writer_sources"
    return f"""
CREATE OR REPLACE VIEW {fqn} AS
WITH compaction_actor AS (
  SELECT
    c.catalog AS scope_catalog,
    c.schema  AS scope_schema,
    c.full_name,
    CASE
      WHEN upper(c.actor_kind) = 'PREDICTIVE_OPTIMIZATION' THEN 'PO'
      WHEN upper(c.actor_kind) = 'JOB' THEN 'COMPACTION_JOB'
      WHEN upper(c.actor_kind) IN ('NOTEBOOK','USER') THEN 'MANUAL_COMPACTION'
      ELSE 'UNKNOWN_COMPACTION'
    END AS entity_kind,
    c.actor_id AS entity_id,
    c.actor_name AS entity_name,
    CASE WHEN upper(c.actor_kind) IN ('JOB','PIPELINE') THEN upper(c.actor_kind)
         ELSE 'NONE' END AS action_target_kind,
    CASE
      WHEN upper(c.actor_kind) = 'PREDICTIVE_OPTIMIZATION' THEN 'DISABLE_PO'
      WHEN upper(c.actor_kind) = 'JOB' AND trim(c.actor_id) <> '' THEN 'PAUSE_JOB'
      ELSE NULL
    END AS op_kind,
    c.next_scheduled_run_at,
    c.is_recurring,
    -- mirrors freeze_downtime.classify_freeze_entity for FREEZE_COMPACTION
    CASE
      WHEN upper(c.actor_kind) = 'PREDICTIVE_OPTIMIZATION' THEN '{_SAFETY_WONT_RUN}'
      WHEN upper(c.actor_kind) = 'JOB' AND trim(c.actor_id) <> '' THEN '{_SAFETY_SAFE_WINDOW}'
      WHEN upper(c.actor_kind) IN ('NOTEBOOK','USER') THEN '{_SAFETY_MANUAL}'
      ELSE '{_SAFETY_UNKNOWN}'
    END AS safety_class,
    upper(coalesce(c.operation_class, 'COMPACTION')) AS operation_class
  FROM {cs} c
  WHERE upper(coalesce(c.operation_class, 'COMPACTION')) IN ('COMPACTION','VACUUM')
),
-- compaction_sources has one row per actor per operation_class: a job that runs both OPTIMIZE
-- and VACUUM on a table must still appear once in the freeze plan.
compaction AS (
  SELECT
    scope_catalog, scope_schema, full_name, entity_kind, entity_id,
    max(entity_name) AS entity_name,
    action_target_kind,
    op_kind,
    max(next_scheduled_run_at) AS next_scheduled_run_at,
    bool_or(is_recurring) AS is_recurring,
    safety_class,
    concat_ws(',', array_sort(collect_set(operation_class))) AS operation_classes
  FROM compaction_actor
  -- USER actors have a NULL actor_id, so the name is their only distinguishing key.
  GROUP BY scope_catalog, scope_schema, full_name, entity_kind, entity_id,
           coalesce(entity_id, entity_name), action_target_kind, op_kind, safety_class
),
streams AS (
  SELECT
    m.catalog AS scope_catalog,
    m.schema  AS scope_schema,
    s.full_name,
    CASE WHEN upper(s.type) = 'DLT' THEN 'PIPELINE' ELSE 'STREAM' END AS entity_kind,
    s.job_or_pipeline_id AS entity_id,
    s.job_or_pipeline_id AS entity_name,
    CASE WHEN upper(s.type) = 'DLT' THEN 'PIPELINE' ELSE 'JOB' END AS action_target_kind,
    CASE
      WHEN coalesce(trim(s.job_or_pipeline_id), '') = '' OR coalesce(trim(s.actor_workspace_id), '') = '' THEN NULL
      WHEN upper(s.type) = 'DLT' AND upper(s.entity_type) IN ('PIPELINE','DLT_PIPELINE','LAKEFLOW_PIPELINE','DLT')
        THEN 'STOP_PIPELINE'
      WHEN upper(s.type) = 'STRUCTURED_STREAMING' AND upper(s.entity_type) IN ('JOB','WORKFLOW')
        THEN 'STOP_STREAM_JOB'
    END AS op_kind,
    CAST(NULL AS TIMESTAMP) AS next_scheduled_run_at,
    CAST(NULL AS BOOLEAN) AS is_recurring,
    '{_SAFETY_DOWNTIME}' AS safety_class,         -- streams are always downtime-until-unfreeze
    CAST(NULL AS STRING) AS operation_classes
  FROM {sp} s
  JOIN {tm} m ON m.full_name = s.full_name
  WHERE upper(s.role) IN ('READ','WRITE')
),
writers AS (
  SELECT
    w.catalog AS scope_catalog,
    w.schema  AS scope_schema,
    w.full_name,
    CASE
      WHEN upper(w.writer_class) IN ('SCHEDULED_JOB','EVENT_JOB') THEN 'WRITER_JOB'
      ELSE 'ADHOC_WRITER'
    END AS entity_kind,
    w.entity_id,
    w.entity_id AS entity_name,
    'JOB' AS action_target_kind,
    CASE
      WHEN upper(w.writer_class) IN ('SCHEDULED_JOB','EVENT_JOB') AND upper(w.entity_type) IN ('JOB','WORKFLOW')
           AND trim(w.entity_id) <> '' AND trim(w.actor_workspace_id) <> '' THEN 'PAUSE_WRITER_JOB'
      ELSE NULL
    END AS op_kind,
    w.next_scheduled_run_at,
    CAST(NULL AS BOOLEAN) AS is_recurring,
    -- mirrors freeze_downtime.classify_freeze_entity for STOP_WRITER_JOB
    CASE
      WHEN upper(w.writer_class) = 'EVENT_JOB' THEN '{_SAFETY_DOWNTIME}'
      WHEN upper(w.writer_class) = 'SCHEDULED_JOB' THEN '{_SAFETY_SAFE_WINDOW}'
      WHEN upper(w.writer_class) IN ('NOTEBOOK','USER','EXTERNAL') THEN '{_SAFETY_MANUAL}'
      ELSE '{_SAFETY_UNKNOWN}'
    END AS safety_class,
    CAST(NULL AS STRING) AS operation_classes
  FROM {ws} w
  -- Only the same table, workspace AND namespace can suppress a duplicate.
  -- Maintenance exclusions are producer-owned: history alone has no workspace id.
  WHERE NOT EXISTS (
      SELECT 1 FROM {sp} sx
      WHERE sx.full_name = w.full_name
        AND upper(sx.role) = 'WRITE'
        AND sx.job_or_pipeline_id = w.entity_id
        AND trim(w.actor_workspace_id) <> '' AND sx.actor_workspace_id = w.actor_workspace_id
        AND ((upper(sx.type) = 'STRUCTURED_STREAMING' AND upper(sx.entity_type) IN ('JOB','WORKFLOW')
              AND upper(w.entity_type) IN ('JOB','WORKFLOW'))
          OR (upper(sx.type) = 'DLT' AND upper(w.entity_type) IN ('PIPELINE','DLT_PIPELINE','LAKEFLOW_PIPELINE','DLT')
              AND upper(sx.entity_type) IN ('PIPELINE','DLT_PIPELINE','LAKEFLOW_PIPELINE','DLT')))
    )
),
unioned AS (
  SELECT * FROM compaction
  UNION ALL
  SELECT * FROM streams
  UNION ALL
  SELECT * FROM writers
)
SELECT
  u.scope_catalog,
  u.scope_schema,
  u.full_name,
  u.entity_kind,
  u.entity_id,
  u.entity_name,
  u.op_kind,
  u.next_scheduled_run_at,
  CASE WHEN u.op_kind IS NULL AND u.safety_class <> '{_SAFETY_MANUAL}'
       THEN '{_SAFETY_UNKNOWN}' ELSE u.safety_class END AS safety_class,
  u.is_recurring,
  u.operation_classes,
  CASE WHEN a.action_kind IS NOT NULL THEN true ELSE false END AS has_open_freeze_action
FROM unioned u
LEFT JOIN (
  SELECT DISTINCT catalog, schema, scope, full_name, action_kind, target_kind, target_id
  FROM {aq}
  WHERE phase = 'PRE_CONVERT'
    AND action_kind IN ('FREEZE_COMPACTION','STOP_STREAM','STOP_WRITER_JOB')
) a ON a.catalog = u.scope_catalog AND a.schema = u.scope_schema AND (
  (u.entity_kind = 'PO' AND a.scope = 'SCHEMA' AND a.full_name IS NULL
    AND a.action_kind = 'FREEZE_COMPACTION' AND a.target_kind = 'NONE' AND a.target_id IS NULL)
  OR (u.entity_kind NOT IN ('PO','ADHOC_WRITER') AND a.scope = 'TABLE' AND a.full_name = u.full_name
    AND a.target_id <=> CASE WHEN u.entity_kind IN ('STREAM','PIPELINE') AND u.op_kind IS NULL
                            THEN NULL ELSE u.entity_id END
    AND a.action_kind = CASE WHEN u.entity_kind IN ('STREAM','PIPELINE') THEN 'STOP_STREAM'
                             WHEN u.entity_kind IN ('WRITER_JOB','ADHOC_WRITER') THEN 'STOP_WRITER_JOB'
                             ELSE 'FREEZE_COMPACTION' END
    AND a.target_kind = CASE WHEN u.entity_kind IN ('STREAM','PIPELINE') AND u.op_kind IS NULL
                             THEN 'NONE' ELSE u.action_target_kind END)
)
""".strip()
