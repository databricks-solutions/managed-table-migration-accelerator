import {
  duplicateLedgerKeys, ledgerIdentity, ledgerWorker, parseLedgerTs, recordedScope, recordedText,
  STALE_PAUSE_MS, type Workspace,
} from '../../components/appliedFreeze.pure';
import { readDecision } from '../overview/remainingWork.pure';

export type RestartDisplay = 'preview' | 'pause-pending' | 'pause-recorded' | 'restore-pending'
  | 'inspect-failure' | 'inspect-legacy' | 'unknown';

/** The open-record projection contains no same-cycle restart proof. */
export function restartDisplay(status: unknown): RestartDisplay {
  switch (status) {
    case 'PLANNED': return 'preview';
    case 'FREEZE_PENDING': return 'pause-pending';
    case 'FROZEN': return 'pause-recorded';
    case 'RESTORE_PENDING': return 'restore-pending';
    case 'FAILED': return 'inspect-failure';
    case 'LEGACY_FROZEN': return 'inspect-legacy';
    default: return 'unknown';
  }
}

type Row = Record<string, unknown>;
type Obligations = Workspace & {
  ledger: readonly Row[] | null;
  actions: readonly Row[] | null;
  loading?: boolean;
  failed?: boolean;
  now: number;
};

const workloadKinds = new Set([
  'FREEZE_COMPACTION', 'STOP_WRITER_JOB', 'STOP_STREAM',
  'UNFREEZE_COMPACTION', 'RESTART_WRITER_JOB', 'RESTART_STREAM',
]);

function observation(row: Row) {
  return {
    scope: recordedScope(row),
    target: recordedText(row.target_id),
    targetKind: recordedText(row.target_kind),
    observedAt: parseLedgerTs(row.updated_at) === null ? null : recordedText(row.updated_at),
  };
}

function openAction(row: Row) {
  const kind = recordedText(row.action_kind);
  if (!kind || !workloadKinds.has(kind)) return [];
  const fields = observation(row);
  const maintenance = kind === 'FREEZE_COMPACTION' || kind === 'UNFREEZE_COMPACTION';
  const schemaWide = maintenance && row.scope === 'SCHEMA' && row.target_kind === 'NONE' && row.target_id === null;
  const stream = kind === 'STOP_STREAM' || kind === 'RESTART_STREAM';
  const attributed = row.scope === 'TABLE' && fields.target
    && (row.target_kind === 'JOB' || (stream && row.target_kind === 'PIPELINE'));
  const key = recordedText(row.action_key);
  const consistent = !!fields.scope && key === `${kind}|${fields.scope}|${fields.target ?? '-'}`
    && (row.target_id === null || !!fields.target);
  return [{
    ...fields, kind, key, consistent, status: recordedText(row.status),
    manual: !consistent || (!schemaWide && !attributed), schemaWide,
  }];
}

const isRow = (value: unknown): value is Row =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A publication may report more work than the open records show. Keep both
 * sources, without joining on a conditional wave ID, inferring a cycle, or
 * counting multiple table obligations as distinct physical resources. */
export function workloadNotice(row: Row | null, obligations: Obligations) {
  const publication = row && Array.isArray(row.remaining_reasons)
    ? { ...row, remaining_reasons: JSON.stringify(row.remaining_reasons) } : row;
  const decision = readDecision(publication);
  const ledger = Array.isArray(obligations.ledger) ? obligations.ledger.filter(isRow) : [];
  const queue = Array.isArray(obligations.actions) ? obligations.actions.filter(isRow) : [];
  const duplicates = duplicateLedgerKeys(ledger);
  const records = ledger.map((entry) => {
    const consistent = entry.dry_run === (entry.status === 'PLANNED') && ledgerIdentity(entry)
      && !duplicates.has(entry.ledger_key);
    const display = restartDisplay(consistent ? entry.status : null);
    const frozen = display === 'pause-recorded' || display === 'restore-pending'
      ? parseLedgerTs(entry.frozen_at) : null;
    return {
      ...observation(entry), key: recordedText(entry.ledger_key), display,
      op: recordedText(entry.op_kind), status: recordedText(entry.status),
      plan: recordedText(entry.plan_run_id), wave: recordedText(entry.wave_id),
      frozenAt: frozen, stale: frozen !== null && obligations.now - frozen >= STALE_PAUSE_MS,
      priorPause: recordedText(entry.prior_pause_status),
      priorPo: typeof entry.prior_po_enabled === 'boolean' ? entry.prior_po_enabled : null,
      trigger: recordedText(entry.trigger_type),
      run: consistent ? ledgerWorker(entry, obligations) : null,
    };
  });
  const actions = queue.flatMap(openAction);
  const incomplete = decision.disposition === 'UNKNOWN'
    || !Array.isArray(obligations.ledger) || obligations.ledger.length !== ledger.length
    || !Array.isArray(obligations.actions) || obligations.actions.length !== queue.length
    || queue.some((entry) => !recordedText(entry.action_kind))
    || records.some((entry) => entry.display === 'unknown' || !entry.observedAt)
    || actions.some((entry) => !entry.consistent || !entry.observedAt
      || (entry.status !== 'OPEN' && entry.status !== 'IN_PROGRESS'));
  return {
    state: obligations.failed ? 'unavailable' : obligations.loading ? 'checking' : incomplete ? 'unavailable' : 'observed',
    recovery: decision.reasons.includes('RECOVERY'),
    pendingRestart: decision.reasons.includes('PENDING_RESTART'),
    asOf: recordedText(row?.as_of), records, actions,
  } as const;
}

export type WorkloadSnapshot = ReturnType<typeof workloadNotice>;
