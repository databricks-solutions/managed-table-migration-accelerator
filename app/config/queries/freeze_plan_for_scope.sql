-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param refresh_token STRING
-- @param scope_catalog STRING
-- @param scope_schema STRING
SELECT
  scope_catalog,
  scope_schema,
  full_name,
  entity_kind,
  entity_id,
  entity_name,
  CASE WHEN op_kind <> 'DISABLE_PO' AND coalesce(trim(entity_id), '') = '' THEN NULL
       ELSE op_kind END AS op_kind,
  next_scheduled_run_at,
  CASE WHEN safety_class = 'MANUAL' THEN 'MANUAL'
       WHEN op_kind IS NULL OR (op_kind <> 'DISABLE_PO' AND coalesce(trim(entity_id), '') = '')
         THEN 'UNKNOWN'
       ELSE coalesce(safety_class, 'UNKNOWN') END AS safety_class,
  is_recurring,
  operation_classes,
  has_open_freeze_action
FROM IDENTIFIER(:catalog || '.' || :schema || '.freeze_plan_by_scope')
WHERE :refresh_token IS NOT NULL  -- cache-bust (always true)
  AND scope_catalog = :scope_catalog
  AND scope_schema = :scope_schema
ORDER BY safety_class DESC, entity_kind, entity_name
