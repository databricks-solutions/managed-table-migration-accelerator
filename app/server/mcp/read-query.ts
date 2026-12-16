import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';
import { appSdk, contextWarehouseId, requireSucceeded } from '../sdk/workspace.js';
import { resolveMigrationCatalog, resolveMigrationSchema } from '../config/catalog.js';
import { rollbackImpactArgs } from '../jobs/job-params.js';
import { MAX_RECEIPT_ROWS } from './runReceipts.pure.js';

export const MAX_ROWS = 500; // control tables are small; cap defensively
// Match reviewed_scope._read_rows. One extra row distinguishes overflow from a complete review.
export const MAX_REVIEW_ROWS = 10_000;

function loadQuery(name: string): string {
  const rel = `config/queries/${name}.sql`;
  const here = dirname(fileURLToPath(import.meta.url)); // dist/... or server/mcp
  for (const p of [resolvePath(here, '../../', rel), resolvePath(here, '../../../', rel), resolvePath(process.cwd(), rel)]) {
    try { const sql = readFileSync(p, 'utf8'); if (sql.trim()) return sql; } catch { /* next */ }
  }
  throw new Error(`Query not found: ${name}`);
}

/** Param names the .sql declares via `-- @param <name> …`, so we bind only what it uses
 *  (an unreferenced bound param errors in the SQL statement API). */
export function declaredParams(sql: string): Set<string> {
  const out = new Set<string>();
  for (const m of sql.matchAll(/^\s*--\s*@param\s+(\w+)/gm)) out.add(m[1]);
  return out;
}

/** Resolve the STRING parameters to bind: scope_* default to '' (wildcard) and bind only when
 *  the query declares them; caller `extra` overrides the scope defaults; control-plane
 *  catalog/schema/refresh_token are server-owned and spread LAST so a caller can never override
 *  them. Pure — unit-tested in read-query.test.ts. */
export function resolveControlParams(
  declared: Set<string>,
  extra: Record<string, string>,
  catalog: string,
  schema: string,
): { name: string; value: string; type: 'STRING' }[] {
  const all: Record<string, string> = {
    scope_catalog: '',
    scope_schema: '',
    ...extra,
    catalog,
    schema,
    refresh_token: 'mcp',
  };
  return Object.entries(all)
    .filter(([k]) => declared.has(k))
    .map(([name, value]) => ({ name, value, type: 'STRING' as const }));
}

/** Apply the preflight pin in SQL before the statement row limit. Keep the shared
 * AppKit query unchanged for unpinned reads: @param defaults aren't runtime bindings.
 * Only the local query text is embedded; both values use statement parameters. */
export function scopedControlSql(name: string, sql: string, extra: Record<string, string>): string {
  if (name === 'wave_parallel_groups' && ('scope_batch_id' in extra || 'scope_plan_run_id' in extra)) {
    if (!extra.scope_plan_run_id?.trim() || !extra.scope_batch_id?.trim()) throw new Error('Incomplete batch scope');
    return `-- @param scope_plan_run_id STRING
-- @param scope_batch_id STRING
SELECT batches.* FROM (
${sql}
) batches
WHERE batches.plan_run_id = :scope_plan_run_id AND batches.batch_id = :scope_batch_id`;
  }
  if (name === 'freeze_ledger_open' && ('scope_plan_run_id' in extra || 'scope_batch_id' in extra)) {
    const focused = 'scope_batch_id' in extra;
    if (!extra.scope_plan_run_id?.trim() || (focused && !extra.scope_batch_id.trim())) throw new Error('Incomplete ledger scope');
    // Only the rollup's real, applied records are relevant. Do not load evidence blobs
    // or consume the bound on a different generation, an unrelated batch or a preview.
    return `-- @param scope_plan_run_id STRING
${focused ? '-- @param scope_batch_id STRING' : ''}
SELECT l.plan_run_id, l.wave_id, l.status, l.dry_run, COUNT(*) OVER () AS review_count
FROM (
${sql}
) l
WHERE l.plan_run_id = :scope_plan_run_id AND l.status = 'FROZEN' AND l.dry_run = false
  AND EXISTS (
    SELECT 1 FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_parallel_groups') g
    WHERE g.plan_run_id = l.plan_run_id AND g.wave_id = l.wave_id
      ${focused ? 'AND g.batch_id = :scope_batch_id' : ''}
  )`;
  }
  if (name === 'convert_authority_for_wave' && 'scope_plan_run_id' in extra) {
    if (!extra.scope_plan_run_id?.trim() || !extra.wave_id?.trim()) throw new Error('Incomplete authority scope');
    return `-- @param scope_plan_run_id STRING
SELECT a.* FROM (
${sql}
) a WHERE a.plan_run_id = :scope_plan_run_id`;
  }
  // One bounded result for ALL batch waves, including those no longer actionable.
  // Keep the ordinary single-wave query independent of the bulk control table.
  if (name === 'preflight_scope' && ('scope_batch_id' in extra || 'scope_plan_run_id' in extra)) {
    if (!extra.scope_plan_run_id?.trim() || !extra.scope_batch_id?.trim()) throw new Error('Incomplete batch scope');
    return `-- @param scope_plan_run_id STRING
-- @param scope_batch_id STRING
SELECT members.*, g.batch_id, COUNT(*) OVER () AS batch_member_count
FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_parallel_groups') g
LEFT JOIN (
${sql}
) members
  ON g.plan_run_id = members.plan_run_id AND g.wave_id = members.wave_id
WHERE g.plan_run_id = :scope_plan_run_id AND g.batch_id = :scope_batch_id`;
  }
  if (!['wave_gate_latest', 'wave_plan_status', 'action_queue_open', 'blocked_and_review', 'writer_sources'].includes(name)
    || !('scope_plan_run_id' in extra || 'scope_wave_id' in extra)) return sql;
  if (!extra.scope_plan_run_id?.trim() || !extra.scope_wave_id?.trim()) throw new Error('Incomplete gate scope');
  if (name === 'wave_gate_latest' || name === 'wave_plan_status') return `-- @param scope_plan_run_id STRING
-- @param scope_wave_id STRING
SELECT gates.* FROM (
${sql}
) gates
WHERE gates.plan_run_id = :scope_plan_run_id AND gates.wave_id = :scope_wave_id`;
  // Actions may predate the plan. Match the exact table, or a schema-scoped
  // action on any member schema, never the action's historical wave id.
  const schemaAction = name === 'action_queue_open'
    ? "OR (detail.scope = 'SCHEMA' AND detail.`catalog` = p.`catalog` AND detail.`schema` = p.`schema`)"
    : '';
  return `-- @param scope_plan_run_id STRING
-- @param scope_wave_id STRING
SELECT detail.*, COUNT(*) OVER () AS review_count FROM (
${sql}
) detail
WHERE EXISTS (
  SELECT 1 FROM IDENTIFIER(:catalog || '.' || :schema || '.wave_plan') p
  WHERE p.plan_run_id = :scope_plan_run_id AND p.wave_id = :scope_wave_id
    AND (detail.full_name = p.full_name ${schemaAction})
)`;
}

