/**
 * Every Bulk Convert card gate, as pure logic (BatchCard renders it). Enabled-when reflects the
 * M6.1 rollup; each reason is honest. Nothing here sequences or launches — the operator confirms
 * each step and the job enforces every gate.
 */
import type { FinishKind } from '../../lib/finishScope.pure';
import {
  BulkStep,
  rolledBackStepNote,
  type BatchRollup,
  type BulkStepValue,
} from './bulkBatches.pure';

export interface Gate {
  enabled: boolean;
  reason?: string;
}

export interface BatchGates {
  /** The per-schema `03` dry run a rolled-back member owes (one launch per `dry_run_scopes`). */
  dryRun: Gate;
  freeze: Gate;
  lease: Gate;
  convert: Gate;
  validate: Gate;
  unfreeze: Gate;
  /** The batch's finish step on the shared FinishStepCta; a batch's unfreeze stays job_11d. */
  finishKind: FinishKind | null;
}

export const PLAN_REASON = 'No active plan resolved yet.';

const FINISH_KIND: Partial<Record<BulkStepValue, FinishKind>> = {
  [BulkStep.RESHARE]: 'reshare',
  [BulkStep.COMPAT]: 'compat',
  [BulkStep.OPTIMIZE]: 'optimize',
};

export function batchGates(r: BatchRollup, planResolved: boolean): BatchGates {
  // Every action carries the resolved plan_run_id, so none may fire before it resolves.
  const gate = (ok: boolean, reason: string): Gate =>
    !planResolved ? { enabled: false, reason: PLAN_REASON } : ok ? { enabled: true } : { enabled: false, reason };
  if (r.next_step === null) {
    const inspect = gate(false, r.remaining_reasons || 'Review the batch before advancing.');
    return { dryRun: inspect, freeze: inspect, lease: inspect, convert: inspect,
      validate: inspect, unfreeze: inspect, finishKind: null };
  }
  const rolledBack = rolledBackStepNote(r);
  let convertReason: string;
  if (r.rollup === 'BLOCKED') {
    convertReason = 'A wave in this batch is BLOCKED. Inspect its checks and resolve the blockers first.';
  } else if (rolledBack) {
    convertReason = rolledBack;
  } else if (r.converted_unvalidated > 0) {
    convertReason = 'Converted tables await validation. Review their results before continuing.';
  } else if (r.all_validated) {
    convertReason = 'Validation is recorded. Check workloads and follow-up decisions.';
  } else {
    convertReason = `Conversion is not the current batch step (${r.ready_count} of ${r.total_count} ready).`;
  }
  let validateReason: string;
  if (rolledBack) validateReason = `Validation is not the current batch step. ${rolledBack}`;
  else if (r.all_validated) validateReason = 'Validation is recorded. Check workloads and follow-up decisions.';
  else if (r.started) validateReason = 'Validation is not the current batch step.';
  else validateReason = 'Validation follows conversion.';
  return {
    dryRun: gate(
      (r.dry_run_scopes ?? []).length > 0,
      rolledBack
        ? 'No schema is recorded for the rolled-back wave. Inspect the original group on the Waves page.'
        : 'Checking readiness is not the current batch step.',
    ),
    freeze: gate(
      (r.open_pre_convert_freeze ?? r.open_pre_convert) > 0,
      'A workload pause is not the current batch step.',
    ),
    lease: gate(
      r.open_lease_to_convert > 0 || (r.open_pre_convert_lease ?? 0) > 0,
      'Authorization is not the current batch step.',
    ),
    // Only opens review. A started batch can have migrated siblings, but no
    // flag or count can substitute for the published decision and a fresh read.
    convert: gate(
      r.disposition === 'ACTIVE' && r.evidence_complete === true && r.plan_finished === false
        && !!r.as_of && r.next_step === BulkStep.CONVERT && !r.all_validated
        && r.rollup === (r.started ? 'IN_PROGRESS' : 'READY'),
      convertReason,
    ),
    validate: gate(r.converted_unvalidated > 0, validateReason),
    unfreeze: gate(
      r.all_validated && (r.finish_step === BulkStep.UNFREEZE || r.open_freeze > 0),
      !r.all_validated
        ? 'Restart requires validation of the whole batch first.'
        : 'Restart is not the current batch step. Verify affected workloads separately.',
    ),
    finishKind: planResolved && r.all_validated && r.finish_step ? (FINISH_KIND[r.finish_step] ?? null) : null,
  };
}

type Cell = string | number | boolean | null | undefined;
/** Display count for the review button only. An interruption is never actionable. */
export function remainingToConvert(
  members: readonly { wave_id: string; group_key?: string | null; dry_run_ok?: Cell; converting?: Cell }[],
): { tables: number; waves: string[] } | null {
  let tables = 0;
  const waves: string[] = [];
  for (const m of members) {
    if (m.converting !== 0 && m.converting !== '0') return null;
    const left = typeof m.dry_run_ok === 'string' && /^(0|[1-9]\d*)$/.test(m.dry_run_ok)
      ? Number(m.dry_run_ok) : m.dry_run_ok;
    if (typeof left !== 'number' || !Number.isSafeInteger(left) || left < 0) return null;
    if (left === 0) continue;
    tables += left;
    waves.push(m.group_key || m.wave_id);
  }
  return { tables, waves };
}
