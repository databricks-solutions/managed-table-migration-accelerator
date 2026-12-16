import { afterEach, expect, it, vi } from 'vitest';
import { NO_ACKS, type GateChecklistInput } from '../components/gateChecklist.pure';
import { readWaveReview, type WaveReview } from './reviewScope.pure';
import { digest, member, selection, waveFixture } from './reviewWave.testutil';
import { fetchWaveReview, waveIntent } from './reviewWaveIntent';

const approved: GateChecklistInput = {
  acknowledged: { compaction: true, vacuum: true, readers: true, recency: true },
  typed: 'w', review: readWaveReview(waveFixture()), blockedByRun: false,
};
const trigger = vi.fn().mockResolvedValue({ status: 'success', runId: '42' });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('reads one encoded wave with no cached response or side effect', async () => {
  const get = vi.fn().mockResolvedValue(Response.json(waveFixture().report));
  vi.stubGlobal('fetch', get);
  const { signal } = new AbortController();
  expect(await fetchWaveReview('w?&+#', signal)).toEqual(waveFixture().report);
  expect(get).toHaveBeenCalledExactlyOnceWith('/api/convert/preflight?target=wave%3Aw%3F%26%2B%23', {
    signal, cache: 'no-store', redirect: 'error', method: 'GET', headers: { accept: 'application/json' },
  });
  expect(trigger).not.toHaveBeenCalled();
});

it('does not expose a delayed response after close, cancellation or a target change', async () => {
  const abort = new AbortController();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(waveFixture().report)));
  const response = fetchWaveReview('w', abort.signal);
  abort.abort();
  await expect(response).rejects.toThrow();
});

it.each([202, 206, 400, 503])('rejects partial or unsuccessful preflight reads (%d)', async (status) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(waveFixture().report, { status })));
  await expect(fetchWaveReview('w', new AbortController().signal)).rejects.toThrow();
});

it('synchronously locks double clicks before the second review and hands the trigger only exact consent', async () => {
  const intent = waveIntent();
  let respond!: (review: WaveReview) => void;
  const read = vi.fn(() => new Promise<WaveReview>((resolve) => { respond = resolve; }));
  const first = intent.confirm(approved, read, trigger);
  const second = intent.confirm(approved, read, trigger);
  expect(read).toHaveBeenCalledTimes(1);
  expect(trigger).not.toHaveBeenCalled();
  respond(readWaveReview(waveFixture()));
  await Promise.all([first, second]);
  expect(trigger.mock.calls).toStrictEqual([['convert', {
    wave_ids: 'w', expected_plan_run_id: 'p', expected_scope_digest: digest,
    confirm_compaction_paused: true, confirm_vacuum_window: true,
  }]]);
});

it('does not start a new check for an unapproved or in-flight request', async () => {
  const read = vi.fn().mockResolvedValue(approved.review);
  for (const patch of [
    { typed: ' w' }, { blockedByRun: true }, { acknowledged: NO_ACKS },
    ...['compaction', 'vacuum', 'recency'].map((id) => ({ acknowledged: { ...approved.acknowledged, [id]: false } })),
  ]) await waveIntent().confirm({ ...approved, ...patch }, read, trigger);
  expect(read).not.toHaveBeenCalled();
  expect(trigger).not.toHaveBeenCalled();
});

it('retires the pending check when cancelled even if the read ignores cancellation', async () => {
  const intent = waveIntent();
  const read = vi.fn().mockResolvedValue(approved.review);
  const pending = intent.confirm(approved, read, trigger);
  intent.cancel();
  await pending;
  await intent.confirm(approved, read, trigger);
  expect(trigger).not.toHaveBeenCalled();
});

it('requires a new review after a failure, capability loss, changed warning, claim or substitution', async () => {
  const fixture = waveFixture();
  const claimed = waveFixture();
  claimed.scope[0].operation_id = 'convert:other';
  for (const other of [
    claimed, waveFixture([{ ...member, state_revision: '5' }]), waveFixture([{ ...member, full_name: 'c.s.u' }]),
    waveFixture(undefined, { ...selection, plan_run_id: 'other' }),
    { ...fixture, report: { ...fixture.report, do_not: ['New warning'] } },
    { ...fixture, report: { ...fixture.report, verdict: 'BLOCKED', scope_digest: undefined } },
    { ...fixture, roots: [] }, null,
  ]) {
    const read = vi.fn(() => other ? Promise.resolve(readWaveReview(other)) : Promise.reject(Error('read failed')));
    const intent = waveIntent();
    expect(await intent.confirm(approved, read, trigger)).toEqual({ status: 'changed' });
    await intent.confirm(approved, () => Promise.resolve(approved.review), trigger);
  }
  expect(trigger).not.toHaveBeenCalled();
});

it.each(['conflict', 'error'])('does not replay a %s result', async (status) => {
  const intent = waveIntent();
  const launch = vi.fn().mockResolvedValue({ status, message: 'Inspect Activity' });
  const read = vi.fn().mockResolvedValue(approved.review);
  await intent.confirm(approved, read, launch);
  await intent.confirm(approved, read, launch);
  expect(launch).toHaveBeenCalledTimes(1);
});
