import { useContext, useEffect } from 'react';
import { Badge, Card, CardContent, Skeleton, type QueryRegistry } from '@databricks/appkit-ui/react';
import { sql } from '@databricks/appkit-ui/js';
import { Link, useSearchParams } from 'react-router';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { useControlPlaneReadiness } from '../../hooks/useControlPlaneReadiness';
import { SectionHeader } from '../../components/SectionHeader';
import { fillCopy, PAGE_COPY } from '../../lib/sectionCopy';
import { formatAgo } from '../../lib/relativeTime';
import { PagedTable, type Column } from '../../components/PagedTable';
import { WorkerLink } from '../../components/WorkloadNotice';
import { WorkloadContext } from '../../components/WorkloadNoticeState';
import { OP_LABELS, schemaPauseMismatch } from '../../components/appliedFreeze.pure';
import { WORKLOAD_COPY as copy } from '../../components/workloadCopy';
import { parseScopeSelector, whatPausesItemLabel } from '../overview/freezeCard.pure';
import { actionKindLabel } from '../overview/actionCopy.pure';
import type { WorkloadSnapshot } from '../workstreams/restartEvidence.pure';

type RecordRow = WorkloadSnapshot['records'][number];
type Action = WorkloadSnapshot['actions'][number];
type Queue = QueryRegistry['action_queue_open']['result'];
const warning = 'rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-sm text-[var(--warning-foreground)]';

/** A schema link adds context. It never filters historical obligations or selects a job. */
export function FreezePage() {
  const [searchParams] = useSearchParams();
  const scope = parseScopeSelector(searchParams.get('scope'));
  const evidence = useContext(WorkloadContext);
  if (!evidence) return <p role="status">{copy.unavailable}</p>;
  const { notice, now, queue } = evidence;
  const { records, actions, state } = notice;
  return (
    <div className="flex flex-col gap-6">
      <Card>
        <SectionHeader copy={copy.records} />
        <CardContent className="space-y-3 text-sm">
          {state === 'checking' && <Skeleton className="h-8" />}
          {state === 'unavailable' && <ReadIssue queryError={evidence.queryError} />}
          {state === 'observed' && !records.length && !actions.length && !notice.pendingRestart && !notice.recovery
            && <p>{copy.empty}</p>}
          <p>{copy.limits}</p>
          {records.some((r) => r.display === 'preview') && <p>{copy.preview}</p>}
          {!!records.length && <RecordTable rows={records} now={now} />}
          {!!actions.length && <>
            <SectionHeader variant="inline" copy={copy.queue} />
            <PagedTable rows={actions} columns={actionColumns} getRowKey={(r, i) => `${r.key}:${i}`} />
          </>}
        </CardContent>
      </Card>
      <InspectionGuide />
      {scope.ok && searchParams.getAll('scope').length === 1 ? (
        <PlannedFreezeSection key={scope.label} scope={scope} queue={queue} state={state} />
      ) : searchParams.has('scope') && <p className={warning}>{copy.noScope}</p>}
    </div>
  );
}

/** Use the same error diagnosis as DataSurface, but never turn an inaccessible
 * ledger into an empty list or offer a job from this inspection route. */
function ReadIssue({ queryError }: { queryError: boolean }) {
  const { state, ensure } = useControlPlaneReadiness();
  useEffect(() => { if (queryError) ensure(); }, [ensure, queryError]);
  const kind = state.status === 'done' ? state.result.kind : null;
  const message = !queryError ? copy.incomplete
    : kind === 'PERMISSION' ? copy.denied
    : kind === 'SCHEMA_STALE' ? copy.stale
    : kind === 'NOT_PROVISIONED' ? copy.notProvisioned : copy.readError;
  return <p className={warning}>{copy.unavailable}. {message}{' '}
    <Link className="underline" to="/settings">{PAGE_COPY['/settings'].title}</Link>
  </p>;
}

function InspectionGuide() {
  return (
    <Card>
      <SectionHeader copy={copy.inspect} />
      <CardContent className="space-y-3 text-sm [overflow-wrap:anywhere]">
        <p>{copy.uncertain} {copy.pending}</p>
        <div className="flex flex-wrap gap-x-4 gap-y-2 font-medium underline underline-offset-2">
          <Link to="/runs">Inspect Activity</Link>
          <Link to="/runbook">Review manual work</Link>
          <a href={`${copy.guide}#recover-an-interrupted-bracket`} target="_blank" rel="noreferrer">{copy.guideLink}</a>
        </div>
        <p>{copy.maintenance}{' '}
          <a href={`${copy.guide}#verify-the-workspace-before-freezing`} target="_blank" rel="noreferrer" className="underline">
            {copy.workspaceLink} (<code>confirm_maintenance_workspace</code>)
          </a>
        </p>
        <p>{copy.shared} {copy.forward}</p>
        <p>{copy.schedule}</p>
        <p>{copy.verify} {copy.rollback}</p>
      </CardContent>
    </Card>
  );
}

function Target({ row }: { row: Action | RecordRow }) {
  return <div className="space-y-1">
    <code>{row.scope ?? row.key ?? copy.noIdentity}</code>
    {row.target && <p>{row.targetKind} <code>{row.target}</code></p>}
  </div>;
}

