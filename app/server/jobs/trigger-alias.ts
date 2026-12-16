import type { IncomingHttpHeaders } from 'node:http';
import { appSdk } from '../sdk/workspace.js';
import { skipsActiveRunGuard, triggerParams } from './job-params.js';
import { jobIdFor } from './job-registry.js';
import { applyOperator, resolveOperator } from './operator.js';
import { supportsReviewedJob } from './review-capability.js';
import { readRollbackImpact } from '../mcp/rollback-impact.js';
import { pingTrigger, type TriggerSurface } from '../telemetry/ping.js';

/**
 * Resolve the canonical run-page URL for a freshly-started run, best-effort (moved here from
 * routes/job-trigger.ts so trigger-alias has no dependency on the route). runNow returns only a
 * run_id; we fetch the run once for its run_page_url. Degrades to null on any failure.
 */
export async function resolveRunPageUrl(
  getRun: (runId: number) => Promise<{ run_page_url?: string }>,
  runId: number | undefined,
): Promise<string | null> {
  if (runId == null) return null;
  try {
    const run = await getRun(runId);
    return run.run_page_url ?? null;
  } catch {
    return null;
  }
}

export class TriggerError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly issues?: unknown,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'TriggerError';
  }
}

export type TriggerResult = {
  ok: true;
  alias: string;
  request_id: string;
  run_id?: number;
  run_page_url: string | null;
};

export function requiresJobReview(alias: string): alias is 'convert' | 'bulk_convert' | 'rollback' | 'cleanup' {
  return alias === 'convert' || alias === 'bulk_convert' || alias === 'rollback' || alias === 'cleanup';
}

const invalidRecovery = {
  rollback: 'Invalid rollback parameters. Review the exact historical impact first; supply its expected_recovery_digest, selector and a nonblank reason.',
  cleanup: 'Cleanup requires one exact full_name and explicit confirm_vacuum=true. Estate cleanup and permission handback are unavailable here.',
};

/**
 * Shared trigger path for BOTH the HTTP route and the MCP server. Validates against the SAME
 * per-alias Zod schema the UI uses (.strict() + selector .refine()s = the safety authority),
 * guards against a concurrent active run (409), injects the operator server-side, verifies
 * deployed conversion/recovery jobs and fires jobs.runNow with the request id as the idempotency token.
 * After a successful launch it fires a best-effort usage ping (alias + surface only; never the
 * parameters or the operator) that can neither fail nor delay the trigger.
 */
export async function triggerAlias(
  alias: string,
  rawParams: unknown,
  opts: { headers: IncomingHttpHeaders; requestId: string; surface?: TriggerSurface },
): Promise<TriggerResult> {
  const schema = triggerParams(alias);
  if (!schema) throw new TriggerError(404, `Unknown job alias: ${alias}`);

  const parsed = schema.safeParse(rawParams ?? {});
  if (!parsed.success) {
    throw new TriggerError(
      400,
      alias === 'rollback' || alias === 'cleanup' ? invalidRecovery[alias] : 'Invalid job parameters',
      parsed.error.issues.map((i: { path: PropertyKey[]; message: string }) => ({
        path: i.path.map(String).join('.'),
        message: i.message,
      })),
    );
  }

  const reviewed = requiresJobReview(alias);
  const jobId = jobIdFor(alias);
  if (jobId == null || (reviewed && (jobId <= 0 || !Number.isSafeInteger(jobId)
    || process.env[`DATABRICKS_JOB_${alias.toUpperCase()}`] !== String(jobId)))) {
    throw new TriggerError(500, `No valid job id configured for ${alias} (set DATABRICKS_JOB_${alias.toUpperCase()})`);
  }

  const sdk = appSdk();

  // 409 active-run guard: block a fresh trigger while one runs.
  // A team-pin change is the one exception: the conductor job queues it (skipsActiveRunGuard).
  if (!skipsActiveRunGuard(alias, parsed.data)) {
    for await (const run of sdk.activeRuns(jobId)) {
      throw new TriggerError(
        409,
        `A run of ${alias} is already active (run ${run.run_id}). Wait for it to finish.`,
        undefined,
        { run_id: run.run_id, run_page_url: run.run_page_url },
      );
    }
  }

  const jobParameters: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.data)) {
    if (typeof v === 'string') jobParameters[k] = v;
    else if (typeof v === 'number' || typeof v === 'boolean') jobParameters[k] = String(v);
  }
  const finalParams = applyOperator(alias, jobParameters, resolveOperator(opts.headers));

  if (alias === 'rollback') {
    const { reason: _reason, expected_recovery_digest, ...selector } = jobParameters;
    const impact = await readRollbackImpact(selector);
    if (!impact.complete) throw new TriggerError(503, impact.reason ?? 'Incomplete historical rollback impact.');
    if (impact.expected_recovery_digest !== expected_recovery_digest) {
      // This approval is invalid, not retryable. The client reserves 409 for an active run.
      throw new TriggerError(400, 'Rollback impact changed or no matching work remains. Stop and review the exact historical selector again.');
    }
  }

  // An older job can silently ignore new job parameters. Check the same binding used
  // below, even if preflight already succeeded, and never retry without its constraints.
  if (reviewed && !(await supportsReviewedJob(alias, { jobId, sdk }))) {
    if (alias === 'rollback' || alias === 'cleanup') {
      throw new TriggerError(503, `Cannot verify the deployed ${alias} job supports cycle-v1. Check the deployment and repeat review.`);
    }
    throw new TriggerError(503, `Cannot verify reviewed conversion support for ${alias}. Check the deployed job and repeat preflight.`);
  }
  const resp = await sdk.runNow({
    job_id: jobId,
    idempotency_token: opts.requestId,
    job_parameters: Object.keys(finalParams).length > 0 ? finalParams : undefined,
  });
  void pingTrigger(alias, opts.surface ?? 'app'); // usage telemetry (opt-out: MTM_TELEMETRY_ENABLED=false)
  const run_page_url = await resolveRunPageUrl((id) => sdk.getRun(id), resp.run_id);
  return { ok: true, alias, request_id: opts.requestId, run_id: resp.run_id, run_page_url };
}
