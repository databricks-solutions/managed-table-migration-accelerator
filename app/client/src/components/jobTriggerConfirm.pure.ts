import { TRIGGER_COPY } from './triggerCopy';
import type { TriggerParams } from '../lib/triggerParams.pure';

export interface ConfirmLockInput {
  submitting: boolean;
  alreadyRunning: boolean;
  reviewChanged?: boolean;
  confirmMismatch: boolean;
  confirmText?: string;
  /** An optional acknowledgement (e.g. the reader teams were told). Absent → no lock from it. */
  acknowledgement?: { label: string };
  acknowledged: boolean;
  deterministicFailure: boolean;
  failureMessage?: string;
}

export interface ConfirmLock {
  disabled: boolean;
  reason: string | undefined;
}

export function confirmLock(i: ConfirmLockInput): ConfirmLock {
  if (i.reviewChanged) return { disabled: true, reason: TRIGGER_COPY.changed };
  const needsAck = Boolean(i.acknowledgement) && !i.acknowledged;
  const reason = i.alreadyRunning
    ? 'A run of this job is already active'
    : i.confirmMismatch
      ? `Type ${i.confirmText ?? ''} to confirm`
      : needsAck
        ? 'Tick the acknowledgement to confirm'
        : i.deterministicFailure
          ? i.failureMessage
          : undefined;
  return {
    disabled: i.submitting || i.deterministicFailure || i.confirmMismatch || i.alreadyRunning || needsAck,
    reason,
  };
}

/** State the actual job scope, including siblings outside the card that opened it. */
export function triggerScopeLine(alias: string, params: TriggerParams = {}): string | null {
  if (alias === 'campaign') return `Readiness only for ${params.target_schema}. This does not convert tables.`;
  if (alias === 'dry_run' || alias === 'validate') {
    const filters = `${params.catalog_filter || '*'}.${params.schema_filter || '*'}`;
    return `Checks matching tables in ${filters}, including tables in other waves.`;
  }
  if (typeof params.confirm_execute !== 'boolean') return null;
  const mode = params.confirm_execute ? 'Execute' : 'Preview';
  if (params.batch_id) return `${mode} · plan ${params.plan_run_id} · batch ${params.batch_id}`;
  if (params.wave_id) return `${mode} · plan ${params.plan_run_id} · wave ${params.wave_id}`;
  if (params.target_schema) return `${mode} · schema ${params.target_schema}`;
  return mode;
}
