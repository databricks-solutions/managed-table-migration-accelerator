import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordRun, startTracking, type ActiveRun } from '../context/activeRuns.pure';
import { useJobTrigger, type TriggerParams } from './useJobTrigger';

const active = vi.hoisted(() => vi.fn<(alias: string) => boolean>());
const markActive = vi.hoisted(() => vi.fn<(run: ActiveRun) => void>());
const markUncertain = vi.hoisted(() => vi.fn());
const refetch = vi.hoisted(() => vi.fn<() => void>());
vi.mock('../context/ActiveRunsProvider', () => ({
  useActiveRuns: () => ({ isActive: active, markActive, markUncertain, refetch }),
}));

// Capture the real hook's callbacks from one render. Intentionally no intervening
// render between clicks: a disabled state update cannot serve as the submit lock.
function dialog() {
  let callbacks!: ReturnType<typeof useJobTrigger>;
  function Probe() {
    callbacks = useJobTrigger();
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return callbacks;
}

const requestId = '00000000-0000-4000-8000-000000000001';
const runUrl = 'https://example.invalid/jobs/10/runs/42?o=1';
const submitted = { ok: true, alias: 'convert', request_id: requestId, run_id: 42, run_page_url: runUrl };
const maintenance = { confirm_compaction_paused: true, confirm_vacuum_window: true };
const wave = { wave_ids: 'w1', expected_plan_run_id: 'p1', expected_scope_digest: 'c'.repeat(64), ...maintenance };
const batch = { plan_run_id: 'p1', batch_id: 'b1', expected_batch_digest: 'a'.repeat(64), ...maintenance };
const rollback = {
  plan_run_id: 'past', wave_id: 'w1', reason: 'Restore external table', expected_recovery_digest: 'b'.repeat(64),
};
const cleanup = { full_name: 'c.s.t', confirm_vacuum: true };
const post = vi.fn<typeof fetch>();
const uuid = vi.fn<() => string>();

beforeEach(() => {
  active.mockReturnValue(false);
  uuid.mockReturnValue(requestId);
  post.mockResolvedValue(Response.json(submitted));
  vi.stubGlobal('fetch', post);
  vi.stubGlobal('crypto', { randomUUID: uuid });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function captured(alias: string): unknown {
  expect(post).toHaveBeenCalledTimes(1);
  expect(uuid).toHaveBeenCalledTimes(1);
  const [url, init] = post.mock.calls[0];
  expect(url).toBe(`/api/jobs/${alias}/trigger`);
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' } });
  if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
  return JSON.parse(init.body) as unknown;
}

function expectRegistration(alias: string, state: 'PENDING' | null, url: string | null = runUrl) {
  expect(markUncertain).not.toHaveBeenCalled();
  expect(markActive).toHaveBeenCalledExactlyOnceWith({
    alias, run_id: 42, run_page_url: url, state, start_time: null,
  });
  expect(refetch).toHaveBeenCalledTimes(1);
  expect(markActive).toHaveBeenCalledBefore(refetch);
}

function expectNoRegistration() {
  expect(markActive).not.toHaveBeenCalled();
  expect(refetch).not.toHaveBeenCalled();
}

describe('one confirmed intent', () => {
  // The Python journey oracle checks the same whole bodies. Only use the
  // fixture to supply the UUID and the expectation, never as the input params.
  it.each([
    ['batch', 'bulk_convert', batch],
    ['rollback', 'rollback', rollback],
  ] as const)('captures the independently constructed %s request exactly', async (key, alias, params) => {
    const fixture = JSON.parse(readFileSync(new URL('../lib/reviewedRequests.fixture.json', import.meta.url), 'utf8')) as
      Record<'batch' | 'rollback', { request_id: string; params: unknown }>;
    const expected = fixture[key];
    uuid.mockReturnValueOnce(expected.request_id);
    post.mockResolvedValueOnce(Response.json({ ...submitted, alias, request_id: expected.request_id }));
    const d = dialog();
    const [first] = await Promise.all([d.trigger(alias, params), d.trigger(alias, params)]);
    expect(first).toMatchObject({ status: 'success', requestId: expected.request_id, alias, runId: '42' });
    expect(captured(alias)).toStrictEqual(expected);
  });

  it.each([
    ['convert', wave], ['bulk_convert', batch], ['rollback', rollback], ['cleanup', cleanup],
  ] as const)('locks %s synchronously and returns the exact run only to the first caller', async (alias, params) => {
    post.mockResolvedValueOnce(Response.json({ ...submitted, alias }));
    const d = dialog();
    expect(d.phase.status).toBe('idle');
    expect(post).not.toHaveBeenCalled();
    const first = d.trigger(alias, params);
    const duplicate = d.trigger(alias, params);
    const changed = d.trigger('conductor');
    expect(post).toHaveBeenCalledTimes(1);
    expect(await first).toMatchObject({ status: 'success', runId: '42', runPageUrl: runUrl });
    expect(await duplicate).toStrictEqual({ status: 'idle' });
    expect(await changed).toStrictEqual({ status: 'idle' });
    await d.trigger(alias, params);
    expectRegistration(alias, 'PENDING');
    expect(captured(alias)).toStrictEqual({ request_id: requestId, params });
  });

  it('retires the old callback even on a close during the final preflight', async () => {
    const stale = dialog();
    stale.reset();
    await stale.trigger('convert', wave);
    expect(post).not.toHaveBeenCalled();
    expect(uuid).not.toHaveBeenCalled();
    expectNoRegistration();
  });

  it('arms only the new render after close and ignores another reset from the old review', async () => {
    const renders: ReturnType<typeof useJobTrigger>[] = [];
    function Probe() {
      const job = useJobTrigger();
      renders.push(job);
      if (renders.length === 1) job.reset();
      return null;
    }
    renderToStaticMarkup(<Probe />);
    const [stale, reopened] = renders;
    stale.reset();
    await stale.trigger('convert', wave);
    expect(post).not.toHaveBeenCalled();
    expect((await reopened.trigger('convert', wave)).status).toBe('success');
    expect(captured('convert')).toStrictEqual({ request_id: requestId, params: wave });
  });

  it('does not send a request without a valid UUID', async () => {
    uuid.mockReturnValueOnce('bad-id');
    const d = dialog();
    const result = await d.trigger('convert', wave);
    expect(result).toMatchObject({ status: 'error', retryable: false });
    if (result.status === 'error') expect(result.message).toMatch(/request ID/i);
    await d.trigger('convert', wave);
    expect(post).not.toHaveBeenCalled();
    expect(uuid).toHaveBeenCalledTimes(1);
    expect(markUncertain).not.toHaveBeenCalled();
  });

  it('retains only the original request after reset even if a different parent and UUID arrive late', async () => {
    post.mockResolvedValueOnce(Response.json({
      ...submitted, alias: 'rollback', request_id: '00000000-0000-4000-8000-000000000099',
    }));
    const d = dialog();
    const result = d.trigger('convert', wave);
    d.reset();
    expect(await result).toStrictEqual({ status: 'idle' });
    expect(markUncertain).toHaveBeenCalledExactlyOnceWith({ alias: 'convert', requestId });
    expectNoRegistration();
    expect(captured('convert')).toStrictEqual({ request_id: requestId, params: wave });
  });

  it('retains the exact run after reset but retires the caller and blocks a second dialog during POST', async () => {
    let finish!: (value: Response) => void;
    post.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const d = dialog();
    const first = d.trigger('convert', wave);
    d.reset();
    const second = dialog().trigger('convert', wave);
    expectNoRegistration();
    finish(Response.json(submitted));
    expect((await first).status).toBe('idle');
    expect((await second).status).not.toBe('success');
    expectRegistration('convert', 'PENDING');
    expect(captured('convert')).toStrictEqual({ request_id: requestId, params: wave });
  });

  it('tracks another parent on a late 409 without reporting submission or calling the retired dialog', async () => {
    post.mockResolvedValueOnce(Response.json({ error: 'Already active', run_id: 42 }, { status: 409 }));
    const d = dialog();
    const result = d.trigger('convert', wave);
    d.reset();
    expect(await result).toStrictEqual({ status: 'idle' });
    expectRegistration('convert', null, null);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('blocks active aliases but allows a deliberately confirmed queued team pin exactly once', async () => {
    active.mockReturnValue(true);
    await dialog().trigger('convert', wave);
    await dialog().trigger('conductor', {});
    await dialog().trigger('conductor', { pin_action: 'none' });
    expect(post).not.toHaveBeenCalled();
    expectNoRegistration();
    const running = { alias: 'conductor', run_id: 41, run_page_url: null, state: 'RUNNING', start_time: 123 };
    let tracking = { ...startTracking(), runs: [running] as ActiveRun[] };
    markActive.mockImplementation((run) => { tracking = recordRun(tracking, run); });
    post.mockResolvedValueOnce(Response.json({ ...submitted, alias: 'conductor' }));
    const params = { pin_action: 'add', pin_scope: 'c.s', pin_reason: 'pilot' };
    const d = dialog();
    const result = d.trigger('conductor', params);
    await d.trigger('conductor', params);
    expect((await result).status).toBe('success');
    expectRegistration('conductor', 'PENDING');
    expect(tracking.runs).toStrictEqual([running, markActive.mock.calls[0][0]]);
    expect(captured('conductor')).toStrictEqual({ request_id: requestId, params });
  });

  it('does not let a plain refresh or the same pin race a pending pin before the first poll', async () => {
    const params = { pin_action: 'clear' };
    post.mockResolvedValueOnce(Response.json({ ...submitted, alias: 'conductor' }));
    await Promise.all([
      dialog().trigger('conductor', params),
      dialog().trigger('conductor', params),
      dialog().trigger('conductor'),
    ]);
    expect(captured('conductor')).toStrictEqual({ request_id: requestId, params });
  });

  const group = { plan_run_id: 'p1', wave_id: 'w1' };
  const parallel = { plan_run_id: 'p1', batch_id: 'b1' };
  const filters = { catalog_filter: 'c', schema_filter: 's' };
  const escaped = { catalog_filter: 'main\\_us', schema_filter: 'café-sales\\_\\_1' };
  it.each([
    ['campaign', { target_schema: 'c.s' }],
    ['campaign', { target_schema: 'c.s', confirm_compaction_paused: false, include_streaming: true }],
    ['dry_run', filters], ['validate', filters],
    ['dry_run', escaped], ['validate', escaped],
    ['profiler', { catalog_filter: 'main_*', schema_filter: '*' }],
    ['freeze', { ...group, confirm_execute: false }], ['freeze', { ...group, confirm_execute: true }],
    ['lease_ownership', { ...group, confirm_execute: true }], ['lease_ownership', { ...parallel, confirm_execute: false }],
    ['unfreeze_verify', { ...group, confirm_execute: true }],
    ['bulk_freeze', { ...parallel, confirm_execute: false }], ['bulk_validate', parallel],
    ['bulk_unfreeze', { ...parallel, confirm_execute: true }],
    ['reshare', { ...group, confirm_execute: true }],
    ['enable_compat', { ...parallel, confirm_execute: false }],
    ['enable_optimization', { ...parallel, confirm_execute: true, auto_liquid_policy: 'recommend' }],
    ['rollback', { full_name: 'c.s.t', reason: rollback.reason, expected_recovery_digest: rollback.expected_recovery_digest }],
    ['cleanup', cleanup],
  ] satisfies [string, TriggerParams][])('preserves the exact %s scope and any preview flag (%#)', async (alias, params) => {
    post.mockResolvedValueOnce(Response.json({ ...submitted, alias, run_page_url: null }));
    expect(await dialog().trigger(alias, params)).toMatchObject({ status: 'success', runId: '42' });
    expectRegistration(alias, 'PENDING', null);
    expect(captured(alias)).toStrictEqual({ request_id: requestId, params });
  });

  describe.each(['dry_run', 'validate'])('%s schema checks', (alias) => {
    it.each([
      {}, { catalog_filter: 'c' }, { schema_filter: 's' }, { ...filters, wave_id: 'w1' },
      { ...filters, schema_filter: '*' }, { ...filters, catalog_filter: 'c*' },
      { ...filters, schema_filter: 's%' }, { ...filters, catalog_filter: 'c?' },
      { ...filters, catalog_filter: 'main_us' }, { ...filters, schema_filter: 's\\_1_2' },
      { ...filters, schema_filter: 's\\\\_1' }, { ...filters, catalog_filter: 'c\\' },
      { ...filters, schema_filter: 's\\%' }, { ...filters, catalog_filter: 'c.s' },
      { ...filters, schema_filter: 's.t' }, { ...filters, schema_filter: 's,t' },
      { ...filters, catalog_filter: ' c' }, { ...filters, schema_filter: false },
    ] satisfies TriggerParams[])('refuses a missing, broad or malformed selector %j before dispatch', async (params) => {
      expect(await dialog().trigger(alias, params)).toMatchObject({ status: 'error', retryable: false });
      expect(uuid).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['campaign', { target_schema: '' }],
    ['campaign', { target_schema: 'c.*' }],
    ['campaign', { target_schema: 'c.s%' }],
    ['campaign', { target_schema: 'c.s_1' }],
    ['campaign', { target_schema: 'c.s', confirm_compaction_paused: true }],
    ['dry_run', { catalog_filter: 'c', schema_filter: '' }],
    ['validate', { catalog_filter: 'c', schema_filter: undefined }],
    ['freeze', { plan_run_id: 'p1', wave_id: '', confirm_execute: true }],
    ['freeze', { ...group, confirm_execute: 'true' }],
    ['bulk_freeze', { plan_run_id: undefined, batch_id: 'b1', confirm_execute: true }],
    ['lease_ownership', { plan_run_id: 'p1', confirm_execute: true }],
    ['reshare', { wave_id: 'w1', confirm_execute: true }],
    ['reshare', { ...group, finish_action: 'reopen', action_keys: '', confirm_execute: true }],
    ['unfreeze_verify', { batch_id: 'b1', plan_run_id: 'p1', confirm_execute: true }],
    ['enable_optimization', { ...parallel, target_schema: 'c.s' }],
    ['convert', { ...wave, confirm_compaction_paused: false }],
    ['convert', { ...wave, confirm_vacuum_window: 'true' }],
    ['convert', { ...wave, expected_scope_digest: undefined }],
    ['convert', { ...wave, wave_ids: 'w1,w2' }],
    ['convert', { ...wave, allow_unreviewed: false }],
    ['convert', { ...wave, operator: '' }],
    ['bulk_convert', { ...batch, confirm_vacuum_window: false }],
    ['bulk_convert', { ...batch, confirm_compaction_paused: undefined }],
    ['bulk_convert', { ...batch, batch_id: ' b1' }],
    ['bulk_convert', { ...batch, expected_batch_digest: 'A'.repeat(64) }],
    ['bulk_convert', { ...batch, confirm: true }],
    ['bulk_convert', { ...batch, wave_ids: 'w1' }],
    ['rollback', { ...rollback, recover_operation_id: 'op' }],
    ['rollback', { ...rollback, full_name: 'c.s.t' }],
    ['rollback', { ...rollback, expected_recovery_digest: '' }],
    ['rollback', { ...rollback, reason: ' ' }],
    ['cleanup', { ...cleanup, confirm_vacuum: false }],
    ['cleanup', { ...cleanup, full_name: '*' }],
    ['cleanup', { ...cleanup, confirm_execute: true }],
  ] satisfies [string, TriggerParams][])('does not send incomplete, disapproved or widened %s parameters (%#)', async (alias, params) => {
    const d = dialog();
    expect(await d.trigger(alias, params)).toMatchObject({ status: 'error', retryable: false });
    await d.trigger('convert', wave);
    expect(post).not.toHaveBeenCalled();
    expect(uuid).not.toHaveBeenCalled();
    expectNoRegistration();
  });
});

describe('checked trigger responses', () => {
  it.each([
    { ok: false }, { alias: 'bulk_convert' }, { request_id: `${requestId} ` },
    { run_id: undefined }, { run_id: -1 }, { run_id: 0 }, { run_id: 1.5 },
    { run_id: '1e2' }, { run_id: Number.MAX_SAFE_INTEGER + 1 },
    { run_page_url: 'https://example.invalid/run/123' }, { run_page_url: 42 },
  ])('requires a matching acceptance (%j)', async (change) => {
    post.mockResolvedValueOnce(Response.json({ ...submitted, ...change }));
    await expectUncertainOnce();
  });

  async function expectUncertainOnce() {
    const d = dialog();
    const result = await d.trigger('convert', wave);
    expect(result).toMatchObject({ status: 'error', retryable: false });
    if (result.status !== 'error') throw new Error('Expected an uncertain submission');
    expect(result.message).toContain('Submission uncertain — inspect Activity');
    expect(result.message).toContain(requestId);
    expect(result).not.toHaveProperty('runId');
    await d.trigger('convert', wave);
    expect(markUncertain).toHaveBeenCalledExactlyOnceWith({ alias: 'convert', requestId });
    expectNoRegistration();
    expect(captured('convert')).toStrictEqual({ request_id: requestId, params: wave });
  }

  it.each([{}, { run_id: 0 }, { run_id: 41, run_page_url: runUrl }])(
    'does not register an unidentifiable conflict %j', async (fields) => {
      post.mockResolvedValueOnce(Response.json({ error: 'Already active', ...fields }, { status: 409 }));
      await expectUncertainOnce();
    },
  );

  it('never assumes a transport failure means the route was not reached', async () => {
    post.mockRejectedValueOnce(new TypeError('Connection lost'));
    await expectUncertainOnce();
  });

  it.each([200, 400, 409, 502, 503])('never replays a malformed HTTP %i response', async (status) => {
    post.mockResolvedValueOnce(new Response('not JSON', { status }));
    await expectUncertainOnce();
  });

  it.each([500, 502, 504])('does not retry an ambiguous HTTP %i response', async (status) => {
    post.mockResolvedValueOnce(Response.json({ error: 'Upstream unavailable' }, { status }));
    await expectUncertainOnce();
  });

  it('treats a refusal mixed with a run ID as uncertain', async () => {
    post.mockResolvedValueOnce(Response.json({ error: 'Unavailable', run_id: 42 }, { status: 503 }));
    await expectUncertainOnce();
  });

  it('keeps an exact legacy Jobs link with the run in the fragment', async () => {
    const link = 'https://example.invalid/?o=1#job/11/run/42';
    post.mockResolvedValueOnce(Response.json({ ...submitted, run_page_url: link }));
    expect(await dialog().trigger('convert', wave)).toMatchObject({
      status: 'success', alias: 'convert', runId: '42', runPageUrl: link, requestId,
    });
  });

  it('bounds the wait even when the response body hangs, without replay', async () => {
    vi.useFakeTimers();
    const response = Response.json(submitted);
    vi.spyOn(response, 'json').mockReturnValueOnce(new Promise(() => {}));
    post.mockResolvedValueOnce(response);
    const d = dialog();
    const result = d.trigger('convert', wave);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(post.mock.calls[0][1]?.signal?.aborted).toBe(true);
    const timeout = await result;
    expect(timeout).toMatchObject({ status: 'error', retryable: false });
    if (timeout.status === 'error') expect(timeout.message).toContain('inspect Activity');
    await d.trigger('convert', wave);
    expect(markUncertain).toHaveBeenCalledExactlyOnceWith({ alias: 'convert', requestId });
    expectNoRegistration();
    expect(post).toHaveBeenCalledTimes(1);
    expect(uuid).toHaveBeenCalledTimes(1);
  });

  it.each([
    [400, 'Invalid job parameters', /review/i],
    [404, 'Unknown job alias: convert', /configur/i],
    [500, 'No valid job id configured for convert (set DATABRICKS_JOB_CONVERT)', /configur/i],
    [503, 'Cannot verify reviewed conversion support for convert.', /evidence|deploy/i],
  ] as const)('requires a new review or inspection after HTTP %i', async (status, error, remedy) => {
    const d = dialog();
    const issues = [{ path: 'wave_ids', message: 'Group changed' }];
    post.mockResolvedValueOnce(Response.json({ error, issues }, { status }));
    const result = await d.trigger('convert', wave);
    expect(result).toMatchObject({ status: 'error', retryable: false });
    if (result.status !== 'error') throw new Error('Expected a refusal');
    expect(result.message).toMatch(remedy);
    if (status === 400) expect(result.message).toContain('wave_ids: Group changed');
    await d.trigger('convert', wave);
    expect(markUncertain).not.toHaveBeenCalled();
    expectNoRegistration();
    expect(post).toHaveBeenCalledTimes(1);
    expect(uuid).toHaveBeenCalledTimes(1);
  });

  it('identifies the other run on 409 without claiming it was this request', async () => {
    post.mockResolvedValueOnce(Response.json({ error: 'Already active', run_id: 42, run_page_url: runUrl }, { status: 409 }));
    const d = dialog();
    const result = await d.trigger('convert', wave);
    expect(result).toMatchObject({ status: 'conflict', runId: '42', runPageUrl: runUrl });
    if (result.status === 'conflict') expect(result.message).toMatch(/inspect/i);
    expect(result).not.toHaveProperty('requestId');
    await d.trigger('convert', wave);
    expectRegistration('convert', null);
    expect(post).toHaveBeenCalledTimes(1);
  });
});
