import type { ComponentProps } from 'react';
import { Link, useLocation } from 'react-router';
import type { QueryRegistry } from '@databricks/appkit-ui/react';
import { CopyableName } from '../../components/CopyableName';
import { PagedTable } from '../../components/PagedTable';
import { WORKLOAD_COPY } from '../../components/workloadCopy';
import { useCatalog } from '../../context/CatalogProvider';
import { useIssueOrigin } from '../../hooks/useIssueOrigin';
import type { Workstream } from '../../hooks/useMigrationQuery';
import { issueHref } from '../../lib/issueOrigin.pure';
import { actionNextMove } from '../overview/actionNextMove.pure';
import { ISSUE_COPY, VERIFY_GUIDE } from './issueCopy';
import { actionDestination, distinctTableCount, linkedFirst } from './workstreamActions.pure';

/** The origin is a display hint. Only the results grid changes order, never a job's inputs. */
export function EvidenceTable<T extends { full_name: string | null }>({
  rows, caption, ...props
}: ComponentProps<typeof PagedTable<T>>) {
  const { table } = useIssueOrigin();
  const names = distinctTableCount(rows);
  const shown = linkedFirst(rows, table);
  return (
    <PagedTable {...props} key={table} rows={shown} caption={
      <>
        {caption} · {names} distinct table{names === 1 ? '' : 's'}
        {table && (shown[0]?.full_name === table
          ? ' · Linked table first'
          : ' · Linked table not listed here. Check the other records and remaining reasons.')}
      </>
    } />
  );
}

export function IssueName({ name }: { name: string | null }) {
  const { table } = useIssueOrigin();
  return name && name === table
    ? <mark className="rounded bg-[var(--warning-bg)] px-1 text-[var(--warning-foreground)]">{name}</mark>
    : <>{name || 'Table unknown'}</>;
}

export function IssueScope({ row }: { row: {
  scope: string; catalog: string; schema: string; full_name: string | null;
} }) {
  if (row.scope === 'SCHEMA') return <>Schema: {row.catalog && row.schema ? `${row.catalog}.${row.schema}` : 'unknown'}</>;
  if (row.scope === 'CATALOG') return <>Catalog: {row.catalog || 'unknown'}</>;
  return <IssueName name={row.full_name} />;
}

export function IssueGuide({ workstream }: { workstream?: Workstream }) {
  const origin = useIssueOrigin();
  const { bumpRefresh } = useCatalog();
  return (
    <div className="space-y-2 text-sm">
      <p><strong>How to verify: </strong>{workstream ? VERIFY_GUIDE[workstream] : ISSUE_COPY.manual}</p>
      {origin.table && <p>{ISSUE_COPY.scope}</p>}
      <p className="text-muted-foreground">{ISSUE_COPY.evidence}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        <button type="button" className="font-medium underline" onClick={bumpRefresh}>{ISSUE_COPY.refresh}</button>
        <Link className="underline" to={issueHref('/blocked', origin)}>{ISSUE_COPY.reasons}</Link>
        <Link className="underline" to={issueHref('/waves', origin)}>Review plan</Link>
        <Link className="underline" to={issueHref('/runs', origin)}>Inspect Activity</Link>
        {workstream && <Link className="underline" to={issueHref('/runbook', origin)}>Manual steps and deferred decisions</Link>}
      </div>
    </div>
  );
}

export function WorkloadInspectionLinks({ message }: { message?: string }) {
  const origin = useIssueOrigin();
  return (
    <div className="space-y-2 text-sm">
      {message && <p role="status" aria-atomic="true">{message}</p>}
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        <Link className="underline" to={issueHref('/freeze', origin)}>Inspect workload status</Link>
        <Link className="underline" to={issueHref('/runs', origin)}>Inspect Activity</Link>
        <a className="underline" href={`${WORKLOAD_COPY.guide}#recover-an-interrupted-bracket`} target="_blank" rel="noreferrer">
          {WORKLOAD_COPY.guideLink}
        </a>
      </div>
    </div>
  );
}

export function ActionGuidance({ row }: { row: QueryRegistry['action_queue_open']['result'][number] }) {
  const origin = useIssueOrigin();
  const { pathname } = useLocation();
  const hint = actionNextMove(row);
  const destination = actionDestination(row.action_kind);
  return (
    <div className="max-w-sm space-y-1 whitespace-normal text-xs [overflow-wrap:anywhere]">
      <p>{row.detail || ISSUE_COPY.missing}</p>
      {row.target_id && <p>{row.target_kind} <code>{row.target_id}</code></p>}
      <p>
        {destination === pathname ? <strong>{hint.label}</strong> : (
          <Link className="font-medium underline" to={issueHref(destination, { ...origin, table: row.full_name || origin.table })}>
            {hint.label}
          </Link>
        )}{' '}{hint.guidance}
      </p>
      {destination === '/runbook' && row.status === 'OPEN' && <>
        {row.remediation_sql && <CopyableName value={row.remediation_sql} className="whitespace-pre-wrap font-mono" />}
        {row.remediation_api && <CopyableName value={row.remediation_api} className="whitespace-pre-wrap font-mono" />}
      </>}
    </div>
  );
}
