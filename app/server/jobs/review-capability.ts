import type { JobInfo, JobTaskInfo, WorkspaceApi } from '../sdk/types.js';
import { appSdk } from '../sdk/workspace.js';
import { resolveMigrationCatalog, resolveMigrationSchema } from '../config/catalog.js';
import { jobIdFor } from './job-registry.js';

type ReviewedAlias = 'convert' | 'bulk_convert';
type RecoveryAlias = 'rollback' | 'cleanup';
type Settings = NonNullable<JobInfo['settings']>;

// Mirror migration.review_capability. Job parameters override task parameters,
// so both the declarations and all notebook bindings are closed sets.
type Bindings = Record<string, string | RegExp>;
const workspaceId = /^(?:[1-9]\d*| ?)$/; // Empty or the bundle's single space uses the runtime probe.
const positiveInteger = /^[1-9]\d*$/;
const workerParams = {
  confirm_compaction_paused: 'false', confirm_vacuum_window: 'false',
  require_pre_convert_actions_cleared: 'true', require_compaction_frozen: 'true',
  require_streams_stopped: 'true', require_owning_workspace: 'true',
  owning_workspace: '', operator: '', recent_optimize_minutes: '120',
};
// 04 binds these to declared job parameters. 11 fixes them directly on the worker.
const bulkLiterals = {
  require_writers_stopped: 'true', require_ownership_leased: 'true',
  writer_schedule_safety_margin_min: '15', recheck_writer_schedule_live: 'false',
  current_workspace_id: workspaceId,
};
const waveWorker = { ...bulkLiterals, table_owner_group: /.*/ }; // Deprecated; any string.
const waveSelector = { target_schema: '', bucket: '', include_streaming: 'false' };
const wave = { wave_ids: '', expected_plan_run_id: '', expected_scope_digest: '', allow_unreviewed: 'false' };
const batch = { batch_id: '', expected_batch_digest: '' };
const recoveryDefaults = {
  rollback: {
    full_name: '', plan_run_id: '', wave_id: '', reason: '', expected_recovery_digest: '', recover_operation_id: '',
    owning_workspace: '', require_owning_workspace: 'true', current_workspace_id: workspaceId, operator: '',
  },
  cleanup: {
    full_name: '', max_tables: '50', allow_estate_cleanup: 'false', confirm_vacuum: 'false',
    confirm_execute: 'false', table_owner_group: /.*/, operator: '',
  },
};

function fromJob(params: Bindings): Record<string, string> {
  return Object.fromEntries(Object.keys(params).map((key) => [key, `{{job.parameters.${key}}}`]));
}

const contracts = {
  convert: {
    selector: 'select_waves',
    notebook: '04_select_waves',
    loop: 'convert_waves',
    defaults: { ...wave, ...waveSelector, ...waveWorker },
    sharedInputs: fromJob(wave),
    selectorInputs: { ...fromJob(waveSelector), operator: '{{job.parameters.operator}}' },
    workerInputs: fromJob(waveWorker),
  },
  bulk_convert: {
    selector: 'select_batch',
    notebook: '11_select_batch',
    loop: 'convert_batch',
    defaults: { ...batch, plan_run_id: '' },
    sharedInputs: fromJob(batch),
    selectorInputs: { plan_run_id: '{{job.parameters.plan_run_id}}', convert_remaining_only: 'true', bulk_max_parallel: positiveInteger },
    workerInputs: bulkLiterals,
  },
};

function matches(actual: Record<string, string>, expected: Bindings): boolean {
  return Object.keys(actual).length === Object.keys(expected).length
    && Object.entries(expected).every(([name, rule]) => {
      const value = actual[name];
      return typeof value === 'string' && (typeof rule === 'string' ? value === rule : rule.test(value));
    });
}

function safeParameters(parameters: Settings['parameters'], expected: Bindings): boolean {
  if (!Array.isArray(parameters)) return false;
  const defaults = new Map<string, string>();
  for (const { name, default: value } of parameters) {
    if (typeof name !== 'string' || typeof value !== 'string' || defaults.has(name)) return false;
    defaults.set(name, value);
  }
  return matches(Object.fromEntries(defaults), expected);
}

function onlyTask(task: JobTaskInfo | undefined, kind: 'notebook_task' | 'for_each_task' | 'run_job_task'): task is JobTaskInfo {
  return !!task && (task.disabled === undefined || task.disabled === false) && !!task[kind]
    && !Object.entries(task).some(([key, value]) => key.endsWith('_task') && key !== kind && value !== undefined);
}

