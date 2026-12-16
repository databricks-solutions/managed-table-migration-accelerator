import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeWorkspace } from '../sdk/fakeWorkspace.testutil.js';
import type { JobInfo, JobTaskInfo } from '../sdk/types.js';
import { setWorkspaceForTest } from '../sdk/workspace.js';
import { supportsReviewedJob } from './review-capability.js';
import { reviewedJob } from './reviewed-job.testutil.js';

describe.each(['convert', 'bulk_convert'] as const)('supportsReviewedJob(%s)', (alias) => {
  const envKey = `DATABRICKS_JOB_${alias.toUpperCase()}`;
  const probe = (job: JobInfo) => {
    setWorkspaceForTest({ app: () => fakeWorkspace({ getJob: () => Promise.resolve(job) }) });
    return supportsReviewedJob(alias);
  };

  beforeEach(() => {
    vi.stubEnv(envKey, '123');
    vi.stubEnv('DATABRICKS_JOB_CONDUCTOR', '1');
    vi.stubEnv('MIGRATION_CATALOG', 'control');
    vi.stubEnv('MIGRATION_SCHEMA', 'migration');
  });
  afterEach(() => {
    setWorkspaceForTest(null);
    vi.unstubAllEnvs();
  });

  it('rejects a legacy conductor-only leaf even with a valid review tag', async () => {
    const job = reviewedJob(alias, 123);
    const [select, loop, refresh] = job.settings.tasks;
    for (const task of [select, loop.for_each_task.task]) {
      const base = task.notebook_task.base_parameters;
      for (const name of Object.keys(base)) if (name.startsWith('receipt_')) delete base[name];
    }
    expect(await probe({ ...job, settings: { ...job.settings, tasks: [select, loop, refresh] } })).toBe(false);
  });

  it('uses only getJob on the assigned id, with no cache, extra permissions or warehouse', async () => {
    const job = reviewedJob(alias, 123);
    const sdk = fakeWorkspace({ getJob: () => Promise.resolve(job) });
    setWorkspaceForTest({ app: () => sdk });
    expect(await supportsReviewedJob(alias)).toBe(true);
    const [select, loop, , leaf] = job.settings.tasks;
    for (const task of [select, loop.for_each_task.task, leaf]) {
      task.notebook_task.notebook_path = task.notebook_task.notebook_path.replace(/\.py$/, '');
    }
    loop.run_if = 'ALL_SUCCESS';
    leaf.depends_on!.reverse();
    job.settings.tasks.reverse();
    expect(await supportsReviewedJob(alias)).toBe(true);
    job.settings.tags.mtm_review = 'scope-v0';
    expect(await supportsReviewedJob(alias)).toBe(false);
    expect(sdk.calls).toEqual(Array(3).fill({ method: 'getJob', args: [123] }));
  });

  it.each([
    ['manifest_catalog', 'MIGRATION_CATALOG'],
    ['manifest_schema', 'MIGRATION_SCHEMA'],
  ])('requires all tasks to match the independently configured %s', async (field, variable) => {
    const job = reviewedJob(alias, 123);
    const [select, loop, , leaf] = job.settings.tasks;
    for (const task of [select, loop.for_each_task.task, leaf]) {
      task.notebook_task.base_parameters[field] = 'other';
    }
    expect(await probe(job)).toBe(false);
    vi.stubEnv(variable, 'other');
    expect(await probe(job)).toBe(true);
  });

  it('allows the app schema default but never infers a missing catalog from the job', async () => {
    const job = reviewedJob(alias, 123);
    vi.stubEnv('MIGRATION_SCHEMA', undefined);
    expect(await probe(job)).toBe(true);
    vi.stubEnv('MIGRATION_CATALOG', undefined);
    expect(await probe(job)).toBe(false);
  });

  it('refuses missing, invalid or unsafe assigned IDs before a lookup', async () => {
    const sdk = fakeWorkspace({ getJob: (id) => Promise.resolve(reviewedJob(alias, id)) });
    setWorkspaceForTest({ app: () => sdk });
    for (const id of [undefined, 'abc', '-1', '0', '1.5', '9007199254740993', '01', ' 123', '1e3']) {
      vi.stubEnv(envKey, id);
      expect(await supportsReviewedJob(alias)).toBe(false);
    }
    expect(sdk.calls).toEqual([]);
  });

  it('fails closed on missing context, denied access, different job or incomplete metadata', async () => {
    setWorkspaceForTest({});
    expect(await supportsReviewedJob(alias)).toBe(false);
    setWorkspaceForTest({ app: () => fakeWorkspace({ getJob: () => Promise.reject(new Error('denied')) }) });
    expect(await supportsReviewedJob(alias)).toBe(false);
    const job = reviewedJob(alias, 123);
    for (const invalid of [
      {}, { ...job, job_id: undefined }, { ...job, job_id: 456 },
      { ...job, has_more: true }, { ...job, next_page_token: 'more' },
      { ...job, settings: { ...job.settings, tags: {} } },
      { ...job, settings: { ...job.settings, parameters: undefined } },
      { ...job, settings: { ...job.settings, tasks: undefined } },
      reviewedJob(alias === 'convert' ? 'bulk_convert' : 'convert', 123),
    ]) {
      expect(await probe(invalid)).toBe(false);
    }
  });

  it('requires unique declarations and exact safe defaults even when the review tag is present', async () => {
    const job = reviewedJob(alias, 123);
    const { parameters } = job.settings;
    for (const param of parameters) {
      const rest = parameters.filter((p) => p !== param);
      job.settings.parameters = rest;
      expect(await probe(job), `missing ${param.name}`).toBe(false);
      job.settings.parameters = [...parameters, param];
      expect(await probe(job), `duplicate ${param.name}`).toBe(false);
      if (param.name === 'table_owner_group') continue; // Deployment-specific, deprecated.
      job.settings.parameters = [...rest, { name: param.name, default: param.default === 'true' ? 'false' : 'true' }];
      expect(await probe(job), `unsafe ${param.name}`).toBe(false);
    }
    for (const name of ['selected_plan_run_id', 'selected_wave_id', 'selected_scope_digest', 'wave_id', 'selected_other',
      'job_id', 'job_run_id', 'convert_remaining_only', 'manifest_catalog', 'manifest_schema', 'Selected_wave_id', 'bad key',
      'allow_restart', 'recent_vacuum_minutes', 'recent_write_minutes', 'max_tables',
      'receipt_stage', 'receipt_task_key', 'worker_result', 'selector_result', 'conductor_result',
      ...(alias === 'bulk_convert'
        ? ['allow_unreviewed', 'wave_ids', 'expected_plan_run_id', 'expected_scope_digest', 'current_workspace_id', 'bulk_max_parallel']
        : ['plan_run_id', 'batch_id', 'expected_batch_digest'])]) {
      job.settings.parameters = [...parameters, { name, default: name === 'allow_unreviewed' ? 'false' : '' }];
      expect(await probe(job), `job parameter ${name} shadows task input`).toBe(false);
    }
  });

  it('requires one selector, a successful dependency and its exact fan-out, not just matching task names', async () => {
    const job = reviewedJob(alias, 123);
    const [select, loop, tail, leaf] = job.settings.tasks;
    const withTasks = (tasks: JobTaskInfo[]) => probe({ ...job, settings: { ...job.settings, tasks } });
    expect(await withTasks([select, loop])).toBe(false);
    for (const tasks of [
      [loop, tail], [select, tail], [select, select, loop, tail], [select, loop, loop, tail], [select, loop, tail, tail],
      [select, loop, { ...loop, task_key: tail.task_key }],
      [select, loop, { ...loop.for_each_task.task, task_key: tail.task_key }],
    ]) {
      expect(await withTasks([...tasks, leaf]), JSON.stringify(tasks)).toBe(false);
    }
    for (const task of [select, loop, loop.for_each_task.task]) {
      task.run_job_task = tail.run_job_task;
      expect(await probe(job), `competing task on ${task.task_key}`).toBe(false);
      delete task.run_job_task;
    }
    for (const tasks of [
      [{ ...select, disabled: true }, loop],
      [{ ...select, notebook_task: { notebook_path: '/notebooks/other' } }, loop],
      [select, { ...loop, disabled: true }],
      [select, { ...loop, depends_on: [] }],
      [select, { ...loop, depends_on: [{ task_key: 'other' }] }],
      [select, { ...loop, depends_on: [{ task_key: select.task_key, outcome: 'true' }] }],
      [select, { ...loop, depends_on: [{ task_key: select.task_key }, { task_key: 'other' }] }],
      [select, { ...loop, run_if: 'ALL_DONE' }],
      [select, { ...loop, for_each_task: { ...loop.for_each_task, inputs: '{{tasks.other.values.wave_targets}}' } }],
      [select, { ...loop, for_each_task: { inputs: loop.for_each_task.inputs } }],
    ]) {
      expect(await withTasks([...tasks, tail, leaf]), JSON.stringify(tasks)).toBe(false);
    }
  });

  it.each(['require_ownership_leased', 'require_writers_stopped'])('rejects a disabled %s on the worker', async (key) => {
    const job = reviewedJob(alias, 123);
    const worker = job.settings.tasks[1].for_each_task.task;
    worker.notebook_task.base_parameters[key] = 'false';
    expect(await probe(job)).toBe(false);
  });

  it('requires the named worker and unconditional notebook tasks with no extra dependencies', async () => {
    const job = reviewedJob(alias, 123);
    const [select, loop] = job.settings.tasks;
    const worker = loop.for_each_task.task;
    for (const task of [select, worker]) {
      task.run_if = 'ALL_DONE';
      expect(await probe(job), `${task.task_key} run_if`).toBe(false);
      task.run_if = 'ALL_SUCCESS';
      task.depends_on = [{ task_key: 'other' }];
      expect(await probe(job), `${task.task_key} depends_on`).toBe(false);
      task.depends_on = [];
    }
    expect(await probe(job)).toBe(true);
    worker.task_key = 'other';
    expect(await probe(job)).toBe(false);
  });

  it('requires every gate, confirmation, receipt and task result to use the binding in the bundle', async () => {
    const job = reviewedJob(alias, 123);
    const [select, loop, , leaf] = job.settings.tasks;
    const worker = loop.for_each_task.task;
    for (const task of [select, worker, leaf]) {
      const base = task.notebook_task.base_parameters;
      for (const [key, original] of Object.entries(base)) {
        delete base[key];
        expect(await probe(job), `missing ${task.task_key}.${key}`).toBe(false);
        base[key] = key.startsWith('confirm_') || key === 'allow_restart' ? 'true' : '{{job.parameters.other}}';
        expect(await probe(job), `miswired ${task.task_key}.${key}`).toBe(false);
        base[key] = original;
      }
      const path = task.notebook_task.notebook_path;
      task.notebook_task.notebook_path = `/other/${path.split('/').pop()}`;
      expect(await probe(job), `misdirected ${task.task_key}`).toBe(false);
      task.notebook_task.notebook_path = path;
    }
    expect(await probe(job)).toBe(true);
  });

  it('allows resolved workspace, parallelism and telemetry settings without hardcoding deployment values', async () => {
    const job = reviewedJob(alias, 123);
    const [select, loop] = job.settings.tasks;
    const each = loop.for_each_task;
    const worker = each.task.notebook_task.base_parameters;
    worker.parallelism = '7';
    worker.telemetry_enabled = 'false';
    if (alias === 'bulk_convert') {
      worker.current_workspace_id = '12345';
      select.notebook_task.base_parameters.bulk_max_parallel = '2';
      each.concurrency = 2;
    } else {
      job.settings.parameters.find((param) => param.name === 'current_workspace_id')!.default = '12345';
    }
    expect(await probe(job)).toBe(true);
    if (alias === 'bulk_convert') worker.current_workspace_id = '  ';
    else job.settings.parameters.find((param) => param.name === 'current_workspace_id')!.default = '  ';
    expect(await probe(job)).toBe(false);
  });

  it('rejects worker-only widget overrides outside the reviewed job contract', async () => {
    const job = reviewedJob(alias, 123);
    const base = job.settings.tasks[1].for_each_task.task.notebook_task.base_parameters;
    for (const name of ['recent_vacuum_minutes', 'recent_write_minutes', 'require_other']) {
      base[name] = '0';
      expect(await probe(job), name).toBe(false);
      delete base[name];
    }
  });

  it('rejects a different fan-out cap and job-level overrides of fixed worker gates', async () => {
    const job = reviewedJob(alias, 123);
    const [select, loop] = job.settings.tasks;
    const each = loop.for_each_task;
    const original = each.concurrency;
    each.concurrency = 8;
    expect(await probe(job)).toBe(false);
    each.concurrency = original;
    if (alias === 'convert') return;
    for (const key of ['require_ownership_leased', 'require_writers_stopped']) {
      job.settings.parameters.push({ name: key, default: 'true' });
      expect(await probe(job), key).toBe(false);
      job.settings.parameters.pop();
    }
    for (const key of ['bucket', 'target_schema', 'include_streaming']) {
      select.notebook_task.base_parameters[key] = 'unexpected';
      expect(await probe(job), key).toBe(false);
      delete select.notebook_task.base_parameters[key];
    }
  });

  it('accepts only the configured conductor after the conversion loop, without competing tasks or overrides', async () => {
    const job = reviewedJob(alias, 123);
    const [select, loop, tail, leaf] = job.settings.tasks;
    const withTail = (task: JobTaskInfo) => probe({ ...job, settings: { ...job.settings, tasks: [select, loop, task, leaf] } });
    expect(await withTail(tail)).toBe(true);
    for (const change of [
      { run_job_task: { job_id: 999 } },
      { run_job_task: { job_id: 1, job_parameters: { pin_action: 'CLEAR' } } },
      { run_job_task: { job_id: 1, notebook_params: { pin_action: 'CLEAR' } } },
      { run_job_task: undefined }, { disabled: true }, { run_if: 'ALL_SUCCESS' }, { run_if: undefined },
      { depends_on: [] }, { depends_on: [{ task_key: select.task_key }] },
      { depends_on: [{ task_key: loop.task_key, outcome: 'true' }] },
      { depends_on: [{ task_key: loop.task_key }, { task_key: select.task_key }] },
      { notebook_task: select.notebook_task }, { for_each_task: loop.for_each_task }, { sql_task: {} },
    ]) {
      expect(await withTail({ ...tail, ...change }), JSON.stringify(change)).toBe(false);
    }
    for (const id of [undefined, '0', '2', '01', '9007199254740993']) {
      vi.stubEnv('DATABRICKS_JOB_CONDUCTOR', id);
      expect(await probe(job), `conductor ${id}`).toBe(false);
    }
    vi.stubEnv('DATABRICKS_JOB_CONDUCTOR', '123');
    tail.run_job_task.job_id = 123;
    expect(await probe(job), 'the convert job cannot be its own conductor').toBe(false);
  });

  it('requires one enabled outcome leaf depending unconditionally on all three tasks', async () => {
    const job = reviewedJob(alias, 123);
    const [select, loop, refresh, leaf] = job.settings.tasks;
    const withLeaf = (...tasks: JobTaskInfo[]) => probe({
      ...job, settings: { ...job.settings, tasks: [select, loop, refresh, ...tasks] },
    });
    const deps = leaf.depends_on!;
    expect(await withLeaf()).toBe(false);
    expect(await withLeaf(leaf, { ...leaf, task_key: 'extra' })).toBe(false);
    for (const change of [
      { task_key: 'other' }, { disabled: true }, { run_if: 'ALL_SUCCESS' }, { depends_on: undefined },
      { depends_on: deps.slice(1) }, { depends_on: [...deps, deps[0]] }, { depends_on: [deps[0], deps[0], deps[2]] },
      { depends_on: [{ ...deps[0], outcome: 'true' }, ...deps.slice(1)] },
      { notebook_task: undefined }, { run_job_task: refresh.run_job_task },
      { notebook_task: { ...leaf.notebook_task, notebook_path: '../notebooks/other.py' } },
    ]) {
      expect(await withLeaf({ ...leaf, ...change }), JSON.stringify(change)).toBe(false);
    }
    leaf.notebook_task.base_parameters.extra = 'true';
    expect(await probe(job)).toBe(false);
  });

  it('pins both notebooks to the exact run and reviewed request, without cross-job fields', async () => {
    const job = reviewedJob(alias, 123);
    const [select, loop] = job.settings.tasks;
    const wave = ['wave_ids', 'expected_plan_run_id', 'expected_scope_digest', 'allow_unreviewed'];
    const batch = ['batch_id', 'expected_batch_digest'];
    const bulk = alias === 'bulk_convert';
    for (const task of [select, loop.for_each_task.task]) {
      const base = task.notebook_task.base_parameters;
      const keys = ['job_id', 'job_run_id', ...(bulk ? batch : wave)];
      if (bulk && task === select) keys.push('plan_run_id', 'convert_remaining_only');
      for (const key of keys) {
        const original = base[key];
        delete base[key];
        expect(await probe(job), `${task.task_key} missing ${key}`).toBe(false);
        base[key] = key === 'convert_remaining_only' ? 'false' : '{{job.parameters.other}}';
        expect(await probe(job), `${task.task_key} miswired ${key}`).toBe(false);
        base[key] = original;
      }
      for (const key of bulk ? wave : [...batch, 'plan_run_id']) {
        base[key] = '';
        expect(await probe(job), `${task.task_key} mixed ${key}`).toBe(false);
        delete base[key];
      }
    }
  });

  it('forbids retries on the loop and requires explicit zero retries and disabled auto-optimization on notebooks', async () => {
    const job = reviewedJob(alias, 123);
    const [select, loop, , leaf] = job.settings.tasks;
    const worker = loop.for_each_task.task;
    for (const task of [loop, select, worker, leaf]) {
      for (const max_retries of [1, -1, false, null, '0']) {
        Object.assign(task, { max_retries });
        expect(await probe(job), `${task.task_key} max_retries=${max_retries}`).toBe(false);
      }
      task.max_retries = 0;
      task.retry_on_timeout = true;
      expect(await probe(job), `${task.task_key} retry_on_timeout`).toBe(false);
      task.retry_on_timeout = false;
      expect(await probe(job)).toBe(true);
    }
    for (const task of [select, worker, leaf]) {
      delete task.max_retries;
      expect(await probe(job)).toBe(false);
      task.max_retries = 0;
      task.disable_auto_optimization = false;
      expect(await probe(job)).toBe(false);
      delete task.disable_auto_optimization;
      expect(await probe(job)).toBe(false);
      task.disable_auto_optimization = true;
    }
  });

  it('requires the exact 04 notebook with all selected inputs and no legacy keys, even blank ones', async () => {
    const job = reviewedJob(alias, 123);
    const notebook = job.settings.tasks[1].for_each_task.task.notebook_task;
    const { base_parameters: pins } = notebook;
    for (const key of ['selected_plan_run_id', 'selected_wave_id', 'selected_scope_digest']) {
      notebook.base_parameters = { ...pins, [key]: '{{input.other}}' };
      expect(await probe(job), `wrong ${key}`).toBe(false);
      delete notebook.base_parameters[key];
      expect(await probe(job), `missing ${key}`).toBe(false);
    }
    for (const key of ['wave_id', 'plan_run_id']) {
      notebook.base_parameters = { ...pins, [key]: '' };
      expect(await probe(job), `legacy ${key}`).toBe(false);
    }
    notebook.base_parameters = pins;
    for (const path of ['/notebooks/not_04_convert', '/notebooks/04_convert.old', '/notebooks/04_convert/other']) {
      notebook.notebook_path = path;
      expect(await probe(job), path).toBe(false);
    }
  });
});
