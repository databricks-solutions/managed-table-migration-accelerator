import type { ComponentProps, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WaveMembers, WavesPage } from './WavesPage';

const mock = vi.hoisted(() => ({
  reads: new Map<string, unknown>(),
  query: vi.fn<(key: string) => void>(),
  replan: vi.fn<(props: unknown) => void>(),
  review: vi.fn<(props: unknown) => void>(),
  finish: vi.fn<(kind: string, scope: unknown) => void>(),
  check: vi.fn<(alias: string, params: unknown) => void>(),
  post: vi.fn(),
  narrow: false,
  publication: vi.fn<() => unknown>(),
}));

vi.mock('../../hooks/useMigrationQuery', () => ({
  useMigrationQuery: (key: string) => {
    mock.query(key);
    return mock.reads.get(key) ?? { data: [], loading: false, error: null };
  },
}));
vi.mock('../../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({ runs: [] }) }));
vi.mock('@databricks/appkit-ui/js', () => ({ sql: { string: String } }));
vi.mock('@databricks/appkit-ui/react', () => {
  const slot = ({ children }: { children: ReactNode }) => children;
  return { Card: slot, CardContent: slot, Badge: slot };
});
vi.mock('../../components/SectionHeader', () => ({
  SectionHeader: ({ copy, actions, children }: { copy: { title: string }; actions: ReactNode; children: ReactNode }) =>
    <>{copy.title}{children}{actions}</>,
}));
vi.mock('../../components/DataSurface', () => ({
  DataSurface: ({ result, emptyDescription, children }: {
    result: { data: unknown[] }; emptyDescription: string; children: (rows: unknown[]) => ReactNode;
  }) => result.data.length ? children(result.data) : emptyDescription,
}));
vi.mock('../../components/Primer', () => ({ Primer: () => null }));
vi.mock('../../components/InfoHint', () => ({ InfoHint: () => null }));
vi.mock('../../components/PagedTable', () => ({
  PagedTable: ({ columns, rows, renderCard }: {
    columns: { render: (row: unknown) => ReactNode }[]; rows: { full_name: string }[];
    renderCard?: (row: unknown) => ReactNode;
  }) => <>{rows.map((row) => <div key={row.full_name}>
    {mock.narrow ? renderCard?.(row) : columns[0].render(row)}
  </div>)}</>,
}));
vi.mock('../../components/LocationPlanForScope', () => ({ LocationPlanForScope: () => null }));
vi.mock('../../components/ReplanDialog', () => ({ ReplanDialog: (props: unknown) => { mock.replan(props); return null; } }));
vi.mock('../../components/ConvertGateDialog', () => ({ ConvertGateDialog: (props: unknown) => { mock.review(props); return null; } }));
vi.mock('../../components/JobTriggerDialog', () => ({
  JobTriggerDialog: ({ alias, params }: { alias: string; params: unknown }) => { mock.check(alias, params); return null; },
}));
vi.mock('../../components/FinishStepCta', () => ({
  FinishStepCta: ({ kind, scope }: { kind: string; scope: unknown }) => { mock.finish(kind, scope); return null; },
}));
vi.mock('../overview/OverviewEvidence', () => ({
  OverviewEvidence: ({ children }: { children: (value: unknown) => ReactNode }) => {
    const publication = mock.publication();
    return publication ? children(publication) : null;
  },
}));

type Wave = ComponentProps<typeof WaveMembers>['wave'];
const wave = {
  plan_run_id: 'p', wave_id: 'w', group_key: 'c.s', bucket: 'pilot', wave_label: 'Pilot', wave_state: 'READY',
  wave_schema: 's', schema_count: 1, membership_complete: true, plan_stale: false, total_tables: 1,
  planned_window: 'low blast radius — safe to convert during business hours',
  dry_run_ok: 1, remaining_tables: 1, blocked: 0, dropped: 0, claimed: 0, rolling_back: 0, converting: 0,
  converted: 0, converted_external: 0, validated: 0, cleaned: 0, open_blocking: 0,
} as Wave;
const member = {
  plan_run_id: 'p', wave_id: 'w', bucket: 'pilot', catalog: 'c', schema: 's', table_name: 't',
  full_name: 'c.s.t', state: 'DRY_RUN_OK', operation_id: null, state_revision: '9', wave_member_count: 1,
};
const validated = { ...wave, wave_state: 'AWAITING_ACTIONS', dry_run_ok: 0, remaining_tables: 0, validated: 1,
  fully_migrated: true, optimize_pending: true, open_reshare: 0, open_compat: 0, open_post_convert_holding: 0 };
const ok = (key: string, data: unknown[]) => mock.reads.set(key, { data, loading: false, error: null });
const render = (node: ReactNode = <WavesPage />, url = '/waves') =>
  renderToStaticMarkup(<MemoryRouter initialEntries={[url]}>{node}</MemoryRouter>);
const expand = (selected: Wave, rows = [selected], busy = false) =>
  render(<WaveMembers wave={selected} rows={rows} current="p" busy={busy} />);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', mock.post);
  mock.reads.clear();
  mock.narrow = false;
  mock.publication.mockReset();
  ok('current_plan', [{ plan_run_id: 'p' }]);
  ok('wave_plan_status', [wave]);
  ok('wave_members', [member]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(mock.post).not.toHaveBeenCalled();
});

