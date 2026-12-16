import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RunFailureBanner } from '../../components/RunFailureBanner';
import { RunSuccessBanner } from '../../components/RunSuccessBanner';
import { RunPill } from '../../components/RunPill';
import { activeRunSeed, type ActiveRun, type RecentRun } from '../../context/activeRuns.pure';
import { RunsPage } from './RunsPage';

const read = vi.hoisted(() => vi.fn<(key: string, params: unknown) => unknown>());
const activity = vi.hoisted(() => vi.fn());
const catalog = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/useMigrationQuery', () => ({ useMigrationQuery: read }));
vi.mock('../../context/ActiveRunsProvider', () => ({ useActiveRuns: activity }));
vi.mock('../../context/CatalogProvider', () => ({ useCatalog: catalog }));
vi.mock('../../components/ControlPlaneStaleCard', () => ({ ControlPlaneStaleCard: () => null }));
vi.mock('@databricks/appkit-ui/js', () => ({ sql: { int: (value: number) => value } }));
vi.mock('@databricks/appkit-ui/react', () => ({
  cn: () => '', Badge: 'span', Skeleton: 'span', Button: 'button',
  Card: 'section', CardContent: 'div', CardHeader: 'div', CardTitle: 'h2', CardDescription: 'p',
  Empty: 'div', EmptyHeader: 'div', EmptyTitle: 'h3', EmptyMedia: 'div', EmptyDescription: 'p',
  Table: 'table', TableBody: 'tbody', TableCell: 'td', TableHead: 'th', TableHeader: 'thead', TableRow: 'tr',
  Tooltip: () => null, TooltipTrigger: () => null, TooltipContent: () => null,
}));

const url = 'https://example.invalid/jobs/21/runs/31';
const seed = activeRunSeed('validate', 31, url);
const finished: RecentRun = {
  alias: 'validate', run_id: 31, run_page_url: url, result_state: 'SUCCESS',
  end_time: null, state_message: null, scope: 'cat.sch',
};
const ok = (data: unknown[]) => ({ data, loading: false, error: null, warehouseStatus: null });
const empty = { runs: [], successes: [], failures: [], tracked: [], uncertainSubmissions: [], pollStatus: 'ready' };

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
  catalog.mockReturnValue({ workspaceHost: 'https://example.invalid' });
  activity.mockReturnValue(empty);
  read.mockImplementation((key) => key === 'estate_discovery'
    ? ok([{ tables_discovered: '12', schemas_discovered: '3' }]) : ok([]));
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  expect(read.mock.calls.map(([key]) => key)).not.toContain('run_receipts');
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function render(runs: ActiveRun[] = [], tracked: RecentRun[] = []) {
  activity.mockReturnValue({ ...empty, runs, tracked });
  return renderToStaticMarkup(<MemoryRouter><RunsPage /></MemoryRouter>);
}

function expectInspection(html: string) {
  for (const text of ['Jobs status', 'Operation outcome', 'Data validation', 'Workload restoration',
    'Operation not verified here', 'Inspect run', 'Restart not verified', 'validate', '31', `href="${url}"`,
    '08-conversion-and-validation#verify-a-run', '15-genie-code-mcp#check-an-exact-run',
    'mtm_get_run_status {&quot;alias&quot;:&quot;validate&quot;,&quot;run_id&quot;:31}']) {
    expect(html).toContain(text);
  }
  expect(html).not.toMatch(/succeeded|no changes|data checks passed|restart verified|retry|try again|relaunch/i);
}

it('shows four independent facts for the submitted parent while history loads and after it disappears', () => {
  const submitted = render([seed]);
  expect(submitted).toContain('Submitted');
  expectInspection(submitted);
  const unknown = render([], [{ ...finished, result_state: null }]);
  expect(unknown).toContain('Status unavailable');
  expectInspection(unknown);
  const done = render([], [finished]);
  expectInspection(done);
  expect(done).toContain('Job finished');
  for (const text of ['CONVERTED', 'VALIDATED', 'optimization', 'sharing', 'external readers', '/freeze']) {
    expect(done).toContain(text);
  }
});

it('presents current counts separately from any run, never as a profiler transition or an empty operation', () => {
  const html = render([], [finished]);
  expect(html).toContain('Current table state');
  expect(html).toContain('12 tables');
  expect(html).toContain('3 schemas');
  read.mockImplementation((key) => key === 'estate_discovery'
    ? ok([{ tables_discovered: null, schemas_discovered: '' }]) : ok([]));
  expect(render([], [finished])).not.toMatch(/0 tables|0 schemas/);
});

it('keeps best-effort stage rows and audit absence out of operation outcomes', () => {
  read.mockImplementation((key) => key === 'stage_run_ledger' ? ok([{
    stage: 'CONVERT', ledger_id: 'l', job_run_id: '31', status: 'SUCCESS', no_op: true,
    tables_converted: 0, tables_skipped: 0, tables_reconciled: 0, tables_failed: 0,
  }]) : ok([]));
  const html = render([], [finished]);
  expect(html).toContain('/jobs/runs/31');
  expect(html).not.toMatch(/no-op|nothing to do|prep only|nothing has happened|>SUCCESS</i);
});

it('never describes failed first polls as an empty active list', () => {
  activity.mockReturnValue({ ...empty, pollStatus: 'unavailable' });
  const html = renderToStaticMarkup(<MemoryRouter><RunsPage /></MemoryRouter>);
  expect(html).toContain('Cannot check active jobs');
  expect(html).not.toContain('Nothing is running');
});

