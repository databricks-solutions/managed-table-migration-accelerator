import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeWorkspace, runsByJob } from '../sdk/fakeWorkspace.testutil.js';
import { setWorkspaceForTest } from '../sdk/workspace.js';
import { reviewedJob } from './reviewed-job.testutil.js';
import { triggerAlias, TriggerError } from './trigger-alias.js';

describe('triggerAlias (pre-SDK validation)', () => {
  it('throws 404 TriggerError for an unknown alias', async () => {
    await expect(triggerAlias('nope', {}, { headers: {}, requestId: 'r1' }))
      .rejects.toMatchObject({ status: 404 });
  });
  it('throws 400 TriggerError when params fail the alias schema', async () => {
    // An empty scope fails validation BEFORE any SDK call.
    const noScope = { confirm_compaction_paused: true, confirm_vacuum_window: true };
    await expect(triggerAlias('convert', noScope, { headers: {}, requestId: 'r1' }))
      .rejects.toBeInstanceOf(TriggerError);
    await expect(triggerAlias('convert', noScope, { headers: {}, requestId: 'r1' }))
      .rejects.toMatchObject({ status: 400 });
  });
});

describe.each(['convert', 'bulk_convert'] as const)('triggerAlias(%s) reviewed launch', (alias) => {
  const args = {
    ...(alias === 'convert'
      ? { wave_ids: 'wave_01', expected_plan_run_id: 'p1', expected_scope_digest: 'a'.repeat(64) }
      : { plan_run_id: 'p1', batch_id: 'batch_01', expected_batch_digest: 'b'.repeat(64) }),
    confirm_compaction_paused: true,
    confirm_vacuum_window: true,
  };
  const opts = { headers: { 'x-forwarded-email': 'admin@example.invalid' }, requestId: 'same-request', surface: 'mcp' as const };
  const jobKey = `DATABRICKS_JOB_${alias.toUpperCase()}`;
  beforeEach(() => {
    vi.stubEnv(jobKey, '123');
    vi.stubEnv('DATABRICKS_JOB_CONDUCTOR', '1');
    vi.stubEnv('MIGRATION_CATALOG', 'control');
    vi.stubEnv('MIGRATION_SCHEMA', 'migration');
    vi.stubEnv('MTM_TELEMETRY_ENABLED', 'false');
  });
  afterEach(() => {
    setWorkspaceForTest(null);
    vi.unstubAllEnvs();
  });

  it.each(['0', '-1', '9007199254740993'])('does not contact the SDK for invalid binding %s', async (id) => {
    vi.stubEnv(jobKey, id);
    const app = vi.fn(() => fakeWorkspace());
    setWorkspaceForTest({ app });
    await expect(triggerAlias(alias, args, opts)).rejects.toMatchObject({ status: 500 });
    expect(app).not.toHaveBeenCalled();
  });

  it('keeps the active-run guard ahead of capability and launch', async () => {
    const api = fakeWorkspace(runsByJob({ 123: [{ run_id: 17 }] }));
    setWorkspaceForTest({ app: () => api });
    await expect(triggerAlias(alias, args, opts)).rejects.toMatchObject({ status: 409, extra: { run_id: 17 } });
    expect(api.calls.map((c) => c.method)).toEqual(['activeRuns']);
  });

  it('refuses legacy deployments from the shared MCP path', async () => {
    const api = fakeWorkspace({ ...runsByJob({}), getJob: () => Promise.resolve({ settings: {} }) });
    setWorkspaceForTest({ app: () => api });
    await expect(triggerAlias(alias, args, opts)).rejects.toMatchObject({ status: 503 });
    expect(api.calls.map((c) => c.method)).toEqual(['activeRuns', 'getJob']);
  });

  it('does not launch if a worker gate or conductor binding has drifted', async () => {
    const job = reviewedJob(alias, 123);
    const api = fakeWorkspace({ ...runsByJob({}), getJob: () => Promise.resolve(job) });
    setWorkspaceForTest({ app: () => api });
    const [, loop, refresh] = job.settings.tasks;
    const base = loop.for_each_task.task.notebook_task.base_parameters;
    const original = base.require_writers_stopped;
    base.require_writers_stopped = 'false';
    await expect(triggerAlias(alias, args, opts)).rejects.toMatchObject({ status: 503 });
    base.require_writers_stopped = original;
    refresh.run_job_task.job_id = 999;
    await expect(triggerAlias(alias, args, opts)).rejects.toMatchObject({ status: 503 });
    expect(api.calls.map((c) => c.method)).toEqual(['activeRuns', 'getJob', 'activeRuns', 'getJob']);
  });

  it('cannot verify a different binding from the one it will launch', async () => {
    const api = fakeWorkspace({
      ...runsByJob({}),
      getJob: (id) => Promise.resolve(reviewedJob(alias, id)),
      runNow: () => Promise.resolve({ run_id: 9 }),
      getRun: () => Promise.resolve({}),
    });
    setWorkspaceForTest({ app: () => api });
    const pending = triggerAlias(alias, args, opts);
    vi.stubEnv(jobKey, '456');
    await pending;
    expect(api.calls.find((c) => c.method === 'getJob')?.args).toEqual([123]);
    expect(api.calls.find((c) => c.method === 'runNow')?.args[0]).toMatchObject({ job_id: 123 });
  });

  it('preserves the idempotency token and attribution on resubmission, without automatic retries or cached proof', async () => {
    const job = reviewedJob(alias, 123);
    const api = fakeWorkspace({
      ...runsByJob({}),
      getJob: () => Promise.resolve(job),
      runNow: () => Promise.reject(new Error('launch response unavailable')),
    });
    setWorkspaceForTest({ app: () => api });
    for (let i = 0; i < 2; i++) {
      await expect(triggerAlias(alias, args, opts)).rejects.toThrow('launch response unavailable');
      expect(api.calls.filter((c) => c.method === 'runNow')).toHaveLength(i + 1);
    }
    job.settings.tags.mtm_review = 'legacy';
    await expect(triggerAlias(alias, args, opts)).rejects.toMatchObject({ status: 503 });
    expect(api.calls.filter((c) => c.method === 'getJob')).toHaveLength(3);
    const attempts = api.calls.filter((c) => c.method === 'runNow').map((c) => c.args[0]);
    const launch = {
      job_id: 123,
      idempotency_token: 'same-request',
      job_parameters: { ...args, confirm_compaction_paused: 'true', confirm_vacuum_window: 'true', operator: 'admin@example.invalid' },
    };
    expect(attempts).toEqual([launch, launch]);
  });
});
