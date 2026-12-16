import { reviewPin, waveSelection } from '../../lib/reviewScope.pure';
import { parseValidateScope } from '../../lib/validateScope.pure';
import { count } from './remainingWork.pure';

type Selection = { plan_run_id: unknown; wave_id: unknown; bucket: unknown; group_key: unknown };
type Summary = Selection & {
  membership_complete: unknown; plan_stale: unknown; claimed: unknown; converting: unknown;
  rolling_back: unknown; total_tables: unknown; dropped: unknown; schema_count: unknown;
  dry_run_ok: unknown; converted: unknown; validated: unknown; cleaned: unknown;
  converted_external: unknown; remaining_tables: unknown;
};

export function currentPlanId(plans: readonly { plan_run_id: string }[] | null | undefined) {
  return plans?.length === 1 ? plans[0]?.plan_run_id ?? null : null;
}

/** A link narrows the finder, never the review. An explicit plan survives a reused wave ID. */
export function matchesWaveLink(query: URLSearchParams, row: Pick<Selection, 'plan_run_id' | 'wave_id'>) {
  const plans = [...query.getAll('plan'), ...query.getAll('plan_run_id')];
  const waves = query.getAll('wave');
  return (!plans.length || (plans.length === 1 && plans[0] === row.plan_run_id))
    && (!waves.length || (waves.length === 1 && waves[0] === row.wave_id));
}

/** A unique summary is only an entry point. The dialog independently reviews membership,
 * revision, ownership, impact and the server's proposed action at the time of review. */
export function guidedConvertScope<T extends Summary>(
  selected: Selection, current: unknown, rows: readonly T[] | null | undefined,
): T | null {
  if (!rows || rows.some((r) => !r || r.plan_run_id !== current)) return null;
  const { plan_run_id, wave_id, bucket, group_key } = selected;
  const matches = rows.filter((r) => r.plan_run_id === plan_run_id && r.wave_id === wave_id);
  if (!reviewPin(plan_run_id, wave_id, current, matches.length) || !waveSelection(plan_run_id, wave_id, bucket)) return null;
  const [wave] = matches;
  if (wave.bucket !== bucket || wave.group_key !== group_key || typeof group_key !== 'string'
    || !literalGroup(group_key) || count(wave.dropped) === null || !count(wave.schema_count)
    || wave.membership_complete !== true || wave.plan_stale !== false
    || count(wave.claimed) !== 0 || count(wave.converting) !== 0 || count(wave.rolling_back) !== 0) return null;
  return wave;
}

/** Label for the read-only review, not a count to submit or confirmation evidence. */
export function reviewCount(wave: {
  dry_run_ok: unknown; total_tables: unknown; remaining_tables: unknown; wave_state: unknown; dropped: unknown;
}): number | null {
  const n = count(wave.dry_run_ok);
  const remaining = count(wave.remaining_tables);
  const total = count(wave.total_tables);
  return typeof wave.wave_state === 'string' && ['READY', 'IN_PROGRESS', 'AWAITING_ACTIONS'].includes(wave.wave_state)
    && n !== null && n > 0 && remaining !== null && total !== null && n <= remaining && remaining <= total ? n : null;
}

export type SchemaCheck = {
  label: string;
  campaign: string | null;
  params: { catalog_filter: string; schema_filter: string };
};

function literalGroup(value: string) {
  const parts = value.split('.');
  return parts.length <= 2 && !/[*?%\\,;\p{Cc}\p{Cs}]/u.test(value)
    && parts.every((part) => !!part && part === part.trim());
}

/** 03 and non-bulk 05 use LIKE(pattern.replace('*', '%')). Escape literal underscores.
 * 10 uses the same unescaped input for both LIKE and exact group lookup, so a name
 * containing '_' can only be checked via the separate dry run, not campaign. */
export function exactSchemaScope(selector: unknown): SchemaCheck | null {
  if (typeof selector !== 'string' || !literalGroup(selector)) return null;
  const { catalog_filter, schema_filter } = parseValidateScope(selector).params;
  if (!catalog_filter || !schema_filter) return null;
  return {
    label: selector,
    campaign: selector.includes('_') ? null : selector,
    params: { catalog_filter: catalog_filter.replaceAll('_', '\\_'), schema_filter: schema_filter.replaceAll('_', '\\_') },
  };
}

type Member = {
  plan_run_id: unknown; wave_id: unknown; bucket: unknown; wave_member_count: unknown;
  full_name: string; catalog: string; schema: string; table_name: string;
  operation_id: unknown; state: unknown; state_revision: unknown;
};

const idleStates = new Set([
  'DISCOVERED', 'ASSESSED', 'ELIGIBLE', 'BLOCKED', 'DRY_RUN_OK', 'CONVERTED', 'VALIDATED',
  'CONVERTED_EXTERNAL', 'CLEANED', 'ROLLED_BACK', 'DROPPED',
]);

/** Use the complete, same-generation roster to list *individual* schema checks and
 * bound the freeze display. Never turn a failed, ambiguous or capped read into all schemas. */
export function memberScopes(wave: Summary, members: readonly Member[] | null | undefined): SchemaCheck[] | null {
  const total = count(wave.total_tables);
  const dropped = count(wave.dropped);
  if (!members?.length || total === null || dropped === null || members.length !== total + dropped) return null;
  const tables = new Set<string>();
  const schemas = new Set<string>();
  const active = new Map<string, SchemaCheck>();
  const states = new Map<string, number>();
  for (const m of members) {
    if (!m || m.plan_run_id !== wave.plan_run_id || m.wave_id !== wave.wave_id || m.bucket !== wave.bucket
      || count(m.wave_member_count) !== members.length || tables.has(m.full_name) || m.operation_id !== null
      || typeof m.state !== 'string' || !idleStates.has(m.state)
      || (m.state_revision !== null && (typeof m.state_revision !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(m.state_revision)))
      || !m.catalog || !m.schema || !m.table_name || m.full_name !== `${m.catalog}.${m.schema}.${m.table_name}`) return null;
    const schema = exactSchemaScope(`${m.catalog}.${m.schema}`);
    if (!schema || (wave.group_key !== schema.label && wave.group_key !== m.catalog)) return null;
    tables.add(m.full_name);
    schemas.add(schema.label);
    states.set(m.state, (states.get(m.state) ?? 0) + 1);
    if (m.state !== 'DROPPED') active.set(schema.label, schema);
  }
  // Never e.g. offer restart using an older CONVERTED roster under a new dry-run summary.
  for (const field of ['dropped', 'dry_run_ok', 'converted', 'converted_external', 'validated', 'cleaned'] as const) {
    if (count(wave[field]) !== (states.get(field.toUpperCase()) ?? 0)) return null;
  }
  const migrated = ['CONVERTED', 'CONVERTED_EXTERNAL', 'VALIDATED', 'CLEANED']
    .reduce((sum, state) => sum + (states.get(state) ?? 0), 0);
  return total - migrated === count(wave.remaining_tables) && schemas.size === count(wave.schema_count)
    ? [...active.values()] : null;
}