const actionColumns: Column<Action>[] = [
  { key: 'target', header: 'Scope and target', render: (r) => <Target row={r} /> },
  { key: 'action', header: 'Requested work', render: (r) => <>
    <p>{r.schemaWide ? `Schema-wide Predictive Optimization · ${r.kind === 'FREEZE_COMPACTION' ? 'Pause' : 'Restore'}`
      : actionKindLabel(r.kind)}</p>
    {r.manual && <Badge variant="outline">Manual — check attribution</Badge>}
    {r.kind === 'RESTART_STREAM' && <p>{copy.restart}</p>}
  </> },
  { key: 'status', header: 'Action status', render: (r) => r.status === 'IN_PROGRESS' ? 'In progress — inspect'
    : r.status === 'OPEN' ? 'Open' : 'Unknown' },
  { key: 'time', header: 'Updated', render: (r) => r.observedAt ?? 'Unknown' },
];

function PriorSettings({ row }: { row: RecordRow }) {
  if (row.op === 'DISABLE_PO') return row.priorPo === null ? 'Unknown' : row.priorPo ? 'Previously on' : 'Previously off';
  return <>
    {row.trigger && <p>{row.trigger}</p>}
    {row.priorPause === 'PAUSED' ? copy.prior : row.priorPause === 'UNPAUSED'
      ? 'At least one launch setting was enabled.' : !row.trigger && 'Unknown'}
  </>;
}

function RecordTable({ rows, now }: { rows: RecordRow[]; now: number }) {
  const columns: Column<RecordRow>[] = [
    { key: 'status', header: 'Recorded status', render: (r) => <>
      <Badge variant="outline">{copy.status[r.display]}</Badge>
      {r.stale && <p>Stale — inspect</p>}
      {r.frozenAt !== null && r.frozenAt <= now && <p>Pause logged {formatAgo(r.frozenAt, now)}</p>}
    </> },
    { key: 'scope', header: 'Scope and target', render: (r) => <>
      <Target row={r} />
      <p>{r.op && Object.hasOwn(OP_LABELS, r.op) ? OP_LABELS[r.op] : 'Unknown workload'}</p>
      {r.plan && r.wave && <p>Plan <code>{r.plan}</code> · Wave <code>{r.wave}</code></p>}
    </> },
    { key: 'prior', header: 'Prior settings', className: 'max-w-64 whitespace-normal',
      render: (r) => <PriorSettings row={r} /> },
    { key: 'updated', header: 'Updated and original run', render: (r) => <>
      <p>{r.observedAt ?? 'Time unknown'}</p>
      {r.run ? <WorkerLink run={r.run} /> : r.display !== 'preview' && <Link to="/runs" className="underline">Inspect Activity</Link>}
    </> },
  ];
  return <PagedTable rows={rows} columns={columns} getRowKey={(r, i) => `${r.key}:${i}`}
    caption={`${rows.length} ${rows.length === 1 ? 'record' : 'records'} across all plans, not a count of unique workloads`} />;
}

function PlannedFreezeSection({ scope, queue, state }: {
  scope: ReturnType<typeof parseScopeSelector>; queue: Queue | null; state: WorkloadSnapshot['state'];
}) {
  const { scopeCatalog, scopeSchema, label } = scope;
  const plan = useMigrationQuery('freeze_plan_for_scope', {
    scope_catalog: sql.string(scopeCatalog), scope_schema: sql.string(scopeSchema),
  });
  const rows = !plan.loading && plan.error === null && Array.isArray(plan.data)
    && plan.data.every((r) => r?.scope_catalog === scopeCatalog && r.scope_schema === scopeSchema
      && typeof r.full_name === 'string' && r.full_name.startsWith(`${label}.`) && r.full_name.split('.').length === 3
      && r.full_name.slice(label.length + 1).trim() && typeof r.entity_kind === 'string' && r.entity_kind.trim()
      && (r.operation_classes == null || typeof r.operation_classes === 'string')) ? plan.data : null;
  const scoped = state === 'observed' ? queue?.filter((row) => row.catalog === scopeCatalog && row.schema === scopeSchema) : null;
  const tables = new Set(rows?.map((r) => r.full_name));
  return <Card>
    <SectionHeader copy={copy.plan} subtitle={fillCopy(copy.plan.subtitle, { scope: label })} />
    <CardContent className="space-y-3 text-sm">
      <p>{copy.downtime}</p>
      {plan.error !== null ? <ReadIssue queryError />
        : plan.loading || state === 'checking' ? <p role="status">{plan.warehouseStatus ? copy.warehouse : copy.checking}</p>
        : !rows || !scoped ? <ReadIssue queryError={false} />
        : <>
          {schemaPauseMismatch(rows, scoped) && <p className={warning}>{copy.discrepancy}</p>}
          {!rows.length ? <p className={warning}>{copy.noPlan}</p> : <PagedTable rows={rows}
            caption={`${tables.size} attributed tables · ${rows.length} workload references`}
            columns={[
              { key: 'name', header: 'Workload and table', className: 'whitespace-normal [overflow-wrap:anywhere]',
                render: (r) => whatPausesItemLabel(r) },
              { key: 'scope', header: 'Impact', render: (r) => r.entity_kind === 'PO' ? `Entire schema ${label}`
                : r.safety_class === 'DOWNTIME_UNTIL_UNFREEZE' ? 'Interruption until restoration'
                : r.safety_class === 'SAFE_WINDOW' ? 'Check the schedule' : 'Inspect manually' },
              { key: 'action', header: 'Open pause action', render: (r) =>
                r.has_open_freeze_action === true ? 'Recorded' : 'Not confirmed' },
            ]} />}
        </>}
    </CardContent>
  </Card>;
}