function dependsOnlyOn(task: JobTaskInfo, ...predecessors: string[]): boolean {
  const deps = task.depends_on === undefined ? [] : task.depends_on;
  return Array.isArray(deps) && deps.length === predecessors.length
    && predecessors.every((key) => deps.some((dep) => dep.task_key === key && dep.outcome === undefined));
}

function runsNotebook(
  task: JobTaskInfo | undefined, name: string, sibling?: JobTaskInfo, ...after: string[]
): task is JobTaskInfo {
  if (!onlyTask(task, 'notebook_task') || !noRetries(task, 'notebook') || !dependsOnlyOn(task, ...after)) return false;
  // Only the outcome leaf has predecessors; their order in Jobs Get is immaterial.
  const runIf = task.run_if === undefined ? 'ALL_SUCCESS' : task.run_if;
  if (runIf !== (after.length ? 'ALL_DONE' : 'ALL_SUCCESS')) return false;
  const path = task.notebook_task?.notebook_path;
  const file = path?.split('/').pop();
  if (!path || (file !== name && file !== `${name}.py`)) return false;
  const directory = (value: string) => value.slice(0, value.lastIndexOf('/') + 1);
  return !sibling || directory(path) === directory(sibling.notebook_task!.notebook_path!);
}

function noRetries(task: JobTaskInfo, role: 'control' | 'notebook'): boolean {
  if (task.retry_on_timeout !== undefined && task.retry_on_timeout !== false) return false;
  if (role === 'control') return task.max_retries === undefined || task.max_retries === 0;
  return task.max_retries === 0 && task.disable_auto_optimization === true;
}

function convertReceipt() {
  return {
    manifest_catalog: resolveMigrationCatalog(), manifest_schema: resolveMigrationSchema(),
    job_id: '{{job.id}}', job_run_id: '{{job.run_id}}', receipt_workspace_id: '{{workspace.id}}',
    receipt_task_key: '{{task.name}}', receipt_task_run_id: '{{task.run_id}}',
    receipt_execution_count: '{{task.execution_count}}', receipt_repair_count: '{{job.repair_count}}',
    receipt_stage: 'convert',
  };
}

function outcomeLeaf(alias: ReviewedAlias | 'rollback', leaf: JobTaskInfo | undefined, worker: JobTaskInfo): boolean {
  const { selector, loop } = alias === 'rollback' ? { selector: undefined, loop: alias } : contracts[alias];
  const after = selector ? [selector, loop, 'recompute_next_step'] : [loop, 'recompute_next_step'];
  if (!runsNotebook(leaf, 'check_outcome', worker, ...after)) return false;
  const inputs = leaf.notebook_task?.base_parameters;
  return !!inputs && matches(inputs, {
    worker_task: loop, worker_result: `{{tasks.${loop}.result_state}}`,
    conductor_result: '{{tasks.recompute_next_step.result_state}}',
    ...(selector && { ...convertReceipt(), selector_result: `{{tasks.${selector}.result_state}}` }),
  });
}

function pinnedInputs(alias: ReviewedAlias, select: JobTaskInfo, worker: JobTaskInfo, concurrency?: number): boolean {
  const selector = select.notebook_task?.base_parameters;
  const pins = worker.notebook_task?.base_parameters;
  if (!selector || !pins) return false;
  const { sharedInputs, selectorInputs, workerInputs } = contracts[alias];
  const shared = { ...convertReceipt(), ...sharedInputs };
  if (!matches(selector, { ...shared, ...selectorInputs })) return false;
  if (!Number.isSafeInteger(concurrency) || concurrency !== (alias === 'convert' ? 1 : Number(selector.bulk_max_parallel))) return false;
  // The bulk plan_run_id belongs only on the selector. The worker uses the
  // independent plan, wave and digest published by that selector.
  return matches(pins, {
    ...shared, ...fromJob(workerParams), ...workerInputs,
    selected_wave_id: '{{input.wave_id}}', selected_plan_run_id: '{{input.plan_run_id}}',
    selected_scope_digest: '{{input.scope_digest}}', max_tables: '{{job.parameters.convert_max_tables_per_wave}}',
    allow_restart: 'false', parallelism: positiveInteger, telemetry_enabled: /^(true|false)$/,
  });
}

