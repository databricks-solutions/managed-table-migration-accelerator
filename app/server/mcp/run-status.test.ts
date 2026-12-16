import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeWorkspace, runsByJob } from '../sdk/fakeWorkspace.testutil.js';
import { setWorkspaceForTest } from '../sdk/workspace.js';
import { buildToolMap } from './register-mcp.js';
import { getRunStatus } from './run-status.js';
import { cases, jobsRun, loopRun, receipts, statement, type Row } from './runReceipts.testutil.js';

const exact = { alias: 'validate', run_id: 31 };
const call = (args: Record<string, unknown>, tier = 'v1') =>
  buildToolMap({ MCP_TIER: tier }).get('mtm_get_run_status')!.handler(args, { headers: {} } as never);

describe('mtm_get_run_status', () => {
  beforeEach(() => {
    vi.stubEnv('MIGRATION_CATALOG', 'control');
    vi.stubEnv('DATABRICKS_WORKSPACE_ID', '11');
    for (const { alias } of Object.values(cases)) vi.stubEnv(`DATABRICKS_JOB_${alias.toUpperCase()}`, '21');
  });
  afterEach(() => { vi.unstubAllEnvs(); setWorkspaceForTest(null); });

  function use(run = jobsRun(), response = statement(receipts()), loop?: Record<string, unknown>) {
    const sdk = fakeWorkspace({
      ...runsByJob({}, { 21: [{ run_id: 999, state: { result_state: 'SUCCESS' } }] }),
      getRun: () => Promise.resolve(run), executeStatement: () => Promise.resolve(response),
      restGet: () => Promise.resolve(loop ?? {}),
    });
    setWorkspaceForTest({ app: () => sdk, warehouseId: () => Promise.resolve('test') });
    return sdk;
  }

  it('labels the browse view as Jobs only and never automatically reads latest receipts', async () => {
    const sdk = use();
    const result = await getRunStatus(['validate']);
    expect(result.summary).toMatch(/Jobs.*not operation/i);
    expect(result.recent[0]).toMatchObject({ run_id: 999, result_state: 'SUCCESS' });
    expect(sdk.calls.map((c) => c.method)).toEqual(['activeRuns', 'completedRuns']);
  });
  it.each(['v1', 'v2'])('reads only the requested run in %s; separates checks from workload proof', async (tier) => {
    const sdk = use(jobsRun(), statement(receipts().reverse()));
    const result = await call(exact, tier);
    expect(result).toMatchObject({
      jobs: { alias: 'validate', run_id: 31, result_state: 'SUCCESS' },
      operation: { outcome: 'SUCCEEDED', receipt_count: 13, results: [{ full_name: 'cat.sch.t', conversion_cycle_id: 'cycle' }],
        checks: expect.arrayContaining([expect.objectContaining({ check_num: 7, status: 'WARN', detail: 'restart — unverified' })]) as unknown,
        verifications: [] },
      summary: expect.stringMatching(/validation.*not.*restart/i) as unknown,
    });
    expect(sdk.calls.map((c) => c.method)).toEqual(['getRun', 'executeStatement']);
    expect(sdk.calls[0].args).toEqual([31, { receipts: true }]);
    expect(sdk.calls[1].args[0]).toMatchObject({
      parameters: expect.arrayContaining(Object.entries({ workspace_id: '11', job_id: '21', job_run_id: '31',
        repair_count: '0', stage: 'validate' }).map(([name, value]) => ({ name, value, type: 'STRING' }))) as unknown,
    });
  });
  it('keeps raw Jobs success separate from a failed data check', async () => {
    const run = jobsRun();
    run.tasks![1].result_state = 'FAILED';
    use(run, statement(receipts('failed')));
    expect(await call(exact)).toMatchObject({
      jobs: { result_state: 'SUCCESS' }, operation: { outcome: 'FAILED',
        checks: expect.arrayContaining([expect.objectContaining({ check_name: 'rowcount', status: 'FAIL' })]) as unknown },
    });
  });
  it('uses the actual bulk schema child task and never a wave ordinal or the containing loop', async () => {
    const args = { ...exact, alias: 'bulk_validate' };
    const rows = receipts('schema');
    const run = jobsRun('schema');
    const sdk = use(run, statement(rows), loopRun('schema'));
    expect(await call(args)).toMatchObject({ operation: { outcome: 'SUCCEEDED', results: [{
      task_key: 'validate_one_schema', task_run_id: '41', execution_count: '1', child_key: '["schema","cat","sch"]',
    }] } });
    expect(sdk.calls[1]).toMatchObject({ method: 'restGet', args: ['/api/2.2/jobs/runs/get',
      { run_id: '47', include_resolved_values: 'true' }] });
    rows[0].keys_json = JSON.stringify(['["schema","cat","sch"]', '["schema","cat","other"]']);
    use(run, statement(rows), loopRun('schema'));
    expect(await call(args)).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
  });
  it('exposes verified restore evidence under its ledger target, never as a validation verdict', async () => {
    use(jobsRun('unfreeze'), statement(receipts('unfreeze')));
    expect(await call({ ...exact, alias: 'unfreeze_verify' })).toMatchObject({
      operation: { outcome: 'SUCCEEDED', checks: [], verifications: [{
        target_key: 'STOP_STREAM_JOB|cat.sch.t|22', operation_id: 'restore', status: 'UNFROZEN',
        detail: expect.stringContaining('"restart_id":"run"') as unknown,
      }] },
    });
  });
  // Jobs 2.2 on AWS returned unresolved parent/loop summaries. Only a GET
  // by task run ID had the actual notebook values, including the iteration.
  function taskReads(name: 'convert' | 'validate' | 'unfreeze') {
    const run = jobsRun(name);
    const tasks = run.tasks!;
    run.repairs = [{ type: 'ORIGINAL', task_run_ids: tasks.map((t) => t.task_run_id!) }];
    const responses = new Map<string, Record<string, unknown>>();
    for (const task of tasks) {
      const pin = task.receipt;
      if (!pin) continue;
      const base = { receipt_workspace_id: pin.workspace_id, job_id: pin.job_id, job_run_id: pin.job_run_id,
        receipt_stage: pin.stage, receipt_repair_count: pin.repair_count, receipt_task_key: pin.task_key,
        receipt_task_run_id: pin.task_run_id, receipt_execution_count: pin.execution_count,
        ...(task.worker_task ? { worker_task: task.worker_task } : {}) };
      const run_id = Number(pin.task_run_id);
      responses.set(String(run_id), { job_id: 21, job_run_id: 31, run_id, tasks: [{
        task_key: pin.task_key, run_id, state: { result_state: 'SUCCESS' },
        resolved_values: { notebook_task: { base_parameters: base } },
      }] });
      delete task.receipt;
      delete task.worker_task;
    }
    if (name === 'convert') {
      const loop = loopRun(name);
      const [{ resolved_values, ...entry }] = loop.iterations;
      responses.set('47', { ...loop, iterations: [entry] });
      responses.set('41', { job_id: 21, job_run_id: 31, run_id: 41, tasks: [
        { ...entry, task_key: 'convert_one_wave_iteration_0', resolved_values },
      ] });
    }
    const sdk = fakeWorkspace({
      getRun: () => Promise.resolve(run),
      restGet: (_, query) => Promise.resolve(responses.get(query.run_id) ?? {}),
      executeStatement: () => Promise.resolve(statement(receipts(name))),
    });
    setWorkspaceForTest({ app: () => sdk, warehouseId: () => Promise.resolve('test') });
    return { sdk, run, responses };
  }
  it.each(['convert', 'validate', 'unfreeze'] as const)('reads exact %s task runs when summaries omit values', async (name) => {
    const { sdk } = taskReads(name);
    expect(await call({ alias: cases[name].alias, run_id: 31 })).toMatchObject({ operation: { outcome: 'SUCCEEDED' } });
    expect(sdk.calls.filter((c) => c.method === 'restGet')).toHaveLength(name === 'convert' ? 4 : 2);
  });
  it('does not fetch notebook parameters for a stage without receipt support', async () => {
    vi.stubEnv('DATABRICKS_JOB_PROFILER', '21');
    const { sdk } = taskReads('validate');
    expect(await call({ alias: 'profiler', run_id: 31 })).toMatchObject({
      jobs: { result_state: 'SUCCESS' }, operation: { outcome: 'UNKNOWN' },
    });
    expect(sdk.calls.map((c) => c.method)).toEqual(['getRun']);
  });
  it.each(['40', '41', '47', '49'])('refuses missing, unrelated or clipped task %s', async (id) => {
    for (const patch of [{ job_id: 22 }, { job_run_id: 30 }, { run_id: 99 }, { has_more: true },
      { next_page_token: 'next' }, { tasks: [], iterations: undefined }]) {
      const { responses } = taskReads('convert');
      responses.set(id, { ...responses.get(id), ...patch });
      expect(await call({ alias: 'convert', run_id: 31 })).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
    }
  });
  it.each(['40', '41', '47', '49'])('rejects contradictory Jobs envelope state for task %s', async (id) => {
    for (const state of [{ result_state: 'FAILED' }, { life_cycle_state: 'RUNNING', result_state: 'SUCCESS' }]) {
      const { responses } = taskReads('convert');
      responses.set(id, { ...responses.get(id), state });
      expect(await call({ alias: 'convert', run_id: 31 })).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
    }
  });
  it('does not fill absent original attempts from an unrelated repair or mismatched iteration', async () => {
    for (const wrong of ['repair', 'key', 'id', 'state']) {
      const { responses, run } = taskReads('convert');
      const [task] = responses.get('41')!.tasks as Record<string, unknown>[];
      if (wrong === 'repair') run.repairs!.push({ type: 'REPAIR', task_run_ids: ['91'] });
      if (wrong === 'key') task.task_key = 'other_iteration_0';
      if (wrong === 'id') task.run_id = 81;
      if (wrong === 'state') task.state = { result_state: 'FAILED' };
      expect(await call({ alias: 'convert', run_id: 31 })).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
    }
  });
  it.each(Object.entries(cases))('uses only the Python RUN verdict: %s', async (name, expected) => {
    const run = jobsRun(name);
    if (!['SUCCEEDED', 'NO_OP'].includes(expected.outcome)) {
      run.state!.result_state = 'FAILED';
      run.tasks![1].result_state = 'FAILED';
    }
    const rows = receipts(name);
    const seal = rows.find((row) => row.receipt_kind === 'RUN')!;
    use(run, statement(rows.reverse().map((row) => ({ ...row, recorded_at: '2026-12-13T13:00:00Z' }))), loopRun(name));
    const args = { ...exact, alias: expected.alias };
    expect(await call(args)).toMatchObject({ operation: {
      outcome: expected.outcome, child_count: expected.children.length, receipt_count: rows.length,
      run_receipt_id: seal.receipt_id, task_run_id: seal.task_run_id, repair_count: seal.repair_count,
    } });
    use(run, statement(rows.filter((r) => r !== seal)), loopRun(name));
    expect(await call(args)).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
  });
  it('cannot hide a successful child by changing just PARTIAL to REFUSED', async () => {
    const rows = receipts('partial');
    rows.find((row) => row.receipt_kind === 'RUN')!.outcome = 'REFUSED';
    use(jobsRun('partial'), statement(rows), loopRun('partial'));
    expect(await call({ ...exact, alias: 'convert' })).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
  });
  it('requires exactly the deployed selector, worker, conductor and checker topology', async () => {
    const base = jobsRun('convert');
    const [selector, checker, conductor, loop] = base.tasks!;
    for (const tasks of [
      [selector, checker], [selector, checker, loop], [selector, checker, conductor],
      [...base.tasks!, { task_key: 'unknown', task_run_id: '55', result_state: 'SUCCESS' }],
      [selector, checker, conductor, { ...loop, worker_key: 'validate_one_schema' }],
      [selector, { ...checker, worker_task: 'convert_batch' }, conductor, loop],
      [selector, { ...checker, depends_on: ['recompute_next_step'] }, conductor, loop],
      [selector, checker, { ...conductor, run_if: 'ALL_SUCCESS' }, loop],
    ]) {
      const sdk = use({ ...base, tasks }, statement(receipts('convert')), loopRun('convert'));
      expect(await call({ ...exact, alias: 'convert' })).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
      expect(sdk.calls.map((c) => c.method)).toEqual(['getRun']);
    }
  });
  it.each(['original', 'missing', 'extra'])('rejects %s worker attribution with a matching repair-1 seal and loop', async (mode) => {
    const run = jobsRun('repair_fanout');
    if (mode === 'original') run.repairs![0].task_run_ids!.push('71');
    run.repairs![1].task_run_ids = mode === 'extra' ? ['70', '71', '72', '77', '78', '79'] : ['70', '77', '78', '79'];
    use(run, statement(receipts('repair_fanout')), loopRun('repair_fanout'));
    expect(await call({ ...exact, alias: 'convert' })).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
  });
  it('requires a complete exact loop, with matching resolved child, execution and repair', async () => {
    const loop = loopRun('convert');
    const [worker] = loop.iterations;
    const params = worker.resolved_values.notebook_task.base_parameters;
    for (const result of [
      {}, { ...loop, job_run_id: 30 }, { ...loop, run_id: 46 }, { ...loop, job_id: 20 },
      { ...loop, has_more: true }, { ...loop, next_page_token: 'more' }, { ...loop, iterations: [] },
      { ...loop, iterations: [worker, worker] }, { ...loop, iterations: loopRun('partial').iterations },
      ...[{ run_id: 42 }, { run_id: 2 ** 53 }, { task_key: 'convert_waves' }, { state: { result_state: 'FAILED' } },
        { resolved_values: undefined }].map((patch) => ({ ...loop, iterations: [{ ...worker, ...patch }] })),
      ...[{ receipt_repair_count: '1' }, { receipt_execution_count: '2' }, { receipt_workspace_id: '22' },
        { selected_wave_id: 'w1' }, { selected_plan_run_id: 'old' }].map((patch) => ({
        ...loop, iterations: [{ ...worker, resolved_values: { notebook_task: { base_parameters: { ...params, ...patch } } } }],
      })),
    ]) {
      use(jobsRun('convert'), statement(receipts('convert')), result);
      expect(await call({ ...exact, alias: 'convert' })).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
    }
  });
  it('explains the existing workspace_id setting without trusting resolved notebook inputs as workspace proof', async () => {
    vi.stubEnv('DATABRICKS_WORKSPACE_ID', ' ');
    const sdk = use();
    expect(await call(exact)).toMatchObject({ jobs: { result_state: 'SUCCESS' }, operation: { outcome: 'UNKNOWN' },
      summary: expect.stringMatching(/set .*workspace_id/i) as unknown });
    expect(sdk.calls.map((c) => c.method)).toEqual(['getRun']);
  });
  it('rejects missing, duplicate, malformed, stale or unrelated seals even with all child rows present', async () => {
    const rows = receipts();
    const seal = rows.pop()!;
    expect(seal.receipt_kind).toBe('RUN');
    const invalid: Row[] = [
      { check_num: '012' }, { check_num: '11' }, { check_num: null }, { outcome: null }, { outcome: 'NO_OP' },
      { task_run_id: '49' }, { task_key: 'check_outcome' }, { execution_count: '0' }, { child_key: 'single' },
      { receipt_id: '0'.repeat(64) }, { reason: 'out of band' }, { evidence_digest: '0'.repeat(64) },
    ];
    for (const evidence of [[], rows, [...rows, seal, seal], ...invalid.map((fields) => [...rows, { ...seal, ...fields }])]) {
      use(jobsRun(), statement(evidence));
      expect(await call(exact)).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
    }
    const failed = receipts('failed');
    failed[failed.length - 1].outcome = 'SUCCEEDED';
    use(jobsRun(), statement(failed));
    expect(await call(exact)).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
  });
  it('does not substitute another job/run, a task run, or latest history for a missing identity', async () => {
    for (const run of [{ job_id: 1 }, { run_id: 999 }, { job_run_id: 91 }, {}, { ...jobsRun(), partial: true },
      { ...jobsRun(), tasks: [] }, { ...jobsRun(), repairs: [{ type: 'ORIGINAL' }, { type: 'REPAIR' }] }]) {
      const sdk = use(run);
      expect(await call(exact)).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
      expect(sdk.calls.map((c) => c.method)).toEqual(['getRun']);
    }
  });
  it('pins the resolved repair and execution even when an earlier attempt is complete', async () => {
    const sdk = use(jobsRun('repair'));
    expect(await call(exact)).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
    expect(sdk.calls[1].args[0]).toMatchObject({ parameters: expect.arrayContaining([
      { name: 'repair_count', value: '1', type: 'STRING' },
    ]) as unknown });
  });
  it('never accepts Jobs success without a successful backend checker and complete, intact receipts', async () => {
    const original = receipts();
    const changed = (i: number, fields: Row) => original.map((row, j) => j === i ? { ...row, ...fields } : row);
    const clipped = statement(original);
    clipped.rows.forEach((r) => { r[r.length - 1] = '14'; });
    for (const response of [
      clipped, { ...statement(original), truncated: true }, { ...statement(original), state: 'FAILED' },
      ...[original.slice(0, -1), original.slice(1), [...original, original[1]],
        changed(2, { evidence_digest: null }), changed(3, { evidence_digest: 'x' }),
        changed(0, { operation_id: 'legacy' }), changed(3, { status: 'FAIL' }),
        changed(4, { detail: 'changed' }), changed(5, { conversion_cycle_id: 'other' }),
        changed(6, { status: 'FAIL' }), changed(0, { task_run_id: '50' }), changed(1, { recorded_at: null }),
        changed(3, { execution_count: '2' }), changed(2, { job_run_id: '999' }),
      ].map(statement),
    ]) {
      use(jobsRun(), response);
      expect(await call(exact)).toMatchObject({ operation: { outcome: 'UNKNOWN' }, summary: expect.stringMatching(/do not retry/i) as unknown });
    }
    for (const state of ['CANCELED', 'FAILED', undefined]) {
      const run = jobsRun();
      run.tasks![1].result_state = state;
      use(run);
      expect(await call(exact)).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
    }
  });
  it('refuses unresolved workspace, mismatched task execution and ambiguous repair history before SQL', async () => {
    const badTask = jobsRun();
    badTask.tasks![0].receipt!.task_run_id = '99';
    const missingExecution = jobsRun();
    delete missingExecution.tasks![1].receipt!.execution_count;
    const missingRepair = jobsRun();
    delete missingRepair.tasks![0].receipt!.repair_count;
    const duplicate = jobsRun('repair');
    duplicate.repairs![1].task_run_ids!.push('79');
    const reused = jobsRun('repair');
    reused.repairs![0].task_run_ids!.push('71');
    const mismatch = jobsRun('repair');
    mismatch.tasks![1].receipt!.repair_count = '0';
    const missingHistory = jobsRun('repair');
    delete missingHistory.repairs;
    const stale = jobsRun('repair');
    stale.repairs![1].task_run_ids = ['71', '78'];
    const ambiguous = jobsRun();
    ambiguous.tasks!.push({ task_key: 'recompute_next_step', task_run_id: '41', result_state: 'SUCCESS' });
    const repeated = jobsRun();
    repeated.tasks!.push(repeated.tasks![0]);
    for (const run of [badTask, missingExecution, missingRepair, duplicate, reused, mismatch, missingHistory, stale,
      ambiguous, repeated]) {
      const sdk = use(run);
      expect(await call(exact)).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
      expect(sdk.calls.map((c) => c.method)).toEqual(['getRun']);
    }
    for (const workspace of [undefined, ' ', 'unknown', '12']) {
      vi.stubEnv('DATABRICKS_WORKSPACE_ID', workspace);
      const sdk = use();
      expect(await call(exact)).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
      expect(sdk.calls.map((c) => c.method)).toEqual(['getRun']);
    }
  });
  it('refuses contradictory Jobs evidence, even if the checker appears green', async () => {
    const run = jobsRun();
    run.tasks![0].result_state = 'FAILED';
    use(run);
    expect(await call(exact)).toMatchObject({ operation: { outcome: 'UNKNOWN' } });
    const canceled = jobsRun();
    canceled.state!.result_state = 'CANCELED';
    use(canceled);
    expect(await call(exact)).toMatchObject({ jobs: { result_state: 'CANCELED' }, operation: { outcome: 'UNKNOWN' } });
  });
  it('rejects a missing alias, unsafe run id or client-supplied task/workspace before I/O', async () => {
    const sdk = use();
    for (const args of [{ run_id: 31 }, { ...exact, run_id: 2 ** 53 }, { ...exact, workspace_id: '11' },
      { ...exact, task_run_id: '41' }, { ...exact, run_id: 0 }]) {
      await expect(call(args)).rejects.toThrow();
    }
    expect(sdk.calls).toEqual([]);
  });
});