it('lists available groups without picking a winner, issuing commands or declaring readiness', () => {
  const html = render();
  expect(html).toMatch(/<h[1-6][^>]*>Available groups<\/h[1-6]>/);
  expect(html).toContain('href="/overview"');
  expect(html).toContain('Select w');
  expect(html).not.toMatch(/recommended next|lowest-order|safe to convert|\bREADY\b|bundle run|confirm_/i);
  expect(mock.query).not.toHaveBeenCalledWith('wave_members');
  expect(mock.review).not.toHaveBeenCalled();
  expect(mock.check).not.toHaveBeenCalled();
  expect(mock.replan).toHaveBeenCalledWith({ planRunId: 'p', convertingActive: false });
});

it('identifies outstanding grants without telling the operator to repeat a job', () => {
  const html = expand({ ...wave, open_blocking: 2, open_pre_convert_lease_unverified: 1 });
  expect(html).toContain('1 unverified permission grant');
  expect(html).toContain('href="/workstreams/ownership?fromPlan=p&amp;fromWave=w"');
  expect(html).not.toMatch(/re-run|no-op|lowest-order/i);
});

it('connects each collapsed group to its panel without fetching detail', () => {
  const html = render();
  expect(html).toMatch(/aria-expanded="false" aria-controls="([^"]+)".*id="\1" hidden=""/);
  expect(mock.query).not.toHaveBeenCalledWith('wave_members');
});

