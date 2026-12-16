import type { QueryRegistry } from '@databricks/appkit-ui/react';
import {
  Badge,
  Card,
  CardContent,
  cn,
} from '@databricks/appkit-ui/react';
import { PenLine, Snowflake, TriangleAlert } from 'lucide-react';
import { Link } from 'react-router';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { DataSurface } from '../../components/DataSurface';
import { SectionHeader } from '../../components/SectionHeader';
import { DIALOG_COPY, SECTION_COPY, dialogProps } from '../../lib/sectionCopy';
import { JobTriggerDialog } from '../../components/JobTriggerDialog';
import { exactSchemaScope } from '../overview/guidedConvertScope.pure';
import { useIssueOrigin } from '../../hooks/useIssueOrigin';
import { issueHref } from '../../lib/issueOrigin.pure';
import { IssueName, WorkloadInspectionLinks } from './IssueEvidence';
import { distinctTableCount, evidenceKeys, linkedFirst } from './workstreamActions.pure';
import {
  isAdhocWriter,
  verdictBadge,
  writerClassBadge,
  type VerdictTone,
  type WriterClassTone,
} from './writerJobs.pure';

type WriterSourceRow = QueryRegistry['writer_sources']['result'][number];
type FlaggedRow = QueryRegistry['table_manifest_flagged']['result'][number];

/** The exact operator copy for ad-hoc writers — verbatim (Task 4.1 brief). */
const ADHOC_ADVISORY =
  "ad-hoc writes can't be paused — pick an off-peak window; a write during the block window fails and must be retried (no data lost).";

const WRITER_CLASS_TONE: Record<WriterClassTone, string> = {
  info: 'border-[var(--brand)] text-[var(--brand)]',
  warn: 'border-[var(--warning-border)] text-[var(--warning-foreground)]',
  advisory: 'border-border text-muted-foreground',
};

const VERDICT_TONE: Record<VerdictTone, string> = {
  success: 'border-[var(--success-border)] text-[var(--success-foreground)]',
  warn: 'border-[var(--warning-border)] text-[var(--warning-foreground)]',
  danger: 'border-[var(--destructive-border)] text-[var(--destructive-foreground)]',
  muted: 'border-border text-muted-foreground',
};

/** A historical stop check and a schedule prediction are neither live state nor a run receipt. */
export function WriterJobsCockpit() {
  const origin = useIssueOrigin();
  const writersQ = useMigrationQuery('writer_sources', {});
  const flaggedQ = useMigrationQuery('table_manifest_flagged', { workstream: 'writer_jobs' });
  const gateQ = useMigrationQuery('wave_gate_latest', {});
  if (writersQ.loading || gateQ.loading || flaggedQ.loading) {
    return <p role="status">Checking writer records…</p>;
  }
  if (writersQ.error !== null || gateQ.error !== null || flaggedQ.error !== null ||
      !writersQ.data || !gateQ.data || !flaggedQ.data) {
    return <WorkloadInspectionLinks message="Cannot verify workload status. Check the original run." />;
  }
  const checks = gateQ.data.filter((row) => row.gate_kind === 'WRITER_STOP_COVERAGE');

  // Attributed writer jobs, grouped by the table they write (detail table is scoped by full_name).
  const bySource = new Map<string, WriterSourceRow[]>();
  for (const r of writersQ.data) {
    const list = bySource.get(r.full_name) ?? [];
    list.push(r);
    bySource.set(r.full_name, list);
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="space-y-2 rounded-lg border p-3 text-sm">
        <p>Schedules are advisory. A restored schedule does not prove a run started. Check each shared writer and stream in its
          owning workspace. Keep previously paused schedules paused.</p>
        <WorkloadInspectionLinks />
        {checks.length ? (
          <details>
            <summary className="cursor-pointer">Past writer stop checks by wave</summary>
            <ul className="space-y-1 pt-2 text-xs">
              {checks.map((r) => (
                <li key={r.evaluation_id}>
                  Plan <code>{r.plan_run_id || 'unknown'}</code> · Wave <code>{r.wave_id || 'unknown'}</code>
                  {' · '}{r.source === '04_convert' ? 'Execution' : 'Advisory check'}: {r.verdict || 'Unknown'}
                  {' · '}{r.evaluated_at || 'Time unknown'}{r.reason ? ` · ${r.reason}` : ''}
                </li>
              ))}
            </ul>
          </details>
        ) : <p>No past writer stop checks listed. Verify triggers and active runs before conversion.</p>}
      </div>

      <Card>
        <SectionHeader
          copy={SECTION_COPY.workstreams.writerJobs}
          title={
            <span className="inline-flex items-center gap-2">
              <PenLine className="size-5 text-[var(--brand)]" aria-hidden />
              {SECTION_COPY.workstreams.writerJobs.title}
            </span>
          }
        />
        <CardContent>
          <DataSurface
            result={flaggedQ}
            skeletonRows={3}
            emptyTitle="No writer signals listed"
            emptyDescription="The assessment may be incomplete. Check schedules and active writers with the workload owners."
          >
            {(rows) => (
              <div className="flex flex-col gap-4">
                <WriterFreezeAction rows={rows} />
                <p className="text-sm">Distinct tables: {distinctTableCount(rows)}. A shared job can appear under multiple tables.</p>
                {linkedFirst(rows, origin.table).map((row, i) => (
                  <WriterTableCard key={JSON.stringify([row.full_name, i])} row={row} sources={bySource.get(row.full_name) ?? []} />
                ))}
              </div>
            )}
          </DataSurface>
        </CardContent>
      </Card>
    </div>
  );
}

