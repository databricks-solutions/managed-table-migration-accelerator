import { Badge, Card, CardContent, type QueryRegistry } from '@databricks/appkit-ui/react';
import { Link, useSearchParams } from 'react-router';
import { useIssueOrigin } from '../../hooks/useIssueOrigin';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { CopyableName } from '../../components/CopyableName';
import { DataSurface } from '../../components/DataSurface';
import { SectionHeader } from '../../components/SectionHeader';
import { issueHref } from '../../lib/issueOrigin.pure';
import { SECTION_COPY, WORKLOAD_COPY } from '../../lib/sectionCopy';
import type { Column } from '../../components/PagedTable';
import { ActionStatusBadge } from '../../components/ActionStatusBadge';
import { parseScopeSelector } from '../overview/freezeCard.pure';
import { HandBackButton } from '../../components/HandBackButton';
import { ActionGuidance, EvidenceTable, IssueGuide, IssueScope } from '../workstreams/IssueEvidence';
import { FINISH_GUIDANCE, ISSUE_COPY } from '../workstreams/issueCopy';
import { restartDisplay } from '../workstreams/restartEvidence.pure';
import { actionDestination } from '../workstreams/workstreamActions.pure';
import { filterRunbookToScope, handbackScope } from './runbook.pure';

type RunbookRow = QueryRegistry['migration_runbook']['result'][number];

function runbookReview(row: RunbookRow) {
  if (handbackScope(row)) {
    return { to: '/settings', label: 'Review installer permissions', guidance: ISSUE_COPY.handback, inspectOnly: true };
  }
  if (row.source_kind === 'FREEZE_LEDGER') {
    const status = restartDisplay(row.status);
    const guidance = status === 'preview' ? ISSUE_COPY.preview
      : status === 'pause-recorded' ? ISSUE_COPY.pause : WORKLOAD_COPY.pending;
    return {
      to: '/freeze', label: status === 'preview' ? 'Review workloads' : 'Inspect the original worker',
      guidance, inspectOnly: status !== 'preview',
    };
  }
  const destination = row.source_kind === 'PATH_REDIRECT' ? '/workstreams/path_access'
    : row.source_kind === 'OWNERSHIP_LEDGER' ? '/workstreams/ownership'
    : row.source_kind === 'ACTION' ? actionDestination(row.item_kind) : '/blocked';
  if (destination === '/freeze') {
    const pending = row.status === 'IN_PROGRESS';
    return {
      to: '/freeze', label: pending ? 'Inspect the original worker' : 'Inspect workloads',
      guidance: pending ? WORKLOAD_COPY.pending : ISSUE_COPY.workloads, inspectOnly: pending,
    };
  }
  return {
    to: destination === '/runbook' ? '/blocked' : destination,
    label: destination === '/waves' ? 'Review sharing for the group'
      : destination.startsWith('/workstreams/') ? 'Review evidence and scope' : 'Review related issues',
    guidance: row.status === 'DEFERRED' ? ISSUE_COPY.deferred : FINISH_GUIDANCE.get(row.item_kind) ?? ISSUE_COPY.manual,
    inspectOnly: false,
  };
}

function RunbookStep({ row }: { row: RunbookRow }) {
  const origin = useIssueOrigin();
  const { to, label, guidance, inspectOnly } = runbookReview(row);
  const href = issueHref(to, { ...origin, table: row.full_name || origin.table });
  return (
    <div className="flex max-w-lg flex-col gap-1 whitespace-normal [overflow-wrap:anywhere]">
      <span className="text-sm font-medium text-foreground">{row.title || row.item_kind}</span>
      <span className="font-mono text-xs"><IssueScope row={row} /></span>
      {!row.statement ? <span className="text-xs">{ISSUE_COPY.missing}</span>
        : inspectOnly ? <p className="whitespace-pre-wrap text-xs">{row.statement}</p>
        : <CopyableName value={row.statement} className="whitespace-pre-wrap rounded bg-muted px-2 py-1 font-mono text-xs" />}
      <div className="max-w-sm text-xs">
        <Link className="font-medium underline" to={href}>{label}</Link>
        <p>{guidance}</p>
      </div>
    </div>
  );
}

/**
 * Keep query order within the highlighted table and the remaining rows.
 * The runbook is NEVER plan-scoped: BLOCKER
 * rows carry plan_run_id = NULL, so filtering by plan would silently drop every blocker.
 * This page supports optional client-side scope narrowing via ?scope=catalog.schema
 * (parseScopeSelector): it only narrows by catalog+schema, so in-scope BLOCKER rows still
 * show. With no ?scope, behavior is unchanged and the full estate-wide runbook renders.
 */
