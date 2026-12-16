import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recoveryJob } from '../jobs/reviewed-job.testutil.js';
import { registerConvertPreflightRoute } from '../routes/convert-preflight.js';
import { registerJobTriggerRoute } from '../routes/job-trigger.js';
import { call, fakeApp, fakeWorkspace, runsByJob } from '../sdk/fakeWorkspace.testutil.js';
import type { WorkspaceApi } from '../sdk/types.js';
import { setWorkspaceForTest } from '../sdk/workspace.js';
import { buildToolMap, MCP_INSTRUCTIONS } from './register-mcp.js';
import { eligible, impactOutcome, impactRows, interrupted, recovery, table, wave } from './rollback-impact.testutil.js';

const headers = { 'x-forwarded-email': 'operator@example.invalid' };
const request_id = '11111111-2222-4333-8444-555555555555';
const { app, get, post } = fakeApp();
registerConvertPreflightRoute(app);
registerJobTriggerRoute(app);
const preview = (query: Record<string, string | string[] | undefined>) => call(get['/api/rollback/impact'], { query });
const trigger = (alias: string, params: object, extra?: object) => call(post['/api/jobs/:alias/trigger'], {
  params: { alias }, body: { request_id, params, ...extra }, headers,
});
const v1 = buildToolMap({ MCP_TIER: 'v1' });
const v2 = buildToolMap({ MCP_TIER: 'v2' });
const tool = (name: string, args: Record<string, unknown>) => v2.get(name)!.handler(args, { headers } as never);
const readName = 'mtm_get_rollback_impact';
const rollback = { ...table, expected_recovery_digest: impactRows(table)[0].recovery_digest, reason: 'undo conversion' };
const cleanup = { ...table, confirm_vacuum: true };

function setup() {
  const jobs = { rollback: recoveryJob('rollback'), cleanup: recoveryJob('cleanup', 456) };
  const execute = vi.fn<WorkspaceApi['executeStatement']>().mockResolvedValue(impactOutcome());
  const sdk = fakeWorkspace({
    ...runsByJob({}), executeStatement: execute,
    getJob: (id) => Promise.resolve(id === 123 ? jobs.rollback : jobs.cleanup),
    runNow: () => Promise.resolve({ run_id: 7 }), getRun: () => Promise.resolve({}),
  });
  setWorkspaceForTest({ app: () => sdk, warehouseId: () => Promise.resolve('test') });
  return { jobs, execute, sdk, submissions: () => sdk.calls.filter((c) => c.method === 'runNow').map((c) => c.args[0]) };
}

