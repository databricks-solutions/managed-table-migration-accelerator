import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { approval, historical, impact, past, table } from '../pages/convert/rollback.testutil';
import type { RecoveryReview, RollbackSelector } from '../pages/convert/recoveryReview.pure';
import { useJobTrigger } from './useJobTrigger';
import { beginRollbackReview, type RollbackState } from './useRollbackImpact';

const active = vi.hoisted(() => vi.fn(() => false));
const activity = vi.hoisted(() => ({ markActive: vi.fn(), markUncertain: vi.fn(), refetch: vi.fn() }));
vi.mock('../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({ isActive: active, ...activity }) }));
const expected = (JSON.parse(readFileSync(new URL('../lib/reviewedRequests.fixture.json', import.meta.url), 'utf8')) as {
  rollback: { request_id: string; params: Record<string, string> };
}).rollback;
const accepted = { ok: true, alias: 'rollback', request_id: expected.request_id, run_id: 17,
  run_page_url: 'https://example.invalid/jobs/10/runs/17' };
const http = vi.fn<typeof fetch>();
const uuid = vi.fn(() => expected.request_id);
const posts = () => http.mock.calls.filter(([, init]) => init?.method === 'POST');
const get = '/api/rollback/impact?plan_run_id=past&wave_id=w1';

function postedBody(): unknown {
  const body = posts()[0][1]?.body;
  if (typeof body !== 'string') throw new Error('Expected a JSON POST body');
  return JSON.parse(body);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-03T00:00:00Z'));
  vi.stubGlobal('fetch', http);
  vi.stubGlobal('crypto', { randomUUID: uuid });
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  http.mockImplementation(() => Promise.resolve(Response.json(historical)));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

// The same controller and actual useJobTrigger callback as the card. No mocked POST adapter.
function open(selector: RollbackSelector = past) {
  let trigger!: ReturnType<typeof useJobTrigger>['trigger'];
  function Probe() { trigger = useJobTrigger().trigger; return null; }
  renderToStaticMarkup(<Probe />);
  let current: RecoveryReview | null = null;
  const publish = vi.fn((state: RollbackState) => { current = state.status === 'ready' ? state.review : null; });
  const session = beginRollbackReview(selector, publish);
  return { ...session, publish, shown: () => current,
    approve: (input = approval, snapshot = current) => session.confirm(snapshot, input, trigger) };
}

it('rechecks past IDs, then matches the entire shared wave request and returned identity exactly once', async () => {
  const s = open();
  await s.loaded;
  expect(http).toHaveBeenCalledExactlyOnceWith(get, expect.objectContaining({ method: 'GET', cache: 'no-store', redirect: 'error' }));
  for (const bad of [{ typed: 'w1' }, { reason: '' }, { reason: ' \t' }]) await s.approve({ ...approval, ...bad });
  expect(http).toHaveBeenCalledTimes(1);
  expect(uuid).not.toHaveBeenCalled();
  http.mockResolvedValueOnce(Response.json({ ...historical, members: historical.members.map((m) =>
    ({ ...m, evaluated_at: '2026-01-03T00:01:00Z' })) })).mockResolvedValueOnce(Response.json(accepted));
  const shown = s.shown();
  const [result] = await Promise.all([s.approve(), s.approve(approval, shown)]);
  await s.approve(approval, shown);
  expect(result).toStrictEqual({ status: 'success', runId: '17', requestId: expected.request_id, alias: 'rollback',
    runPageUrl: accepted.run_page_url });
  expect(activity.markActive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    alias: 'rollback', run_id: 17, run_page_url: accepted.run_page_url,
  }));
  expect(activity.refetch).toHaveBeenCalledTimes(1);
  expect(http.mock.calls.map(([url]) => url)).toStrictEqual([get, get, '/api/jobs/rollback/trigger']);
  expect(uuid).toHaveBeenCalledTimes(1);
  expect(posts()).toHaveLength(1);
  expect(postedBody()).toStrictEqual(expected);
});

