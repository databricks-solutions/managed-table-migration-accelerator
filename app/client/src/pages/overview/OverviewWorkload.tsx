import type { QueryRegistry } from '@databricks/appkit-ui/react';
import { Link } from 'react-router';
import { duplicateLedgerKeys, OP_LABELS } from '../../components/appliedFreeze.pure';
import { WorkerLink } from '../../components/WorkloadNotice';
import { WORKLOAD_COPY } from '../../components/workloadCopy';
import { useCatalog } from '../../context/CatalogProvider';
import { useNowEveryMinute } from '../../hooks/useNowEveryMinute';
import { formatMinutes } from '../../lib/formatMinutes';
import { formatAgo } from '../../lib/relativeTime';
import { workloadNotice } from '../workstreams/restartEvidence.pure';
import { actionKindLabel } from './actionCopy.pure';
import { actionNextMove } from './actionNextMove.pure';
import { UtcTime } from '../../components/UtcTime';
import { isUnknownAction } from './freezeCard.pure';

export type WorkloadAction = QueryRegistry['action_queue_open_for_wave']['result'][number];
export type WorkloadRecord = QueryRegistry['freeze_ledger_open']['result'][number];

export function WorkloadInspection({ message }: { message?: string }) {
  return (
    <div className="space-y-2 break-words text-sm">
      {message && <p role="status" aria-atomic="true">{message}</p>}
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        <Link className="underline" to="/freeze">Inspect workload status</Link>
        <Link className="underline" to="/runs">Inspect Activity</Link>
        <a className="underline" href={`${WORKLOAD_COPY.guide}#recover-an-interrupted-bracket`} target="_blank" rel="noreferrer">
          {WORKLOAD_COPY.guideLink}
        </a>
      </div>
    </div>
  );
}

export function WorkloadTiming({ step }: { step: QueryRegistry['migration_next_actions']['result'][number] }) {
  const minutes = (value: number) => {
    const display = formatMinutes(value);
    return display === '—' ? 'Unknown' : display;
  };
  return (
    <dl className="grid gap-3 rounded-lg border border-[var(--border-on-dark)] p-3 text-sm sm:grid-cols-3">
      <div><dt className="font-semibold">Estimated table switch</dt><dd>{minutes(step.max_downtime_min)}</dd></div>
      <div><dt className="font-semibold">Copy estimate</dt><dd>{minutes(step.eta_copy_min)}</dd></div>
      <div>
        <dt className="font-semibold">Time workloads remain paused</dt>
        <dd>Unknown. Restoration and verification are separate, even after an interruption.</dd>
      </div>
    </dl>
  );
}

function workloadLabel(action: WorkloadAction) {
  if (action.scope === 'SCHEMA') {
    if (action.action_kind === 'FREEZE_COMPACTION') return 'Pause Predictive Optimization';
    if (action.action_kind === 'UNFREEZE_COMPACTION') return 'Restore the prior Predictive Optimization setting';
  }
  if (isUnknownAction(action) && action.title) return action.title;
  return actionKindLabel(action.action_kind);
}

export function WorkloadActions({ actions }: { actions: WorkloadAction[] }) {
  if (!actions.length) return null;
  return (
    <ul aria-label="Open actions" className="space-y-2 text-sm [overflow-wrap:anywhere]">
      {actions.map((a) => {
        const hint = actionNextMove(a);
        return (
          <li key={a.action_key} className="rounded-md border border-[var(--border-on-dark)] bg-[var(--surface-deep-2)] p-3">
            <p className="font-medium">{workloadLabel(a)}</p>
            <p className="font-mono">{a.full_name ?? `Entire schema ${a.catalog}.${a.schema}`}
              {a.target_id && <> · {a.target_kind} {a.target_id}</>}
              {!a.target_id && a.scope === 'TABLE' && hint.exit === 'freeze' && ' · Unidentified target'}
            </p>
            {hint.move === 'FIX_AND_RESCAN' && a.remediation_sql && <code>{a.remediation_sql}</code>}
            <p className="mt-1 text-[var(--fg-on-dark-2)]"><strong>{hint.label}.</strong> {hint.guidance}</p>
          </li>
        );
      })}
    </ul>
  );
}

export function WorkloadRecords({ records }: { records: WorkloadRecord[] }) {
  const { workspaceHost, workspaceId } = useCatalog();
  const now = useNowEveryMinute();
  if (!records.length) return null;
  if (duplicateLedgerKeys(records).size) return <p role="status">Duplicate workload records. Inspect the original runs.</p>;
  // Reuse the shell's per-record projection, never its estate decision for this wave.
  const { records: observations } = workloadNotice(null, { ledger: records, actions: [], now, workspaceHost, workspaceId });
  return (
    <ul aria-label="Pause and restore records" className="space-y-1 text-sm [overflow-wrap:anywhere]">
      {observations.map((record) => (
        <li key={record.key}>
          <strong>{WORKLOAD_COPY.status[record.display]}</strong>
          {' · '}{record.op && Object.hasOwn(OP_LABELS, record.op) ? OP_LABELS[record.op] : 'Unknown workload'}
          {' · '}{record.scope}
          {record.target && <> · {record.targetKind} {record.target}</>}
          {record.priorPause === 'PAUSED' && ' · previously paused'}
          {record.priorPo !== null && (record.priorPo ? ' · previously enabled' : ' · previously disabled')}
          {record.plan && <> · plan <code>{record.plan}</code></>}
          {record.wave && <> · wave <code>{record.wave}</code></>}
          {record.observedAt && <> · recorded <UtcTime value={record.observedAt} /></>}
          {record.frozenAt !== null && record.frozenAt <= now && <> · pause logged {formatAgo(record.frozenAt, now)}</>}
          {record.stale && ' · Stale record — inspect'}
          {record.run && <> · <WorkerLink run={record.run} /></>}
        </li>
      ))}
    </ul>
  );
}