it('links to uncertain requests even beside a live run, without repeating the inline notice in a banner', () => {
  const requestId = '00000000-0000-4000-8000-000000000001';
  const uncertainSubmissions = [{ alias: 'validate', requestId }];
  for (const runs of [[], [seed]]) {
    activity.mockReturnValue({ ...empty, runs, uncertainSubmissions });
    const shell = renderToStaticMarkup(<MemoryRouter initialEntries={['/overview']}>
      <RunPill /><RunSuccessBanner /><RunFailureBanner />
    </MemoryRouter>);
    expect(shell).toContain('href="/runs"');
    expect(shell).toContain('Submission uncertain');
    expect(shell).not.toContain(requestId);
    expect(shell).not.toContain('role="alert"');
    if (runs.length) expect(shell).toContain(`href="${url}"`);
  }
  activity.mockReturnValue({ ...empty, uncertainSubmissions, pollStatus: 'unavailable' });
  const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/runs']}><RunPill /><RunsPage /></MemoryRouter>);
  expect(html.match(/Submission uncertain/g)).toHaveLength(1);
  expect(html).toContain('validate');
  expect(html).toContain(requestId);
  expect(html).toContain('The latest run may belong to someone else');
  expect(html).not.toMatch(/mtm_get_run_status|\/jobs\/runs\/|Job finished|retry|try again/i);
});

it('uses a neutral completion notice with the exact parent, not another SQL read', () => {
  activity.mockReturnValue({ ...empty, successes: [finished] });
  const html = renderToStaticMarkup(<MemoryRouter><RunSuccessBanner /></MemoryRouter>);
  expectInspection(html);
  expect(html).toContain('role="status"');
  expect(html).toContain('Job finished');
  expect(html).not.toMatch(/--success-|CheckCircle/);
  expect(read).not.toHaveBeenCalled();
});

it.each([
  ['convert', 'selected wave'],
  ['bulk_convert', 'selected wave'],
  ['dry_run', 'dry_run_operation_id'],
  ['validate', 'validation_operation_id'],
  ['bulk_validate', 'each selected schema'],
  ['unfreeze_verify', 'new run or update ID'],
  ['bulk_unfreeze', 'new run or update ID'],
  ['freeze', 'Jobs status only'],
  ['bulk_freeze', 'Jobs status only'],
  ['rollback', 'rollback audit'],
  ['cleanup', 'no operation seal'],
])('gives %s inspection instructions for its own stage and original parent only', (alias, guidance) => {
  activity.mockReturnValue({ ...empty, successes: [{ ...finished, alias }] });
  const html = renderToStaticMarkup(<MemoryRouter><RunSuccessBanner /></MemoryRouter>);
  expect(html).toContain(`mtm_get_run_status {&quot;alias&quot;:&quot;${alias}&quot;,&quot;run_id&quot;:31}`);
  expect(html).toContain(guidance);
  expect(html).toContain('operation.outcome');
  expect(html).toContain('Do not infer a verdict from samples');
  if (['convert', 'bulk_convert', 'validate', 'bulk_validate', 'unfreeze_verify', 'bulk_unfreeze'].includes(alias)) {
    expect(html).toContain('verified run seal');
  }
  if (alias.includes('unfreeze')) expect(html).toContain('A preview does not prove a restart');
  expect(html).not.toMatch(/retry|succeeded|passed on this run|restart verified/i);
});

it('uses the configured workspace and original run ID when Jobs omits a link', () => {
  activity.mockReturnValue({ ...empty, successes: [{ ...finished, run_page_url: null }] });
  const html = renderToStaticMarkup(<MemoryRouter><RunSuccessBanner /></MemoryRouter>);
  expect(html).toContain('validate · run 31');
  expect(html).toContain('08-conversion-and-validation#verify-a-run');
  expect(html).toContain('/jobs/runs/31');
});

it('keeps the ID and guides but never invents a workspace link', () => {
  catalog.mockReturnValue({ workspaceHost: null });
  const html = render([{ ...seed, run_page_url: null }]);
  expect(html).toContain('validate · run 31');
  expect(html).toContain('08-conversion-and-validation#verify-a-run');
  expect(html).toContain('Use this parent run ID in Jobs');
  expect(html).not.toContain('/jobs/runs/');
});

it.each([['FAILED', 'Failed'], ['SUCCESS_WITH_FAILURES', 'task failures'], ['CANCELED', 'Cancelled']])(
  'warns %s can still leave changes and offers inspection only', (result_state, label) => {
    activity.mockReturnValue({ ...empty, failures: [{ ...finished, result_state }] });
    const html = renderToStaticMarkup(<MemoryRouter><RunFailureBanner /></MemoryRouter>);
    expectInspection(html);
    expect(html).toContain(label);
    expect(html).toMatch(/may have changed tables/i);
  },
);

it('keeps a queued pin and a running refresh distinct in the pill and Activity', () => {
  const waiting = { ...seed, alias: 'conductor', state: 'QUEUED' };
  const active = { ...activeRunSeed('conductor', 44), state: 'RUNNING' };
  const html = render([waiting, active]);
  expect(html).toContain('Submitted');
  expect(html).toContain('Running');
  expect(html).toContain('/jobs/runs/44');
  const pill = renderToStaticMarkup(<MemoryRouter><RunPill /></MemoryRouter>);
  expect(pill).toContain('Submitted');
  expect(pill).toContain(`href="${url}"`);
  expect(pill).not.toContain('/jobs/runs/44');
});