function refreshOnly(tail: JobTaskInfo | undefined, predecessor: string, jobId: number): boolean {
  const conductor = jobIdFor('conductor');
  if (conductor == null || conductor <= 0 || !Number.isSafeInteger(conductor) || conductor === jobId
    || process.env.DATABRICKS_JOB_CONDUCTOR !== String(conductor)) return false;
  if (!onlyTask(tail, 'run_job_task') || !noRetries(tail, 'control')
    || tail.run_if !== 'ALL_DONE' || !dependsOnlyOn(tail, predecessor)) return false;
  const run = tail.run_job_task;
  return run?.job_id === conductor && Object.keys(run).every((key) => key === 'job_id');
}

function reviewedWiring(alias: ReviewedAlias, tasks: Settings['tasks'], jobId: number): boolean {
  if (!Array.isArray(tasks) || tasks.length !== 4) return false;
  const { selector, notebook, loop } = contracts[alias];
  const byKey = new Map(tasks.map((task) => [task.task_key, task]));
  const select = byKey.get(selector);
  const convert = byKey.get(loop);
  if (!refreshOnly(byKey.get('recompute_next_step'), loop, jobId)) return false;
  if (!runsNotebook(select, notebook) || !onlyTask(convert, 'for_each_task')) return false;
  if (!dependsOnlyOn(convert, selector) || !noRetries(convert, 'control')) return false;
  if (convert.run_if !== undefined && convert.run_if !== 'ALL_SUCCESS') return false;
  const each = convert.for_each_task;
  if (each?.inputs !== `{{tasks.${selector}.values.wave_targets}}` || each.task?.task_key !== 'convert_one_wave') return false;
  if (!runsNotebook(each.task, '04_convert', select)) return false;
  return outcomeLeaf(alias, byKey.get('check_outcome'), each.task) && pinnedInputs(alias, select, each.task, each.concurrency);
}

function recoveryWiring(alias: RecoveryAlias, settings: Settings, jobId: number): boolean {
  const defaults = recoveryDefaults[alias];
  const { tags, parameters, tasks } = settings;
  if (tags?.mtm_recovery !== 'cycle-v1' || !safeParameters(parameters, defaults)) return false;
  const rollback = alias === 'rollback';
  if (!Array.isArray(tasks) || tasks.length !== (rollback ? 3 : 1)) return false;
  const worker = tasks.find((task) => task.task_key === alias);
  if (!runsNotebook(worker, rollback ? '06_rollback' : '07_post_convert_cleanup')) return false;
  if (rollback && !refreshOnly(tasks.find((task) => task.task_key === 'recompute_next_step'), alias, jobId)) return false;
  if (rollback && !outcomeLeaf(alias, tasks.find((task) => task.task_key === 'check_outcome'), worker)) return false;
  const inputs = worker.notebook_task?.base_parameters;
  return !!inputs && matches(inputs, {
    ...fromJob(defaults),
    manifest_catalog: resolveMigrationCatalog(), manifest_schema: resolveMigrationSchema(),
    job_id: '{{job.id}}', job_run_id: '{{job.run_id}}', telemetry_enabled: /^(true|false)$/,
    ...(rollback && { parallelism: '2' }),
  });
}

/**
 * Preflight resolves the app binding. Launch passes the exact client and ID it will run.
 * Never cache a positive result: the bound job can change between review and submission.
 */
export async function supportsReviewedJob(
  alias: ReviewedAlias | RecoveryAlias,
  binding?: { jobId: number; sdk: Pick<WorkspaceApi, 'getJob'> },
): Promise<boolean> {
  try {
    const jobId = binding ? binding.jobId : jobIdFor(alias);
    if (jobId == null || jobId <= 0 || !Number.isSafeInteger(jobId)) return false;
    // Reject coercible but noncanonical widget-style IDs. Never re-resolve a captured launch binding.
    if (!binding && process.env[`DATABRICKS_JOB_${alias.toUpperCase()}`] !== String(jobId)) return false;
    const job = await (binding ? binding.sdk : appSdk()).getJob(jobId);
    if (job.job_id !== jobId || !job.settings
      || (job.has_more !== undefined && job.has_more !== false)
      || (job.next_page_token !== undefined && job.next_page_token !== '')) return false;
    if (alias === 'rollback' || alias === 'cleanup') return recoveryWiring(alias, job.settings, jobId);
    return job.settings.tags?.mtm_review === 'scope-v1'
      && safeParameters(job.settings.parameters, {
        ...workerParams, convert_max_tables_per_wave: '300', ...contracts[alias].defaults,
      })
      && reviewedWiring(alias, job.settings.tasks, jobId);
  } catch {
    // No permission escalation, fallback to a legacy job, or exposure of the SDK error.
    return false;
  }
}
