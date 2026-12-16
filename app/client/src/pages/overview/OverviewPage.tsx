import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  AreaChart,
  Button,
  Card,
  CardContent,
  useChartUITokens,
} from '@databricks/appkit-ui/react';
import type { QueryRegistry } from '@databricks/appkit-ui/react';
import {
  ArrowRight,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Layers,
  Loader2,
  Snowflake,
  Terminal,
  TriangleAlert,
} from 'lucide-react';
import { useMigrationQuery, type Workstream } from '../../hooks/useMigrationQuery';
import { useIssueLinkOrigin, useIssueOrigin } from '../../hooks/useIssueOrigin';
import { DataSurface } from '../../components/DataSurface';
import { InfoHint } from '../../components/InfoHint';
import { CopyableName, CopyIconButton } from '../../components/CopyableName';
import { FIELD_HINTS } from '../../lib/fieldHints';
import { formatMinutes } from '../../lib/formatMinutes';
import { issueHref, type IssueOrigin } from '../../lib/issueOrigin.pure';
import { prepWavesView } from '../../lib/waveBreakdown.pure';
import { recentActivity } from '../../lib/recentActivity.pure';
import { useConvertPreflight } from '../../hooks/useConvertPreflight';
import { preconvertReaderWarning } from '../../lib/compatOpenApis.pure';
import { JobTriggerDialog } from '../../components/JobTriggerDialog';
import { FinishStepCta } from '../../components/FinishStepCta';
import { reviewWorkloads, workloadPin } from '../../components/workloadReview.pure';
import { WORKLOAD_COPY } from '../../components/workloadCopy';
import { OUTLINE_ON_DARK, PRIMARY_ON_DARK } from '../../components/outlineOnDark';
import { finishScope } from '../../lib/finishScope.pure';
import { ConvertGateDialog } from '../../components/ConvertGateDialog';
import { LocationPlanForScope } from '../../components/LocationPlanForScope';
import { RederiveAction } from '../../components/RederiveAction';
import { SectionHeader } from '../../components/SectionHeader';
import {
  ACTION_COPY,
  DIALOG_COPY,
  FOCUS_COPY,
  LABEL_COPY,
  PAGE_COPY,
  SECTION_COPY,
  WORKSTREAM_COPY,
  dialogProps,
  fillCopy,
} from '../../lib/sectionCopy';
import { useActiveRuns } from '../../context/ActiveRunsProvider';
import type { ActiveRun } from '../../context/activeRuns.pure';
import { useCatalog } from '../../context/CatalogProvider';
import { useNowEveryMinute } from '../../hooks/useNowEveryMinute';
import { formatAgo } from '../../lib/relativeTime';
import { EvidenceDetails, GuidedProgress, GuidedSummary, ReviewEntry } from './GuidedSummary';
import { GUIDED_COPY as copy } from './guidedCopy';
import { burndownSeries, type BurndownRow } from './burndown.pure';
import { readinessVerdict } from './readinessVerdict.pure';
import { currentPlanId, exactSchemaScope, guidedConvertScope, memberScopes, reviewCount } from './guidedConvertScope.pure';
import { REVIEW_ENTRY } from './reviewEntryCopy';
import {
  isRestoreAction,
  isUnknownAction,
  isWorkloadOrManualAction,
  pauseImpact,
  scopedWorkloadRows,
  whatPausesGroups,
  whatPausesItemLabel,
  headsUpNotes,
  freezePlanHref,
  freezeRowsForWave,
} from './freezeCard.pure';
import { convertCtaMode } from './convertCta.pure';
import { estateSubline, situationTiles } from './estateSubline.pure';
import { manualPreConvertActions, runbookHref } from './actionsCard.pure';
import {
  WorkloadActions, WorkloadInspection, WorkloadRecords,
  type WorkloadAction, type WorkloadRecord,
} from './OverviewWorkload';
import { OverviewEvidence, PublishedWork, type Evidence } from './OverviewEvidence';
import { HistoricalGates } from './HistoricalGates';
import { count, remainingView } from './remainingWork.pure';
import { OverviewBridge } from './OverviewBridge';
import { FocusDetails, FocusEntry, FocusHeader, FocusModeProvider } from './FocusMode';
import { useFocusMode } from './focusModeContext';
import { TeamPinsPanel } from './TeamPins';
import { focusHref, num } from '../../lib/focus.pure';
import { sql } from '@databricks/appkit-ui/js';

export function OverviewPage() {
  return (
    <div className="flex min-w-0 flex-col gap-4 [overflow-wrap:anywhere]">
      <h1 className="text-xl font-semibold tracking-tight text-balance sm:text-2xl">{copy.purpose}</h1>
      <OverviewEvidence>{(evidence) => <OverviewContent evidence={evidence} />}</OverviewEvidence>
    </div>
  );
}

function OverviewContent({ evidence }: { evidence: Evidence }) {
  const { landing, estate, row, waves, focused } = evidence;
  const origin = useIssueLinkOrigin({ plan: row.plan_run_id, wave: row.next_wave_id, focus: focused?.focus });
  const { runs } = useActiveRuns();
  const paused = evidence.records.filter((record) => record.status === 'FROZEN' && record.dry_run === false
    && (!focused || focused.focus === record.catalog || focused.focus === `${record.catalog}.${record.schema}`));
  const reasons = evidence.decision.reasons;
  const step = <NextStep evidence={evidence} />;
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        {focused ? <FocusHeader {...focused} estate={estate} waves={waves} /> : null}
        <GuidedProgress row={row} />
        {!focused && Number(estate.estate_discovered_tables) > 0 && <EstateFocusEntry estate={estate} />}
      </div>
      <div data-tour="overview-next" className="flex min-w-0 flex-col gap-3">
        {runs.map((run) => <RunningStrip key={`${run.alias}:${run.run_id}`} run={run} />)}
        {(paused.length > 0 || reasons.includes('PENDING_RESTART')) &&
          <div role="status" className="flex flex-wrap gap-x-4 gap-y-1 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] px-4 py-3 text-sm text-[var(--warning-foreground)]">
            {paused.length > 0 && <span>{copy.pauseCount(paused.length)}</span>}
            {reasons.includes('PENDING_RESTART') && <strong>{copy.unresolved}</strong>}
            <Link to={issueHref('/freeze', origin)} className="font-medium underline">{WORKLOAD_COPY.inspectLink}</Link>
          </div>}
        {focused ? <FocusModeProvider focus={focused.focus} status={focused.row.scope_status}>
          {step}
        </FocusModeProvider> : step}
        {evidence.decision.disposition !== 'ACTIVE' && <PublishedWork evidence={evidence} />}
        {evidence.decision.disposition === 'REVIEW' && row.plan_run_id && row.next_wave_id &&
          <EvidenceDetails layer="details" title={copy.technical}>
            <HistoricalGates plan={row.plan_run_id} wave={row.next_wave_id} />
          </EvidenceDetails>}
      </div>
      <OverviewBridge landing={landing} />
      {focused ? <FocusDetails key={focused.focus} {...focused} waves={waves} /> : <TeamPinsPanel />}
      <div data-tour="overview-situation" className="min-w-0 space-y-4">
        {waves.length && Number(estate.estate_total_tables) > 0 ? (
          <EvidenceDetails layer="metrics" title={copy.metrics}>
            <EstateSituation n={estate} origin={origin} />
            <div className="grid items-start gap-4 lg:grid-cols-2">
              <Burndown />
              <EffortBands />
            </div>
          </EvidenceDetails>
        ) : <ReadLocationFooter />}
        {Number(estate.estate_discovered_tables) > 0 && <ParallelWork origin={origin} />}
      </div>
    </>
  );
}

