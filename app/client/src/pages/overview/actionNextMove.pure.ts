/** Inspection guidance only. Neither an attribution nor an action phase proves an effect. */
import { WORKLOAD_COPY } from '../../components/workloadCopy';
import { FINISH_GUIDANCE } from '../workstreams/issueCopy';
import { isWorkloadAction } from '../workstreams/workstreamActions.pure';
import { isAutoFreezableAction, type OpenActionRow } from './actionsCard.pure';

export type NextMove =
  | 'FREEZE'
  | 'CHECK_MAINTENANCE'
  | 'INSPECT_RESTORE'
  | 'FIX_AND_RESCAN'
  | 'AFTER_CONVERT'
  | 'LEASE'
  | 'ADVISORY'
  | 'MANUAL';

export type NextMoveExit = 'freeze' | 'rescan' | 'after' | 'lease' | 'none';

export interface NextMoveHint {
  move: NextMove;
  /** Short imperative for the row. */
  label: string;
  /** What to check with the owner. */
  guidance: string;
  /** Which affordance the UI should route to. */
  exit: NextMoveExit;
}

const U = (s: string | null | undefined): string => (s ?? '').toUpperCase();

export function actionNextMove(r: OpenActionRow): NextMoveHint {
  const kind = U(r.action_kind);
  if (r.status === 'IN_PROGRESS' && isWorkloadAction(kind)) {
    return { move: 'MANUAL', label: 'Inspect the original run', guidance: WORKLOAD_COPY.pending, exit: 'freeze' };
  }
  if (isAutoFreezableAction(r)) {
    return {
      move: 'FREEZE',
      label: 'Review the pause plan',
      guidance: 'Check the owning workspace and shared impact. Verify the pause, then restore and verify separately.',
      exit: 'freeze',
    };
  }

  const finish = FINISH_GUIDANCE.get(kind);
  if (finish) return { move: 'AFTER_CONVERT', label: 'Review after conversion', guidance: finish, exit: 'after' };

  switch (kind) {
    case 'FREEZE_COMPACTION':
      return {
        move: 'CHECK_MAINTENANCE',
        label: 'Check maintenance with the owner',
        guidance: 'Pause maintenance triggers and wait for active runs to finish. Check with every client that no VACUUM ran '
          + 'during the lookback (default 120 minutes) and none is active or scheduled through conversion. Logs may be incomplete.',
        exit: 'none',
      };
    case 'STOP_STREAM':
    case 'STOP_WRITER_JOB':
      return {
        move: 'MANUAL',
        label: 'Identify the workload with its owner',
        guidance: 'Verify all triggers and active runs in the owning workspace. Preserve stream checkpoints and plan a separate restart check.',
        exit: 'none',
      };
    case 'RESTART_STREAM':
    case 'RESTART_WRITER_JOB':
    case 'UNFREEZE_COMPACTION':
      return {
        move: 'INSPECT_RESTORE',
        label: 'Inspect the original run',
        guidance: kind === 'RESTART_STREAM'
          ? 'Check all readers and writers for a new running update from their checkpoints. Never request a full refresh.'
          : kind === 'RESTART_WRITER_JOB'
            ? 'Preserve prior pauses. A restored schedule does not prove a run started.'
            : 'Verify schema settings and all dependent tables. Redundant maintenance may stay paused.',
        exit: 'freeze',
      };
    case 'FIX_PATH_ACCESS':
      return {
        move: 'FIX_AND_RESCAN',
        label: 'Fix access, then re-scan',
        guidance: 'Prefer name-based access. Check the new scan verdict, not just the match count. Only eligible Databricks consumers can use redirect with explicit opt-in.',
        exit: 'rescan',
      };
    case 'LEASE_OWNERSHIP':
      return {
        move: 'LEASE',
        label: 'Review convert permissions',
        guidance: 'Check the stored verdict and forward any grant request unchanged. Verify the convert identity’s access before another action.',
        exit: 'lease',
      };
    case 'UPGRADE_CONSUMER_DBR':
      return {
        move: 'ADVISORY',
        label: 'Advisory — upgrade consumers',
        guidance: 'Consumer-runtime guidance only — it never blocks convert; plan the upgrade with the named team.',
        exit: 'none',
      };
    default:
      return {
        move: 'MANUAL',
        label: 'Resolve by hand',
        guidance: 'Inspect the runbook with the owner. Verify the result before reviewing conversion.',
        exit: 'none',
      };
  }
}

/** Manual maintenance needs inspection. This does not replace any conversion acknowledgement. */
export function requiresRecencyAck(rows: OpenActionRow[]): boolean {
  return (rows ?? []).some((r) => actionNextMove(r).move === 'CHECK_MAINTENANCE');
}
