import { isFailedResultState, isPartialFailureResultState, type ActiveRun } from '../../context/activeRuns.pure';
import { RUN_COPY as copy, RUN_NAMES } from './runCopy';

/** Jobs lifecycle/result only. In particular, SUCCESS_WITH_FAILURES is not an
 * operation verdict of PARTIAL, and cancellation says nothing about effects. */
export function jobsLabel(state: string | null) {
  if (isPartialFailureResultState(state)) return copy.taskFailures;
  if (isFailedResultState(state)) return copy.failed;
  switch (state?.toUpperCase()) {
    case 'PENDING':
    case 'QUEUED':
    case 'BLOCKED': return copy.submitted;
    case 'RUNNING': return copy.running;
    case 'TERMINATING': return copy.terminating;
    case 'SUCCESS': return copy.finished;
    case 'CANCELED':
    case 'CANCELLED': return copy.cancelled;
    case 'SUBMISSION_UNCERTAIN': return copy.uncertain;
    default: return copy.unavailable;
  }
}

/** There is no verified browser reader. Do not accept raw seals, check caches,
 * samples or even a proposed verdict as a substitute for that capability. */
export function runDisplay(input: { jobs: string | null; currentState?: string | null; verifiedResult?: null }) {
  return {
    jobs: jobsLabel(input.jobs),
    operation: 'UNKNOWN',
    currentState: input.currentState ?? null,
    validation: 'UNKNOWN',
    restartVerified: false,
    canRetry: false,
  } as const;
}

export function runName(run: Pick<ActiveRun, 'alias' | 'scan_only' | 'redirect_optin'>) {
  if (run.alias === 'profiler' && run.scan_only) return copy.scan;
  if (run.alias === 'profiler' && run.redirect_optin) return copy.redirect;
  return RUN_NAMES[run.alias] ?? run.alias;
}

/** Text for a human, never a browser request. Omitting the ID would browse by alias. */
export function exactRunInstruction({ alias, run_id }: Pick<ActiveRun, 'alias' | 'run_id'>) {
  if (!/^[a-z][a-z0-9_]*$/.test(alias) || !Number.isSafeInteger(run_id) || run_id <= 0) return null;
  return `mtm_get_run_status ${JSON.stringify({ alias, run_id })}`;
}

export function inspectionGuidance(alias: string) {
  switch (alias) {
    case 'dry_run': return `${copy.statusOnly} ${copy.readiness}`;
    case 'convert':
    case 'bulk_convert': return `${copy.receipt} ${copy.convert}`;
    case 'validate': return `${copy.receipt} ${copy.validate}`;
    case 'bulk_validate': return `${copy.receipt} ${copy.bulkValidation} ${copy.validate}`;
    case 'unfreeze_verify':
    case 'bulk_unfreeze': return `${copy.receipt} ${copy.restart}`;
    case 'freeze':
    case 'bulk_freeze': return `${copy.statusOnly} ${copy.freeze}`;
    case 'rollback': return `${copy.statusOnly} ${copy.rollback}`;
    case 'cleanup': return copy.cleanup;
    default: return copy.statusOnly;
  }
}