/** 03c previews the entire schema, not just the writer-flagged tables in this list. */
function WriterFreezeAction({ rows }: { rows: readonly FlaggedRow[] }) {
  const origin = useIssueOrigin();
  const [first] = rows;
  const scope = first?.catalog && first.schema && exactSchemaScope(`${first.catalog}.${first.schema}`);
  if (!scope || !rows.every((r) => r.catalog === first.catalog && r.schema === first.schema &&
      r.table_name && r.full_name === `${scope.label}.${r.table_name}`)) {
    return <p className="text-sm">Preview requires one identifiable schema. <Link className="underline" to={issueHref('/freeze', origin)}>Inspect workloads</Link></p>;
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-3">
      <p className="text-sm">Preview only for the whole schema <code>{scope.label}</code>, including streams,
        maintenance and schema-wide Predictive Optimization. This records a plan without pausing workloads.
        A separate pause can cancel active runs of writer jobs.</p>
      <JobTriggerDialog
        alias="freeze"
        {...dialogProps(DIALOG_COPY.writerFreezePlan, { scope: scope.label })}
        icon={<Snowflake className="size-4" aria-hidden />}
        triggerVariant="outline"
        triggerSize="sm"
        params={{ target_schema: scope.label, confirm_execute: false }}
      />
    </div>
  );
}

/** One writer-flagged table: its schedule verdict, class chips, attributed jobs, and — when it has
 *  an ad-hoc writer — the honest off-peak advisory. */
function WriterTableCard({ row, sources }: { row: FlaggedRow; sources: WriterSourceRow[] }) {
  const verdict = row.writer_schedule_verdict === 'SAFE_NOW'
    ? { label: 'No conflict predicted at scan time', tone: 'muted' as const }
    : verdictBadge(row.writer_schedule_verdict);
  // The class set from the manifest CSV drives the table-level chips; the writer_sources rows carry
  // the attributed entities. Split writers into pausable (job) vs ad-hoc for the advisory.
  const classes = (row.writer_classes ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  const adhocSources = sources.filter((s) => isAdhocWriter(s.writer_class));
  const jobSources = sources.filter((s) => !isAdhocWriter(s.writer_class));
  // has_adhoc_writer is boolean|null after coerceQueryBooleans (null preserved). Treat any ad-hoc
  // evidence — the manifest flag OR an ad-hoc class/source — as reason to show the advisory.
  const hasAdhoc =
    row.has_adhoc_writer === true || adhocSources.length > 0 || classes.some(isAdhocWriter);

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <span className="break-all font-mono text-sm font-semibold text-foreground"><IssueName name={row.full_name} /></span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" className={cn('text-[10px]', VERDICT_TONE[verdict.tone])}>
              {verdict.label}
            </Badge>
            {row.size_band ? (
              <Badge variant="secondary" className="text-[10px]">
                {row.size_band}
              </Badge>
            ) : null}
          </div>
          {row.writer_schedule_reason ? (
            <span className="text-xs text-muted-foreground">{row.writer_schedule_reason}</span>
          ) : null}
        </div>
        {classes.length ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {classes.map((c) => {
              const b = writerClassBadge(c);
              return (
                <Badge key={c} variant="outline" className={cn('text-[10px]', WRITER_CLASS_TONE[b.tone])}>
                  {b.label}
                </Badge>
              );
            })}
          </div>
        ) : null}
      </div>

      {jobSources.length ? (
        <div className="flex flex-col gap-1">
          <span className="text-[10px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
            Writer source records ({jobSources.length})
          </span>
          <ul className="flex flex-col gap-1 text-[11px]">
            {evidenceKeys(jobSources).map(({ key, value: s }) => {
              const b = writerClassBadge(s.writer_class);
              return (
                <li key={key} className="flex items-center gap-2">
                  <Badge variant="outline" className={cn('text-[9px]', WRITER_CLASS_TONE[b.tone])}>
                    {b.label}
                  </Badge>
                  <span className="font-mono text-muted-foreground">
                    {s.entity_type ? `${s.entity_type} ` : ''}
                    {s.entity_id || '—'}
                  </span>
                  {s.confidence ? (
                    <Badge variant="secondary" className="text-[9px]">
                      {s.confidence}
                    </Badge>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : <p className="text-sm">No job source listed. Check writer identity and activity with the owner.</p>}

      {hasAdhoc ? (
        <div className="rounded-md border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-[var(--warning-foreground)]">
          <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.1em]">
            <TriangleAlert className="size-4" aria-hidden />
            Ad-hoc writers — can’t be paused
          </div>
          <p className="mt-1.5 text-xs">{ADHOC_ADVISORY}</p>
          <p className="mt-1.5 text-xs">
            This advice applies to the failed write only. Do not repeat an interrupted conversion.
            Inspect the original run.
          </p>
          {adhocSources.length ? (
            <ul className="mt-2 flex max-h-32 flex-col gap-0.5 overflow-y-auto font-mono text-[11px]">
              {evidenceKeys(adhocSources).map(({ key, value: s }) => (
                <li key={key}>
                  {writerClassBadge(s.writer_class).label}
                  {s.entity_id ? ` · ${s.entity_id}` : ''}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
