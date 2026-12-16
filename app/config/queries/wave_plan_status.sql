-- @param catalog STRING = main
-- @param schema STRING = migration
-- @param refresh_token STRING
-- @param scope_catalog STRING =
-- @param scope_schema STRING =
-- One row per wave: wave_status (progress + open-action rollups) enriched with the
-- planning fields the view lacks, pulled from wave_plan deduped to wave grain.
WITH manifest_names AS (
  -- Check the entire inventory, including unplanned and dropped names, before scoping.
  SELECT full_name, catalog, `schema`, table_name,
    -- Python str.strip() whitespace in UTF-8 hex. Plain SQL TRIM misses tabs, NBSP,
    -- etc. Check only component edges: internal spaces are part of the identity.
    ' 09 0A 0B 0C 0D 1C 1D 1E 1F 20 C285 C2A0 E19A80 E28080 E28081 E28082 E28083 E28084 E28085 '
      || 'E28086 E28087 E28088 E28089 E2808A E280A8 E280A9 E280AF E2819F E38080 ' AS whitespace
  FROM IDENTIFIER(:catalog || '.' || :schema || '.table_manifest')
), inventory AS (
  SELECT COUNT(*) > 0 AND COUNT(DISTINCT CASE
    WHEN HEX(full_name) = HEX(catalog || '.' || `schema` || '.' || table_name)
      AND catalog <> '' AND `schema` <> '' AND table_name <> ''
      AND INSTR(catalog, '.') = 0 AND INSTR(`schema`, '.') = 0 AND INSTR(table_name, '.') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(catalog, 1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(catalog, -1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(`schema`, 1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(`schema`, -1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(table_name, 1, 1)) || ' ') = 0
      AND INSTR(whitespace, ' ' || HEX(SUBSTR(table_name, -1, 1)) || ' ') = 0
    THEN LOWER(full_name) END) = COUNT(*) AS identities_complete
  FROM manifest_names
), plan_members AS (
  -- Count assignments across waves before a schema filter or MCP pin hides a sibling.
  SELECT plan_run_id, wave_id, group_key, full_name, planned_table_count, bucket,
    planned_window, blast_radius, planned_total_bytes, catalog, `schema`,
    COUNT(*) OVER (PARTITION BY LOWER(full_name)) AS assignments
  FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan')
)
SELECT
  s.plan_run_id,
  s.wave_id,
  s.wave_order,
  s.bucket,
  s.wave_label,
  s.recommended_warehouse,
  s.recommended_cores,
  s.total_tables,
  s.dry_run_ok,
  s.converting,
  p.rolling_back,
  p.claimed,
  i.identities_complete AND p.membership_complete AND p.dropped_count = s.dropped
    AND p.member_count = s.total_tables + s.dropped AS membership_complete,
  s.converted,
  s.converted_external,
  s.validated,
  s.cleaned,
  s.blocked,
  s.rolled_back,
  s.dropped,
  s.open_actions,
  s.open_blocking,
  s.open_pre_convert,
  -- Leases 03d applied but could not verify (IN_PROGRESS LEASE_OWNERSHIP): the Next convert card
  -- says "re-run the lease" for these instead of the generic open-actions line.
  s.open_pre_convert_lease_unverified,
  s.open_post_convert,
  s.open_reshare,
  s.open_compat,
  -- Finish-step inputs (M3): the Waves fully-migrated branch mirrors conductor.post_convert_step
  -- from these (finishScope.pure.ts waveFinishStep). deferred_post_convert / po_declined_tables are
  -- display-only (never in wave_state).
  s.open_post_convert_holding,
  s.deferred_post_convert,
  s.fully_migrated,
  s.optimize_pending,
  s.po_declined_tables,
  s.ready_now_count,
  s.remaining_tables,
  s.wave_state,
  -- ADVISORY per-wave writer-schedule rollup (min-rank member verdict; progress.py). Feeds the
  -- Convert-Gate advisory badge ("Scheduled write approaching" for WARN_WINDOW). PRESENTATION
  -- ONLY — WRITER_STOP_COVERAGE remains the sole convert authority; this never gates.
  s.wave_writer_verdict,
  s.flags_outranking,
  s.plan_stale,
  p.planned_window,
  -- blast_radius is a PER-TABLE planning score; MAX gives the worst table in the wave,
  -- NOT the wave's blast radius. Named max_blast_radius so no screen mislabels it.
  p.max_blast_radius,
  p.planned_total_bytes,
  -- group_key is wave-constant by construction ("catalog.schema OR catalog" grouping
  -- key), correct at both wave grains. schema_count says whether scope-by-schema even
  -- applies: =1 means the wave is one schema (group_key IS that schema); >1 means the
  -- wave spans schemas (coarse wave_grain) and scope-by-schema does not apply — the
  -- preview says so rather than guessing. NOT MAX(schema), which would silently pick one.
  p.group_key,
  p.wave_schema,
  p.schema_count
FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_status') s
CROSS JOIN inventory i
LEFT JOIN (
  SELECT
    w.plan_run_id,
    w.wave_id,
    COUNT(*) AS member_count,
    COUNT(CASE WHEN m.state = 'DROPPED' THEN 1 END) AS dropped_count,
    COUNT(m.operation_id) AS claimed,
    COUNT(CASE WHEN m.state = 'ROLLING_BACK' THEN 1 END) AS rolling_back,
    -- Do not treat an orphan, duplicate join or mixed group as a valid wave pin.
    MAX(w.assignments) = 1 AND COUNT(m.state) = COUNT(*) AND COUNT(DISTINCT w.full_name) = COUNT(*)
      AND COUNT(w.planned_table_count) = COUNT(*) AND MIN(w.planned_table_count) = COUNT(*)
      AND MAX(w.planned_table_count) = COUNT(*) AND COUNT(w.group_key) = COUNT(*)
      AND COUNT(DISTINCT w.group_key) = 1 AND COUNT(w.bucket) = COUNT(*)
      AND COUNT(DISTINCT w.bucket) = 1
      -- The plan's own catalog/schema must match byte-for-byte; group_key is the catalog or catalog.schema.
      AND COUNT(CASE WHEN HEX(w.catalog) = HEX(m.catalog) AND HEX(w.`schema`) = HEX(m.`schema`)
        AND (HEX(w.group_key) = HEX(m.catalog) OR HEX(w.group_key) = HEX(m.catalog || '.' || m.`schema`))
        THEN 1 END) = COUNT(*) AS membership_complete,
    -- planned_window and planned_total_bytes are wave-level values repeated on every
    -- member row (planned_window confirmed wave-constant), so MAX returns the wave's value.
    MAX(w.planned_window) AS planned_window,
    MAX(w.blast_radius) AS max_blast_radius,
    MAX(w.planned_total_bytes) AS planned_total_bytes,
    MAX(w.group_key) AS group_key,
    -- The wave's actual schema. Correct when schema_count = 1 (every default-grain wave,
    -- including the pilot, whose group_key is its real catalog.schema since T14. A legacy plan
    -- written before T14 with the literal "pilot" now fails membership_complete: replan). Display-only: used to group
    -- the board by schema; NOT a selector (convert still scopes by group_key).
    MAX(w.`schema`) AS wave_schema,
    COUNT(DISTINCT w.`schema`) AS schema_count
  FROM plan_members w
  LEFT JOIN IDENTIFIER(:catalog || '.' || :schema || '.table_manifest') m
    ON w.full_name = m.full_name AND HEX(w.full_name) = HEX(m.full_name)
  GROUP BY w.plan_run_id, w.wave_id
) p
  ON s.plan_run_id = p.plan_run_id AND s.wave_id = p.wave_id
WHERE :refresh_token IS NOT NULL  -- cache-bust (always true)
  -- Scope filter: return waves that CONTAIN the requested schema/catalog. wave_status has no
  -- catalog/schema, so test membership against wave_plan (which does). Empty '' = no filter.
  AND (
    (:scope_catalog = '' AND :scope_schema = '')
    OR EXISTS (
      SELECT 1
      FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan') wsp
      WHERE wsp.plan_run_id = s.plan_run_id
        AND wsp.wave_id = s.wave_id
        AND (:scope_catalog = '' OR wsp.`catalog` = :scope_catalog)
        AND (:scope_schema  = '' OR wsp.`schema`  = :scope_schema)
    )
  )
  -- No plan filter: exactly one plan_run_id exists in wave_plan (and wave_status), so
  -- scoping is unnecessary. Still VALIDATE singularity and fail closed with a diagnostic
  -- if the snapshot is invalid — a blank board would hide the problem, not surface it.
  AND (
    SELECT CASE
             WHEN COUNT(DISTINCT plan_run_id) = 1 AND COUNT(NULLIF(TRIM(plan_run_id), '')) = COUNT(*) THEN MAX(plan_run_id)
             ELSE raise_error('Invalid plan snapshot: ' || CAST(COUNT(DISTINCT plan_run_id) AS STRING) || ' plans found in wave_plan')
           END
    FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan')
  ) IS NOT NULL
ORDER BY s.wave_order
