import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeWorkspace } from '../sdk/fakeWorkspace.testutil.js';
import type { JobInfo } from '../sdk/types.js';
import { setWorkspaceForTest } from '../sdk/workspace.js';
import { supportsReviewedJob } from './review-capability.js';
import { recoveryJob } from './reviewed-job.testutil.js';

describe.each(['rollback', 'cleanup'] as const)('deployed %s contract', (alias) => {
  const probe = (job: JobInfo) => supportsReviewedJob(alias, {
    jobId: 123, sdk: fakeWorkspace({ getJob: () => Promise.resolve(job) }),
  });
  beforeEach(() => {
    vi.stubEnv(`DATABRICKS_JOB_${alias.toUpperCase()}`, '123');
    vi.stubEnv('DATABRICKS_JOB_CONDUCTOR', alias === 'rollback' ? '1' : undefined);
    vi.stubEnv('MIGRATION_CATALOG', 'control');
    vi.stubEnv('MIGRATION_SCHEMA', 'migration');
  });
  afterEach(() => {
    setWorkspaceForTest(null);
    vi.unstubAllEnvs();
  });

  it('requires an outcome leaf for rollback only; cleanup remains a single task', async () => {
    const job = recoveryJob(alias);
    const tasks = job.settings.tasks.filter((task) => task.task_key !== 'check_outcome');
    expect(await probe({ ...job, settings: { ...job.settings, tasks } })).toBe(alias === 'cleanup');
  });

  if (alias === 'rollback') {
    it('checks rollback and conductor results only, with no other bindings, dependencies or retries', async () => {
      const job = recoveryJob(alias);
      const [worker, refresh, leaf] = job.settings.tasks;
      const notebook = leaf.notebook_task!;
      const base = notebook.base_parameters!;
      expect(base).toEqual({
        worker_task: 'rollback', worker_result: '{{tasks.rollback.result_state}}',
        conductor_result: '{{tasks.recompute_next_step.result_state}}',
      });
      leaf.depends_on!.reverse();
      expect(await probe(job)).toBe(true);
      for (const [key, original] of Object.entries(base)) {
        delete base[key];
        expect(await probe(job), `missing ${key}`).toBe(false);
        base[key] = 'success';
        expect(await probe(job), `literal ${key}`).toBe(false);
        base[key] = original;
      }
      for (const change of [
        { disabled: true }, { run_if: 'ALL_SUCCESS' }, { task_key: 'other' },
        { max_retries: 1 }, { retry_on_timeout: true }, { disable_auto_optimization: false },
        { depends_on: [{ task_key: 'rollback' }] }, { depends_on: [{ task_key: 'recompute_next_step' }] },
        { notebook_task: { ...notebook, notebook_path: '/other/check_outcome' } },
        { notebook_task: { ...notebook, base_parameters: { ...base, receipt_stage: 'convert' } } },
      ]) {
        const tasks = [worker, refresh, { ...leaf, ...change }];
        expect(await probe({ ...job, settings: { ...job.settings, tasks } }), JSON.stringify(change)).toBe(false);
      }
    });
  }

  it('checks the exact assigned job every time, with no legacy or partially read graph fallback', async () => {
    const job = recoveryJob(alias);
    const api = fakeWorkspace({ getJob: () => Promise.resolve(job) });
    setWorkspaceForTest({ app: () => api });
    expect(await supportsReviewedJob(alias)).toBe(true);
    job.settings.tags.mtm_recovery = 'legacy';
    expect(await supportsReviewedJob(alias)).toBe(false);
    expect(api.calls).toEqual(Array(2).fill({ method: 'getJob', args: [123] }));
    job.settings.tags.mtm_recovery = 'cycle-v1';
    for (const change of [
      { job_id: 124 }, { has_more: true }, { next_page_token: 'more' }, { settings: undefined },
      { settings: { ...job.settings, tags: {} } }, recoveryJob(alias === 'rollback' ? 'cleanup' : 'rollback'),
    ]) expect(await probe({ ...job, ...change })).toBe(false);
  });

  it('verifies every parameter default and notebook binding, not just the tag', async () => {
    const job = recoveryJob(alias);
    const { parameters, tasks: [worker] } = job.settings;
    const pins = worker.notebook_task.base_parameters;
    expect(await probe(job)).toBe(true);
    for (const param of parameters) {
      const rest = parameters.filter((p) => p !== param);
      job.settings.parameters = rest;
      expect(await probe(job), `missing ${param.name}`).toBe(false);
      job.settings.parameters = [...parameters, param];
      expect(await probe(job), `duplicate ${param.name}`).toBe(false);
      if (param.name === 'table_owner_group') continue;
      job.settings.parameters = [...rest, { ...param, default: param.default === 'true' ? 'false' : 'true' }];
      expect(await probe(job), `unsafe ${param.name}`).toBe(false);
    }
    job.settings.parameters = [...parameters, { name: 'allow_unreviewed', default: 'false' }];
    expect(await probe(job)).toBe(false);
    job.settings.parameters = parameters;
    for (const [key, original] of Object.entries(pins)) {
      delete pins[key];
      expect(await probe(job), `missing binding ${key}`).toBe(false);
      pins[key] = 'wrong';
      expect(await probe(job), `miswired ${key}`).toBe(false);
      pins[key] = original;
    }
    pins.allow_unreviewed = 'true';
    expect(await probe(job)).toBe(false);
  });

  it('requires the right notebook, control plane, no automatic retries and no extra tasks', async () => {
    const job = recoveryJob(alias);
    const { tasks: [worker, ...tail] } = job.settings;
    const notebook = worker.notebook_task;
    notebook.notebook_path = notebook.notebook_path.replace(/\.py$/, '');
    expect(await probe(job)).toBe(true);
    for (const change of [
      { task_key: 'unknown' }, { notebook_task: { ...notebook, notebook_path: '/other' } },
      { disabled: true }, { retry_on_timeout: true }, { disable_auto_optimization: false },
      { max_retries: 1 }, { max_retries: undefined }, { run_job_task: { job_id: 123 } },
    ]) expect(await probe({ ...job, settings: { ...job.settings, tasks: [{ ...worker, ...change }, ...tail] } })).toBe(false);
    job.settings.tasks.push(worker);
    expect(await probe(job)).toBe(false);
    job.settings.tasks.pop();
    if (alias === 'rollback') {
      tail[0].run_job_task = { job_id: 9 };
      expect(await probe(job)).toBe(false);
      job.settings.tasks.pop();
      expect(await probe(job)).toBe(false);
    }
  });
});
