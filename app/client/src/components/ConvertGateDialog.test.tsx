import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useJobTrigger } from '../hooks/useJobTrigger';
import { useConvertPreflight } from '../hooks/useConvertPreflight';
import { digest, member, selection, waveFixture, writerWaveFixture } from '../lib/reviewWave.testutil';
import { readWaveReview } from '../lib/reviewScope.pure';
import { fetchWaveReview, waveIntent } from '../lib/reviewWaveIntent';
import { ConvertGateDialog } from './ConvertGateDialog';
import { WaveReviewBoundary } from './WaveReviewBoundary';
import { WaveReviewPanel } from './WaveReviewPanel';

const query = vi.hoisted(() => vi.fn<(key: string, params: object) => unknown>());
const active = vi.hoisted(() => vi.fn<(alias: string) => boolean>());
const activity = vi.hoisted(() => ({ markActive: vi.fn(), refetch: vi.fn() }));
const catalog = vi.hoisted(() => vi.fn());
vi.mock('../hooks/useMigrationQuery', () => ({ useMigrationQuery: query }));
vi.mock('../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({ runs: [], isActive: active, ...activity }) }));
vi.mock('../context/CatalogProvider', () => ({
  useCatalog: catalog,
  CatalogProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@databricks/appkit-ui/js', () => ({ sql: { string: (value: string) => ({ value }) } }));
vi.mock('@databricks/appkit-ui/react', () => ({
  AlertDialog: 'section', AlertDialogContent: 'article', AlertDialogDescription: 'p', AlertDialogHeader: 'header',
  AlertDialogTitle: 'h2', AlertDialogFooter: 'footer', AlertDialogCancel: 'button',
  AlertDialogTrigger: ({ children }: { children: React.ReactNode }) => children,
  Button: 'button', Checkbox: ({ id, checked }: { id: string; checked: boolean }) =>
    <input id={id} type="checkbox" checked={checked} readOnly />,
  Input: 'input', Label: 'label', Spinner: 'span', Badge: 'span', cn: () => '',
}));
vi.mock('../pages/overview/HistoricalGates', () => ({ HistoricalGates: () => null }));
vi.mock('./WaveConvertRights', () => ({
  WaveConvertRights: ({ waveId, planRunId }: { waveId: string; planRunId: string }) => <span>Rights preview {planRunId}:{waveId}</span>,
}));
const fetchMock = vi.fn<typeof fetch>();
const requestId = '00000000-0000-4000-8000-000000000001';
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('crypto', { randomUUID: () => requestId });
  active.mockReturnValue(false);
  catalog.mockReturnValue({ refreshToken: 'page', catalog: 'c', schema: 's', user: 'test-user' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('keeps the closed trigger read-only and never opens a schema fallback for a blank pin', () => {
  const render = (waveId: string | null) => renderToStaticMarkup(<MemoryRouter>
    <ConvertGateDialog planRunId="p" waveId={waveId} bucket="pilot" count={5} triggerSize="sm" />
  </MemoryRouter>);
  expect(render('w')).toContain('Review conversion of 5 tables');
  active.mockReturnValue(true);
  expect(render('w')).toContain('disabled=""');
  expect(render(null)).toContain('Review plan');
  expect(query).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('isolates SQL tokens from the opener and approved read without changing deployment or user', () => {
  const page = { catalog: 'c', schema: 's', user: 'test-user', refreshToken: 'page' };
  function render(changes: object) {
    catalog.mockReturnValueOnce(page).mockReturnValueOnce({ ...page, refreshToken: 'new', ...changes });
    return renderToStaticMarkup(<MemoryRouter>
      <WaveReviewBoundary previousToken="approved" onReview={vi.fn()}><span>Fresh reads</span></WaveReviewBoundary>
    </MemoryRouter>);
  }
  expect(render({})).toContain('Fresh reads');
  for (const change of [{ refreshToken: 'page' }, { refreshToken: 'approved' }, { catalog: 'other' },
    { schema: 'other' }, { user: 'other' }, { workspaceId: 'other' }]) {
    expect(render(change)).not.toContain('Fresh reads');
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it('waits for AppKit to start instead of treating a first idle snapshot as a failed review', () => {
  query.mockReturnValue({ loading: false, data: null, error: null });
  function Probe() {
    const review = useConvertPreflight(selection);
    return <span>{review?.kind ?? 'pending'}</span>;
  }
  expect(renderToStaticMarkup(<Probe />)).toContain('pending');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('rejects a reused wave ID at opening without waiting for a preflight', () => {
  const f = waveFixture();
  const reads: Record<string, unknown> = {
    current_plan: [{ plan_run_id: 'replacement' }], wave_plan_status: f.summaries, wave_members: f.members,
    preflight_scope: f.scope, schema_locations: f.roots,
  };
  query.mockImplementation((key) => ({ data: reads[key], error: null, loading: false }));
  function Probe() {
    const review = useConvertPreflight(selection);
    return <span>{review?.kind === 'inspect' && review.reason}</span>;
  }
  expect(renderToStaticMarkup(<Probe />)).toContain('plan');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('mounts only the exact AppKit reads for the review and rejects a failed read despite cached data', () => {
  const f = waveFixture();
  const reads: Record<string, unknown> = {
    current_plan: f.current, wave_plan_status: f.summaries, wave_members: f.members,
    preflight_scope: f.scope, schema_locations: f.roots,
  };
  query.mockImplementation((key) => ({ data: reads[key], error: key === 'wave_members' ? 'denied' : null, loading: false }));
  function Probe() {
    const review = useConvertPreflight(selection);
    return <span>{review?.kind}</span>;
  }
  expect(renderToStaticMarkup(<Probe />)).toContain('inspect');
  expect(query.mock.calls.map(([k]) => k).sort()).toEqual(Object.keys(reads).sort());
  expect(query).toHaveBeenCalledWith('wave_members', { wave_id: { value: 'w' } });
  expect(query).toHaveBeenCalledWith('preflight_scope', {
    target_full_name: { value: '' }, target_catalog: { value: '' }, target_schema: { value: '' }, target_wave_id: { value: 'w' },
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

function panel(fixture: Parameters<typeof readWaveReview>[0]) {
  return renderToStaticMarkup(<MemoryRouter>
    <WaveReviewPanel review={readWaveReview(fixture)} onConfirm={vi.fn()} onReview={vi.fn()} />
  </MemoryRouter>);
}

it('distinguishes recorded pause coverage from job, group and table schedule estimates', () => {
  const html = panel(writerWaveFixture(['42']));
  expect(html).toContain('Writers: VERIFIED');
  expect(html).toContain('not live pause status');
  expect(html).toContain('Job estimate: MUST_STOP');
  expect(html).toContain('Group estimate: MUST_STOP');
  expect(html).toContain('Table estimate: <code>c.s.t</code> · MUST_STOP');
  expect(html).toContain('Scheduled writer needs a pause.');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('shows reviewed names, exclusions, actual roots and initially empty consent, not the opener estimate', () => {
  const f = waveFixture([member, { ...member, full_name: 'c.s.done', state: 'VALIDATED' }]);
  const html = panel(f);
  for (const text of ['c.s.t', 'c.s.done', 'VALIDATED', 'source-root', 'managed-root', 'Convert 1 table',
    'test-identity', 'VERIFIED', '120 minutes', 'all clients', 'Type the wave ID w', 'Logging can be incomplete']) {
    expect(html).toContain(text);
  }
  expect(html.match(/type="checkbox"/g)).toHaveLength(3);
  expect(html).not.toContain('checked=""');
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Convert 1 table/);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('provides programmatic rail destinations and keeps long names and approval fields in reading order', () => {
  const full_name = `c.s.${'identifier'.repeat(20)}`;
  const html = panel(waveFixture([{ ...member, full_name }]));
  for (const id of ['readiness', 'permissions', 'freeze', 'after', 'convert']) {
    expect(html).toMatch(new RegExp(`id="wave-review-${id}"[^>]*tabindex="-1"`, 'i'));
  }
  expect(html).toContain(full_name);
  expect(html).toMatch(/id="convert-confirm-label".*Type the wave ID w.*id="convert-confirm" aria-labelledby="convert-confirm-label".*role="status".*Cancel.*disabled="">Convert/);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('discloses streaming restart and reader warnings before the extra acknowledgement', () => {
  const f = waveFixture(undefined, { ...selection, bucket: 'streaming' });
  f.scope[0].reader_readiness = 'FGAC_REQUIRED';
  f.report.impacts.external_readers.fgac_required = [member.full_name];
  const html = panel(f);
  expect(html).toContain('Restart every affected streaming reader and writer');
  expect(html).toContain('Compatibility Mode cannot serve them');
  expect(html.indexOf('Compatibility Mode cannot serve them')).toBeLessThan(html.indexOf('ack-readers'));
  expect(html.match(/type="checkbox"/g)).toHaveLength(4);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('retains blocked permission advice verbatim with no override or fallback mutation', () => {
  const f = waveFixture();
  const authority = { ...f.report.impacts.authority, not_authorized: 1, tables: [{
    full_name: member.full_name, status: 'NEEDS_GRANT', reason: 'Stored reason', basis: null, basis_via: null,
    missing: ['SELECT'], grant_requests: [{ statement: 'stored grant', ask_text: 'Verbatim permission request.' }],
  }] };
  const html = panel({ ...f, report: { ...f.report, verdict: 'NEEDS_PERMISSION', why: 'Permissions needed.',
    next_step: null, impacts: { ...f.report.impacts, authority } } });
  expect(html).toContain('Permissions needed.');
  expect(html).toContain('Verbatim permission request.');
  expect(html).not.toMatch(/Convert 1 table|Convert anyway|type="checkbox"|Review Authorize/);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('keeps the separate human rights preview only for an exact checked permission gap', () => {
  const f = waveFixture();
  const authority = { ...f.report.impacts.authority, not_authorized: 1,
    counts: { ...f.report.impacts.authority.counts, AUTHORIZED: 0, NEEDS_GRANT: 1 },
    tables: [{
      full_name: member.full_name, status: 'NEEDS_GRANT', reason: 'Needs MANAGE', basis: null, basis_via: null,
      missing: ['OWNER_OR_MANAGE'], grant_requests: [{ statement: 'stored grant', ask_text: 'Stored request' }],
    }] };
  const report = { ...f.report, verdict: 'NEEDS_PERMISSION', why: 'Missing rights.',
    next_step: { tool: 'mtm_authorize_convert', reversible: true, mutating: true,
      args: { wave_id: 'w', plan_run_id: 'p', confirm_execute: true, confirm: true } },
    impacts: { ...f.report.impacts, authority } };
  const html = panel({ ...f, report });
  expect(html).toContain('Rights preview p:w');
  expect(html).not.toMatch(/Review Authorize|Convert 1 table/);
  expect(panel({ ...f, report: { ...report, members: undefined } })).not.toContain('Rights preview');
  expect(panel({ ...f, report, scope: [] })).not.toContain('Rights preview');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('routes incomplete workload coverage to inspection and identifies schema-level impact, not a broader command', () => {
  const f = waveFixture();
  const { impacts, writers } = f.report;
  const job = { full_name: member.full_name, job_id: 'demo', writer_class: 'EVENT_JOB', next_scheduled_write_at: null };
  const report = { ...f.report, verdict: 'NEEDS_WRITER_STOP', next_step: null, why: 'Pause writer first.',
    writers: { ...writers, stop_coverage: 'UNVERIFIED', will_be_paused: [job], jobs: [{
      ...job, remediation: 'mtm_freeze({ confirm_execute: true })', writer_schedule_verdict: 'UNKNOWN', reason: 'Irregular trigger.',
    }] },
    impacts: { ...impacts, freeze: {
      coverage: { compaction: 'NOT_REQUIRED', writer: 'UNVERIFIED', stream: null },
      will_freeze: { ...impacts.freeze.will_freeze, writer_jobs: [job] },
    } },
  };
  const html = panel({ ...f, report });
  for (const text of ['Pause writer first.', 'NOT_REQUIRED', 'UNVERIFIED', 'Unknown', 'demo', 'Irregular trigger.',
    '/freeze?scope=c.s', 'outside this wave', 'managed-root', 'Inspect Activity']) expect(html).toContain(text);
  expect(html).not.toMatch(/Convert 1 table|confirm_execute|type="checkbox"/);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('reads twice and passes just one approved intent through the real useJobTrigger to mocked HTTP', async () => {
  let jobs!: ReturnType<typeof useJobTrigger>;
  function Probe() { jobs = useJobTrigger(); return null; }
  renderToStaticMarkup(<Probe />);
  const f = waveFixture();
  fetchMock.mockResolvedValueOnce(Response.json(f.report))
    .mockResolvedValueOnce(Response.json({ ...f.report, evaluated_at: 'later' }))
    .mockResolvedValueOnce(Response.json({ ok: true, alias: 'convert', request_id: requestId, run_id: 42 }));
  const read = async (signal: AbortSignal) => readWaveReview({ ...f, report: await fetchWaveReview('w', signal) });
  const review = await read(new AbortController().signal);
  const input = { review, typed: 'w', blockedByRun: false, acknowledged: {
    compaction: true, vacuum: true, recency: true, readers: false,
  } };
  const intent = waveIntent();
  const confirm = () => intent.confirm(input, read, jobs.trigger);
  await Promise.all([confirm(), confirm()]);
  expect(activity.markActive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ alias: 'convert', run_id: 42 }));
  expect(activity.refetch).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toStrictEqual([
    ['/api/convert/preflight?target=wave%3Aw', 'GET'],
    ['/api/convert/preflight?target=wave%3Aw', 'GET'],
    ['/api/jobs/convert/trigger', 'POST'],
  ]);
  const [, init] = fetchMock.mock.calls[2];
  if (typeof init?.body !== 'string') throw Error('Expected a JSON request');
  expect(JSON.parse(init.body)).toStrictEqual({ request_id: requestId, params: {
    wave_ids: 'w', expected_plan_run_id: 'p', expected_scope_digest: digest,
    confirm_compaction_paused: true, confirm_vacuum_window: true,
  } });
});