it('submits an encoded exact table alone with no wave, recovery, operator or confirmation parameters', async () => {
  const selector = { full_name: 'c.s.é' };
  const response = { ...historical, selector, members: [{ ...impact.base, ...selector }] };
  http.mockResolvedValueOnce(Response.json(response)).mockResolvedValueOnce(Response.json(response))
    .mockResolvedValueOnce(Response.json(accepted));
  const s = open(selector);
  await s.loaded;
  await s.approve({ typed: selector.full_name, reason: 'Undo table' });
  const url = '/api/rollback/impact?full_name=c.s.%C3%A9';
  expect(http.mock.calls.map(([u]) => u)).toStrictEqual([url, url, '/api/jobs/rollback/trigger']);
  expect(postedBody()).toStrictEqual({ request_id: expected.request_id,
    params: { full_name: 'c.s.é', reason: 'Undo table', expected_recovery_digest: 'b'.repeat(64) } });
});

it('encodes both historical IDs, rejects operation recovery and never widens a failed read', async () => {
  http.mockRejectedValueOnce(new Error('offline'));
  const s = open({ plan_run_id: 'old/+a', wave_id: 'w&1' });
  await s.loaded;
  await s.approve();
  const mixed = { ...table, recover_operation_id: 'rollback:x' };
  await open(mixed).loaded;
  expect(http.mock.calls.map(([u]) => u)).toStrictEqual(['/api/rollback/impact?plan_run_id=old%2F%2Ba&wave_id=w%261']);
  expect(uuid).not.toHaveBeenCalled();
});

it.each(['digest', 'missing digest', 'deployment', 'owner', 'pending', 'revision', 'cycle', 'object', 'deadline',
  'state', 'expired sibling', 'same count', 'duplicate', 'stale', 'incomplete', 'selector', 'read failure', 'malformed'])(
  'discards the whole approval on a changed or unavailable final read: %s', async (change) => {
    const s = open();
    await s.loaded;
    const approved = s.shown();
    const fresh = structuredClone(historical);
    const [target, sibling] = fresh.members;
    if (change === 'digest') fresh.expected_recovery_digest = 'd'.repeat(64);
    if (change === 'missing digest') Object.assign(fresh, { expected_recovery_digest: undefined });
    if (change === 'deployment') Object.assign(fresh, { reason: 'Cannot verify cycle-v1.' });
    if (change === 'owner') target.operation_id = 'rollback:y';
    if (change === 'pending') Object.assign(target, { disposition: 'RECOVERY_PENDING', reason: 'inspect_operation' });
    if (change === 'revision') target.state_revision = '9007199254740994';
    if (change === 'cycle') target.conversion_cycle_id = 'new';
    if (change === 'object') target.uc_table_id = 'replacement';
    if (change === 'deadline') Object.assign(target, {
      cleanup_deadline: '2026-01-15T00:00:19.123464Z', cleanup_deadline_us: '1768435219123464',
    });
    if (change === 'state') target.state = 'CONVERTED';
    if (change === 'expired sibling') sibling.uc_table_id = 'other';
    if (change === 'same count') sibling.full_name = 'c.s.another';
    if (change === 'duplicate') sibling.full_name = 'C.S.T';
    if (change === 'stale') fresh.members.forEach((m) => { m.evaluated_at = '2026-01-03T00:00:00Z'; });
    if (change === 'incomplete') fresh.complete = false;
    if (change === 'selector') fresh.selector.plan_run_id = 'current';
    http.mockResolvedValueOnce(change === 'malformed' ? new Response('not JSON')
      : Response.json(fresh, { status: change === 'read failure' ? 503 : 200 }));
    await s.approve();
    await s.approve(approval, approved);
    expect(s.publish).toHaveBeenLastCalledWith({ status: 'invalid' });
    expect(http).toHaveBeenCalledTimes(2);
    expect(posts()).toHaveLength(0);
    expect(uuid).not.toHaveBeenCalled();
  });

it.each(['open', 'confirm', 'focus'])('aborts a delayed %s read, including fetches that ignore cancellation', async (stage) => {
  let finish!: (r: Response) => void;
  const delayed = new Promise<Response>((resolve) => { finish = resolve; });
  if (stage !== 'open') http.mockResolvedValueOnce(Response.json(historical));
  http.mockReturnValueOnce(delayed);
  const s = open();
  if (stage !== 'open') await s.loaded;
  const old = s.shown();
  const pending = stage === 'open' ? s.loaded : s.approve();
  const signal = http.mock.calls.at(-1)?.[1]?.signal;
  if (stage === 'focus') window.dispatchEvent(new Event('focus'));
  else s.cancel();
  expect(signal?.aborted).toBe(true);
  finish(Response.json(historical));
  await pending;
  await s.approve(approval, old);
  expect(http).toHaveBeenCalledTimes(stage === 'open' ? 1 : stage === 'confirm' ? 2 : 3);
  expect(posts()).toHaveLength(0);
  expect(uuid).not.toHaveBeenCalled();
});