/** Run a config/queries/<name>.sql as the App SP. catalog/schema are server-injected, never
 *  from the caller. `extra` is caller-supplied filters (e.g. wave_id) — bound only if declared. */
export async function runControlQuery(name: string, extra: Record<string, string> = {}): Promise<Record<string, unknown>[]> {
  const rollback = name === 'rollback_impact';
  const receipts = name === 'run_receipts';
  // The unused half of the selector and the operation must be bound explicitly.
  // AppKit @param defaults are not applied by the statement execution API.
  const inputs = rollback ? {
    full_name: '', plan_run_id: '', wave_id: '', recover_operation_id: '', ...rollbackImpactArgs.parse(extra),
  } : extra;
  const base = loadQuery(name);
  const sql = scopedControlSql(name, base, extra);
  // Only pinned review statements can use the larger budget. Ordinary MCP
  // rows, schema browsing and even a full estate rollup retain the 500-row cap.
  const pinned = receipts || rollback || sql !== base || (name === 'preflight_scope' && !!extra.target_wave_id?.trim());
  const review = pinned || ['current_plan', 'wave_parallel_groups', 'preflight_scope'].includes(name);
  const reviewLimit = receipts ? MAX_RECEIPT_ROWS : MAX_REVIEW_ROWS;
  const rowLimit = pinned ? reviewLimit + 1 : MAX_ROWS;
  const declared = declaredParams(sql);
  if (receipts && !['workspace_id', 'job_id', 'job_run_id', 'repair_count', 'stage']
    .every((key) => declared.has(key) && extra[key]?.trim())) {
    throw new Error('Incomplete receipt identity.');
  }
  if (rollback && !['catalog', 'schema', 'refresh_token', ...Object.keys(inputs)].every((key) => declared.has(key))) {
    throw new Error('Incomplete rollback impact parameter contract.');
  }

  const parameters = resolveControlParams(
    declared,
    inputs,
    resolveMigrationCatalog(),
    resolveMigrationSchema(),
  );

  const warehouseId = await contextWarehouseId();
  if (!warehouseId) throw new Error('No SQL warehouse configured');

  const resp = requireSucceeded(await appSdk().executeStatement({
    warehouse_id: warehouseId,
    statement: sql,
    parameters,
    wait_timeout: '45s',
    on_wait_timeout: 'CANCEL',
    row_limit: rowLimit,
  }));
  // Do not lose conflicting evidence when projecting named columns into objects.
  const ambiguous = (rollback || receipts) && (resp.truncated !== false || resp.columns.some((c) => !c)
    || new Set(resp.columns).size !== resp.columns.length || resp.rows.some((r) => r.length !== resp.columns.length));
  if (review && (resp.rows.length > reviewLimit || resp.truncated === true || ambiguous)) {
    throw new Error(`Incomplete or truncated ${name} review (limit ${pinned ? reviewLimit : MAX_ROWS} rows).`);
  }
  return resp.rows.map((r) => Object.fromEntries(resp.columns.map((c, idx) => [c || `col${idx}`, r[idx]])));
}
