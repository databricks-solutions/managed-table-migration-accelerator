import { useId, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { sql } from '@databricks/appkit-ui/js';
import { Badge, Card, CardContent, type QueryRegistry } from '@databricks/appkit-ui/react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useIssueLinkOrigin } from '../../hooks/useIssueOrigin';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { useActiveRuns } from '../../context/ActiveRunsProvider';
import { DataSurface } from '../../components/DataSurface';
import { IssueHighlight } from '../../components/IssueReturn';
import { Primer } from '../../components/Primer';
import { SectionHeader } from '../../components/SectionHeader';
import { FOCUS_COPY, PRIMER_COPY, SECTION_COPY, dialogProps, tableCount } from '../../lib/sectionCopy';
import { focusHref } from '../../lib/focus.pure';
import { issueHref, type IssueOrigin } from '../../lib/issueOrigin.pure';
import { InfoHint } from '../../components/InfoHint';
import { FIELD_HINTS } from '../../lib/fieldHints';
import { PagedTable, type Column } from '../../components/PagedTable';
import { CopyableName } from '../../components/CopyableName';
import { ConvertGateDialog } from '../../components/ConvertGateDialog';
import { LocationPlanForScope } from '../../components/LocationPlanForScope';
import { JobTriggerDialog } from '../../components/JobTriggerDialog';
import { FinishStepCta } from '../../components/FinishStepCta';
import { ActionStatusBadge } from '../../components/ActionStatusBadge';
import { finishScope, isFinishKind } from '../../lib/finishScope.pure';
import { ReplanDialog } from '../../components/ReplanDialog';
import { anyConverting } from '../../components/replan.pure';
import { driftLabel, waveIsStale } from './drift.pure';
import { adhocAdvisoryCopy, adhocBadgeMeta, adhocState, writerMixDescriptor } from './writerMix.pure';
import { groupWavesBySchema, waveTypeBreakdown } from './grouping.pure';
import { slackText } from './convertWindows.pure';
import { formatBytes as fmtBytes } from '../../lib/bytes';
import {
  currentPlanId, guidedConvertScope, matchesWaveLink, memberScopes, reviewCount,
} from '../overview/guidedConvertScope.pure';
import { count } from '../overview/remainingWork.pure';
import { HistoricalGates } from '../overview/HistoricalGates';
import { GUIDED_COPY } from '../overview/guidedCopy';
import { OverviewEvidence } from '../overview/OverviewEvidence';
import { REVIEW_ENTRY } from '../overview/reviewEntryCopy';

type Wave = QueryRegistry['wave_plan_status']['result'][number];
type Member = QueryRegistry['wave_members']['result'][number];

function useWaveOrigin(wave?: Wave): IssueOrigin {
  const [search] = useSearchParams();
  const focus = search.getAll('focus');
  return useIssueLinkOrigin({
    plan: wave?.plan_run_id, wave: wave?.wave_id, focus: focus.length === 1 ? focus[0] : undefined,
  });
}

export function WavesPage() {
  const [link] = useSearchParams();
  const q = useMigrationQuery('wave_plan_status', {});
  const plan = useMigrationQuery('current_plan', {});
  const current = plan.loading === false && plan.error === null && !plan.errorCode ? currentPlanId(plan.data) : null;
  const { runs } = useActiveRuns();
  const busy = runs.some((r) => r.alias === 'convert' || r.alias === 'bulk_convert');
  const rows = q.loading === false && q.error === null && !q.errorCode ? q.data ?? [] : [];
  const samePlan = current && rows.length > 0 && rows.every((w) => w.plan_run_id === current);
  const convertingActive = busy || anyConverting(rows) || rows.some((r) =>
    count(r.claimed) !== 0 || count(r.rolling_back) !== 0 || count(r.converting) !== 0);
  const visible = samePlan ? rows.filter((w) => matchesWaveLink(link, w)) : [];
  // A single row on the board is not an origin unless the link named it.
  const [match] = visible;
  const linked = visible.length === 1 && (link.has('plan') || link.has('plan_run_id')) && link.has('wave')
    && match.membership_complete === true && match.plan_stale === false;
  const origin = useWaveOrigin(linked ? match : undefined);
  const focus = link.getAll('focus').length === 1 ? link.get('focus') : null;

  return (
    <div className="flex min-w-0 flex-col gap-6 [overflow-wrap:anywhere]">
      <Primer id="waves" title={PRIMER_COPY.waves.title} toggleLabel={PRIMER_COPY.waves.toggle}
        learnMoreHref="/how-it-works/waves">
        {REVIEW_ENTRY.wavePrimer}
      </Primer>
      <Card data-tour="waves-board">
        <SectionHeader copy={REVIEW_ENTRY.preview} actions={samePlan && current && visible.length ? (
          <ReplanDialog key={current} planRunId={current} convertingActive={convertingActive} />
        ) : null}>
          {samePlan && <span className="font-mono text-xs">Plan {current}</span>}
        </SectionHeader>
        <CardContent>
          <div data-tour="waves-next" className="mb-4 flex flex-wrap gap-3 text-sm">
            <h2 className="font-semibold">Available groups</h2>
            <Link className="underline" to={issueHref(focusHref(focus), origin)}>Review migration status</Link>
            <Link className="underline" to={issueHref('/runs', origin)}>Inspect Activity</Link>
            <Link className="underline" to={issueHref('/waves', origin)}>Review plan</Link>
          </div>
          <DataSurface result={q} emptyTitle="No groups to display"
            emptyDescription="Review migration status to check the assessment and plan.">
            {() => (
              <div className="flex flex-col gap-4">
                {(!samePlan || !visible.length) && <p role="status">Cannot verify this selection. Review plan.</p>}
                {groupWavesBySchema(visible).map((group) => (
                  <div key={group.key} className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1">
                      <span className="text-sm font-semibold">{group.key}</span>
                      <span className="text-xs text-muted-foreground">
                        {group.spansSchemas ? `spans ${group.schemaCount} schemas · review one group at a time`
                          : `${group.waves.length} group${group.waves.length === 1 ? '' : 's'} · ${waveTypeBreakdown(group.waves)}`}
                      </span>
                    </div>
                    {group.waves.map((w, i) => (
                      <WaveCard key={JSON.stringify([link.toString(), w.plan_run_id, w.wave_id, w.bucket, w.group_key, i])}
                        wave={w} rows={rows} current={current} busy={busy} />
                    ))}
                  </div>
                ))}
              </div>
            )}
          </DataSurface>
        </CardContent>
      </Card>
      {samePlan && visible.length > 0 && <ConvertWindows />}
    </div>
  );
}

/** Plan states such as READY and DONE are not safety or completion verdicts. */
function groupFacts(wave: Wave): string {
  const total = count(wave.total_tables);
  const facts = [total === null ? 'Group size unknown' : tableCount(total)];
  const validated = count(wave.validated);
  const awaiting = count(wave.converted);
  const left = count(wave.remaining_tables);
  if (validated) facts.push(`${validated} validated`);
  if (awaiting) facts.push(`${awaiting} awaiting validation`);
  if (left !== null) facts.push(`${left} left to convert`);
  if (wave.wave_state === 'BLOCKED') facts.push('Blocked');
  if (wave.wave_state === 'ROLLED_BACK') facts.push('Rolled back');
  if (wave.wave_state === 'AWAITING_ACTIONS') facts.push('Follow-up needed');
  if ([wave.claimed, wave.converting, wave.rolling_back].some((n) => count(n) !== 0)) facts.push('Inspect Activity');
  return facts.join(' · ');
}

function scheduleHint(verdict: string) {
  switch (verdict) {
    case 'MUST_STOP': return 'Check whether a writer needs to stop';
    case 'WARN_WINDOW': return 'A scheduled write may overlap';
    case 'SAFE_NOW': return 'No scheduled conflict reported. Check other writers.';
    default: return 'Unknown';
  }
}

function WaveCard({ wave, rows, current, busy }: {
  wave: Wave; rows: Wave[]; current: string | null; busy: boolean;
}) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const origin = useWaveOrigin(wave);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="rounded-lg border border-border">
      <button type="button" aria-expanded={open} aria-controls={panel} onClick={() => setOpen((v) => !v)}
        className="flex w-full flex-wrap items-center gap-3 px-4 py-3 text-left">
        <Chevron className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="flex min-w-0 grow basis-36 flex-col">
          <span className="text-sm font-medium">{wave.wave_label} · {wave.bucket}</span>
          <span className="font-mono text-xs text-muted-foreground">
            {open ? 'Close' : 'Select'} {wave.wave_id} · {wave.group_key}
          </span>
        </span>
        <span className="text-sm tabular-nums">{groupFacts(wave)}</span>
        {wave.open_blocking > 0 && <Badge variant="outline">{wave.open_blocking} blocking</Badge>}
        {waveIsStale(wave) && (
          <Badge variant="outline" title="Some tables found new problems after planning. Re-plan to regroup them.">
            plan stale
          </Badge>
        )}
        {wave.deferred_post_convert > 0 && <ActionStatusBadge status="DEFERRED" label={`${wave.deferred_post_convert} deferred`} />}
      </button>
      <div id={panel} hidden={!open}>
        {open && <div className="space-y-3 border-t border-border p-3 sm:p-4">
          <div className="flex flex-wrap gap-3 text-xs">
            {wave.group_key && <Link className="underline" to={issueHref(focusHref(wave.group_key), origin)}>{FOCUS_COPY.workOnThis} →</Link>}
            <Link className="underline" to={issueHref('/runbook', origin)}>Inspect the runbook</Link>
            {wave.wave_state === 'BLOCKED' && <Link className="underline" to={issueHref('/blocked', origin)}>Needs attention</Link>}
            <span>{wave.open_actions ?? 'Unknown'} open actions</span>
            <span>Writer schedule (advisory): {scheduleHint(wave.wave_writer_verdict)}</span>
            {wave.planned_total_bytes != null && <span>{fmtBytes(wave.planned_total_bytes)} planned</span>}
          </div>
          <HistoricalGates plan={wave.plan_run_id} wave={wave.wave_id} />
          <WaveMembers wave={wave} rows={rows} current={current} busy={busy} />
        </div>}
      </div>
    </div>
  );
}

