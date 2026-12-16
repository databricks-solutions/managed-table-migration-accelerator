import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { copyViolations, lengthViolations } from '../../lib/copyRules.pure';
import { ExpandedMembers, SubmittedLookup, TablesPage } from './TablesPage';
import { TABLE_COPY } from './tableCopy';
import { readGroups } from './tableLookup.pure';

const query = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/useMigrationQuery', () => ({ useMigrationQuery: query }));
vi.mock('@databricks/appkit-ui/react', () => ({
  Card: 'section', CardContent: 'div', CardTitle: 'h2', CardDescription: 'p', CardHeader: 'header',
  Input: 'input', Button: 'button', Skeleton: 'span', cn: () => '',
}));
vi.mock('../../components/InfoHint', () => ({ InfoHint: () => null, InfoCard: () => null }));

const summary = {
  plan_run_id: 'p+1', wave_id: 'w&2', group_key: 'c.s', bucket: 'pilot',
  total_tables: 2, dropped: '0', membership_complete: true, plan_stale: false,
};
const match = {
  full_name: 'c.s.t', scope_count: '1', state: 'DRY_RUN_OK', eligibility: 'ELIGIBLE', blockers: null,
  current_plan_run_id: 'p+1', plan_run_id: 'p+1', wave_id: 'w&2', bucket: 'pilot', wave_member_count: '2',
  producer_evidence_ok: true, operation_id: null,
};
const member = { ...match, catalog: 'c', schema: 's', table_name: 't', drift_kind: null, bucket_would_change: false };
const second = { ...member, table_name: 'u', full_name: 'c.s.u', state: 'CONVERTING' };
const unplanned = { ...match, plan_run_id: null, wave_id: null, bucket: null, wave_member_count: null, producer_evidence_ok: null };
const marker = (value: string) => ({ __sql_type: 'STRING', value });
const fetchMock = vi.fn();
const ok = (data: unknown) => ({ data, loading: false, error: null });
const render = (node: React.ReactNode, url = '/tables') =>
  renderToStaticMarkup(<MemoryRouter initialEntries={[url]}>{node}</MemoryRouter>);
function lookup(data: unknown, patch = {}) {
  query.mockReturnValueOnce({ ...ok(data), ...patch });
  return render(<SubmittedLookup submitted=" c.s.t " groups={readGroups([summary])} />);
}

