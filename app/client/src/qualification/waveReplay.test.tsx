import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WaveReviewPanel } from '../components/WaveReviewPanel';
import { useJobTrigger } from '../hooks/useJobTrigger';
import { inspection, readWaveReview, type WaveReads, type WaveReview } from '../lib/reviewScope.pure';
import { member, selection, waveFixture, writerWaveFixture } from '../lib/reviewWave.testutil';
import { fetchWaveReview, waveIntent } from '../lib/reviewWaveIntent';
import { fixture } from '../pages/convert/rollback.testutil';

vi.mock('../context/ActiveRunsProvider', () => ({
  useActiveRuns: () => ({ isActive: () => false, markActive: vi.fn(), refetch: vi.fn() }),
}));
vi.mock('../pages/overview/HistoricalGates', () => ({ HistoricalGates: () => null }));
vi.mock('../components/WaveConvertRights', () => ({ WaveConvertRights: () => null }));
vi.mock('@databricks/appkit-ui/react', () => ({
  AlertDialogCancel: 'button', AlertDialogFooter: 'footer', Button: 'button', Input: 'input', Label: 'label',
  Checkbox: ({ id, checked }: { id: string; checked: boolean }) =>
    <input id={id} type="checkbox" checked={checked} readOnly />,
  cn: () => '',
}));

const cases = fixture<{ id: string; decision: string; reason: string; inputs: Record<string, unknown> }[]>('hardening_cases');
const scenario = (id: string) => cases.find((row) => row.id === id)!;
const get = '/api/convert/preflight?target=wave%3Aw';
const http = vi.fn<typeof fetch>();
const requestId = '00000000-0000-4000-8000-000000000004';
const uuid = vi.fn(() => requestId);
const approved = { typed: 'w', blockedByRun: false,
  acknowledged: { compaction: true, vacuum: true, recency: true, readers: false } };