export function WaveMembers({ wave, rows, current, busy }: {
  wave: Wave; rows: Wave[]; current: string | null; busy: boolean;
}) {
  const origin = useWaveOrigin(wave);
  const q = useMigrationQuery('wave_members', { wave_id: sql.string(wave.wave_id) });
  const checked = q.loading === false && q.error === null && !q.errorCode
    ? guidedConvertScope(wave, current, rows) : null;
  return (
    <DataSurface result={q} skeletonRows={3} emptyTitle="Cannot verify wave members"
      emptyDescription="Review plan and check Activity.">
      {(members) => {
        if (members.some((m) => m.plan_run_id !== wave.plan_run_id || m.wave_id !== wave.wave_id || m.bucket !== wave.bucket)) {
          return <p role="status"><Link className="underline" to={issueHref('/waves', origin)}>Membership changed. Review plan</Link></p>;
        }
        const columns = memberColumns(origin.table);
        return (
          <div className="flex min-w-0 flex-col gap-4">
            <WaveActions wave={checked ?? wave} members={members} verified={!!checked} busy={busy} origin={origin} />
            <PagedTable rows={members} columns={columns} pageSize={20}
              renderCard={(row) => <StackedRow row={row} columns={columns} />}
              getRowKey={(r, i) => `${r.full_name}:${i}`}
              caption={<span role="status">{members.length} records · recommended warehouse {wave.recommended_warehouse ?? 'unknown'}</span>} />
            {checked && <LocationPlanForScope waveId={wave.wave_id} title={SECTION_COPY.shared.waveDataMoves.title} />}
          </div>
        );
      }}
    </DataSurface>
  );
}

