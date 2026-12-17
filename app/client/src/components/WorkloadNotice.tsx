import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { AlertTriangle, Info } from 'lucide-react';
import type { WorkloadSnapshot } from '../pages/workstreams/restartEvidence.pure';
import { UtcTime } from './UtcTime';
import { WORKLOAD_COPY as copy } from './workloadCopy';
import { WorkloadContext, useWorkloadNotice } from './WorkloadNoticeState';

type RecordRow = WorkloadSnapshot['records'][number];

export function WorkerLink({ run }: { run: RecordRow['run'] }) {
  if (!run) return null;
  const label = `${run.restoring ? 'Restore' : 'Pause'} run ${run.id}`;
  return run.url ? (
    <a className="underline underline-offset-2" href={run.url} target="_blank" rel="noreferrer">{label}</a>
  ) : <span>{label} · Workspace {run.workspace}</span>;
}

/** Non-dismissible, not a gate. The full list stays accessible even if the
 * recommendation, a sibling query or a run failed. */
export function WorkloadNotice({ children }: { children: ReactNode }) {
  const value = useWorkloadNotice();
  return (
    <WorkloadContext.Provider value={value}>
      <div role="status" aria-atomic="true">
        <NoticeSummary {...value} />
      </div>
      {children}
    </WorkloadContext.Provider>
  );
}

function NoticeSummary({ notice, previous, warehouse }: ReturnType<typeof useWorkloadNotice>) {
  const { pathname } = useLocation();
  const { records, actions, state, pendingRestart, recovery, asOf } = notice;
  if (!records.length && !actions.length && !pendingRestart && !recovery && state === 'observed') return null;
  // Ambiguous pending rows still warrant the no-replay warning, never a
  // confident label or link. Prefer them to a recorded pause or preview.
  const uncertain = records.find((r) => r.display !== 'preview' && r.display !== 'pause-recorded');
  const lead = uncertain ?? records.find((r) => r.display !== 'preview') ?? records[0];
  const otherStatuses = new Set(records.map((r) => r.display));
  if (lead) otherStatuses.delete(lead.display);
  const firstAction = actions.find((a) => a.manual) ?? actions[0];
  const restartRequested = actions.some((a) => a.kind === 'RESTART_STREAM');
  const warning = state === 'unavailable' || recovery || pendingRestart || actions.length > 0
    || (lead && lead.display !== 'preview');
  const Icon = warning ? AlertTriangle : Info;
  return (
    <div className={`mb-4 flex flex-wrap items-start gap-x-3 gap-y-1 rounded-lg border px-3 py-2 text-sm ${
      warning ? 'border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning-foreground)]'
        : 'border-border bg-card text-card-foreground'
    }`}>
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="min-w-0 grow basis-60 space-y-1 [overflow-wrap:anywhere]">
        {state === 'checking' && <p>{warehouse ? copy.warehouse : copy.checking}</p>}
        {state === 'unavailable' && <p className="font-semibold">{copy.unavailable}</p>}
        {previous && <p>{copy.previous}</p>}
        {(recovery || pendingRestart) && <p>
          {recovery && <Link className="font-semibold underline" to="/runs">{copy.recovery}</Link>}
          {recovery && pendingRestart && ' · '}
          {pendingRestart && <strong>{copy.restart}</strong>}
          {asOf && <> · Estate as of <UtcTime value={asOf} /></>}
        </p>}
        {lead && <p>
          <strong>{copy.status[lead.display]}</strong> · <code>{lead.scope ?? lead.key ?? copy.noIdentity}</code>
          {lead.observedAt && <> · Updated <UtcTime value={lead.observedAt} /></>}
          {lead.run && <> · <WorkerLink run={lead.run} /></>}
          {records.length > 1 && ` · ${records.length} records across all plans`}
          {otherStatuses.size > 0 && ` · Also: ${[...otherStatuses].map((s) => copy.status[s]).join(', ')}`}
          {records.some((r) => r.stale) && ' · Stale record — inspect'}
        </p>}
        {firstAction && <p>
          {actions.length} open workload {actions.length === 1 ? 'action' : 'actions'}
          {firstAction.manual && ' · Manual review'}
          {' · '}<code>{firstAction.scope ?? firstAction.key ?? copy.noIdentity}</code>
          {firstAction.observedAt && <> · Updated <UtcTime value={firstAction.observedAt} /></>}
          {restartRequested && !pendingRestart && <> · <strong>{copy.restart}</strong></>}
        </p>}
        {uncertain && <p>{copy.pendingShort}</p>}
      </div>
      {pathname !== '/freeze' && <Link className="font-medium underline underline-offset-2" to="/freeze">
        {copy.inspectLink}
      </Link>}
    </div>
  );
}