it('refreshes on both UTC boundaries and focus without carrying consent or launching', async () => {
  vi.setSystemTime(new Date('2026-01-14T23:59:59Z'));
  const next = { ...historical, members: [{ ...impact.base, evaluated_at: '2026-01-14T23:59:59Z' }] };
  const gap = { ...next, expected_recovery_digest: undefined, reason: 'No eligible tables',
    members: [{ ...impact.base, evaluated_at: impact.base.rollback_deadline, disposition: 'EXPIRED', reason: 'at_deadline' }] };
  http.mockResolvedValueOnce(Response.json(next)).mockResolvedValueOnce(Response.json(next))
    .mockResolvedValueOnce(Response.json(gap)).mockResolvedValueOnce(Response.json({ ...gap, members: [
      { ...gap.members[0], evaluated_at: impact.base.cleanup_deadline }] }));
  const s = open();
  await s.loaded;
  const first = s.shown();
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(0);
  expect(s.shown()).not.toBe(first);
  await s.approve(approval, first);
  await vi.advanceTimersByTimeAsync(1124);
  expect(s.shown()?.members[0].reason).toBe('at_deadline');
  await vi.advanceTimersByTimeAsync(19001);
  expect(http.mock.calls.map(([url]) => url)).toStrictEqual([get, get, get, get]);
  await s.approve();
  expect(uuid).not.toHaveBeenCalled();
  s.cancel();
  window.dispatchEvent(new Event('focus'));
  expect(http).toHaveBeenCalledTimes(4);
});

it('rejects a final response after the boundary even if the timer has not fired', async () => {
  const s = open();
  await s.loaded;
  const pending = s.approve();
  vi.setSystemTime(new Date('2026-01-15T00:00:01Z'));
  await pending;
  expect(posts()).toHaveLength(0);
});

it('disarms immediately on lost focus even when the final GET completes before focus returns', async () => {
  const s = open();
  await s.loaded;
  const pending = s.approve();
  window.dispatchEvent(new Event('blur'));
  await pending;
  expect(posts()).toHaveLength(0);
  expect(s.shown()).toBeNull();
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(0);
  expect(s.shown()?.digest).toBe(historical.expected_recovery_digest);
});

it.each([400, 503, 409, 502, 'wrong alias', 'wrong request', 'wrong run', 'lost response'])(
  'retires consent after refusal or uncertain submission: %s', async (code) => {
    const s = open();
    await s.loaded;
    const shown = s.shown();
    http.mockResolvedValueOnce(Response.json(historical));
    if (code === 'lost response') http.mockRejectedValueOnce(new Error('offline'));
    else if (typeof code === 'number') http.mockResolvedValueOnce(Response.json(code === 409
      ? { error: 'active', run_id: 19 } : { error: 'refused' }, { status: code }));
    else http.mockResolvedValueOnce(Response.json({ ...accepted, ...({
      'wrong alias': { alias: 'cleanup' }, 'wrong request': { request_id: 'f4d20853-e405-43ad-8397-99054df782b3' },
      'wrong run': { run_id: 18 },
    }[code]) }));
    const result = await s.approve();
    expect(result?.status).toBe(code === 409 ? 'conflict' : 'error');
    if (typeof code === 'string' || code === 502) {
      expect(result?.status === 'error' && result.message).toContain('Submission uncertain');
      expect(activity.markUncertain).toHaveBeenCalledExactlyOnceWith({ alias: 'rollback', requestId: expected.request_id });
    } else expect(activity.markUncertain).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('focus'));
    await s.approve(approval, shown);
    expect(http).toHaveBeenCalledTimes(3);
    expect(posts()).toHaveLength(1);
    expect(uuid).toHaveBeenCalledTimes(1);
  });