beforeEach(() => {
  query.mockReset().mockReturnValue(ok([summary]));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('reads only summaries on entry, even with URL pins, and exposes keyboard controls and held tables', () => {
  const html = render(<TablesPage />, '/tables?table=c.s.link&plan=p%2B1&wave=w%262&target_full_name=c.s.link');
  expect(query.mock.calls).toStrictEqual([['wave_plan_status', {}]]);
  expect(html).toContain('Find a table by full name');
  expect(html).toMatch(/<form\b/);
  expect(html).toMatch(/<label[^>]*for="([^"]+)"[^>]*>.*?<\/label>.*?<input[^>]*id="\1"/s);
  expect(html).toMatch(/<button[^>]*type="submit"/);
  expect(html).toContain('Planned groups');
  expect(html).toContain('href="/blocked?table=c.s.link"');
  expect(html.match(/c\.s\.link/g)).toHaveLength(1);
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toMatch(/\/convert|confirm_|\/jobs|fromPlan|fromWave/);
});

it('keeps an incoming group on the route to held tables without running a lookup', () => {
  const html = render(<TablesPage />, '/tables?fromPlan=p&fromWave=w&fromFocus=c.s&table=c.s.t');
  expect(html).toContain('href="/blocked?fromPlan=p&amp;fromWave=w&amp;fromFocus=c.s&amp;table=c.s.t"');
  expect(query.mock.calls).toStrictEqual([['wave_plan_status', {}]]);
  expect(html).not.toContain('value="c.s.t"');
});

it('keeps the finder available without a usable group list and never substitutes a retained summary', () => {
  for (const result of [ok([summary, summary]), { ...ok([summary]), error: 'unavailable' },
    { ...ok([summary]), loading: true }, ok([{ ...summary, plan_stale: true }])]) {
    query.mockReturnValueOnce(result);
    const html = render(<TablesPage />);
    expect(html).toContain('Find a table by full name');
    expect(html).not.toMatch(/aria-expanded|\/waves\?/);
  }
  expect(query.mock.calls).toStrictEqual(Array.from({ length: 4 }, () => ['wave_plan_status', {}]));
});

it('never runs invalid submissions, and sends exactly four real SQL markers for the submitted name', () => {
  for (const submitted of ['', 'c.s', 'c.s.*']) {
    expect(render(<SubmittedLookup submitted={submitted} groups={null} />)).toContain('catalog.schema.table');
  }
  expect(query).not.toHaveBeenCalled();
  const html = lookup([match]);
  expect(query.mock.calls).toStrictEqual([['preflight_scope', {
    target_full_name: marker('c.s.t'), target_catalog: marker(''), target_schema: marker(''), target_wave_id: marker(''),
  }]]);
  expect(html).toContain('c.s.t');
  expect(html).toContain('DRY_RUN_OK');
  expect(html).toMatch(/1 other table/);
  expect(html).toContain('href="/waves?plan=p%2B1&amp;wave=w%262&amp;table=c.s.t"');
  expect(html).toContain('href="/runs?fromPlan=p%2B1&amp;fromWave=w%262&amp;table=c.s.t"');
  expect(html).not.toMatch(/ready to convert|<button|\/jobs|\/convert/i);
});

it('keeps errors, missing results, older names, ambiguous results and stale plans distinct', () => {
  expect(lookup([])).toMatch(/not found/i);
  expect(lookup([match, match])).toMatch(/ambiguous/i);
  expect(lookup([{ ...match, scope_count: '2' }])).toMatch(/ambiguous/i);
  for (const patch of [{ error: 'denied' }, { errorCode: 'SCHEMA_STALE' }, { loading: undefined }, { data: null }]) {
    const html = lookup([match], patch);
    expect(html).toMatch(/lookup is unavailable/i);
    expect(html).not.toMatch(/DRY_RUN_OK|not found|\/waves\?/i);
  }
  const loading = lookup([match], { loading: true });
  expect(loading).not.toMatch(/DRY_RUN_OK|not found|\/waves\?/i);
  const wrong = lookup([{ ...match, full_name: 'c.s.previous' }]);
  expect(wrong).not.toMatch(/previous|DRY_RUN_OK|\/waves\?/);
  const stale = lookup([{ ...match, current_plan_run_id: 'new' }]);
  expect(stale).toMatch(/cannot verify.*group/i);
  expect(stale).toContain('Conversion may affect other tables');
  expect(stale).not.toContain('/waves?');
  expect(stale).toContain('href="/runs?table=c.s.t"');
  expect(stale).not.toMatch(/fromPlan|fromWave/);
});

it('does not treat an in-plan blocker as an assessment hold or a dropped record as active', () => {
  const blocked = lookup([{ ...match, state: 'BLOCKED', blockers: 'no_managed_location', producer_evidence_ok: false }]);
  expect(blocked).toContain('No managed storage location');
  expect(blocked).toContain('href="/runbook?fromPlan=p%2B1&amp;fromWave=w%262&amp;table=c.s.t"');
  expect(blocked).toContain('could not be verified');
  expect(blocked).not.toContain('href="/blocked');
  const gone = lookup([{ ...unplanned, state: 'DROPPED', eligibility: 'BLOCKED' }]);
  expect(gone).not.toMatch(/held for review/i);
});

it('shows held and unplanned results, outside conversions, dropped records and unresolved operations', () => {
  const held = lookup([{ ...unplanned, eligibility: 'NEEDS_REVIEW', blockers: 'non_delta_format,unknown_reason' }]);
  expect(held).toMatch(/held for review/i);
  expect(held).toContain('unknown_reason');
  expect(held).toContain('href="/blocked?table=c.s.t"');
  const outside = lookup([{ ...unplanned, state: 'CONVERTED_EXTERNAL' }]);
  const dropped = lookup([{ ...unplanned, state: 'DROPPED' }]);
  expect(outside).toMatch(/converted outside/i);
  expect(dropped).toMatch(/dropped/i);
  const pending = lookup([{ ...unplanned, operation_id: 'rollback:1', state: 'ROLLING_BACK' }]);
  expect(pending).toMatch(/inspect activity/i);
  const other = lookup([unplanned]);
  expect(other).toMatch(/not in the plan/i);
  for (const html of [held, outside, dropped, pending, other]) {
    expect(html).not.toMatch(/\/waves\?|\/convert|\/jobs/);
  }
  const validated = lookup([{ ...match, state: 'VALIDATED' }]);
  expect(validated).toContain('href="/convert?fromPlan=p%2B1&amp;fromWave=w%262&amp;table=c.s.t"');
  expect(validated).not.toMatch(/rollback available|restart verified|all done/i);
});

it('fetches only the opened group, withholding a failed, clipped, or mismatched list', () => {
  const group = readGroups([summary])![0];
  const expand = (data: unknown, patch = {}) => {
    query.mockReturnValueOnce({ ...ok(data), ...patch });
    return render(<ExpandedMembers group={group} />);
  };
  const html = expand([member, second]);
  expect(html).toMatch(/<p role="status"[^>]*>2 tables · w&amp;2<\/p>.*<ul/);
  expect(query.mock.calls).toStrictEqual([['wave_members', { wave_id: marker('w&2') }]]);
  expect(html).toContain('c.s.u');
  expect(html).toContain('CONVERTING');
  expect(html).toContain('href="/waves?plan=p%2B1&amp;wave=w%262"');
  expect(html).toContain('href="/runs?fromPlan=p%2B1&amp;fromWave=w%262"');
  for (const bad of [expand([member]), expand([member, { ...second, plan_run_id: 'new' }]),
    expand([member, second], { errorCode: 'DENIED' }), expand([member, second], { loading: true })]) {
    expect(bad).not.toMatch(/c\.s\.u|\/waves\?/);
  }
});

it('highlights a linked name in a browsed group without submitting a lookup or hiding siblings', () => {
  query.mockReturnValueOnce(ok([member, second]));
  const html = render(<ExpandedMembers group={readGroups([summary])![0]} />, '/tables?table=c.s.u');
  expect(html).toMatch(/<mark[^>]*>c\.s\.u<\/mark>/);
  expect(html).toContain('c.s.t');
  expect(query.mock.calls).toStrictEqual([['wave_members', { wave_id: marker('w&2') }]]);
});

it('keeps the table copy ready for the central review sheet', () => {
  for (const [kind, entries] of [
    ['title', [TABLE_COPY.groups.title, ...Object.values(TABLE_COPY.labels)]],
    ['subtitle', [TABLE_COPY.groups.subtitle]],
    ['helper', Object.values(TABLE_COPY.hints)],
    ['dialog', Object.values(TABLE_COPY.messages)],
  ] as const) {
    for (const text of entries) expect([...copyViolations(text), ...lengthViolations(text, kind)], text).toEqual([]);
  }
});
