import { z } from 'zod';
import { reviewPin, waveSelection, type WaveSelection } from '../../lib/reviewScope.pure';
import { count } from '../overview/remainingWork.pure';

/** Empty markers are wildcards in preflight_scope. Only the exact-name marker is ever populated. */
export function lookupParams(fullName: string) {
  const name = fullName.trim();
  const parts = name.split('.');
  if (parts.length !== 3 || parts.some((p) => !p || p.trim() !== p)
    || /[*?%,;\\/\p{Cc}\p{Cs}]/u.test(name)) return null;
  return { target_full_name: name, target_catalog: '', target_schema: '', target_wave_id: '' };
}

export type Group = WaveSelection & { group_key: string; size: number; dropped: number; stale: boolean };

function isRows(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every((r) => r !== null && typeof r === 'object' && !Array.isArray(r));
}

/** wave_plan_status is a single current snapshot. A reused wave ID alone is not a pin. */
export function readGroups(rows: unknown): Group[] | null {
  if (!isRows(rows)) return null;
  const groups: Group[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const pin = waveSelection(row.plan_run_id, row.wave_id, row.bucket);
    if (!pin || seen.has(pin.wave_id) || pin.plan_run_id !== rows[0].plan_run_id
      || typeof row.group_key !== 'string' || !row.group_key.trim()) return null;
    const total = count(row.total_tables);
    const dropped = count(row.dropped);
    // The summary omits dropped tables from total_tables; both detail queries include them.
    if (total === null || dropped === null || !count(total + dropped)) return null;
    seen.add(pin.wave_id);
    groups.push({
      ...pin, group_key: row.group_key, size: total + dropped, dropped,
      stale: row.membership_complete !== true || row.plan_stale !== false,
    });
  }
  return groups;
}

const table = z.object({
  full_name: z.string(),
  state: z.enum(['DISCOVERED', 'ASSESSED', 'ELIGIBLE', 'BLOCKED', 'DRY_RUN_OK', 'CONVERTING',
    'CONVERTED', 'VALIDATED', 'ROLLING_BACK', 'ROLLED_BACK', 'CLEANED', 'CONVERTED_EXTERNAL', 'DROPPED']),
  eligibility: z.enum(['ELIGIBLE', 'BLOCKED', 'NEEDS_REVIEW']).nullable(),
  operation_id: z.string().nullable(),
});
const detail = table.extend({
  blockers: z.string().nullable(),
  producer_evidence_ok: z.boolean().nullable(),
});

type Lookup =
  | { kind: 'missing' | 'ambiguous' | 'unavailable' }
  | { kind: 'found'; row: z.infer<typeof detail>; group: Group | null; unplanned: boolean };

function belongsTo(fullName: string, group: Group) {
  const [catalog, schema] = fullName.split('.');
  return group.group_key === catalog || group.group_key === `${catalog}.${schema}`;
}

/** A unique table may still have no trustworthy group. Never promote it to a wave review. */
export function readLookup(fullName: string, rows: unknown, groups: readonly Group[] | null): Lookup {
  if (!isRows(rows)) return { kind: 'unavailable' };
  if (!rows.length) return { kind: 'missing' };
  const [raw] = rows;
  const scope = count(raw.scope_count);
  if (rows.length !== 1 || (scope !== null && scope > 1)) return { kind: 'ambiguous' };
  const row = detail.safeParse(raw).data;
  if (!row || scope !== 1 || row.full_name !== fullName) return { kind: 'unavailable' };

  const { plan_run_id: plan, wave_id: wave, bucket, wave_member_count: size, current_plan_run_id: current } = raw;
  const unplanned = plan === null && wave === null && bucket === null && size === null
    && (current === null || (typeof current === 'string' && !!current.trim()))
    && (!groups?.length || groups[0].plan_run_id === current);
  const matches = groups?.filter((g) => g.plan_run_id === plan && g.wave_id === wave) ?? [];
  const [group] = matches;
  const linked = reviewPin(plan, wave, current, matches.length) && !group.stale
    && bucket === group.bucket && count(size) === group.size && belongsTo(fullName, group);
  return { kind: 'found', row, group: linked ? group : null, unplanned };
}

/** Browsing includes interrupted and dropped records. Missing joins, duplicates or capped
 * reads invalidate the entire list, rather than presenting the first page as the group. */
export function readMembers(group: Group, rows: unknown) {
  if (group.stale || !isRows(rows) || rows.length !== group.size) return null;
  const members: z.infer<typeof table>[] = [];
  const names = new Set<string>();
  let dropped = 0;
  for (const raw of rows) {
    const row = table.safeParse(raw).data;
    if (!row || raw.plan_run_id !== group.plan_run_id || raw.wave_id !== group.wave_id
      || raw.bucket !== group.bucket || count(raw.wave_member_count) !== group.size
      || raw.drift_kind !== null || (raw.bucket_would_change !== false && raw.bucket_would_change !== null)
      || names.has(row.full_name)
      || !belongsTo(row.full_name, group)) return null;
    const parts = row.full_name.split('.');
    if (parts.length !== 3 || parts.some((part) => !part || part.trim() !== part)
      || raw.catalog !== parts[0] || raw.schema !== parts[1]
      || (typeof raw.table_name !== 'string' && typeof raw.table_name !== 'boolean')
      || String(raw.table_name) !== parts[2]) return null;
    if (row.state === 'DROPPED') dropped++;
    names.add(row.full_name);
    members.push(row);
  }
  return dropped === group.dropped ? members : null;
}
