import { z } from 'zod';
import type { ReceiptRun, WorkspaceApi } from './types.js';

export function receiptPin(p: Record<string, string>) {
  return {
    workspace_id: p.receipt_workspace_id, job_id: p.job_id, job_run_id: p.job_run_id,
    repair_count: p.receipt_repair_count, stage: p.receipt_stage,
    task_key: p.receipt_task_key, task_run_id: p.receipt_task_run_id, execution_count: p.receipt_execution_count,
  };
}

// The raw JSON transport cannot preserve numeric int64 values beyond JS precision.
const runId = z.union([z.number().int().positive().safe().transform(String), z.string().regex(/^[1-9]\d*$/)]);
const state = z.object({ result_state: z.string().min(1), life_cycle_state: z.literal('TERMINATED').optional() });
const envelope = z.object({
  job_id: runId, job_run_id: runId, run_id: runId,
  state: state.optional(),
  has_more: z.literal(false).optional(), next_page_token: z.literal('').optional(),
});
const values = z.object({ notebook_task: z.object({ base_parameters: z.record(z.string(), z.string()) }) });
const task = z.object({ run_id: runId, task_key: z.string(), state });
const response = envelope.extend({
  iterations: z.array(task.extend({ resolved_values: values.optional() })).max(1000),
});
const detail = envelope.extend({ tasks: z.tuple([task.extend({ resolved_values: values })]) });

/** Jobs can omit resolved values from both parent and loop summaries. Fetch
 * the exact attempt; never substitute the notebook template or latest run. */
async function taskParameters(sdk: WorkspaceApi, job: string, parent: string,
  id: string, key: string, result: string, index?: number) {
  const run = detail.parse(await sdk.restGet('/api/2.2/jobs/runs/get', {
    run_id: id, include_resolved_values: 'true',
  }));
  const [attempt] = run.tasks;
  if (run.job_id !== job || run.job_run_id !== parent || run.run_id !== id || attempt.run_id !== id
    || attempt.state.result_state !== result || (run.state && run.state.result_state !== result)
    || (attempt.task_key !== key && (index === undefined || attempt.task_key !== `${key}_iteration_${index}`))) {
    throw new Error('Unrelated Jobs task response.');
  }
  const p = attempt.resolved_values.notebook_task.base_parameters;
  if (p.receipt_task_key !== key || p.receipt_task_run_id !== id) throw new Error('Unrelated resolved attempt.');
  return p;
}

export async function resolveReceiptTasks(sdk: WorkspaceApi, run: ReceiptRun): Promise<ReceiptRun> {
  if (run.partial !== false || !run.tasks || run.tasks.length > 4 || !run.job_id || !run.run_id) return run;
  const tasks = await Promise.all(run.tasks.map(async (entry) => {
    if (entry.kind !== 'notebookTask' || entry.receipt !== undefined || !entry.task_key || !entry.result_state) return entry;
    const p = await taskParameters(sdk, String(run.job_id), String(run.run_id),
      runId.parse(entry.task_run_id), entry.task_key, entry.result_state);
    return { ...entry, receipt: receiptPin(p), worker_task: p.worker_task };
  }));
  return { ...run, tasks };
}

/** sdk-jobs 0.57 strips `iterations` from GetRunResponse. Use the same Jobs 2.2
 * GET through AppKit's read-only seam; never infer iterations from the template. */
export async function getRunIterations(sdk: WorkspaceApi, loopId: string, jobId: string, jobRunId: string,
  loopResult: string | undefined) {
  const loop = response.parse(await sdk.restGet('/api/2.2/jobs/runs/get', {
    run_id: loopId, include_resolved_values: 'true',
  }));
  if (loop.run_id !== loopId || loop.job_id !== jobId || loop.job_run_id !== jobRunId
    || (loop.state && loop.state.result_state !== loopResult)) {
    throw new Error('Unrelated Jobs iteration response.');
  }
  // Bound concurrent task reads even for a large fan-out.
  const attempts = [];
  for (const [index, iteration] of loop.iterations.entries()) {
    const p = iteration.resolved_values?.notebook_task.base_parameters
      ?? await taskParameters(sdk, jobId, jobRunId, iteration.run_id, iteration.task_key, iteration.state.result_state, index);
    const receipt = receiptPin(p);
    attempts.push({
      fromTaskRead: iteration.resolved_values === undefined,
      task_key: iteration.task_key, task_run_id: iteration.run_id, result_state: iteration.state.result_state, receipt,
      child: receipt.stage === 'validate' ? ['schema', p.catalog_filter, p.schema_filter]
        : receipt.stage === 'convert' ? ['wave', p.selected_plan_run_id, p.selected_wave_id]
          : ['wave', p.plan_run_id, p.wave_id],
    });
  }
  return attempts;
}

export type RunIterations = Awaited<ReturnType<typeof getRunIterations>>;
