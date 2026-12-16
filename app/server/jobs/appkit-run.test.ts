import { jobs } from '@databricks/appkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { call, fakeApp } from '../sdk/fakeWorkspace.testutil.js';
import { migrationJobs, triggerParams } from './job-params.js';

const confirmations = { confirm_compaction_paused: true, confirm_vacuum_window: true };
const digest = 'a'.repeat(64);
const full_name = 'cat.sch.tbl';

describe.each([
  { alias: 'convert', params: { ...confirmations, wave_ids: 'w', expected_plan_run_id: 'p', expected_scope_digest: digest } },
  { alias: 'bulk_convert', params: { ...confirmations, batch_id: 'b', plan_run_id: 'p', expected_batch_digest: digest } },
  { alias: 'rollback', params: { full_name, reason: 'restore', expected_recovery_digest: digest } },
  { alias: 'cleanup', params: { full_name, confirm_vacuum: true } },
])('AppKit POST /api/jobs/$alias/run', ({ alias, params }) => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([false, true])('rejects even valid trigger params before SDK access (stream=%s)', async (stream) => {
    vi.stubEnv(`DATABRICKS_JOB_${alias.toUpperCase()}`, '123');
    const { plugin: Plugin, config } = jobs(migrationJobs);
    const plugin = new Plugin(config);
    // Exercise AppKit's real discovery, route registration and validation, stopping at its API boundary.
    const createJobAPI = vi.fn(() => { throw new Error('Unexpected AppKit dispatch'); });
    Object.defineProperty(plugin, 'createJobAPI', { value: createJobAPI });
    const { app, post, get } = fakeApp();
    plugin.injectRoutes(Object.assign(app, { delete: vi.fn() }));
    expect(get['/:jobKey/status']).toBeDefined();
    expect(triggerParams(alias)?.parse(params)).toEqual(params);
    for (const body of [{ params }, {}, { params: {} }]) {
      const res = await call(post['/:jobKey/run'], {
        params: { jobKey: alias }, query: { stream: String(stream) }, body,
      });
      expect(createJobAPI).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(res.body).toMatchObject({ plugin: 'jobs', error: 'Invalid job parameters' });
    }
  });
});