function WaveActions({ wave, members, verified, busy, origin }: {
  wave: Wave; members: Member[]; verified: boolean; busy: boolean; origin: IssueOrigin;
}) {
  const scopes = verified && memberScopes(wave, members);
  if (!scopes || !scopes.length) return <p>
    This wave is stale, incomplete, empty or has an operation in progress.{' '}
    <Link className="underline" to={issueHref('/waves', origin)}>Review plan</Link> · <Link className="underline" to={issueHref('/runs', origin)}>Inspect Activity</Link>
  </p>;
  const n = reviewCount(wave);
  const query = new URLSearchParams({ plan: wave.plan_run_id, wave: wave.wave_id });
  const validation = new Set(members.filter((m) => m.state === 'CONVERTED').map((m) => `${m.catalog}.${m.schema}`));
  const left = count(wave.remaining_tables);
  const unverified = count(wave.open_pre_convert_lease_unverified);
  const needsCheck = left !== null && left > 0;
  return (
    <div className="space-y-3 text-sm">
      {wave.bucket === 'streaming' && <p>
        {REVIEW_ENTRY.streamWarning}{' '}
        <Link className="underline" to={issueHref(`/workstreams/streaming?${query}`, origin)}>Open in streaming cockpit</Link>
      </p>}
      {wave.open_blocking > 0 && <p>Open blocking actions must be resolved before conversion.</p>}
      {!!unverified && <Link className="underline" to={issueHref('/workstreams/ownership', origin)}>
        Review {unverified} unverified permission {unverified === 1 ? 'grant' : 'grants'}
      </Link>}
      {busy && <Link className="underline" to={issueHref('/runs', origin)}>Conversion in progress. Inspect Activity</Link>}
      {!busy && wave.fully_migrated !== true && n && (
        <ConvertGateDialog planRunId={wave.plan_run_id} waveId={wave.wave_id} bucket={wave.bucket} count={n} triggerSize="sm" />
      )}
      {left === 0 && <>
        <p>Validation does not verify workload restoration.{' '}
          <Link className="underline" to={issueHref('/freeze', origin)}>Inspect workloads</Link> ·{' '}
          <Link className="underline" to={issueHref(focusHref(wave.group_key), origin)}>Review follow-up work for {wave.group_key}</Link>
        </p>
        {!busy && wave.fully_migrated === true && wave.wave_state === 'AWAITING_ACTIONS' &&
          <PublishedFinish wave={wave} origin={origin} />}
      </>}
      {(needsCheck || validation.size > 0) && <>
        <p>{REVIEW_ENTRY.schemaWarning} Choose one schema per check.</p>
        {scopes.map((scope) => (
          <div key={scope.label} className="flex flex-wrap items-center gap-2">
            {needsCheck && <JobTriggerDialog alias="dry_run" triggerSize="sm" triggerVariant="secondary"
              {...dialogProps(REVIEW_ENTRY.dryRun, { scope: scope.label })} params={scope.params} />}
            {validation.has(scope.label) && <JobTriggerDialog alias="validate" triggerSize="sm"
              {...dialogProps(REVIEW_ENTRY.validate, { scope: scope.label })} params={scope.params} />}
          </div>
        ))}
      </>}
      <Link className="underline" to={issueHref(`/convert?${query}`, origin)}>Inspect in expert Convert</Link>
    </div>
  );
}

