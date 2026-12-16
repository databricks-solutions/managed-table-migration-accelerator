// Thin edge: reads live run state via the Jobs SDK and composes a summary. Reuses the exact
// projections the app's /api/jobs/active and /api/jobs/recent routes use, so the MCP surface and
// the app UI report one consistent picture. Read-only: never triggers, cancels, or mutates.
import { appSdk } from '../sdk/workspace.js';
import { getRunIterations, resolveReceiptTasks } from '../sdk/runIterations.js';
import { MIGRATION_ALIASES, jobIdFor } from '../jobs/job-registry.js';
import { mapActiveRun, type ActiveRun } from '../routes/jobs-active.js';
import { mapRecentRun, type RecentRun } from '../routes/jobs-recent.js';
import { normalizeWorkspaceId } from '../config/host.js';
import type { ReceiptRun } from '../sdk/types.js';
import { runControlQuery } from './read-query.js';
import { readReceipts, receiptScope, supportsReceipts } from './runReceipts.pure.js';
import { buildRunSummary } from './runStatus.pure.js';

/** An exact poll never falls back to a recent run, even on a denied or expired Jobs read. */
export async function getExactRunStatus(alias: string, runId: number) {
  const jobId = MIGRATION_ALIASES.includes(alias) ? jobIdFor(alias) : null;
  let run: ReceiptRun | undefined;
  if (jobId && Number.isSafeInteger(jobId) && jobId > 0) {
    const actual = await appSdk().getRun(runId, { receipts: true }).catch(() => undefined);
    if (actual?.run_id === runId && actual.job_id === jobId
      && (actual.job_run_id === undefined || actual.job_run_id === runId)) run = actual;
  }
  const jobs = {
    alias, run_id: runId, state: run?.state?.life_cycle_state ?? null,
    result_state: run?.state?.result_state ?? null, run_page_url: run?.run_page_url ?? null,
  };
  const label = `${alias} run ${runId} — Jobs: ${jobs.result_state ?? jobs.state ?? 'UNKNOWN'}.`;
  const unknown = `${label} Operation: UNKNOWN. Inspect this run; do not retry work to recreate missing evidence.`;
  if (run && jobs.state === 'TERMINATED' && jobs.result_state && supportsReceipts(alias)) {
    const workspace = normalizeWorkspaceId(process.env.DATABRICKS_WORKSPACE_ID);
    if (!workspace || workspace.startsWith('0')) {
      return { jobs, operation: { outcome: 'UNKNOWN' },
        summary: `${unknown} Set the existing workspace_id bundle variable to the current workspace ID and redeploy.` };
    }
    try {
      const scope = receiptScope(alias, await resolveReceiptTasks(appSdk(), run), workspace);
      const iterations = scope.loopId
        ? await getRunIterations(appSdk(), scope.loopId, scope.pin.job_id, scope.pin.job_run_id, scope.loopResult)
        : undefined;
      const operation = readReceipts(await runControlQuery('run_receipts', scope.pin), scope, iterations);
      if (operation.outcome === 'UNKNOWN') return { jobs, operation, summary: unknown };
      const note = operation.stage === 'validate' ? ' Data validation is not proof of workload restart.' : '';
      return { jobs, operation, summary: `${label} Operation: ${operation.outcome}.${note}` };
    } catch {
      // The Jobs result is still useful when receipts are unavailable, partial or ambiguous.
    }
  }
  return { jobs, operation: { outcome: 'UNKNOWN' }, summary: unknown };
}

export interface RunStatusOutput {
  summary: string;
  active: ActiveRun[];
  recent: RecentRun[];
}

/**
 * Jobs browse view: what is RUNNING now (active_only) plus the raw Jobs result_state
 * of the most recent completed run per stage. `aliasFilter` scopes the fan-out to
 * specific stages (e.g. ['profiler']); empty = all stages.
 */
export async function getRunStatus(aliasFilter: string[] = []): Promise<RunStatusOutput> {
  const sdk = appSdk();
  const wanted = aliasFilter.filter(Boolean);
  const aliases = wanted.length > 0 ? MIGRATION_ALIASES.filter((a) => wanted.includes(a)) : MIGRATION_ALIASES;

  const [activeNested, recentNested] = await Promise.all([
    Promise.all(
      aliases.map(async (alias): Promise<ActiveRun[]> => {
        const jobId = jobIdFor(alias);
        if (jobId == null) return [];
        const runs: ActiveRun[] = [];
        for await (const run of sdk.activeRuns(jobId)) {
          runs.push(mapActiveRun(alias, run));
        }
        return runs;
      }),
    ),
    Promise.all(
      aliases.map(async (alias): Promise<RecentRun[]> => {
        const jobId = jobIdFor(alias);
        if (jobId == null) return [];
        for await (const run of sdk.completedRuns(jobId, 1)) {
          return [mapRecentRun(alias, run)];
        }
        return [];
      }),
    ),
  ]);

  const active = activeNested.flat();
  const recent = recentNested.flat();
  return { summary: buildRunSummary(active, recent), active, recent };
}