describe('HTTP + MCP recovery review and confirmation', () => {
  beforeEach(() => {
    vi.stubEnv('DATABRICKS_JOB_ROLLBACK', '123');
    vi.stubEnv('DATABRICKS_JOB_CLEANUP', '456');
    vi.stubEnv('DATABRICKS_JOB_CONDUCTOR', '1');
    vi.stubEnv('MIGRATION_CATALOG', 'control');
    vi.stubEnv('MIGRATION_SCHEMA', 'migration');
    vi.stubEnv('MTM_TELEMETRY_ENABLED', 'false');
    setWorkspaceForTest({});
  });
  afterEach(() => {
    setWorkspaceForTest(null);
    vi.unstubAllEnvs();
  });

  it('exposes only a bounded read in v1 and keeps both human approvals explicit in v2', async () => {
    for (const tools of [v1, v2]) {
      expect(tools.has(readName)).toBe(true);
      expect(Object.keys(tools.get(readName)!.inputSchema.properties ?? {}).sort())
        .toEqual(['full_name', 'plan_run_id', 'recover_operation_id', 'wave_id']);
    }
    for (const [name, approval] of [['mtm_rollback', 'expected_recovery_digest'], ['mtm_cleanup', 'confirm_vacuum']]) {
      expect(v1.has(name)).toBe(false);
      const def = v2.get(name)!;
      expect(def.inputSchema.required).toEqual(expect.arrayContaining(['confirm', approval]));
      expect(def.inputSchema.properties).not.toHaveProperty('confirm_execute');
      expect(def.inputSchema.properties).not.toHaveProperty('allow_estate_cleanup');
      expect(def.description).toContain(approval);
      expect(MCP_INSTRUCTIONS).toContain(approval);
      for (const confirm of [false, undefined, 'true', 1]) {
        const pending = await tool(name, { confirm });
        expect(pending).toHaveProperty('needs_confirmation', true);
        expect(pending).toHaveProperty('note', expect.stringContaining(approval));
      }
    }
    expect(v2.get('mtm_cleanup')!.inputSchema).toHaveProperty('properties.confirm_vacuum.const', true);
  });

  it('never guesses or normalizes a selector, including repeated HTTP fields and sibling selectors', async () => {
    const { sdk } = setup();
    for (const query of [{}, { wave_id: 'w' }, { ...wave, ...table }, { ...wave, recover_operation_id: 'op' },
      { ...table, catalog: 'other' }, { full_name: ['c.s.t'] }, { full_name: ' c.s.t' }]) {
      expect((await preview(query)).statusCode).toBe(400);
      await expect(tool(readName, query)).rejects.toMatchObject({ status: 400 });
    }
    for (const [alias, valid] of [['rollback', rollback], ['cleanup', cleanup]] as const) {
      expect((await trigger(alias, valid, { wave_id: 'other' })).statusCode).toBe(400);
      for (const extra of [{ confirm_estate: true }, { confirm_execute: true }, { allow_estate_cleanup: true }, { operator: 'other' }]) {
        await expect(tool(`mtm_${alias}`, { ...valid, ...extra, confirm: true })).rejects.toMatchObject({ status: 400 });
        expect((await trigger(alias, { ...valid, ...extra })).statusCode).toBe(400);
      }
    }
    expect((await trigger('rollback', { ...table, reason: 'why' })).body).toHaveProperty('error', expect.stringMatching(/impact/i));
    expect((await trigger('cleanup', table)).body).toHaveProperty('error', expect.stringMatching(/confirm_vacuum/i));
    await expect(tool('mtm_cleanup', { ...table, confirm: true })).rejects.toThrow(/confirm_vacuum/);
    await expect(tool('mtm_rollback', { ...table, reason: 'why', confirm: true })).rejects.toThrow(/impact/);
    expect(sdk.calls).toEqual([]);
  });

  it('uses only the exact historical read, then repeats it before the checked HTTP launch', async () => {
    const { sdk, execute, submissions } = setup();
    const rows = impactRows(wave);
    execute.mockResolvedValue(impactOutcome(rows));
    const expected_recovery_digest = rows[0].recovery_digest;
    const http = await preview(wave);
    expect(http.body).toMatchObject({ complete: true, selector: wave, members: [eligible], expected_recovery_digest });
    expect(await v1.get(readName)!.handler(wave, { headers } as never)).toEqual(http.body);
    expect(submissions()).toEqual([]);
    const args = { ...wave, reason: 'undo conversion', expected_recovery_digest };
    expect((await trigger('rollback', args)).statusCode).toBe(200);
    expect(execute).toHaveBeenCalledTimes(3);
    for (const [request] of execute.mock.calls) {
      expect(request.statement).toContain('recovery-v1');
      expect(request.row_limit).toBe(10001);
      expect(request.parameters).toEqual(expect.arrayContaining([
        { name: 'wave_id', value: wave.wave_id, type: 'STRING' }, { name: 'plan_run_id', value: wave.plan_run_id, type: 'STRING' },
      ]));
    }
    expect(sdk.calls.map((c) => c.method).slice(-5)).toEqual(['activeRuns', 'executeStatement', 'getJob', 'runNow', 'getRun']);
    expect(submissions()).toEqual([{ job_id: 123, idempotency_token: request_id,
      job_parameters: { ...args, operator: 'operator@example.invalid' } }]);
  });

  it('carries the reviewed interrupted operation to 06 over MCP, never auto-retrying it', async () => {
    const { execute, submissions } = setup();
    const rows = impactRows(recovery, [interrupted]);
    execute.mockResolvedValue(impactOutcome(rows));
    const expected_recovery_digest = rows[0].recovery_digest;
    expect(await tool(readName, recovery)).toMatchObject({ complete: true, selector: recovery, expected_recovery_digest });
    const args = { ...recovery, expected_recovery_digest, reason: 'verify the original rollback' };
    await tool('mtm_rollback', { ...args, confirm: true });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(submissions()).toMatchObject([{ job_id: 123 }]);
    expect(submissions()[0]).toHaveProperty('idempotency_token', expect.any(String));
    expect(submissions()[0]).toHaveProperty('job_parameters', { ...args, operator: 'operator@example.invalid' });
  });

  it('refuses changed evidence, truncated/failed reads and stale approval without leaking or replacing the digest', async () => {
    const { execute, submissions } = setup();
    expect((await preview(table)).body).toMatchObject({ expected_recovery_digest: rollback.expected_recovery_digest });
    execute.mockResolvedValue(impactOutcome(impactRows(table, [{ ...eligible, state_revision: '9007199254740994' }])));
    const stale = await trigger('rollback', rollback);
    // useJobTrigger treats every 409 as an active run, and only 400/404 as non-retryable.
    expect(stale.statusCode).toBe(400);
    expect(stale.body).toHaveProperty('error', expect.stringMatching(/review/i));
    expect(JSON.stringify(stale.body)).not.toMatch(/[a-f0-9]{64}/);
    for (const error of [false, true]) {
      if (error) execute.mockRejectedValue(new Error('private details'));
      else execute.mockResolvedValue({ ...impactOutcome(), truncated: true });
      const impact = await tool(readName, table);
      expect(impact).toMatchObject({ complete: false, members: [] });
      expect(impact).not.toHaveProperty('expected_recovery_digest');
      expect(JSON.stringify(impact)).not.toContain('private details');
      await expect(tool('mtm_rollback', { ...rollback, confirm: true })).rejects.toMatchObject({ status: 503 });
    }
    expect(submissions()).toEqual([]);
  });

  it('reserves 409 for a real active run and never reads or dispatches behind one', async () => {
    const active = [{ run_id: 99 }];
    const sdk = fakeWorkspace(runsByJob({ 123: active, 456: active }));
    setWorkspaceForTest({ app: () => sdk });
    for (const [alias, args] of [['rollback', rollback], ['cleanup', cleanup]] as const) {
      const res = await trigger(alias, args);
      expect(res.statusCode).toBe(409);
      expect(res.body).toHaveProperty('run_id', 99);
    }
    expect(sdk.calls.map((c) => c.method)).toEqual(['activeRuns', 'activeRuns']);
  });

  it('keeps cleanup table-only with no independent handback authority and no warehouse dependency', async () => {
    const { sdk, submissions } = setup();
    await tool('mtm_cleanup', { ...cleanup, confirm: true });
    expect(sdk.calls.map((c) => c.method)).toEqual(['activeRuns', 'getJob', 'runNow', 'getRun']);
    expect(submissions()).toMatchObject([{ job_id: 456 }]);
    expect(submissions()[0]).toHaveProperty('idempotency_token', expect.any(String));
    expect(submissions()[0]).toHaveProperty('job_parameters', { ...table, confirm_vacuum: 'true', operator: 'operator@example.invalid' });
  });

  it('never proposes or launches against unsupported jobs, even when the deployment changes after preview', async () => {
    const { jobs, submissions } = setup();
    expect((await preview(table)).body).toHaveProperty('expected_recovery_digest');
    for (const [alias, args] of [['rollback', rollback], ['cleanup', cleanup]] as const) {
      jobs[alias].settings.tags.mtm_recovery = 'old';
      const res = await trigger(alias, args);
      expect(res.statusCode).toBe(503);
      expect(res.body).toHaveProperty('error', expect.stringMatching(/deploy/i));
      await expect(tool(`mtm_${alias}`, { ...args, confirm: true })).rejects.toMatchObject({ status: 503 });
    }
    const result = await tool(readName, table);
    expect(result).not.toHaveProperty('expected_recovery_digest');
    expect(result).toHaveProperty('reason', expect.stringMatching(/deploy/i));
    expect(submissions()).toEqual([]);
  });
});