/** Only the matching published finish step can use the common review here.
 * Restarts always go through the guided workload checks in the focused view. */
function PublishedFinish({ wave, origin }: { wave: Wave; origin: IssueOrigin }) {
  return <OverviewEvidence>{({ decision, row }) => {
    const kind = row.next_step_kind;
    if (decision.disposition !== 'ACTIVE' || !isFinishKind(kind) || kind === 'unfreeze'
      || decision.reasons.some((reason) => reason === 'PENDING_RESTART' || reason === 'RECOVERY')
      || row.plan_run_id !== wave.plan_run_id || row.next_wave_id !== wave.wave_id
      || row.next_bucket !== wave.bucket || row.next_group_key !== wave.group_key) return null;
    const scope = finishScope({ planRunId: wave.plan_run_id, waveId: wave.wave_id, selector: wave.group_key });
    if (scope.grain !== 'wave') return null;
    return <>
      <p className="font-medium">{GUIDED_COPY.reviews[kind]}</p>
      {kind === 'optimize' && <p>{GUIDED_COPY.optimization} {GUIDED_COPY.skip}</p>}
      <FinishStepCta key={kind} kind={kind} scope={scope} surface="light" size="sm"
        fallback={<Link to={issueHref(focusHref(wave.group_key), origin)}>Review this scope</Link>} />
    </>;
  }}</OverviewEvidence>;
}

/** Use the same columns, including hints, highlights and copy values, below md. */
function StackedRow<T>({ columns, row }: { columns: Column<T>[]; row: T }) {
  return (
    <dl className="space-y-2 rounded-md border p-3 text-sm [overflow-wrap:anywhere]">
      {columns.map(({ key, header, render, copyValue }) => {
        const name = copyValue?.(row);
        return (
          <div key={key}>
            <dt className="text-xs font-medium text-muted-foreground">{header}</dt>
            <dd>{name ? <CopyableName value={name} display={render(row)} /> : render(row)}</dd>
          </div>
        );
      })}
    </dl>
  );
}