export function RunbookPage() {
  const q = useMigrationQuery('migration_runbook', {});
  const origin = useIssueOrigin();
  const [searchParams] = useSearchParams();
  const scope = parseScopeSelector(searchParams.get('scope'));

  const columns: Column<RunbookRow>[] = [
    {
      key: 'blocking',
      header: '',
      render: (r) =>
        r.blocking ? (
          <Badge variant="destructive">Blocking</Badge>
        ) : (
          <Badge variant="secondary">Step</Badge>
        ),
    },
    {
      key: 'phase',
      header: 'Phase',
      render: (r) => <span className="text-sm">{r.phase}</span>,
    },
    {
      key: 'item_kind',
      header: 'Kind',
      className: 'font-mono text-[11px] text-muted-foreground',
      render: (r) => <>{r.source_kind} · {r.item_kind}</>,
    },
    {
      key: 'step',
      header: 'Step',
      render: (r) => <RunbookStep row={r} />,
    },
    {
      key: 'status',
      header: 'Status',
      render: (r) => {
        const handback = handbackScope(r);
        return (
          <div className="flex flex-col items-start gap-1.5">
            <ActionStatusBadge status={r.status} />
            {handback ? <><span>Grant scope: <code>{handback}</code></span><HandBackButton scope={handback} /></> : null}
          </div>
        );
      },
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <IssueGuide />
      {scope.ok && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant="secondary">Scoped to {scope.label}</Badge>
          <Link to={issueHref('/runbook', origin)} className="font-medium underline">Show all items</Link>
        </div>
      )}
      <Card>
        <SectionHeader copy={SECTION_COPY.runbook.main} />
        <CardContent>
          <DataSurface
            result={q}
            emptyTitle="No manual steps listed"
            emptyDescription="Check outstanding actions and workload records separately. A missing statement does not mean the issue is resolved."
          >
          {(rows) => {
            const shown = scope.ok
              ? filterRunbookToScope(rows, scope.scopeCatalog, scope.scopeSchema)
              : rows;
            return shown.length ? (
              <EvidenceTable
                rows={shown}
                columns={columns}
                pageSize={20}
                getRowKey={(r, i) => JSON.stringify([r.source_kind, r.catalog, r.schema, r.full_name, r.item_kind, r.phase, r.title, i])}
                caption={`${shown.length} runbook item${shown.length === 1 ? '' : 's'}`}
              />
            ) : <p>No manual steps listed for this schema. Check the open actions separately.</p>;
          }}
          </DataSurface>
        </CardContent>
      </Card>
      <ActionContacts scope={scope} />
    </div>
  );
}

/** The runbook has no action key. Show owners on their actual queue rows, never join
 * by name or kind: two targets can have different owners on the same table. */
function ActionContacts({ scope }: { scope: ReturnType<typeof parseScopeSelector> }) {
  const q = useMigrationQuery('action_queue_open', {});
  type Row = NonNullable<typeof q.data>[number];
  const columns: Column<Row>[] = [
    {
      key: 'action',
      header: 'Open action',
      render: r => <div className="max-w-xs space-y-1 whitespace-normal [overflow-wrap:anywhere]">
        <p>{r.title} · <code>{r.action_kind}</code></p>
        <p className="font-mono text-xs"><IssueScope row={r} /></p>
        {r.action_key && <CopyableName value={r.action_key} className="font-mono text-xs" />}
      </div>,
    },
    {
      key: 'people',
      header: 'Contacts',
      render: r => <div className="max-w-xs whitespace-normal [overflow-wrap:anywhere]">
        <p>Owner: {r.owner || 'Unknown'}</p>
        <p>Assignee: {r.assignee || 'Unassigned'}</p>
      </div>,
    },
    { key: 'check', header: 'Evidence and next check', render: r => <ActionGuidance row={r} /> },
  ];
  return (
    <Card>
      <SectionHeader copy={ISSUE_COPY.contacts} />
      <CardContent>
        <DataSurface result={q} emptyTitle="No contacts listed" emptyDescription="Check with the table or workload owner.">
          {rows => {
            const shown = scope.ok ? filterRunbookToScope(rows, scope.scopeCatalog, scope.scopeSchema) : rows;
            return shown.length ? <EvidenceTable rows={shown} columns={columns} getRowKey={r => r.action_key}
              caption={`${shown.length} open action${shown.length === 1 ? '' : 's'}`} />
              : <p>No contacts listed for this schema. Check with the table or workload owner.</p>;
          }}
        </DataSurface>
      </CardContent>
    </Card>
  );
}