beforeEach(() => {
  vi.stubGlobal('fetch', http);
  vi.stubGlobal('crypto', { randomUUID: uuid });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function panel(review: WaveReview) {
  return renderToStaticMarkup(<MemoryRouter>
    <WaveReviewPanel review={review} onConfirm={vi.fn()} onReview={vi.fn()} />
  </MemoryRouter>);
}

// Supply the AppKit projection independently of the HTTP envelope. The real
// intent calls the real hook, not a test approximation of either gate.
async function open(reads: WaveReads) {
  let trigger!: ReturnType<typeof useJobTrigger>['trigger'];
  function Probe() { trigger = useJobTrigger().trigger; return null; }
  renderToStaticMarkup(<Probe />);
  async function read(snapshot: WaveReads, signal: AbortSignal) {
    http.mockResolvedValueOnce(Response.json(snapshot.report));
    return readWaveReview({ ...snapshot, report: await fetchWaveReview(reads.selected.wave_id, signal) });
  }
  const review = await read(reads, new AbortController().signal);
  const intent = waveIntent();
  return {
    review, cancel: intent.cancel,
    confirm: (fresh: WaveReads, acknowledged = approved.acknowledged) =>
      intent.confirm({ ...approved, acknowledged, review }, (signal) => read(fresh, signal), trigger),
  };
}

function onlyReads(count: number) {
  expect(http.mock.calls.map(([url, init]) => [url, init?.method, init?.body]))
    .toStrictEqual(Array.from({ length: count }, () => [get, 'GET', undefined]));
  expect(uuid).not.toHaveBeenCalled();
}

it('E02_WINDOW: shows the scheduled writer before and after coverage, but never fills either approval', async () => {
  const quiet = scenario('E02_WINDOW');
  expect(quiet.decision).toBe('ALLOW_WINDOW_ONLY');
  expect(quiet.inputs).toMatchObject({ history: 'NO_RECORDED_ACTIVITY', client_logging: 'UNVERIFIED' });
  const before = writerWaveFixture(['42']);
  before.report.writers.stop_coverage = 'UNVERIFIED';
  before.report.impacts.freeze.coverage.writer = 'UNVERIFIED';
  const paused = await open({ ...before, report: { ...before.report, verdict: 'NEEDS_WRITER_STOP',
    why: 'Pause the scheduled writer.', next_step: null } });
  const blocked = panel(paused.review);
  expect(blocked).toContain('Writer job: 42 · SCHEDULED_JOB');
  expect(blocked).toContain('Writers: UNVERIFIED');
  expect(blocked).toContain('href="/freeze?scope=c.s"');
  expect(blocked).not.toMatch(/Convert 1 table|type="checkbox"/);
  await paused.confirm(before);
  onlyReads(1);

  const after = writerWaveFixture(['42']);
  const ready = await open(after);
  const html = panel(ready.review);
  const minutes = quiet.inputs.window_minutes;
  if (typeof minutes !== 'number') throw new Error('E02_WINDOW requires a numeric lookback');
  for (const text of ['c.s.t', 'Writer job: 42 · SCHEDULED_JOB', 'Writers: VERIFIED', 'Compaction paused',
    'VACUUM window', 'Across all clients', `${minutes} minutes`,
    'Logging can be incomplete', 'does not authorize VACUUM', 'Convert 1 table']) expect(html).toContain(text);
  expect(html).not.toMatch(/checked=""|confirm_execute/);
  for (const missing of ['compaction', 'vacuum']) {
    await ready.confirm(after, { ...approved.acknowledged, [missing]: false });
  }
  onlyReads(2);
  http.mockResolvedValue(Response.json({ ok: true, alias: 'convert', request_id: requestId, run_id: 31 }));
  expect(await ready.confirm(after)).toMatchObject({ status: 'success', alias: 'convert', requestId, runId: '31' });
  expect(http.mock.calls.map(([url, init]) => [url, init?.method])).toStrictEqual([
    [get, 'GET'], [get, 'GET'], [get, 'GET'], ['/api/jobs/convert/trigger', 'POST'],
  ]);
  expect(uuid).toHaveBeenCalledTimes(1);
  const body = http.mock.calls[3][1]?.body;
  if (typeof body !== 'string') throw new Error('Expected a JSON request body');
  expect(JSON.parse(body)).toStrictEqual({ request_id: requestId, params: {
    wave_ids: 'w', expected_plan_run_id: 'p', expected_scope_digest: 'a'.repeat(64),
    confirm_compaction_paused: true, confirm_vacuum_window: true,
  } });
});

const base = waveFixture();
const [claim, released] = scenario('C01').inputs.later as { operation_id: string | null; state: string; state_revision: number }[];
const { seen, sibling } = scenario('C02').inputs as {
  seen: { full_name: string; state_revision: null }; sibling: { full_name: string; state_revision: number };
};
const pair = waveFixture([{ ...member, full_name: seen.full_name, state_revision: seen.state_revision },
  { ...member, full_name: sibling.full_name, state_revision: String(sibling.state_revision) }]);
const substituted = waveFixture([{ ...member, full_name: String(scenario('S02').inputs.replacement) }]);
const changedPlan = scenario('S01').inputs;
const replacement = waveFixture(undefined, { ...selection, plan_run_id: String(changedPlan.replacement_plan),
  bucket: String(changedPlan.replacement_bucket) });
const interrupted = waveFixture([{ ...member, state: 'CONVERTING' }], { ...selection, bucket: 'streaming' });

it.each([
  ['C01 owned', base, { ...base, members: [{ ...base.members[0], ...claim, state_revision: String(claim.state_revision) }] }],
  ['C01 released', base, waveFixture([{ ...member, state: released.state, state_revision: String(released.state_revision) }])],
  ['C02 sibling owned', pair, { ...pair, members: [pair.members[0], { ...pair.members[1], operation_id: claim.operation_id }] }],
  ['E01', base, { ...base, scope: [{ ...base.scope[0], producer_evidence_ok: scenario('E01').inputs.reads_ok }] }],
  ['E02', base, { ...base, report: { ...base.report, blockers: [
    { full_name: member.full_name, blocker_code: scenario('E02').reason, remediation_statement: null },
  ] } }],
  ['S01 reused ID', base, { ...base, report: replacement.report }],
  ['S02 same size', base, substituted],
  ['D01', waveFixture([member], interrupted.selected), { ...interrupted,
    summaries: [{ ...interrupted.summaries[0], ...scenario('D01').inputs }] }],
] satisfies [string, WaveReads, WaveReads][])('%s invalidates the whole intent even if the next read would pass', async (_, first, fresh) => {
  const session = await open(first);
  expect(session.review.kind).toBe('ready');
  expect(await session.confirm(fresh)).toStrictEqual({ status: 'changed' });
  expect(await session.confirm(first)).toStrictEqual({ status: 'idle' });
  onlyReads(2);
});

it('renders the retired review without consent or a launch; cancellation cannot submit even on a later matching read', async () => {
  const session = await open(base);
  expect(panel(session.review)).toContain('c.s.t');
  session.cancel();
  expect(await session.confirm(base)).toStrictEqual({ status: 'idle' });
  const html = panel(inspection('changed'));
  expect(html).toContain('Your confirmations have been cleared.');
  expect(html).toContain('Review updated group');
  expect(html).toContain('Inspect Activity');
  expect(html).not.toMatch(/Convert 1 table|type="checkbox"/);
  onlyReads(1);
});

it('requires a new review of remaining work after interruption, including the out-of-band sibling', async () => {
  const streaming = { ...selection, bucket: 'streaming' };
  const claimed = { ...member, state: 'CONVERTING', state_revision: '4' };
  const remaining = { ...member, full_name: 'c.s.u' };
  const outside = { ...member, full_name: 'c.s.other', state: 'CONVERTED_EXTERNAL' };
  const previous = await open(waveFixture([claimed, remaining, outside], streaming));
  expect(panel(previous.review)).toContain('Inspect the original run and operation owner');
  const resolved = waveFixture([{ ...claimed, state: 'VALIDATED', state_revision: '7' }, remaining, outside], streaming);
  await previous.confirm(resolved);
  onlyReads(1);
  const next = await open(resolved);
  expect(next.review).toMatchObject({ kind: 'ready', report: { actionable_members: [remaining] } });
  const html = panel(next.review);
  expect(html).toContain('CONVERTED_EXTERNAL');
  expect(html).toContain('Convert 1 table');
  expect(html).toContain('Restart every affected streaming reader and writer');
  expect(html).not.toMatch(/checked=""|Resume/);
  onlyReads(2);
});
