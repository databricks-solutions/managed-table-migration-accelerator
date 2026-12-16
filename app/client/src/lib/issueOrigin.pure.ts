import { reviewPin } from './reviewScope.pure';
import { WORKSTREAM_COPY } from './sectionCopy';

/** Display context only. Never use these values as query markers or job parameters. */
export type IssueOrigin = { plan?: string; wave?: string; focus?: string; table?: string };

const destinations = new Set([
  '/blocked', '/freeze', '/runs', '/runbook', '/convert', '/waves', '/overview', '/coverage',
  '/settings', '/tables', '/workstreams', ...Object.keys(WORKSTREAM_COPY).map((key) => `/workstreams/${key}`),
]);
const viewFilters = new Set(['scope', 'focus', 'plan', 'plan_run_id', 'wave', 'bucket', 'streaming']);
const fields = [
  ['plan', 'fromPlan'], ['wave', 'fromWave'], ['focus', 'fromFocus'], ['table', 'table'],
] as const;

export function isIssuePath(path: string): boolean {
  return destinations.has(path);
}

function exact(key: keyof IssueOrigin, value: string | undefined): value is string {
  if (typeof value !== 'string' || !value || value.trim() !== value || /[\p{Cc}\p{Cs}]/u.test(value)) return false;
  if (key === 'plan' || key === 'wave') return !/[\s,;]/u.test(value);
  const parts = value.split('.');
  return (key === 'table' ? parts.length === 3 : parts.length <= 2)
    && parts.every((part) => !!part && part.trim() === part && !/[*\\/]/.test(part));
}

/** No fallback to the destination's plan, wave or focus, even for a partial link. */
export function parseIssueOrigin(search: URLSearchParams): IssueOrigin {
  const origin: IssueOrigin = {};
  for (const [key, param] of fields) {
    const values = search.getAll(param);
    if (values.length === 1 && exact(key, values[0])) origin[key] = values[0];
  }
  return origin;
}

export function issueHref(to: string, origin: IssueOrigin): string {
  // Check the literal path before URL normalization (including dot segments).
  const [path] = to.split(/[?#]/, 1);
  if (!isIssuePath(path)) return '/overview';
  const { searchParams, hash } = new URL(to, 'https://app.invalid');
  const query = new URLSearchParams();
  for (const [key, value] of searchParams) {
    if (viewFilters.has(key)) query.append(key, value);
  }
  for (const [key, param] of fields) {
    const value = origin[key];
    if (exact(key, value)) query.set(param, value);
  }
  return `${path}${query.size ? `?${query}` : ''}${hash}`;
}

type Plan = { plan_run_id: string };
type Group = Plan & { wave_id: string; membership_complete?: boolean; plan_stale?: boolean };

function isList<T>(value: readonly T[] | null | undefined): value is readonly T[] {
  return Array.isArray(value);
}

/** wave_plan_status checks the full roster on the server. No member lookup or
 * eligibility test here: even an interrupted group can be inspected. */
export function issueReturnHref(
  origin: IssueOrigin, plans: readonly Plan[] | null | undefined, rows: readonly Group[] | null | undefined,
): string | null {
  const current = isList(plans) && plans.length === 1 ? plans[0]?.plan_run_id : null;
  if (!current || !isList(rows) || rows.some((row) => row?.plan_run_id !== current)) return null;
  const matches = rows.filter((row) => row.wave_id === origin.wave);
  const pin = reviewPin(origin.plan, origin.wave, current, matches.length);
  if (!pin || matches[0].membership_complete !== true || matches[0].plan_stale !== false) return null;
  const query = new URLSearchParams({ plan: pin.plan_run_id, wave: pin.wave_id });
  if (exact('focus', origin.focus)) query.set('focus', origin.focus);
  return `/waves?${query}`;
}
