import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import type { JobTaskInfo } from '../sdk/types.js';

type Notebook = JobTaskInfo & {
  notebook_task: { notebook_path: string; base_parameters: Record<string, string> };
};
type Loop = JobTaskInfo & { for_each_task: { inputs: string; concurrency: number; task: Notebook } };
type Refresh = JobTaskInfo & { task_key: string; run_job_task: { job_id: number } };
type JobDefinition<T extends JobTaskInfo[]> = {
  tags: Record<string, string>;
  parameters: { name: string; default: string }[];
  tasks: T;
};

/** Fresh, mutable Jobs Get projections from the real bundle definitions. */
function deployedJob<T extends JobTaskInfo[]>(key: string, jobId: number) {
  // Render deployment values as Jobs Get returns them, leaving Jobs' {{...}} references intact.
  const source = readFileSync(new URL(`../../../backend/resources/${key}.yml`, import.meta.url), 'utf8')
    .replace('concurrency: ${var.bulk_max_parallel}', 'concurrency: 4')
    .replace(/\$\{var\.manifest_catalog\}/g, '"control"')
    .replace(/\$\{var\.manifest_schema\}/g, '"migration"')
    .replace('${var.table_owner_group}', '" "')
    .replace('${var.workspace_id}', '" "')
    .replace('${var.telemetry_enabled}', '"true"')
    .replace('${var.parallelism}', '"4"')
    .replace('${var.bulk_max_parallel}', '"4"')
    .replace('${resources.jobs.job_08_conductor.id}', '1');
  const bundle = parse(source) as { resources: { jobs: Record<string, JobDefinition<T>> } };
  const { tags, parameters, tasks } = bundle.resources.jobs[key];
  return { job_id: jobId, settings: { tags, parameters, tasks } };
}

export function reviewedJob(alias: 'convert' | 'bulk_convert', jobId: number) {
  const key = alias === 'convert' ? 'job_04_convert' : 'job_11_bulk_convert';
  return deployedJob<[Notebook, Loop, Refresh, Notebook]>(key, jobId);
}

export function recoveryJob(alias: 'rollback' | 'cleanup', jobId = 123) {
  const key = alias === 'rollback' ? 'job_06_rollback' : 'job_07_post_convert_cleanup';
  return deployedJob<[Notebook, ...JobTaskInfo[]]>(key, jobId);
}