function EstateSituation({ n, origin }: { n: NextAction; origin: IssueOrigin }) {
  const tiles = situationTiles(n);
  return (
    <Card>
      {/* Estate rescan (full · slow): re-run the profiler across everything to refresh
          discovery + assessment. Non-mutating; the run pill tracks it. */}
      <SectionHeader
        copy={SECTION_COPY.overview.situation}
        actions={<RederiveAction alias="profiler" copy={ACTION_COPY.rescanEstate} scopeLabel="the whole estate" />}
      />
      <CardContent className="flex flex-col gap-6">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {tiles.map((t) => (
            <div key={t.label} className="flex flex-col gap-1 rounded-lg border border-border p-4">
              <span className="text-xs font-medium text-muted-foreground">{t.label}</span>
              <span className="text-2xl font-semibold tabular-nums">
                {t.value}
                {t.unit && <span className="ml-1.5 text-sm font-normal text-muted-foreground">{t.unit}</span>}
              </span>
              {t.caption && <span className="text-xs tabular-nums text-muted-foreground">{t.caption}</span>}
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <p className="text-muted-foreground">
            {estateSubline({
              planned: n.estate_total_tables,
              discovered: n.estate_discovered_tables,
              schemas: n.estate_total_schemas,
              migrated: n.estate_migrated_tables,
              remaining: n.estate_remaining_tables,
              heldBack: n.estate_ineligible_tables,
            })}
          </p>
          <Link to={issueHref('/waves', origin)} className="inline-flex items-center gap-1 font-medium text-primary hover:underline">
            {LABEL_COPY.allWaves} <ArrowRight className="size-3" aria-hidden />
          </Link>
        </div>
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start">
          <div className="min-w-0 flex-1">
            <SchemaBreakdown heldBack={num(n.estate_ineligible_tables)} origin={origin} />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * Drill-down (Phase C): the estate rollup above is trustworthy because it can be expanded to
 * the per-schema rows it sums. Rollup reads `migration_next_actions` (one precomputed row);
 * this detail reads the per-schema `migration_progress` view — no client-side aggregation,
 * just a collapsed listing of the same numbers the rollup adds up. `/waves` (the "All waves"
 * link) is the richer board; this inline table is the at-a-glance breakdown. `heldBack` (the
 * estate row's `estate_ineligible_tables`) adds a footer row for the tables that never entered
 * the plan, so the listing reconciles with "N discovered" instead of silently omitting them.
 */
function SchemaBreakdown({ heldBack, origin }: { heldBack: number; origin: IssueOrigin }) {
  const [open, setOpen] = useState(false);
  const q = useMigrationQuery('migration_progress', {});
  const rows = q.data ?? [];
  if (rows.length === 0) return null;
  return (
    <div className="rounded-lg border border-border">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground"
        aria-expanded={open}
      >
        <span>
          {SECTION_COPY.overview.schemaBreakdown.title} ({rows.length})
        </span>
        <ChevronDown
          className={`size-4 text-muted-foreground motion-safe:transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden
        />
      </button>
      {open ? (
        <div className="overflow-x-auto border-t border-border">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-[9px] uppercase tracking-[0.12em] text-muted-foreground">
                <th className="px-3 py-2 text-left font-medium">Schema</th>
                <th className="px-3 py-2 text-right font-medium">Total</th>
                <th className="px-3 py-2 text-right font-medium">Converted</th>
                <th className="px-3 py-2 text-right font-medium">Validated</th>
                <th className="px-3 py-2 text-right font-medium">Remaining</th>
                <th className="px-3 py-2 text-right font-medium">{LABEL_COPY.blockedInPlan}</th>
                <th className="px-3 py-2 text-right font-medium">Migrated %</th>
                <th className="px-3 py-2">
                  <span className="sr-only">{FOCUS_COPY.workOnThis}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.catalog}.${r.schema}`} className="border-t border-border/60">
                  <td className="px-3 py-2 font-mono text-foreground">
                    <Link
                      to={focusHref(`${r.catalog}.${r.schema}`)}
                      className="underline-offset-2 hover:underline"
                      aria-label={`${FOCUS_COPY.workOnThis}: ${r.catalog}.${r.schema}`}
                    >
                      {r.catalog}.{r.schema}
                    </Link>
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.total_tables}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.converted}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.validated}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.remaining_tables}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.blocked}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.pct_migrated}%</td>
                  <td className="px-3 py-2 text-right">
                    <Link
                      to={focusHref(`${r.catalog}.${r.schema}`)}
                      className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-primary hover:underline"
                      aria-label={`${FOCUS_COPY.workOnThis}: ${r.catalog}.${r.schema}`}
                    >
                      {LABEL_COPY.openSchema} <ArrowRight className="size-3" aria-hidden />
                    </Link>
                  </td>
                </tr>
              ))}
              {heldBack > 0 ? (
                <tr className="border-t border-border/60 bg-[var(--warning-bg)] text-[var(--warning-foreground)]">
                  <td className="px-3 py-2" colSpan={7}>
                    {heldBack === 1
                      ? FOCUS_COPY.heldBackRowOne
                      : fillCopy(FOCUS_COPY.heldBackRow, { count: heldBack })}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <Link
                      to={issueHref('/blocked', origin)}
                      className="inline-flex items-center gap-1 whitespace-nowrap font-medium hover:underline"
                    >
                      {LABEL_COPY.review} <ArrowRight className="size-3" aria-hidden />
                    </Link>
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

/** Only an actionable publication reaches a launch surface. Inspection and
 * completion are rendered by PublishedWork, never inferred from the step token. */
export function NextStep({ evidence }: { evidence: Evidence }) {
  const { decision, row, estate, landing } = evidence;
  switch (remainingView(decision)) {
    case 'review':
    case 'active': {
      if (decision.disposition === 'REVIEW' && row.next_step_kind !== 'actions') return null;
      const related = decision.disposition === 'ACTIVE' ? <PublishedWork evidence={evidence} /> : null;
      if (row.next_step_kind === 'resume' || row.resume_needed
        || (row.next_step_kind === 'optimize' && decision.reasons.includes('PENDING_RESTART'))) {
        return <><WorkloadInspection message={`${WORKLOAD_COPY.uncertain} ${WORKLOAD_COPY.pending}`} />{related}</>;
      }
      const wave = guidedConvertScope({
        plan_run_id: row.plan_run_id, wave_id: row.next_wave_id, bucket: row.next_bucket, group_key: row.next_selector,
      }, currentPlanId(evidence.plans), evidence.waves);
      if (!wave) return <><StaleRecommendation />{related}</>;
      if (decision.disposition === 'REVIEW') return (
        <Card className="min-w-0 items-start gap-3 bg-[var(--surface-deep)] p-4 text-[var(--fg-on-dark)] sm:p-6">
          <h2 className="text-lg font-semibold">{LABEL_COPY.outstanding} · {wave.group_key}</h2>
          <p className="text-sm text-[var(--fg-on-dark-2)]">
            <code>{wave.wave_id}</code> · {copy.tables(Number(wave.total_tables))}. {copy.manual}
          </p>
          <ReviewEntry key={JSON.stringify([row.snapshot_id, wave.plan_run_id, wave.wave_id])} label={copy.reviewActions}>
            <GuidedActionsCta wave={wave} />
          </ReviewEntry>
        </Card>
      );
      return <ResolutionCard key={JSON.stringify([row.snapshot_id, row.scope_key, row.plan_run_id, row.next_wave_id, row.next_step_kind])}
        n={row} wave={wave} waves={evidence.waves} related={related} pinned={estate.pin_applied_scope === wave.group_key} />;
    }
    case 'not_assessed': return <FirstRunResolution />;
    case 'needs_plan': return <PlanTheWavesResolution tables={Number(estate.estate_discovered_tables)} />;
    case 'empty': return <ZeroDiscoveryResolution scopeLabel={landing.kind === 'ZERO_DISCOVERY'
      ? landing.scopeLabel : 'the active inventory'} />;
    default: return null;
  }
}

function StaleRecommendation() {
  const { bumpRefresh } = useCatalog();
  const origin = useIssueOrigin();
  return <div className="space-y-3 rounded-lg border bg-card p-4 text-sm">
    <p role="status">{copy.stale}</p>
    <div className="flex flex-wrap items-center gap-3">
      <Button onClick={bumpRefresh}>{LABEL_COPY.refreshStatus}</Button>
      <Link className="underline" to={issueHref('/waves', origin)}>{copy.planLink}</Link>
      <Link className="underline" to={issueHref('/runs', origin)}>{copy.activity}</Link>
    </div>
    <RederiveAction alias="conductor" copy={ACTION_COPY.recompute} scopeLabel="the whole estate" />
  </div>;
}

/** One shared read for the picker. A selection still needs a checked focused publication. */
function EstateFocusEntry({ estate }: { estate: NextAction }) {
  const scopedQ = useMigrationQuery('migration_next_actions_by_scope', {});
  if (scopedQ.loading !== false || scopedQ.error !== null || !Array.isArray(scopedQ.data)) return null;
  return <FocusEntry rows={scopedQ.data.filter((row) => row?.snapshot_id === estate.snapshot_id
    && row.as_of === estate.as_of && row.plan_run_id === estate.plan_run_id)} />;
}

/** Only NOT_ASSESSED targets the profiler; an absent publication does not. */
function FirstRunResolution() {
  return (
    <Card className="items-start gap-3 bg-[var(--surface-deep)] p-5 text-[var(--fg-on-dark)]">
      <h2 className="text-xl font-semibold">{copy.assessment}</h2>
      <p className="text-sm">{copy.assessHelp}</p>
      <JobTriggerDialog alias="profiler" {...dialogProps(DIALOG_COPY.runProfiler)} triggerClassName={PRIMARY_ON_DARK} />
    </Card>
  );
}

function PlanTheWavesResolution({ tables }: { tables: number }) {
  return (
    <Card className="items-start gap-3 bg-[var(--surface-deep)] p-5 text-[var(--fg-on-dark)]">
      <h2 className="text-xl font-semibold">{copy.planning}</h2>
      <p className="text-sm">{fillCopy(SECTION_COPY.overview.planWaves.subtitle, {
        tables: `${tables} active table${tables === 1 ? '' : 's'}`,
      })}</p>
      <p className="text-sm">{copy.planHelp}</p>
      <JobTriggerDialog alias="wave_planner" {...dialogProps(DIALOG_COPY.planWaves)} triggerClassName={PRIMARY_ON_DARK} />
    </Card>
  );
}

function ZeroDiscoveryResolution({ scopeLabel }: { scopeLabel: string }) {
  const origin = useIssueOrigin();
  return (
    <Card className="items-start gap-3 p-5">
      <h2 className="text-xl font-semibold">{SECTION_COPY.overview.zeroDiscovery.title}</h2>
      <p className="text-sm">{fillCopy(SECTION_COPY.overview.zeroDiscovery.subtitle, { scope: scopeLabel })}</p>
      <Button asChild><Link to={issueHref('/coverage', origin)}>{LABEL_COPY.reviewCoverage}</Link></Button>
    </Card>
  );
}

/**
 * Read-location diagnostic (all three empty landings): "Reading cat.schema — N discovered rows".
 * The location is the server-authoritative catalog/schema from CatalogProvider (/api/config);
 * the count is estate_discovery. If the app is reading a location the jobs never wrote, this
 * line makes an otherwise-inexplicable "succeeded but empty" screen a one-line fix.
 */
function ReadLocationFooter({ onDark = false }: { onDark?: boolean }) {
  const { catalog, schema } = useCatalog();
  const discoveryQ = useMigrationQuery('estate_discovery', {});
  const loc = `${catalog}.${schema}`;
  const rows = !discoveryQ.loading && discoveryQ.error === null && discoveryQ.data?.length === 1
    ? count(discoveryQ.data[0].tables_discovered) : null;
  const cls = onDark ? 'text-xs text-[var(--label-on-dark)]' : 'text-xs text-muted-foreground';
  return (
    <p className={cls}>
      Reading <span className="font-mono">{loc}</span> — {rows ?? 'Unknown'} discovered {rows === 1 ? 'row' : 'rows'}.
      {rows === 0 ? ' If the jobs wrote elsewhere, this must match the manifest_catalog/manifest_schema they use.' : ''}
    </p>
  );
}

type NextAction = QueryRegistry['migration_next_actions']['result'][number];
type WaveRow = Evidence['waves'][number];

type GroupProps = { n: NextAction; wave: WaveRow; waves: Evidence['waves'] };

function useGroupOrigin(wave: WaveRow): IssueOrigin {
  const { focus } = useFocusMode();
  return useIssueLinkOrigin({ plan: wave.plan_run_id, wave: wave.wave_id, focus: focus ?? undefined });
}

/** Only the matching ACTIVE publication supplies a step. The review panel is
 * deliberately mounted on demand for workload, permission and finish reads. */
function ResolutionCard({ n, wave, waves, related, pinned }: GroupProps & { related: ReactNode; pinned: boolean }) {
  const { runs } = useActiveRuns();
  const origin = useGroupOrigin(wave);
  const step = n.next_step_kind;
  const target = step === 'convert' ? reviewCount(wave) : null;
  if (step === 'convert' && !target) return <><StaleRecommendation />{related}</>;
  if (step === 'convert' && runs.some((r) => r.alias === 'convert' || r.alias === 'bulk_convert')) {
    return <><Link to={issueHref('/runs', origin)} className="font-medium underline">{copy.activity}</Link>{related}</>;
  }
  const render = (kind: keyof typeof copy.steps, action: ReactNode) => (
    <>
      <GuidedSummary step={kind} row={n} wave={wave} target={target} pinned={pinned}
        verdict={readinessVerdict(step, wave)}
        safety={<GroupImpact n={n} wave={wave} waves={waves} />}
        action={action}
        related={related}
        technical={<TechnicalDetails n={n} wave={wave} waves={waves} />}
      />
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>Recommendation as of <time>{n.as_of}</time></span>
        <RederiveAction alias="conductor" copy={ACTION_COPY.recompute} scopeLabel="the whole estate" />
      </div>
    </>
  );
  switch (step) {
    case 'convert': return render(step, <GuidedConvertCta n={n} wave={wave} />);
    case 'validate': return render(step, <GuidedValidateCta wave={wave} />);
    case 'prep': return render(step, <GuidedPrepCta wave={wave} />);
    case 'freeze': return render(step, <ReviewEntry label={copy.reviews.freeze}><GuidedFreezeCta wave={wave} /></ReviewEntry>);
    case 'lease': return render(step, <ReviewEntry label={copy.reviews.lease}><GuidedLeaseCta n={n} /></ReviewEntry>);
    case 'unfreeze': return render(step,
      <ReviewEntry label={copy.reviews.unfreeze}>
        <GuidedWorkloadScope wave={wave}>{(work) => <GuidedRestoreCard {...work} />}</GuidedWorkloadScope>
      </ReviewEntry>,
    );
    case 'reshare':
    case 'compat':
    case 'optimize': return render(step,
      <ReviewEntry label={copy.reviews[step]}>
        <FinishStepCta
          kind={step}
          scope={finishScope({ planRunId: wave.plan_run_id, waveId: wave.wave_id, selector: waveSchema(wave)?.label })}
          fallback={<ReviewInWavesButton wave={wave} />}
        />
      </ReviewEntry>,
    );
    default: return <><StaleRecommendation />{related}</>;
  }
}

function GroupImpact({ n, wave, waves }: GroupProps) {
  if (n.next_step_kind === 'prep' || n.next_step_kind === 'validate') {
    if (!waveSchema(wave)) return <p>{copy.schemaUnknown}</p>;
    const siblings = waves.filter((w) => w.group_key === wave.group_key && w.wave_id !== wave.wave_id);
    return <>
      <p>{REVIEW_ENTRY.schemaWarning}</p>
      {siblings.length > 0 && <p>{copy.sharedScope(siblings.length)}</p>}
    </>;
  }
  return <>
    {n.next_step_kind === 'lease' && <p>{REVIEW_ENTRY.guided.lease.subtitle}</p>}
    {n.next_step_kind === 'freeze' && <p>{REVIEW_ENTRY.guided.freeze.subtitle}</p>}
    {n.needs_reshare === true && n.next_step_kind !== 'reshare' && <p>{copy.recipients}</p>}
    {n.needs_compat === true && n.next_step_kind !== 'compat' && <p>{copy.readers}</p>}
    {Number(n.below_floor_consumers) > 0 && <p>{n.below_floor_consumers} consumers below the recommended runtime.</p>}
    {n.next_step_kind === 'reshare' && <p>{copy.shareCheck}</p>}
    {n.next_step_kind === 'compat' && <p>{copy.location}</p>}
  </>;
}

function TechnicalDetails({ n, wave, waves }: GroupProps) {
  const schema = waveSchema(wave);
  // Only offer the alternate preparation command if it names exactly the same schema and job.
  const prepCommand = n.next_step_kind === 'prep' && schema?.campaign && n.next_bucket !== 'streaming'
    && /^databricks bundle run job_10_campaign -t [\w-]+ --params target_schema=[\w.-]+$/.test(n.exact_command)
    && n.exact_command.endsWith(`target_schema=${schema.campaign}`) ? n.exact_command : null;

  const { focus } = useFocusMode();
  const activityQ = useMigrationQuery('audit_log_feed', { row_limit: sql.int(focus ? 200 : 25) });
  const now = useNowEveryMinute();
  const activityRows = activityQ.loading === false && activityQ.error === null ? activityQ.data ?? [] : [];
  const activity = recentActivity(
    focus ? activityRows.filter((r) => (r.full_name ?? '').startsWith(`${focus}.`)) : activityRows,
    now,
  );

  const estimates = ['convert', 'prep', 'freeze'].includes(n.next_step_kind);
  return (
    <>
      <div className="space-y-4 rounded-lg bg-[var(--surface-deep)] p-4 text-[var(--fg-on-dark)]">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <DarkStat label="Job" value={n.next_job_alias} mono hint={FIELD_HINTS.job} />
          <DarkStat label="Plan" value={wave.plan_run_id} mono copyValue={wave.plan_run_id} />
          <DarkStat label="Wave" value={wave.wave_id} mono copyValue={wave.wave_id} />
          <DarkStat label="Snapshot" value={n.snapshot_id} mono copyValue={n.snapshot_id} />
        </div>
        {activity.length > 0 && <>
          <p className="text-sm font-medium">{copy.history}</p>
          <ul className="flex flex-col gap-1">
            {activity.map((a) => (
              <li key={a.key} className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-[var(--fg-on-dark-2)]">
                <span className="font-semibold" style={{ color: a.failed ? 'var(--warning-border)' : 'var(--fg-on-dark)' }}>
                  {a.verb}{a.failed ? ' (failed)' : ''}
                </span>
                {a.object && a.object !== '—'
                  ? <CopyableName value={a.object} onDark className="font-mono text-xs text-[var(--fg-on-dark)]" />
                  : <span>{a.object}</span>}
                {a.wave && <span className="text-[var(--label-on-dark)]">· {a.wave}</span>}
                <span className="text-[var(--label-on-dark)]">· {a.ageLabel}</span>
              </li>
            ))}
          </ul>
        </>}
        {activityQ.error && <p>{copy.noHistory}</p>}
        {estimates && <>
          <SectionHeader variant="label" onDark copy={SECTION_COPY.overview.upcomingConvert} />
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <DarkStat label="Recommended compute" value={n.recommended_warehouse || '—'} title={copy.sizing} />
            <DarkStat label="Time" value={formatMinutes(n.eta_copy_min)} title="Estimated copy time for the conversion." />
            <DarkStat label="Max downtime" value={formatMinutes(n.max_downtime_min)} title="Estimated table switch, not the full workload pause." />
            <DarkStat label="Blast radius" value={count(n.downstream_count) === null ? 'Unknown' : `${n.downstream_count} downstream`} title="Recorded downstream consumers. Lineage can miss dependencies." />
          </div>
          {n.min_slack_min > 0 && <p>Estimated quiet time: {formatMinutes(n.min_slack_min)}. This is not a reservation or safety check.</p>}
        </>}
        {n.next_step_kind === 'prep' && schema && <>
          <PrepWavesBreakdown n={n} waves={waves} />
          <LocationPlanForScope waveId={wave.wave_id} onDark bare />
        </>}
        {n.next_step_kind === 'convert' && <ConvertWavesBreakdown wave={wave} waves={waves} />}
        {prepCommand && <PreparationCommand command={prepCommand} />}
      </div>
      <HistoricalGates plan={wave.plan_run_id} wave={wave.wave_id} />
    </>
  );
}

/** The selector is a planner group, which can be a catalog. Never send it as a glob. */
function waveSchema(wave: WaveRow) {
  const scope = exactSchemaScope(wave.group_key);
  return count(wave.schema_count) === 1 && scope?.label.split('.')[1] === wave.wave_schema ? scope : null;
}

function GuidedValidateCta({ wave }: { wave: WaveRow }) {
  const scope = waveSchema(wave);
  if (!scope) return <ReviewInWavesButton wave={wave} />;
  return (
    <>
      <JobTriggerDialog
        alias="validate"
        {...dialogProps(REVIEW_ENTRY.validate, { scope: scope.label })}
        triggerClassName={PRIMARY_ON_DARK}
        params={scope.params}
      />
    </>
  );
}

/** The navigate-to-Waves CTA — the fallback for any step the app can't (yet) fire in place. */
function ReviewInWavesButton({ wave }: { wave?: WaveRow }) {
  const { focus } = useFocusMode();
  const query = wave ? new URLSearchParams({ plan: wave.plan_run_id, wave: wave.wave_id }) : null;
  if (focus) query?.set('focus', focus);
  return (
    <Button
      asChild
      className={`group w-fit gap-2 motion-safe:transition-colors ${PRIMARY_ON_DARK}`}
    >
      <Link to={query ? `/waves?${query}` : '/waves'}>
        {copy.planLink}
        <ArrowRight className="size-4 motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5" aria-hidden />
      </Link>
    </Button>
  );
}

/**
 * Guided prep — fires the READ-ONLY dry-run + gate (job_10_campaign, alias `campaign`) in place.
 * Per jobs.md §16 campaign resolves scope, runs the dry-run, refreshes the conductor and returns
 * GO / NO-GO WITHOUT converting (writes only dry_run_results / table_manifest.state /
 * migration_next_actions / a CAMPAIGN_GO_NOGO row). A second explicit hardcoded read-only alias
 * (like `validate`), NOT a kind→alias map (see the contract note on NextStep).
 *
 * campaign's `target_schema` is runtime-required and scopes every task, so we only offer the
 * one-click when next_selector is a full `catalog.schema`; otherwise fall back to Waves rather
 * than fire an unscoped campaign. include_streaming is set only for a streaming-bucket wave, so
 * the GO/NO-GO evaluation includes its streaming waves. JobTriggerDialog gates itself while a
 * campaign run is active.
 */
function GuidedPrepCta({ wave }: { wave: WaveRow }) {
  const scope = waveSchema(wave);
  if (!scope?.campaign) return <>
    {scope && <p>{REVIEW_ENTRY.campaignUnavailable}</p>}
    <ReviewInWavesButton wave={wave} />
  </>;
  return (
    <>
      <p className="text-sm">Streaming waves are {wave.bucket === 'streaming'
        ? 'included in' : 'excluded from'} the campaign verdict.</p>
      <JobTriggerDialog
        alias="campaign"
        {...dialogProps(REVIEW_ENTRY.campaign, { scope: scope.label })}
        triggerClassName={PRIMARY_ON_DARK}
        params={{ target_schema: scope.campaign, ...(wave.bucket === 'streaming' ? { include_streaming: true } : {}) }}
      />
    </>
  );
}

type WorkloadScope = { wave: WaveRow; labels: string[]; members: QueryRegistry['wave_members']['result'] };
type WorkloadEvidence = WorkloadScope & {
  onlyTables: ReadonlySet<string>; queue: WorkloadAction[]; records: WorkloadRecord[]; estateRecords: WorkloadRecord[];
};
type WorkloadChild = { children: (evidence: WorkloadEvidence) => ReactNode };

function GuidedFreezeCta({ wave }: { wave: WaveRow }) {
  return (
    <GuidedWorkloadScope wave={wave}>
      {(work) => work.labels.length === 1 ? <GuidedFreezeCard {...work} /> : <>
        <p role="status">This wave spans schemas. Inspect every schema plan before approving a pause in Jobs.</p>
        <GuidedActionsCard {...work} />
      </>}
    </GuidedWorkloadScope>
  );
}

function GuidedActionsCta({ wave }: { wave: WaveRow }) {
  return <GuidedWorkloadScope wave={wave}>{(work) => <GuidedActionsCard {...work} />}</GuidedWorkloadScope>;
}

/** Mount detail only for the active workload step. An incomplete roster never
 * becomes a wider queue or a schema-only launch. */
function GuidedWorkloadScope({ wave, children }: { wave: WaveRow } & WorkloadChild) {
  const members = useMigrationQuery('wave_members', { wave_id: sql.string(wave.wave_id) });
  if (members.loading !== false) return <WorkloadInspection message="Checking wave membership…" />;
  const scopes = members.error === null && !members.errorCode && Array.isArray(members.data) ? memberScopes(wave, members.data) : null;
  if (!scopes?.length || !members.data) return <>
    <WorkloadInspection message="Cannot verify workload status for this wave. Check the current plan and membership." />
    <ReviewInWavesButton wave={wave} />
  </>;
  const labels = scopes.map((s) => s.label);
  // Validate the complete roster first. A historical pause on a dropped table
  // must not authorize restoration for the surviving members.
  const active = members.data.filter((m) => m.state !== 'DROPPED');
  return <GuidedWorkloadQueue key={JSON.stringify(labels)} wave={wave} labels={labels} members={active}>
    {children}
  </GuidedWorkloadQueue>;
}

function GuidedWorkloadQueue({ wave, labels, members, children }: WorkloadScope & WorkloadChild) {
  const { plan_run_id: planRunId, wave_id: waveId } = wave;
  const [scopeCatalog, scopeSchema] = labels[0].split('.');
  const q = useMigrationQuery('action_queue_open_for_wave', {
    scope_catalog: sql.string(scopeCatalog),
    scope_schema: sql.string(labels.length === 1 ? scopeSchema : ''),
    plan_run_id: sql.string(planRunId),
    wave_id: sql.string(waveId),
    batch_id: sql.string(''),
  });
  const ledger = useMigrationQuery('freeze_ledger_open', {});
  if (q.loading !== false || ledger.loading !== false) return <WorkloadInspection message={WORKLOAD_COPY.checking} />;
  const schemas = new Set(labels);
  const onlyTables = new Set(members.map((m) => m.full_name));
  const queue = q.error === null && !q.errorCode ? scopedWorkloadRows(q.data, onlyTables, schemas) : null;
  const records = ledger.error === null && !ledger.errorCode ? scopedWorkloadRows(ledger.data, onlyTables, schemas) : null;
  if (!ledger.data || !records || !queue || queue.length !== count(wave.open_actions)
    || queue.filter((a) => a.phase === 'PRE_CONVERT').length !== count(wave.open_pre_convert)
    || queue.filter((a) => a.phase === 'POST_CONVERT').length !== count(wave.open_post_convert)
    || queue.some((a) => typeof a.action_key !== 'string' || !a.action_key.trim()
      || typeof a.action_kind !== 'string' || !a.action_kind.trim() || !['OPEN', 'IN_PROGRESS'].includes(a.status))
    || new Set(queue.map((a) => a.action_key)).size !== queue.length) {
    return <WorkloadInspection message="Cannot verify workload status. The wave and its open actions are incomplete or disagree." />;
  }
  const evidence = { wave, labels, members, onlyTables, queue, records, estateRecords: ledger.data };
  if (queue.some(isUnknownAction)) return <>
    <p role="status">{WORKLOAD_COPY.unavailable}. An open action is not recognized. Inspect it with the owner.</p>
    <GuidedActionsCard {...evidence} />
  </>;
  return children(evidence);
}

function GuidedActionsCard({ wave, labels, queue, records }: WorkloadEvidence) {
  const origin = useGroupOrigin(wave);
  const manual = manualPreConvertActions(queue);
  return (
    <div className="flex flex-col gap-3">
      <div role="status" className="rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-sm text-[var(--warning-foreground)]">
        <span className="font-semibold">
          {manual.length ? `${manual.length} manual item${manual.length === 1 ? '' : 's'} for ${wave.wave_id}.`
            : `Check the open actions for ${wave.wave_id}.`}
        </span>{' '}
        Inspect each workload with its owner. A stopped stream needs a separate restart and verification.
      </div>
      <WorkloadRecords records={records} />
      <WorkloadActions actions={queue.filter(isWorkloadOrManualAction)} />
      {labels.map((label) => <div key={label} className="flex flex-wrap items-center gap-3 text-sm [overflow-wrap:anywhere]">
        <Link to={issueHref(runbookHref(label), origin)} className={`min-w-0 rounded-md px-3 py-2 font-medium ${labels.length === 1 ? PRIMARY_ON_DARK : OUTLINE_ON_DARK}`}>
          Runbook for {label}
        </Link>
        <Link className="underline" to={issueHref(freezePlanHref(label), origin)}>Schema pause plan for {label}</Link>
      </div>)}
      <div className="flex flex-wrap items-center gap-3">
        <Link
          to={issueHref('/blocked', origin)}
          className="inline-flex items-center rounded-md border border-white/20 bg-transparent px-3 py-1.5 text-sm font-medium text-[var(--fg-on-dark)] hover:bg-white/10"
        >
          Needs attention
        </Link>
        <WorkloadInspection />
      </div>
    </div>
  );
}

function GuidedFreezeCard({ wave, labels: [label], members, onlyTables, queue, records, estateRecords }: WorkloadEvidence) {
  const origin = useGroupOrigin(wave);
  const [scopeCatalog, scopeSchema] = label.split('.');
  const plan = useMigrationQuery('freeze_plan_for_scope', {
    scope_catalog: sql.string(scopeCatalog),
    scope_schema: sql.string(scopeSchema),
  });
  const rows = plan.error === null && !plan.errorCode && plan.loading === false ? freezeRowsForWave(plan.data, onlyTables, label) : null;
  if (!rows) return <>
    <WorkloadInspection message={plan.loading ? 'Checking workloads…' : 'Cannot verify workload status for this wave.'} />
    <Link className="underline" to={issueHref(freezePlanHref(label), origin)}>Inspect the schema pause plan</Link>
  </>;
  const scope = finishScope({ planRunId: wave.plan_run_id, waveId: wave.wave_id, selector: label });
  const pin = workloadPin('freeze', { ...scope.params, confirm_execute: true });
  if (scope.grain !== 'wave' || !pin) return <ReviewInWavesButton wave={wave} />;
  const review = reviewWorkloads(pin, members, queue, estateRecords, [rows]);
  const impact = pauseImpact(review);
  const groups = whatPausesGroups(impact.details);
  const existing = records.some((r) => r.status !== 'PLANNED' || r.dry_run !== true);
  const issue = existing ? WORKLOAD_COPY.pending : impact.issue;
  const headsUp = headsUpNotes(impact.details);

  return (
    <div className="flex min-w-0 flex-col gap-3 text-sm [overflow-wrap:anywhere]">
      <div role="status" aria-atomic="true" className="space-y-1 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-[var(--warning-foreground)]">
        {issue ? <p><strong>Cannot verify workload status.</strong> {issue}</p> : (
          <p>{onlyTables.size} {onlyTables.size === 1 ? 'table' : 'tables'} in this wave.
            Open pause actions are recorded obligations, not unique resources.
            Jobs: {impact.jobs} · Pipelines: {impact.pipelines} · Schema settings: {impact.schemas}.</p>
        )}
        <p>Shared jobs and pipelines can affect other tables. Confirm the workspace with each owner.</p>
        {impact.details.some((r) => r.entity_kind === 'WRITER_JOB' || r.entity_kind === 'STREAM') &&
          <p>Pausing writer and streaming jobs can cancel active runs. Verify every trigger and run.</p>}
        {impact.details.some((r) => r.entity_kind === 'PIPELINE') && <p>Running pipelines will stop.</p>}
        {(impact.schemas > 0 || impact.details.some((r) => r.entity_kind === 'PO' && !r.contextOnly)) &&
          <p>Predictive Optimization affects the entire schema {label}, including other waves.</p>}
        {headsUp.length > 0 && <p>Warn consumers about downtime until restoration: {headsUp.join(', ')}.</p>}
      </div>
      <WorkloadRecords records={records} />
      {issue && <WorkloadActions actions={queue.filter(isWorkloadOrManualAction)} />}
      {!existing && impact.details.some((r) => r.entity_kind === 'COMPACTION_JOB') && <p>
        Wait for active maintenance runs to finish. {WORKLOAD_COPY.maintenance}{' '}
        <a href={`${WORKLOAD_COPY.guide}#verify-the-workspace-before-freezing`} className="underline" target="_blank" rel="noreferrer">
          Using <code>confirm_maintenance_workspace</code> in Jobs
        </a>
      </p>}

      {/* This panel mounts only on explicit review. Name workloads before consent. */}
      {groups.length > 0 ? (
        <div className="rounded-lg border border-[var(--border-on-dark)] bg-[var(--surface-deep-2)] p-3">
          <p className="font-semibold text-[var(--fg-on-dark)]">
            Inspect planned workloads and schema effects
          </p>
          <div className="mt-2 flex flex-col gap-2">
            {groups.map((g) => (
              <div key={g.kind} className="text-xs">
                <div className="font-semibold text-[var(--fg-on-dark)]">{g.kind}</div>
                <ul className="mt-1 flex flex-col gap-1 font-mono text-[var(--fg-on-dark-2)]">
                  {g.items.map((it) => (
                    <li
                      key={JSON.stringify(it)}
                      className="flex items-start gap-1"
                    >
                      <span className="min-w-0">{whatPausesItemLabel({ ...it, op_kind: null })}
                        {it.entity_id && it.entity_id !== it.entity_name && <> · ID {it.entity_id}</>}
                        {!onlyTables.has(it.full_name) && ' · outside this wave'}
                      </span>
                      {it.full_name ? <CopyIconButton value={it.full_name} onDark /> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="text-sm text-[var(--fg-on-dark-2)]">
        Verify the pause before reviewing conversion. Restart and verify workloads separately afterward.
      </div>

      <div className="flex flex-wrap items-center gap-3">
        {issue && (
          <Button asChild className={PRIMARY_ON_DARK}>
            <Link to={issueHref(runbookHref(label), origin)}>Resolve open actions →</Link>
          </Button>
        )}

        {!existing && <JobTriggerDialog
          alias="freeze"
          {...dialogProps(REVIEW_ENTRY.pausePreview, { scope: scope.label })}
          triggerVariant="outline"
          triggerClassName={OUTLINE_ON_DARK}
          params={{ ...scope.params, confirm_execute: false }}
        />}
        {!issue && (
          <JobTriggerDialog
            alias="freeze"
            triggerClassName={PRIMARY_ON_DARK}
            icon={<Snowflake className="size-4" aria-hidden />}
            {...dialogProps(REVIEW_ENTRY.pause, { scope: scope.label })}
            affected={{
              count: impact.names.length, scope: scope.label, names: impact.names.slice(0, 12),
              heading: 'Planned pauses, including shared workloads', unit: 'recorded obligation',
            }}
            notes={headsUp.length ? `Warn consumers about downtime until restoration: ${headsUp.join(', ')}.` : undefined}
            params={{ ...scope.params, confirm_execute: true }}
            confirmText={wave.wave_id}
          />
        )}
        <Button
          variant="outline"
          asChild
          className={OUTLINE_ON_DARK}
        >
          <Link to={issueHref(freezePlanHref(label), origin)}>Review schema pause plan →</Link>
        </Button>
      </div>
      <WorkloadInspection />
    </div>
  );
}

function GuidedRestoreCard({ wave, labels, members, queue, records, estateRecords }: WorkloadEvidence) {
  const scope = finishScope({ planRunId: wave.plan_run_id, waveId: wave.wave_id,
    selector: labels.length === 1 ? labels[0] : undefined });
  const pin = workloadPin('unfreeze_verify', { ...scope.params, confirm_execute: true });
  if (scope.grain !== 'wave' || !pin) return <ReviewInWavesButton wave={wave} />;
  const review = reviewWorkloads(pin, members, queue, estateRecords, []);
  const consistent = review.kind === 'ready';
  return (
    <div className="space-y-3 text-sm [overflow-wrap:anywhere]">
      <p role="status" aria-atomic="true">
        <strong>{WORKLOAD_COPY.restart}.</strong> Table validation and a restored schedule do not prove a workload started.
        {!consistent && ` ${review.problems.join(' ')} ${WORKLOAD_COPY.pending}`}
      </p>
      <WorkloadRecords records={records} />
      <WorkloadActions actions={queue.filter(isRestoreAction)} />
      <p>Preserve prior pauses. {WORKLOAD_COPY.forward} Check that no trigger can run VACUUM
        inside any table’s 14-day rollback window.</p>
      <p>Restart all affected streaming readers and writers from their checkpoints, never with a full refresh.
        Verify each new run after this conversion. {WORKLOAD_COPY.rollback}</p>
      {consistent && <div className="flex flex-wrap gap-3">
        <JobTriggerDialog alias="unfreeze_verify" triggerVariant="outline" triggerClassName={OUTLINE_ON_DARK}
          {...dialogProps(REVIEW_ENTRY.restartPreview, { scope: scope.label })}
          params={{ ...scope.params, confirm_execute: false }} />
        <JobTriggerDialog alias="unfreeze_verify" triggerClassName={PRIMARY_ON_DARK}
          {...dialogProps(REVIEW_ENTRY.restart, { scope: scope.label })}
          params={{ ...scope.params, confirm_execute: true }} confirmText={wave.wave_id} />
      </div>}
      <WorkloadInspection />
    </div>
  );
}

/**
 * Guided Authorize — fires job_03d (alias `lease_ownership`) in place: it grants the convert
 * identity only the privileges it can grant itself (recorded in ownership_ledger, revoked at
 * cleanup) and leaves the rest MANUAL with a grant script. Ownership never changes.
 * Pinned to the routed wave (plan_run_id + wave_id), so it never grants on a table the plan holds
 * back. Never fall back to a schema grant.
 */
function GuidedLeaseCta({ n }: { n: NextAction }) {
  const { focus } = useFocusMode();
  const origin = useIssueLinkOrigin({ plan: n.plan_run_id, wave: n.next_wave_id, focus: focus ?? undefined });
  const ownership = issueHref('/workstreams/ownership', origin);
  const review = useConvertPreflight({ plan_run_id: n.plan_run_id, wave_id: n.next_wave_id, bucket: n.next_bucket });
  const scope = finishScope({ planRunId: n.plan_run_id, waveId: n.next_wave_id });
  if (scope.grain !== 'wave') return <ReviewInWavesButton />;
  if (!review) return <p role="status">{copy.checkingAuthority}</p>;
  if (review.kind === 'inspect' && review.reason === 'operation') return <WorkloadInspection message={copy.interrupted} />;
  const report = review.report;
  if (review.kind !== 'inspect' || review.reason !== 'verdict' || report?.verdict !== 'NEEDS_PERMISSION'
    || report.wave_id !== n.next_wave_id || report.plan_run_id !== n.plan_run_id || report.bucket !== n.next_bucket) {
    return <p role="status">{copy.authorityUnknown}{' '}
      <Link className="underline" to={ownership}>{LABEL_COPY.review}</Link>
    </p>;
  }
  // The service, not this page, decides whether Authorize can close the gap.
  // Missing membership evidence still leaves its requests available to relay.
  const { authority, external_readers: readers } = report.impacts;
  const warning = preconvertReaderWarning(readers.undecided.length, readers.fgac_required.length);
  const members = new Map(report.members?.map((member) => [member.full_name, member]));
  const targets = new Set(report.actionable_members?.map((member) => member.full_name));
  const matched = review.locations.length > 0 && targets.size === count(n.remaining_tables)
    && targets.size === authority.total && targets.size === report.actionable_members?.length
    && report.actionable_members.every((target) => {
      const member = members.get(target.full_name);
      return member?.state === 'DRY_RUN_OK' && member.eligibility === 'ELIGIBLE'
        && member.state_revision === target.state_revision && member.full_name.startsWith(`${n.next_group_key}.`);
    }) && authority.not_authorized === authority.tables.length
    && authority.tables.every((t) => targets.delete(t.full_name));
  const actionable = matched && authority.authorize_can_close && !authority.unverified && !authority.unevaluated
    && authority.not_authorized > 0 && authority.tables.every((t) => t.status === 'SELF_AUTHORIZABLE' && t.missing.length > 0);
  return (
    <div className="flex flex-col gap-3">
      {warning && <p>{warning}</p>}
      {!matched && <p role="status">{copy.authorityUnknown}</p>}
      <p>Job identity: <code>{authority.actor ?? 'Unknown'}</code> · {authority.text}</p>
      <ul className="space-y-2">
        {authority.tables.map((p) => <li key={p.full_name} className="space-y-1">
          <p><code>{p.full_name}</code> · Missing: {p.missing.join(', ') || 'Unknown'}</p>
          {p.reason && <p>{p.reason}</p>}
          {p.grant_requests.map((request) => <p key={request.statement} className="select-text whitespace-pre-wrap">
            {request.ask_text}
          </p>)}
        </li>)}
      </ul>
      <div className="flex flex-wrap gap-2">
        {matched && authority.actor && <JobTriggerDialog
          alias="lease_ownership"
          {...dialogProps(DIALOG_COPY.leasePlan, { scope: scope.label })}
          triggerVariant="outline"
          triggerClassName={OUTLINE_ON_DARK}
          params={{ ...scope.params, confirm_execute: false }}
        />}
        {actionable && authority.actor ? <JobTriggerDialog
          alias="lease_ownership"
          {...dialogProps(DIALOG_COPY.leaseOwnership, { scope: scope.label })}
          triggerLabel={copy.steps.lease.title}
          affected={{ count: authority.tables.length, scope: scope.label, heading: copy.grants(authority.actor),
            names: authority.tables.map((t) => `${t.full_name}: ${t.missing.join(', ')}`) }}
          triggerClassName={PRIMARY_ON_DARK}
          params={{ ...scope.params, confirm_execute: true }}
          confirmText={n.next_wave_id}
        /> : <Link className="underline" to={ownership}>{LABEL_COPY.recheckPermissions}</Link>}
      </div>
    </div>
  );
}

/** Show siblings in the published group. The schema check can also cover unplanned tables. */
function PrepWavesBreakdown({ n, waves }: { n: NextAction; waves: Evidence['waves'] }) {
  const view = prepWavesView(waves, {
    groupKey: n.next_group_key,
    triggerWaveId: n.next_wave_id,
  });
  if (view.waveCount === 0) return null;

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-white/10 bg-black/10 p-3">
      <SectionHeader
        variant="label"
        onDark
        icon={<Layers className="size-3.5" aria-hidden />}
        copy={SECTION_COPY.overview.prepWaves}
        title={`${SECTION_COPY.overview.prepWaves.title} (${view.waveCount})`}
      />
      <div className="flex flex-col divide-y divide-white/5">
        {view.waves.map((w) => (
          <div
            key={w.waveId}
            className="flex items-center justify-between gap-3 py-1.5 first:pt-0 last:pb-0"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate font-mono text-[11px] text-[var(--fg-on-dark)]">
                {w.waveLabel}
              </span>
              {w.copyValue ? <CopyIconButton value={w.copyValue} onDark /> : null}
              <span className="shrink-0 text-[10px] tabular-nums text-[var(--label-on-dark)]">
                #{w.waveOrder}
              </span>
              {w.isTrigger ? (
                <span className="shrink-0 rounded border border-[var(--brand)]/50 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.1em] text-[var(--fg-on-dark-2)]">
                  starts here
                </span>
              ) : null}
              {view.spansSchemas && w.schema ? (
                <span className="shrink-0 truncate font-mono text-[10px] text-[var(--label-on-dark)]">
                  {w.schema}
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="rounded border border-white/15 px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-[0.1em] text-[var(--fg-on-dark-2)]">
                {w.state || '—'}
              </span>
              <span
                className="text-[11px] tabular-nums text-[var(--fg-on-dark)]"
                title={`${w.remainingCount} remaining to migrate`}
              >
                {w.tableCount} table{w.tableCount === 1 ? '' : 's'}
              </span>
            </div>
          </div>
        ))}
      </div>
      <div className="text-[10px] text-[var(--label-on-dark)]">
        {view.multiWave
          ? `Plan: ${view.totalTables} table${view.totalTables === 1 ? '' : 's'} across ${view.waveCount} waves. The dry run checks the schema, not just these waves.`
          : 'Counts are planned tables. A schema check can include other tables.'}
      </div>
      {view.spansSchemas ? (
        <div className="flex items-center gap-1 text-[10px] text-[var(--label-on-dark)]">
          <TriangleAlert className="size-3" aria-hidden />
          This wave spans several schemas. The dry run checks one schema at a time.
        </div>
      ) : null}
    </div>
  );
}

function ConvertWavesBreakdown({ wave, waves }: { wave: WaveRow; waves: Evidence['waves'] }) {
  const siblings = waves.filter((w) => w.group_key === wave.group_key && w.wave_id !== wave.wave_id);
  return (
    <div className="space-y-2 rounded-lg border border-white/10 bg-black/10 p-3 text-xs">
      <SectionHeader variant="label" onDark copy={REVIEW_ENTRY.convertWaves} />
      <p>
        <CopyableName value={wave.wave_id} onDark /> · {wave.wave_label} · {wave.bucket} ·
        {' '}{wave.total_tables} planned · plan <CopyableName value={wave.plan_run_id} onDark />
      </p>
      {siblings.length > 0 && <p>
        {siblings.length} other wave{siblings.length === 1 ? '' : 's'} in {wave.group_key} outside this review:
        {' '}{siblings.map((w) => w.wave_id).join(', ')}.
      </p>}
      <LocationPlanForScope waveId={wave.wave_id} title={SECTION_COPY.overview.whereDataMoves.title} onDark bare />
    </div>
  );
}

function GuidedConvertGate({ n, wave }: { n: NextAction; wave: WaveRow }) {
  const origin = useGroupOrigin(wave);
  const { runs } = useActiveRuns();
  const actionable = reviewCount(wave);
  const mode = convertCtaMode({
    kind: n.next_step_kind,
    active: runs.some((run) => run.alias === 'convert' || run.alias === 'bulk_convert'),
    bucket: wave.bucket,
    actionable,
    remaining: count(wave.remaining_tables),
  });
  if (mode === 'inspect') return <Link to={issueHref('/runs', origin)} className="underline">{copy.activity}</Link>;
  if (mode === 'stale-recompute' || !actionable) return <>
    <p>Cannot confirm the remaining work. Refresh the recommendation or inspect the plan.</p>
    <ReviewInWavesButton />
  </>;
  if (mode === 'select-streaming') {
    const query = new URLSearchParams({ plan: wave.plan_run_id, wave: wave.wave_id });
    return <>
      <p>{REVIEW_ENTRY.streamWarning}</p>
      <Button asChild className={PRIMARY_ON_DARK}>
        <Link to={issueHref(`/workstreams/streaming?${query}`, origin)}>Select a streaming wave</Link>
      </Button>
    </>;
  }
  return (
    <ConvertGateDialog
      planRunId={wave.plan_run_id}
      waveId={wave.wave_id}
      bucket={wave.bucket}
      count={actionable}
    />
  );
}

function GuidedConvertCta({ n, wave }: { n: NextAction; wave: WaveRow }) {
  return <GuidedConvertGate n={n} wave={wave} />;
}

/**
 * The shared "a job is running now" strip used by every Overview card. Reads the run's
 * start_time for a live elapsed stamp (refreshed once a minute) and deep-links to the run.
 * Progress is deliberately coarse — the active-runs wire shape carries lifecycle + start time,
 * not a per-table count (delta O1) — so it reports what is real: running, how long, view run.
 */
function RunningStrip({ run }: { run: ActiveRun }) {
  const now = useNowEveryMinute();
  const elapsed = run.start_time != null ? formatAgo(run.start_time, now) : null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--info-border)] bg-[var(--info-bg)] px-3 py-2 text-[var(--info-foreground)]">
      <Loader2 className="size-4 shrink-0 motion-safe:animate-spin" aria-hidden />
      <span className="text-sm font-medium">{run.state === 'RUNNING' ? 'Running' : 'Submitted'} · {run.alias} · {run.run_id}</span>
      {elapsed ? <span className="text-xs opacity-80">· started {elapsed}</span> : null}
      {run.run_page_url ? (
        <a
          href={run.run_page_url}
          target="_blank"
          rel="noreferrer"
          className="ml-auto inline-flex items-center gap-1 text-sm font-medium underline underline-offset-2 hover:opacity-80"
        >
          View run
          <ExternalLink className="size-3.5" aria-hidden />
        </a>
      ) : null}
    </div>
  );
}

function PreparationCommand({ command }: { command: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-lg border border-white/10">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-[var(--fg-on-dark-2)] motion-safe:transition-colors hover:text-[var(--fg-on-dark)]"
      >
        <span className="inline-flex items-center gap-2">
          <Terminal className="size-3.5" aria-hidden />
          {SECTION_COPY.overview.runItYourself.title}
        </span>
        <ChevronDown className={`size-4 motion-safe:transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      {open ? (
        <div className="flex flex-col gap-3 border-t border-white/10 p-3">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[9px] font-semibold uppercase tracking-[0.12em] text-[var(--label-on-dark)]">
                Databricks CLI
              </span>
              <CopyButton text={command} />
            </div>
            <pre className="overflow-x-auto rounded-md bg-black/30 p-2.5 font-mono text-[11px] leading-relaxed text-[var(--fg-on-dark)]">
              {command}
            </pre>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className="inline-flex items-center gap-1 rounded-md border border-white/15 px-2 py-1 text-[11px] text-[var(--fg-on-dark-2)] motion-safe:transition-colors hover:bg-white/10"
    >
      {copied ? <Check className="size-3" aria-hidden /> : <Copy className="size-3" aria-hidden />}
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

function DarkStat({
  label,
  value,
  mono,
  wide,
  title,
  hint,
  copyValue,
}: {
  label: string;
  value: string | number;
  mono?: boolean;
  wide?: boolean;
  title?: string;
  hint?: string;
  /** The identifier the copy button copies. Omitted (or a '—' value) renders no button. */
  copyValue?: string;
}) {
  const valueClass = mono
    ? 'break-all font-mono text-sm text-[var(--fg-on-dark)]'
    : 'break-words text-sm text-[var(--fg-on-dark)]';
  const copy = copyValue && copyValue.trim() !== '' && value !== '—' ? copyValue : null;
  return (
    // min-w-0 lets this grid cell shrink below its content width so a long value wraps inside
    // its own track instead of overflowing into (and overlapping) the neighbouring column.
    <div className={wide ? 'col-span-2 flex min-w-0 flex-col gap-0.5' : 'flex min-w-0 flex-col gap-0.5'} title={title}>
      <span className="inline-flex items-center gap-1 text-[9px] font-medium uppercase tracking-[0.12em] text-[var(--label-on-dark)]">
        {label}
        {hint ? <InfoHint text={hint} label={`${label}: ${hint}`} /> : null}
      </span>
      {/* break-all for mono identifiers (long dotted catalog.schema.table has no natural break
          opportunities); break-words for prose values like owner emails. */}
      {copy !== null ? (
        <CopyableName value={copy} display={value} onDark className={valueClass} />
      ) : (
        <span className={valueClass}>{value}</span>
      )}
    </div>
  );
}

function Burndown() {
  const q = useMigrationQuery('burndown_from_audit_log', {});
  // The planned estate is the burn-down denominator/goal (convert every planned table -> 0
  // remaining). It is read straight off the same precomputed migration_next_actions row the
  // rest of the Overview uses — no client-side aggregation, and react-query dedupes the fetch.
  // AppKit's JSON transport stringifies scalars (see useMigrationQuery), so estate_total_tables
  // arrives as a string — coerce to a real number here or the burn-down silently falls back to
  // the converted-up view (`typeof total === 'number'` would never hold).
  const nextQ = useMigrationQuery('migration_next_actions', {});
  const rawTotal = Number(nextQ.data?.[0]?.estate_total_tables);
  const total = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : null;

  return (
    <Card>
      <SectionHeader copy={SECTION_COPY.overview.burndown} />
      <CardContent>
        <DataSurface
          result={q}
          skeletonRows={3}
          emptyTitle="No conversions yet"
          emptyDescription="The burn-down starts once conversions land in the audit log."
        >
          {/* The audit projection is SPARSE (zero-conversion days are absent). Gap-fill to a
              dense daily series so the time axis reads honestly and idle stretches show as
              plateaus instead of a smooth interpolated climb. */}
          {(rows) => <BurndownChart rows={rows} total={total} />}
        </DataSurface>
      </CardContent>
    </Card>
  );
}

function BurndownChart({ rows, total }: { rows: readonly BurndownRow[]; total: number | null }) {
  const ui = useChartUITokens();
  const series = burndownSeries(rows, total);
  const hasTotal = typeof total === 'number' && total > 0;

  // One usable point can't draw a line — state the count in words rather than a misleading dot.
  if (series.length < 2) {
    const done = series[0]?.converted ?? 0;
    return (
      <div className="text-sm text-muted-foreground">
        {series.length === 1 ? `${done} converted so far` : 'Not enough points yet.'}
      </div>
    );
  }

  const done = series[series.length - 1].converted;
  const pct = hasTotal ? Math.round((done / total) * 100) : null;
  const left = hasTotal ? Math.max(total - done, 0) : null;

  // With a denominator we burn DOWN (remaining -> 0); without one, fall back to a converted-UP
  // view rather than fabricating a scale. `date` is a 'YYYY-MM-DD' field, so AppKit auto-detects
  // a real time x-axis. The shallow `options` merge replaces the whole yAxis, so we re-supply the
  // themed axis (via useChartUITokens) plus a fixed [0, total] scale — the anchor that makes
  // "how much is left" legible at a glance instead of auto-scaling the descent to fill the plot.
  const yKey = hasTotal ? 'remaining' : 'converted';
  const yName = hasTotal ? 'Tables remaining' : 'Tables converted';

  return (
    <div className="flex flex-col gap-2">
      <AreaChart
        data={series as unknown as Record<string, unknown>[]}
        xKey="date"
        yKey={yKey}
        height={200}
        smooth={false}
        showLegend={false}
        ariaLabel={
          hasTotal
            ? 'Estate burn-down: tables remaining to convert, by day'
            : 'Cumulative tables converted, by day'
        }
        options={{
          // AppKit's default grid.top (10% of a 200px height = 20px) is smaller than the
          // y-axis name's gap + line height, so an `end`-located name clips at the canvas top
          // (the reported cut-off). Re-supply the grid identical to AppKit's default EXCEPT a
          // real pixel top head-room — left/right/bottom stay at the defaults so the x-axis
          // "Date" name and tick spacing render exactly as before; `containLabel` fits labels.
          grid: { left: '10%', right: '10%', top: 36, bottom: '15%', containLabel: true },
          yAxis: {
            type: 'value',
            name: yName,
            // Pin the name to the axis end and left-align it so it starts at the axis line and
            // runs inward (the default centers it over the left edge, overflowing off-canvas).
            nameLocation: 'end',
            nameGap: 14,
            min: 0,
            max: hasTotal ? total : undefined,
            axisLabel: { color: ui.axisLabel },
            axisLine: { lineStyle: { color: ui.grid } },
            axisTick: { lineStyle: { color: ui.grid } },
            splitLine: { lineStyle: { color: ui.grid } },
            nameTextStyle: { color: ui.axisTitle, align: 'left' },
          },
        }}
      />
      <div className="text-xs text-muted-foreground tabular-nums">
        {hasTotal
          ? `${done} of ${total} converted (${pct}%) · ${left} remaining`
          : `${done} converted cumulatively`}
      </div>
    </div>
  );
}

function EffortBands() {
  const q = useMigrationQuery('estate_rollup_by_size_band', {});

  return (
    <Card>
      <SectionHeader copy={SECTION_COPY.overview.effortBands} />
      <CardContent>
        <DataSurface
          result={q}
          skeletonRows={3}
          emptyTitle="No estate rollup yet"
          emptyDescription="Run the profiler to size the estate."
        >
          {(rows) => {
            // Bar width tracks copy SECONDS: est_data_copy_minutes rounds to 0.00 for
            // sub-GB tables (by design), so a minutes-only bar would vanish for a
            // small-table estate. Seconds keeps the relative effort honest.
            const max = Math.max(...rows.map((r) => r.total_copy_seconds), 1);
            return (
              <div className="flex flex-col gap-2.5">
                {rows.map((r) => (
                  <div key={r.size_band} className="flex flex-col gap-1">
                    <div className="flex justify-between text-xs">
                      <span className="text-foreground">{r.size_band}</span>
                      <span className="text-muted-foreground tabular-nums">
                        {r.table_count} tables · {formatMinutes(r.total_copy_seconds / 60)} copy ·{' '}
                        {formatMinutes(r.total_downtime_minutes)} downtime
                      </span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-[var(--brand)]"
                        style={{ width: `${Math.round((r.total_copy_seconds / max) * 100)}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            );
          }}
        </DataSurface>
      </CardContent>
    </Card>
  );
}

const PARALLEL: { key: Workstream; label: string }[] = (
  ['streaming', 'external_writer', 'path_access', 'compat_mode', 'below_floor', 'ownership'] as const
).map((key) => ({ key, label: WORKSTREAM_COPY[key].title }));

function ParallelWork({ origin }: { origin: IssueOrigin }) {
  return (
    <Card>
      <SectionHeader copy={SECTION_COPY.overview.parallelWork} />
      <CardContent>
        <EvidenceDetails layer="workstreams" title={PAGE_COPY['/workstreams'].title}>
          <WorkstreamCounts origin={origin} />
        </EvidenceDetails>
      </CardContent>
    </Card>
  );
}

function WorkstreamCounts({ origin }: { origin: IssueOrigin }) {
  const q = useMigrationQuery('workstream_counts', {});
  return (
    <DataSurface
      result={q}
      skeletonRows={2}
      emptyTitle="Not scanned yet"
      emptyDescription="Run the source scan to populate the workstreams."
    >
      {([counts]) => (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {PARALLEL.map((w) => (
            <Link
              key={w.key}
              to={issueHref(`/workstreams/${w.key}`, origin)}
              className="group flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border p-3 motion-safe:transition-colors hover:border-[var(--brand)]"
            >
              <span className="text-sm text-foreground">{w.label}</span>
              <span className="flex items-center gap-2">
                <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                  {counts[w.key]}
                </span>
                <ArrowRight className="size-3.5 text-muted-foreground motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5" aria-hidden />
              </span>
            </Link>
          ))}
        </div>
      )}
    </DataSurface>
  );
}
