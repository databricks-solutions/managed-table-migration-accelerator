import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useJobTrigger } from '../../hooks/useJobTrigger';
import { CleanupCard } from './CleanupCard';
import { CleanupBoundary, CleanupReview } from './CleanupReview';
import { cleanupIntent, readCleanupCandidates } from './cleanupReview.pure';
import { watchCleanupFocus } from './cleanupFocus';

const query = vi.hoisted(() => vi.fn());
const catalog = vi.hoisted(() => vi.fn());
const active = vi.hoisted(() => vi.fn());
const activity = vi.hoisted(() => ({ markActive: vi.fn(), markUncertain: vi.fn(), refetch: vi.fn() }));
vi.mock('../../hooks/useMigrationQuery', () => ({ useMigrationQuery: query }));
vi.mock('../../context/CatalogProvider', () => ({
  useCatalog: catalog, CatalogProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('../../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({ runs: [], isActive: active, ...activity }) }));
vi.mock('../../components/TablePicker', () => ({ TablePicker: ({ options }: { options: unknown[] }) =>
  <span>{JSON.stringify(options)}</span> }));
vi.mock('../../components/SectionHeader', () => ({ SectionHeader: () => null }));
vi.mock('@databricks/appkit-ui/react', () => ({
  Card: 'article', CardContent: 'section', Button: 'button', Label: 'label', Input: 'input', Spinner: 'span',
  AlertDialog: ({ children }: { children: React.ReactNode }) => children,
  AlertDialogTrigger: ({ children }: { children: React.ReactNode }) => children,
  AlertDialogContent: 'article', AlertDialogHeader: 'header', AlertDialogTitle: 'h2', AlertDialogDescription: 'p',
  AlertDialogFooter: 'footer', AlertDialogCancel: 'button',
  Checkbox: ({ checked }: { checked: boolean }) => <input type="checkbox" checked={checked} readOnly />,
}));

const page = { catalog: 'catalog', schema: 'schema', workspaceId: 'one', workspaceHost: 'host',
  user: 'reviewer', refreshToken: 'picker' };
const picked = {
  catalog: 'c', schema: 's', table_name: 't', full_name: 'c.s.t', size_band: 'small',
  conversion_cycle_id: 'first-cycle', uc_table_id: 'original-object',
  deadline_at: '2026-01-15T01:00:00.654321Z', evaluated_at: '2026-01-15T01:00:00.654322Z',
  disposition: 'ELIGIBLE', reason: 'after_cleanup_deadline', po_enabled: false,
} as const;
const review = { ...picked, evaluated_at: '2026-01-15T01:00:00.654323Z' };
const fresh = { ...picked, evaluated_at: '2026-01-15T01:00:00.654324Z' };
const skipped = { ...fresh, disposition: 'SKIP_PO', reason: 'po_enabled', po_enabled: true } as const;
const consent = { review, typed: picked.full_name, confirmed: true };
const read = (data: unknown) => readCleanupCandidates({ loading: false, error: null, data });
const requestId = '00000000-0000-4000-8000-000000000007';
const fetchMock = vi.fn<typeof fetch>();
const uuid = vi.fn(() => requestId);

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('crypto', { randomUUID: uuid });
  catalog.mockReturnValue(page);
  active.mockReturnValue(false);
  query.mockReturnValue({ data: [review], loading: false, error: null });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function launch() {
  let jobs!: ReturnType<typeof useJobTrigger>;
  function Probe() { jobs = useJobTrigger(); return null; }
  renderToStaticMarkup(<Probe />);
  return jobs.trigger;
}

function display(change: object = {}) {
  catalog.mockReturnValueOnce(page).mockReturnValue({ ...page, refreshToken: 'display', ...change });
  return renderToStaticMarkup(<MemoryRouter><CleanupReview selected={picked} trigger={vi.fn()} /></MemoryRouter>);
}

it('reads only candidates and keeps a skipped table visible without claiming files were removed', () => {
  query.mockReturnValue({ data: [skipped], loading: false, error: null });
  const html = renderToStaticMarkup(<MemoryRouter><CleanupCard /></MemoryRouter>);
  expect(html).toContain('c.s.t');
  expect(html).toContain('No VACUUM');
  expect(html).not.toMatch(/PO auto-cleaned|type="checkbox"/);
  expect(query).toHaveBeenCalledWith('cleanup_candidates', {});
  expect(fetchMock).not.toHaveBeenCalled();
});

it('requires a fresh isolated read for the exact object before offering initially empty consent', () => {
  const html = display();
  for (const text of ['c.s.t', 'first-cycle', 'original-object', '2026-01-15 01:00:00.654321 UTC',
    '2026-01-15 01:00:00.654323 UTC', 'no cycle digest', 'Predictive Optimization', 'only on submission',
    'cycle-v1', 'irreversible', 'does not authorize permission changes', 'installer readiness']) {
    expect(html).toContain(text);
  }
  expect(html).toContain('type="checkbox"');
  expect(html).not.toContain('checked=""');
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Run VACUUM/);
  expect(query).toHaveBeenCalledExactlyOnceWith('cleanup_candidates', {});
  expect(fetchMock).not.toHaveBeenCalled();
});

it('rejects a reused AppKit key, deployment drift or changed user before even reading candidates', () => {
  for (const change of [{ refreshToken: 'picker' }, { refreshToken: '' }, { workspaceHost: 'new' },
    { workspaceId: 'two' }, { catalog: 'new' }, { schema: 'new' }, { user: null }]) {
    expect(display(change)).not.toContain('type="checkbox"');
  }
  catalog.mockReturnValueOnce(page).mockReturnValueOnce({ ...page, refreshToken: 'display' });
  expect(renderToStaticMarkup(
    <CleanupBoundary previous="display"><span>Fresh recheck</span></CleanupBoundary>,
  )).not.toContain('Fresh recheck');
  expect(query).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('shows no consent for an old, missing, changed, partial, failed or pending read', () => {
  for (const change of [{ data: [picked] }, { data: [skipped] }, { data: [] }, { data: [review, review] },
    { data: [{ ...review, uc_table_id: 'replacement' }] }, { loading: true }, { errorCode: 'STALE' }]) {
    query.mockReturnValue({ data: [review], loading: false, error: null, ...change });
    expect(display()).not.toMatch(/type="checkbox"|Run VACUUM/);
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it('posts once through useJobTrigger with only explicit VACUUM approval for the exact table', async () => {
  const trigger = launch();
  const recheck = vi.fn(() => Promise.resolve(read([fresh])));
  const intent = cleanupIntent();
  const send = () => intent.confirm(consent, recheck, trigger);
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true, alias: 'cleanup', request_id: requestId, run_id: 71 }));
  const [result] = await Promise.all([send(), send()]);
  expect(result).toMatchObject({ status: 'success', alias: 'cleanup', requestId, runId: '71' });
  expect(activity.markActive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ alias: 'cleanup', run_id: 71 }));
  expect(activity.refetch).toHaveBeenCalledTimes(1);
  expect(recheck).toHaveBeenCalledTimes(1);
  expect(uuid).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect([url, init?.method]).toStrictEqual(['/api/jobs/cleanup/trigger', 'POST']);
  if (typeof init?.body !== 'string') throw Error('Expected a JSON request');
  expect(JSON.parse(init.body)).toStrictEqual({ request_id: requestId, params: { full_name: 'c.s.t', confirm_vacuum: true } });
});

it('never submits unapproved, mixed, stale, replaced, skipped or actively running work', async () => {
  for (const approval of [{ ...consent, typed: 'c.s.t ' }, { ...consent, typed: '' },
    { ...consent, confirmed: false }, { ...consent, review: skipped }]) {
    await cleanupIntent().confirm(approval, () => Promise.resolve(read([fresh])), launch());
  }
  for (const rows of [[], [review], [fresh, fresh], [skipped], [{ ...fresh, conversion_cycle_id: 'new' }],
    [{ ...fresh, uc_table_id: 'new' }], [{ ...fresh, deadline_at: fresh.evaluated_at }]]) {
    await cleanupIntent().confirm(consent, () => Promise.resolve(read(rows)), launch());
  }
  active.mockReturnValue(true);
  await cleanupIntent().confirm(consent, () => Promise.resolve(read([fresh])), launch());
  expect(fetchMock).not.toHaveBeenCalled();
  expect(uuid).not.toHaveBeenCalled();
});

it('does not follow a changed selector during the final read', async () => {
  const target = { ...review, full_name: 'c.s.t', table_name: 't' };
  const result = cleanupIntent().confirm({ ...consent, review: target },
    () => Promise.resolve(read([{ ...fresh, full_name: 'c.s.x', table_name: 'x' }])), launch());
  target.full_name = 'c.s.x';
  target.table_name = 'x';
  await result;
  expect(fetchMock).not.toHaveBeenCalled();
});

it('invalidates a queued confirmation on focus and visibility changes without launching on refresh', async () => {
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  const refresh = vi.fn(() => display());
  for (const event of ['focus', 'blur', 'visibilitychange']) {
    const intent = cleanupIntent();
    const unsubscribe = watchCleanupFocus(intent.cancel, refresh);
    const queued = intent.confirm(consent, () => Promise.resolve(read([fresh])), launch());
    (event === 'visibilitychange' ? doc : win).dispatchEvent(new Event(event));
    await queued;
    unsubscribe();
  }
  win.dispatchEvent(new Event('focus'));
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(query.mock.calls).toStrictEqual([['cleanup_candidates', {}], ['cleanup_candidates', {}]]);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('preserves an uncertain request identity after a lost response and never retries', async () => {
  const trigger = launch();
  const intent = cleanupIntent();
  const send = () => intent.confirm(consent, () => Promise.resolve(read([fresh])), trigger);
  fetchMock.mockRejectedValueOnce(Error('connection closed'));
  const result = await send();
  if (result.status !== 'error') throw Error('Expected an uncertain submission');
  expect(result.message).toContain('Submission uncertain');
  expect(result.message).toContain(requestId);
  await send();
  expect(activity.markUncertain).toHaveBeenCalledExactlyOnceWith({ alias: 'cleanup', requestId });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(uuid).toHaveBeenCalledTimes(1);
});

it.each([400, 404, 409, 503, 502, 200])('never repeats a refused or uncertain request (%i)', async (status) => {
  const intent = cleanupIntent();
  const trigger = launch();
  const send = () => intent.confirm(consent, () => Promise.resolve(read([fresh])), trigger);
  const response = status === 200
    ? { ok: true, alias: 'rollback', request_id: requestId, run_id: 88 }
    : { error: 'Unable to verify cycle-v1', ...(status === 409 ? { run_id: 88 } : {}) };
  fetchMock.mockResolvedValueOnce(Response.json(response, { status }));
  const result = await send();
  expect(result.status).toBe(status === 409 ? 'conflict' : 'error');
  if (result.status === 'error') {
    expect(result.retryable).toBe(false);
    if (status === 503) expect(result.message).toContain('deployment owner');
    if (status === 502 || status === 200) expect(result.message).toContain('uncertain');
  }
  await send();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
