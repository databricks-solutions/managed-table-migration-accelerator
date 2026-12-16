import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerJobTriggerRoute, resolveRunPageUrl } from './job-trigger.js';
import { applyOperator, resolveOperator } from '../jobs/operator.js';
import { triggerParams } from '../jobs/job-params.js';
import { reviewedJob } from '../jobs/reviewed-job.testutil.js';
import { call, fakeApp, fakeWorkspace, runsByJob } from '../sdk/fakeWorkspace.testutil.js';
import { setWorkspaceForTest } from '../sdk/workspace.js';

/**
 * The trigger route returns run_page_url on success so the client can seed its shared
 * active-run state without waiting for the next poll. resolveRunPageUrl is the pure,
 * dependency-injected core of that: it must return the SDK's url on success and degrade to
 * null on any failure (a missing link is no worse than the poll fallback).
 */
describe('resolveRunPageUrl', () => {
  it('returns the run_page_url the SDK reports', async () => {
    const url = await resolveRunPageUrl(() => Promise.resolve({ run_page_url: 'https://ex/runs/42' }), 42);
    expect(url).toBe('https://ex/runs/42');
  });

  it('returns null when the run has no page url', async () => {
    expect(await resolveRunPageUrl(() => Promise.resolve({}), 42)).toBeNull();
  });

  it('degrades to null when getRun throws (grants / transient / not-yet-visible)', async () => {
    const url = await resolveRunPageUrl(
      () => Promise.reject(new Error('RESOURCE_DOES_NOT_EXIST')),
      42,
    );
    expect(url).toBeNull();
  });

  it('returns null (and never calls getRun) when the run id is missing', async () => {
    let called = false;
    const url = await resolveRunPageUrl(() => {
      called = true;
      return Promise.resolve({ run_page_url: 'x' });
    }, undefined);
    expect(url).toBeNull();
    expect(called).toBe(false);
  });
});

const reviewedWave = { wave_ids: 'wave_01', expected_plan_run_id: 'p1', expected_scope_digest: 'a'.repeat(64) };
const requestId = '11111111-2222-4333-8444-555555555555';

describe.each([
  { alias: 'convert' as const, scope: reviewedWave },
  { alias: 'bulk_convert' as const, scope: { plan_run_id: 'p1', batch_id: 'batch_01', expected_batch_digest: 'b'.repeat(64) } },
])('POST /api/jobs/$alias/trigger', ({ alias, scope }) => {
  const { app, post } = fakeApp();
  registerJobTriggerRoute(app);
  const submit = (params: Record<string, unknown>) => call(post['/api/jobs/:alias/trigger'], {
    params: { alias },
    body: { request_id: requestId, params: { ...scope, confirm_compaction_paused: true, ...params } },
    headers: { 'x-forwarded-preferred-username': 'alice@corp.com' },
  });
  const ws = fakeWorkspace({
    ...runsByJob({}),
    getJob: (id) => Promise.resolve(reviewedJob(alias, id)),
    runNow: () => Promise.resolve({ run_id: 42 }),
    getRun: () => Promise.resolve({}),
  });
  const sdk = vi.fn(() => ws);

  beforeEach(() => {
    vi.stubEnv(`DATABRICKS_JOB_${alias.toUpperCase()}`, '123');
    vi.stubEnv('DATABRICKS_JOB_CONDUCTOR', '1');
    vi.stubEnv('MIGRATION_CATALOG', 'control');
    vi.stubEnv('MIGRATION_SCHEMA', 'migration');
    vi.stubEnv('MTM_TELEMETRY_ENABLED', 'false');
    setWorkspaceForTest({ app: sdk });
  });
  afterEach(() => {
    setWorkspaceForTest(null);
    vi.unstubAllEnvs();
    sdk.mockClear();
    ws.calls.length = 0;
  });

  it.each([undefined, false, 'true', 1, null])('refuses VACUUM confirmation %j before even checking active runs', async (value) => {
    // Even a fully reviewed scope cannot stand in for the operator's VACUUM confirmation.
    const res = await submit(value === undefined ? {} : { confirm_vacuum_window: value });
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ issues: [{ path: 'confirm_vacuum_window' }] });
    expect(res.body).toHaveProperty('issues.0.message', expect.stringMatching(/VACUUM.*120/i));
    expect(sdk).not.toHaveBeenCalled();
  });

  it('rejects conflicting sibling fields even when the nested params describe a valid review', async () => {
    const res = await call(post['/api/jobs/:alias/trigger'], {
      params: { alias },
      body: {
        request_id: requestId,
        params: { ...scope, confirm_compaction_paused: true, confirm_vacuum_window: true },
        target_schema: 'cat.sch',
        allow_unreviewed: true,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(sdk).not.toHaveBeenCalled();
  });

  it('checks the exact deployment immediately before sending the reviewed scope, confirmations, operator and request ID', async () => {
    const res = await submit({ confirm_vacuum_window: true });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ alias, request_id: requestId, run_id: 42 });
    expect(ws.calls.map((c) => c.method)).toEqual(['activeRuns', 'getJob', 'runNow', 'getRun']);
    expect(ws.calls[1].args).toEqual([123]);
    expect(ws.calls[2].args[0]).toEqual({
      job_id: 123,
      idempotency_token: requestId,
      job_parameters: { ...scope, confirm_compaction_paused: 'true', confirm_vacuum_window: 'true', operator: 'alice@corp.com' },
    });
  });

  it('refuses a job whose selector and worker agree on a different control namespace', async () => {
    vi.stubEnv('MIGRATION_SCHEMA', 'reviewed_elsewhere');
    const res = await submit({ confirm_vacuum_window: true });
    expect(res.statusCode).toBe(503);
    expect(ws.calls.map((c) => c.method)).toEqual(['activeRuns', 'getJob']);
  });

  it('returns a safe refusal when deployment metadata is unreadable, with no fallback launch', async () => {
    const denied = fakeWorkspace({ ...runsByJob({}), getJob: () => Promise.reject(new Error('private workspace detail')) });
    setWorkspaceForTest({ app: () => denied });
    const res = await submit({ confirm_vacuum_window: true });
    expect(res.statusCode).toBe(503);
    expect(res.body).toHaveProperty('error', expect.stringMatching(/reviewed/i));
    expect(JSON.stringify(res.body)).not.toContain('private workspace detail');
    expect(denied.calls.map((c) => c.method)).toEqual(['activeRuns', 'getJob']);
  });
});

describe('operator injection (trigger route core)', () => {
  it('does not inject operator for a non-mutating alias (wave_planner)', () => {
    const operator = resolveOperator({ 'x-forwarded-preferred-username': 'alice@corp.com' });
    expect(applyOperator('wave_planner', { wave_max_tables: '300' }, operator)).toEqual({
      wave_max_tables: '300',
    });
  });

  it('a client-supplied operator in body.params is rejected by .strict() (not spoofable)', () => {
    const parsed = triggerParams('convert')!.safeParse({
      ...reviewedWave,
      confirm_compaction_paused: true,
      confirm_vacuum_window: true,
      operator: 'spoofed@evil.com',
    });
    expect(parsed.success).toBe(false);
  });
});
