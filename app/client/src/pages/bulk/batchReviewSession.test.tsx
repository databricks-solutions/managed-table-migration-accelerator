import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useJobTrigger } from '../../hooks/useJobTrigger';
import { batchFixture } from './batchReview.testutil';
import { batchReviewTarget, type BatchReview } from './batchReview.pure';
import { beginBatchReview, emptyBatchConsent, type BatchReviewState } from './batchReviewSession';

const active = vi.hoisted(() => vi.fn(() => false));
const activity = vi.hoisted(() => ({ markActive: vi.fn(), markUncertain: vi.fn(), refetch: vi.fn() }));
vi.mock('../../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({ isActive: active, ...activity }) }));

const requestId = '00000000-0000-4000-8000-000000000002';
const reviewed = { typed: 'b1', compaction: true, vacuum: true, recency: true, readers: true };
const http = vi.fn<typeof fetch>();
const uuid = vi.fn(() => requestId);
const post = () => http.mock.calls.filter(([, init]) => init?.method === 'POST');
const reviewUrl = '/api/convert/preflight?target=batch%3Ab1&for=bulk_convert';

function open() {
  let submit!: ReturnType<typeof useJobTrigger>['trigger'];
  function Probe() {
    submit = useJobTrigger().trigger;
    return null;
  }
  renderToStaticMarkup(<Probe />);
  const { rollup, rows } = batchFixture();
  let displayed: BatchReview | null = null;
  const publish = vi.fn((state: BatchReviewState) => {
    if (state.status === 'ready') displayed = state.review;
  });
  const session = beginBatchReview(batchReviewTarget(rollup, rows, 'p1')!, publish);
  return {
    ...session, publish, review: () => displayed,
    confirm: (consent = reviewed, snapshot: BatchReview | null = displayed) => session.confirm(snapshot, consent, submit),
  };
}

beforeEach(() => {
  vi.stubGlobal('fetch', http);
  vi.stubGlobal('crypto', { randomUUID: uuid });
  http.mockImplementation(() => Promise.resolve(Response.json(batchFixture().response)));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('reads only on review and once again before the exact, single real-hook POST', async () => {
  const newer = batchFixture();
  newer.summary.as_of = '2026-12-13T12:05:00.000001Z';
  http.mockResolvedValueOnce(Response.json(batchFixture().response))
    .mockResolvedValueOnce(Response.json(newer.response))
    .mockResolvedValueOnce(Response.json({ ok: true, request_id: requestId, alias: 'bulk_convert', run_id: 101, run_page_url: null }));
  const s = open();
  await s.loaded;
  expect(http).toHaveBeenCalledExactlyOnceWith(reviewUrl, expect.objectContaining({ method: 'GET', cache: 'no-store' }));
  expect(s.publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'ready' }));
  expect(emptyBatchConsent).toStrictEqual({ typed: '', compaction: false, vacuum: false, recency: false, readers: false });
  for (const patch of [{ typed: '' }, { typed: ' b1' }, { typed: 'b2' }, { recency: false },
    { readers: false }, { compaction: false }, { vacuum: false }]) await s.confirm({ ...reviewed, ...patch });
  expect(http).toHaveBeenCalledTimes(1);
  expect(uuid).not.toHaveBeenCalled();
  const [result] = await Promise.all([s.confirm(), s.confirm()]);
  expect(result).toMatchObject({ status: 'success', runId: '101' });
  await s.confirm();
  expect(activity.markActive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ alias: 'bulk_convert', run_id: 101 }));
  expect(activity.refetch).toHaveBeenCalledTimes(1);
  expect(http.mock.calls.map(([url]) => url)).toStrictEqual([reviewUrl, reviewUrl, '/api/jobs/bulk_convert/trigger']);
  expect(uuid).toHaveBeenCalledTimes(1);
  expect(post()).toHaveLength(1);
  const body = post()[0][1]?.body;
  if (typeof body !== 'string') throw new Error('Missing JSON body');
  expect(JSON.parse(body)).toStrictEqual({ request_id: requestId, params: {
    plan_run_id: 'p1', batch_id: 'b1', expected_batch_digest: 'a'.repeat(64),
    confirm_compaction_paused: true, confirm_vacuum_window: true,
  } });
});

