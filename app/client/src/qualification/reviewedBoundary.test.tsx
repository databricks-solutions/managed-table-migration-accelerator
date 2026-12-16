import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useJobTrigger, type TriggerParams } from '../hooks/useJobTrigger';
import { batchParams, waveParams } from '../lib/reviewedLaunch.pure';
import { readWaveReview } from '../lib/reviewScope.pure';
import { writerWaveFixture } from '../lib/reviewWave.testutil';
import { batchReviewTarget, readBatchReview } from '../pages/bulk/batchReview.pure';
import { batchFixture } from '../pages/bulk/batchReview.testutil';
import { readRecoveryReview, rollbackParams } from '../pages/convert/recoveryReview.pure';
import { approval, historical, past } from '../pages/convert/rollback.testutil';

// The individual controller suites exercise review and recheck. Here a second
// mounted control races a pending POST, before the active-run poll knows about it.
const activity = vi.hoisted(() => ({ isActive: () => false, markActive: vi.fn(), markUncertain: vi.fn(), refetch: vi.fn() }));
vi.mock('../context/ActiveRunsProvider', () => ({ useActiveRuns: () => activity }));

function dialog() {
  let job!: ReturnType<typeof useJobTrigger>;
  function Probe() { job = useJobTrigger(); return null; }
  renderToStaticMarkup(<Probe />);
  return job;
}

type Body = { request_id: string; params: TriggerParams };
const expected = JSON.parse(readFileSync(new URL('../lib/reviewedRequests.fixture.json', import.meta.url), 'utf8')) as
  Record<'batch' | 'rollback', Body>;
const consent = { compaction: true, vacuum: true };
const http = vi.fn<typeof fetch>();
const uuid = vi.fn<() => string>();

beforeEach(() => {
  vi.stubGlobal('fetch', http);
  vi.stubGlobal('crypto', { randomUUID: uuid });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function single() {
  const review = readWaveReview(writerWaveFixture(['42']));
  if (review.kind !== 'ready') throw Error('Expected the verified writer review');
  return waveParams(review.pin, review.report.scope_digest, consent);
}

function parallel() {
  const { rows, rollup, response } = batchFixture();
  const review = readBatchReview(batchReviewTarget(rollup, rows, 'p1')!, response)!;
  return batchParams(review, review.batch_digest, consent);
}

const cases = [
  {
    alias: 'convert', build: single,
    body: { request_id: '00000000-0000-4000-8000-000000000004', params: {
      wave_ids: 'w', expected_plan_run_id: 'p', expected_scope_digest: 'a'.repeat(64),
      confirm_compaction_paused: true, confirm_vacuum_window: true,
    } },
    foreign: { confirm_vacuum: true },
  },
  { alias: 'bulk_convert', build: parallel, body: expected.batch, foreign: { wave_ids: 'w1' } },
  {
    alias: 'rollback', build: () => rollbackParams(readRecoveryReview(past, historical)!, approval),
    body: expected.rollback, foreign: { recover_operation_id: 'rollback:1' },
  },
  {
    alias: 'cleanup', build: () => ({ full_name: 'c.s.t', confirm_vacuum: true }),
    body: { request_id: '00000000-0000-4000-8000-000000000007', params: { full_name: 'c.s.t', confirm_vacuum: true } },
    foreign: { confirm_vacuum_window: true },
  },
] satisfies { alias: string; build: () => TriggerParams | null; body: Body; foreign: TriggerParams }[];

describe.each(cases)('$alias at the checked HTTP boundary', ({ alias, build, body, foreign }) => {
  it('rejects an approval or selector from another scope before allocating an ID', async () => {
    expect(await dialog().trigger(alias, { ...build(), ...foreign })).toMatchObject({ status: 'error', retryable: false });
    expect(uuid).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expect(activity.markActive).not.toHaveBeenCalled();
    expect(activity.markUncertain).not.toHaveBeenCalled();
  });

  it.each(['accepted', 'other UUID', 'incompatible'])('sends one exact intent across competing controls: %s', async (reply) => {
    const requestId = body.request_id;
    uuid.mockReturnValueOnce(requestId);
    const receipt = { ok: true, alias, run_id: 31,
      request_id: reply === 'other UUID' ? '00000000-0000-4000-8000-000000000099' : requestId };
    http.mockResolvedValueOnce(reply === 'incompatible'
      ? Response.json({ error: 'Cannot verify deployed job' }, { status: 503 })
      : Response.json(receipt));
    const first = dialog();
    const other = dialog();
    expect(http).not.toHaveBeenCalled();
    const params = build()!;
    const [result, duplicate] = await Promise.all([first.trigger(alias, params), other.trigger(alias, params)]);
    expect(duplicate).toMatchObject({ status: 'error', retryable: false });
    expect(await first.trigger(alias, params)).toStrictEqual({ status: 'idle' });
    expect(await other.trigger(alias, params)).toStrictEqual({ status: 'idle' });
    expect(uuid).toHaveBeenCalledTimes(1);
    expect(http).toHaveBeenCalledExactlyOnceWith(`/api/jobs/${alias}/trigger`, expect.objectContaining({
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
    }));
    const sent = http.mock.calls[0][1]?.body;
    if (typeof sent !== 'string') throw Error('Expected a JSON request body');
    expect(JSON.parse(sent)).toStrictEqual(body);
    if (reply === 'other UUID') expect(activity.markUncertain).toHaveBeenCalledExactlyOnceWith({ alias, requestId });
    else expect(activity.markUncertain).not.toHaveBeenCalled();
    if (reply === 'accepted') {
      expect(result).toMatchObject({ status: 'success', alias, requestId, runId: '31' });
      expect(activity.markActive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ alias, run_id: 31 }));
      expect(activity.refetch).toHaveBeenCalledTimes(1);
    } else {
      expect(result).toMatchObject({ status: 'error', retryable: false });
      if (result.status !== 'error') throw Error('Expected an inspection path');
      expect(result.message).toContain(reply === 'incompatible' ? 'deployment owner' : 'Submission uncertain');
      if (reply === 'other UUID') expect(result.message).toContain(requestId);
      expect(activity.markActive).not.toHaveBeenCalled();
      expect(activity.refetch).not.toHaveBeenCalled();
    }
  });
});