it('preserves the full name, copy control and labelled facts in the narrow member card', () => {
  const table_name = 'identifier'.repeat(22);
  const full_name = `c.s.${table_name}`;
  ok('wave_members', [{ ...member, table_name, full_name, size_band: 'large', est_data_copy_minutes: 123 }]);
  mock.narrow = true;
  const html = expand(wave);
  expect(html).toContain(full_name);
  expect(html).toMatch(/aria-label="[^"]*Copy[^"]*identifier/i);
  expect(html).toMatch(/<dt[^>]*>State.*DRY_RUN_OK.*Size.*large.*Copy est.*123 min.*Downstream.*Writers.*Flags/);
  expect(mock.query.mock.calls).toEqual([['wave_members']]);
});

it('preserves a returned focus and explicit streaming filters without changing the wave review', () => {
  const returned = render(<WavesPage />, '/waves?plan=p&wave=w&focus=c.s');
  expect(returned).toContain('href="/overview?focus=c.s&amp;fromPlan=p&amp;fromWave=w&amp;fromFocus=c.s"');
  expect(returned).toContain('href="/runs?fromPlan=p&amp;fromWave=w&amp;fromFocus=c.s"');
  expect(mock.query).not.toHaveBeenCalledWith('wave_members');
  const streaming = { ...wave, bucket: 'streaming' };
  ok('wave_members', [{ ...member, bucket: 'streaming' }]);
  const html = render(<WaveMembers wave={streaming} rows={[streaming]} current="p" busy={false} />,
    '/waves?plan=p&wave=w&focus=c.s&table=c.s.t&confirm_execute=true');
  const query = 'plan=p&amp;wave=w&amp;fromPlan=p&amp;fromWave=w&amp;fromFocus=c.s&amp;table=c.s.t';
  expect(html).toContain(`href="/workstreams/streaming?${query}"`);
  expect(html).toContain(`href="/convert?${query}"`);
  expect(html).not.toContain('confirm_execute');
  expect(mock.check).toHaveBeenCalledWith('dry_run', { catalog_filter: 'c', schema_filter: 's' });
  expect(mock.review.mock.calls).toStrictEqual([
    [{ planRunId: 'p', waveId: 'w', bucket: 'streaming', count: 1, triggerSize: 'sm' }],
  ]);
});

it('marks only an exact member name and keeps the full roster and live review independent of the origin', () => {
  const selected = { ...wave, total_tables: 2, dry_run_ok: 2, remaining_tables: 2 };
  ok('wave_members', [{ ...member, wave_member_count: 2 },
    { ...member, wave_member_count: 2, table_name: 't2', full_name: 'c.s.t2' }]);
  const html = render(<WaveMembers wave={selected} rows={[selected]} current="p" busy={false} />,
    '/waves?fromPlan=older&fromWave=another&fromFocus=elsewhere&table=c.s.t');
  expect(html).toMatch(/<mark[^>]*>c\.s\.t<\/mark>/);
  expect(html).toContain('c.s.t2');
  expect(html.match(/<mark\b/g)).toHaveLength(1);
  expect(mock.review.mock.calls).toStrictEqual([
    [{ planRunId: 'p', waveId: 'w', bucket: 'pilot', count: 2, triggerSize: 'sm' }],
  ]);
});

it('shows recorded table facts, not completion, even for a DONE plan row', () => {
  ok('wave_plan_status', [{ ...validated, wave_state: 'DONE', optimize_pending: false }]);
  const html = render();
  expect(html).toContain('1 validated');
  expect(html).toContain('0 left to convert');
  expect(html).not.toMatch(/\bDONE\b|complete|restarted|all clear/i);
  ok('wave_plan_status', [{ ...wave, wave_state: 'IN_PROGRESS', dry_run_ok: 0, converted: 1, remaining_tables: 0 }]);
  expect(render()).toContain('1 awaiting validation');
});

it('does not prescribe planning on an empty read or replace a stale link with another group', () => {
  ok('wave_plan_status', []);
  expect(render()).not.toMatch(/run the wave planner/i);
  ok('wave_plan_status', [wave]);
  const stale = render(<WavesPage />, '/waves?plan=old&wave=w');
  expect(stale).toContain('Cannot verify this selection');
  expect(stale).not.toContain('Select w');
  expect(mock.replan).not.toHaveBeenCalled();
  expect(mock.review).not.toHaveBeenCalled();
});

it('keeps hidden active groups in the replan guard and exact selection in review', () => {
  const other = { ...wave, wave_id: 'other', claimed: 1 };
  ok('wave_plan_status', [other, wave]);
  const html = render(<WavesPage />, '/waves?plan=p&wave=w');
  expect(html).not.toContain('Select other');
  expect(mock.replan).toHaveBeenCalledWith({ planRunId: 'p', convertingActive: true });
  expand(wave, [other, wave]);
  expand(wave, [wave, wave]);
  expand(wave, [wave], true);
  expect(mock.review.mock.calls).toStrictEqual([
    [{ planRunId: 'p', waveId: 'w', bucket: 'pilot', count: 1, triggerSize: 'sm' }],
  ]);
  expect(mock.check).toHaveBeenCalledWith('dry_run', { catalog_filter: 'c', schema_filter: 's' });
});

it('refuses a retained member read that has not settled successfully', () => {
  for (const patch of [{ loading: undefined }, { errorCode: 'NOT_PROVISIONED' }]) {
    mock.reads.set('wave_members', { data: [member], loading: false, error: null, ...patch });
    expect(expand(wave)).toContain('Review plan');
  }
  expect(mock.check).not.toHaveBeenCalled();
  expect(mock.review).not.toHaveBeenCalled();
});

it('keeps optimization review pinned to the matching published decision, never counts alone', () => {
  ok('wave_members', [{ ...member, state: 'VALIDATED' }]);
  const row = { plan_run_id: 'p', next_wave_id: 'w', next_bucket: 'pilot', next_group_key: 'c.s',
    next_step_kind: 'optimize', exact_command: 'OLD UNSAFE COMMAND' };
  const decision = { disposition: 'ACTIVE', reasons: ['OPTIMIZE'] };
  for (const publication of [null, { decision, row: { ...row, next_wave_id: 'sibling' } },
    { decision, row: { ...row, plan_run_id: 'old' } }, { decision: { ...decision, disposition: 'REVIEW' }, row },
    { decision: { ...decision, reasons: ['PENDING_RESTART', 'OPTIMIZE'] }, row }]) {
    mock.publication.mockReturnValue(publication);
    expect(expand(validated)).toContain('/overview?focus=c.s');
  }
  expect(mock.finish).not.toHaveBeenCalled();
  mock.publication.mockReturnValue({ decision, row });
  const html = expand(validated);
  expect(html).toContain('Review optimization');
  expect(html).not.toMatch(/OLD UNSAFE COMMAND|all done|restarted/i);
  expect(mock.finish).toHaveBeenCalledWith('optimize', expect.objectContaining({
    grain: 'wave', params: { plan_run_id: 'p', wave_id: 'w' },
  }));
  expect(mock.review).not.toHaveBeenCalled();
});

it('routes restarts through the guided workload checks, not a generic execute command', () => {
  ok('wave_members', [{ ...member, state: 'VALIDATED' }]);
  mock.publication.mockReturnValue({
    decision: { disposition: 'ACTIVE', reasons: ['PENDING_RESTART'] },
    row: { plan_run_id: 'p', next_wave_id: 'w', next_bucket: 'pilot', next_group_key: 'c.s', next_step_kind: 'unfreeze' },
  });
  const html = expand({ ...validated, open_post_convert_holding: 1 });
  expect(html).toContain('/overview?focus=c.s');
  expect(html).toContain('href="/freeze?fromPlan=p&amp;fromWave=w"');
  expect(mock.finish).not.toHaveBeenCalled();
  expect(mock.check).not.toHaveBeenCalled();
});