it('does not accept a stale callback after a new review of the same batch', async () => {
  const previous = open();
  await previous.loaded;
  previous.cancel();
  const replacement = open();
  await replacement.loaded;
  await replacement.confirm(reviewed, previous.review());
  expect(post()).toHaveLength(0);
  expect(http).toHaveBeenCalledTimes(2);
});

it.each(['digest', 'revision', 'member', 'warning', 'readers', 'eligibility', 'missing job', 'capped', 'interrupted',
  'plan', 'network', 'malformed', 'unavailable'])(
  'invalidates consent when the final read changes: %s', async (change) => {
    const s = open();
    await s.loaded;
    const { response, proposal, waves } = batchFixture();
    if (change === 'network') http.mockRejectedValueOnce(new Error('unavailable'));
    if (change === 'malformed') http.mockResolvedValueOnce(new Response('not JSON'));
    if (change === 'digest') proposal.args.expected_batch_digest = response.batch_digest = 'b'.repeat(64);
    if (change === 'revision') waves[1].members[0].state_revision = '0';
    if (change === 'member') waves[1].members[0].full_name = 'c.s2.replacement';
    if (change === 'warning') response.do_not.push('Changed warning.');
    if (change === 'readers') response.batches[0].readers_undecided = 0;
    if (change === 'eligibility') waves[0].members[0].eligibility = 'NEEDS_REVIEW';
    if (change === 'missing job') Object.assign(response, { next_step: null });
    if (change === 'capped') response.notes.push('Read was capped.');
    if (change === 'interrupted') waves[0].members[0].state = 'CONVERTING';
    if (change === 'plan') response.plan_run_id = 'p2';
    http.mockResolvedValueOnce(Response.json(response, { status: change === 'unavailable' ? 503 : 200 }));
    await s.confirm();
    await s.confirm();
    expect(s.publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'invalid' }));
    expect(http).toHaveBeenCalledTimes(2);
    expect(post()).toHaveLength(0);
    expect(uuid).not.toHaveBeenCalled();
  });

it.each(['initial read', 'confirmation read'])('close cancels the %s even when a late response ignores abort', async (when) => {
  let settle!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve) => { settle = resolve; });
  if (when === 'confirmation read') http.mockResolvedValueOnce(Response.json(batchFixture().response));
  http.mockReturnValueOnce(delayed);
  const s = open();
  if (when === 'confirmation read') await s.loaded;
  const pending = when === 'confirmation read' ? s.confirm() : s.loaded;
  s.cancel();
  expect(http.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
  s.publish.mockClear();
  settle(Response.json(batchFixture().response));
  await pending;
  await s.confirm();
  expect(s.publish).not.toHaveBeenCalled();
  expect(post()).toHaveLength(0);
});

it('never posts after an initial refusal or an intervening active run', async () => {
  http.mockResolvedValueOnce(Response.json({ verdict: 'IDLE' }));
  const bad = open();
  await bad.loaded;
  await bad.confirm();
  expect(bad.publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'invalid' }));
  const s = open();
  await s.loaded;
  active.mockReturnValue(true);
  await s.confirm();
  expect(post()).toHaveLength(0);
});

it.each([400, 409, 503, 'lost'])('does not resubmit following a refused or uncertain submission (%s)', async (status) => {
  const s = open();
  await s.loaded;
  http.mockResolvedValueOnce(Response.json(batchFixture().response));
  if (typeof status === 'string') http.mockRejectedValueOnce(new Error('lost'));
  else http.mockResolvedValueOnce(Response.json(status === 409 ? { error: 'running', run_id: 12 } : { error: 'refused' }, { status }));
  expect(await s.confirm()).toMatchObject(status === 409 ? { status: 'conflict', runId: '12' } : { status: 'error', retryable: false });
  if (status === 'lost') expect(activity.markUncertain).toHaveBeenCalledExactlyOnceWith({ alias: 'bulk_convert', requestId });
  else expect(activity.markUncertain).not.toHaveBeenCalled();
  await s.confirm();
  expect(post()).toHaveLength(1);
  expect(uuid).toHaveBeenCalledTimes(1);
});
