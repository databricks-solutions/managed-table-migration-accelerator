import { JobsClient } from '@databricks/sdk-jobs/v2';
import { expect, it } from 'vitest';
import { bindWorkspace, type RawClient } from './workspace.js';

it('requests the exact run and projects only receipt inputs from resolved task parameters', async () => {
  const requests: URL[] = [];
  const jobs = new JobsClient({
    host: 'https://example.invalid',
    profileOptions: { noProfile: true, disableEnv: true },
    credentials: { name: () => 'offline', authHeaders: () => Promise.resolve([]) },
    httpClient: {
      send: ({ url }) => {
        requests.push(new URL(url));
        const response = {
          run_id: 31, job_run_id: 31, job_id: 21, state: { result_state: 'FAILED' },
          next_page_token: 'more',
          iterations: [{ task_key: 'convert_one_wave', run_id: 41 }],
          repair_history: [{ type: 'ORIGINAL' }, { type: 'REPAIR', task_run_ids: [49] }],
          tasks: [{
            task_key: 'check_outcome', run_id: 49, attempt_number: 0, state: { result_state: 'FAILED' },
            notebook_task: { notebook_path: 'check_outcome' }, run_if: 'ALL_DONE',
            depends_on: [{ task_key: 'convert_waves' }, { task_key: 'recompute_next_step' }],
            resolved_values: { notebook_task: { base_parameters: {
              receipt_workspace_id: '9007199254740993', job_id: '21', job_run_id: '31', receipt_stage: 'validate',
              receipt_repair_count: '1', receipt_execution_count: '2', receipt_task_key: 'check_outcome',
              receipt_task_run_id: '49', worker_task: 'convert_waves', unrelated: 'private',
            } } },
          }, {
            task_key: 'convert_waves', run_id: 47,
            for_each_task: { inputs: '[]', task: { task_key: 'convert_one_wave', notebook_task: { notebook_path: 'worker' } } },
          }],
        };
        return Promise.resolve({ statusCode: 200, headers: new Headers(), body: Response.json(response).body });
      },
    },
  });
  const sdk = bindWorkspace({ jobs } as RawClient);
  const run = await sdk.getRun(31, { receipts: true });
  expect(requests).toHaveLength(1);
  expect(requests[0].pathname).toBe('/api/2.2/jobs/runs/get');
  expect(Object.fromEntries(requests[0].searchParams)).toEqual({
    run_id: '31', include_resolved_values: 'true', include_history: 'true',
  });
  expect(run).toMatchObject({
    job_id: 21, run_id: 31, job_run_id: 31, state: { result_state: 'FAILED' }, partial: true,
    repairs: [{ type: 'ORIGINAL' }, { type: 'REPAIR', task_run_ids: ['49'] }],
    tasks: [{
      task_key: 'check_outcome', task_run_id: '49', result_state: 'FAILED',
      kind: 'notebookTask', worker_task: 'convert_waves', run_if: 'ALL_DONE', depends_on: ['convert_waves', 'recompute_next_step'],
      receipt: { workspace_id: '9007199254740993', job_id: '21', job_run_id: '31', stage: 'validate',
        repair_count: '1', execution_count: '2', task_key: 'check_outcome', task_run_id: '49' },
    }, { task_key: 'convert_waves', task_run_id: '47', kind: 'forEachTask', worker_key: 'convert_one_wave' }],
  });
  expect(JSON.stringify(run)).not.toContain('private');
  // Revisit the raw GET seam when the installed typed SDK can preserve iterations.
  expect(await jobs.getRun({ runId: 31n, includeResolvedValues: true })).not.toHaveProperty('iterations');
});