function colHeader(label: string, hint: string) {
  return <span className="inline-flex items-center gap-1">
    {label}<InfoHint text={hint} className="text-muted-foreground" />
  </span>;
}

const driftBadge = 'border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning-foreground)]';
const memberColumns = (table?: string): Column<Member>[] => [
  { key: 'full_name', header: 'Table', className: 'min-w-40 max-w-80 whitespace-normal font-mono text-xs', copyValue: (r) => r.full_name,
    render: (r) => table && r.full_name === table ? <IssueHighlight>{r.full_name}</IssueHighlight> : r.full_name },
  { key: 'state', header: 'State', render: (r) => <>{r.state} {r.operation_id != null && '· claimed'}</> },
  { key: 'size_band', header: colHeader('Size', FIELD_HINTS.sizeBand), render: (r) => <Badge variant="secondary">{r.size_band}</Badge> },
  { key: 'copy', header: colHeader('Copy est.', FIELD_HINTS.time),
    render: (r) => r.est_data_copy_minutes == null ? 'Unknown' : `${r.est_data_copy_minutes} min` },
  { key: 'downstream', header: colHeader('Downstream', FIELD_HINTS.blastRadius), render: (r) => r.downstream_consumer_count },
  {
    key: 'writers', header: colHeader('Writers', FIELD_HINTS.writerJobs),
    render: (r) => {
      const state = adhocState(r.has_adhoc_writer);
      const badge = adhocBadgeMeta(state);
      return (
        <div className="flex flex-col gap-0.5">
          <Badge variant="outline" className={badge.className} title={adhocAdvisoryCopy(state)}>{badge.label}</Badge>
          <span className="text-[11px] text-muted-foreground">{writerMixDescriptor(r.writer_classes)}</span>
        </div>
      );
    },
  },
  {
    key: 'flags', header: colHeader('Flags', FIELD_HINTS.waveFlags),
    render: (r) => {
      const title = driftLabel(r.drift_kind) ?? undefined;
      const stream = r.bucket_would_change && r.bucket !== 'streaming';
      const compat = r.bucket_would_change && ['share', 'final_large', 'pilot', 'normal'].includes(r.bucket);
      return (
        <div className="flex flex-wrap gap-1">
          {r.has_streaming_writer && <Badge variant="outline" className={stream ? driftBadge : undefined} title={stream ? title : undefined}>
            streaming{stream ? ' •' : ''}
          </Badge>}
          {r.has_path_based_access && <Badge variant="outline">path</Badge>}
          {r.needs_compatibility_mode && <Badge variant="outline" className={compat ? driftBadge : undefined} title={compat ? title : undefined}>
            compat{compat ? ' •' : ''}
          </Badge>}
        </div>
      );
    },
  },
];

function ConvertWindows() {
  const q = useMigrationQuery('wave_convert_windows', {});
  type Row = NonNullable<typeof q.data>[number];
  const columns: Column<Row>[] = [
    { key: 'wave', header: 'Wave', className: 'min-w-40 max-w-80 whitespace-normal', render: (r) => <>{r.wave_label} · <code>{r.wave_id}</code></> },
    { key: 'tables', header: 'Tables', className: 'tabular-nums', render: (r) => r.table_count },
    { key: 'slack', header: 'Min slack', render: (r) => slackText(r.min_slack_min) },
    { key: 'next_write', header: 'Earliest next write', render: (r) => r.earliest_next_write_at ?? '—' },
    { key: 'confidence', header: 'Confidence', render: (r) => r.worst_convert_window_confidence || 'Unknown' },
  ];
  return (
    <Card>
      <SectionHeader copy={REVIEW_ENTRY.windows} />
      <CardContent>
        <DataSurface result={q} emptyTitle="No windows computed"
          emptyDescription="Convert windows appear once the plan and lineage are analysed.">
          {(rows) => <PagedTable rows={rows} columns={columns} getRowKey={(r) => r.wave_id}
            renderCard={(row) => <StackedRow row={row} columns={columns} />}
            caption={`${rows.length} group${rows.length === 1 ? '' : 's'} across the plan · estimates only`} />}
        </DataSurface>
      </CardContent>
    </Card>
  );
}
