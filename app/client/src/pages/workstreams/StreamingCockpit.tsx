import { useEffect, useId, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { sql } from '@databricks/appkit-ui/js';
import { Badge, Button, Card, CardContent, type QueryRegistry } from '@databricks/appkit-ui/react';
import { Radio } from 'lucide-react';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { useIssueOrigin } from '../../hooks/useIssueOrigin';
import { issueHref } from '../../lib/issueOrigin.pure';
import { useActiveRuns } from '../../context/ActiveRunsProvider';
import { useCatalog } from '../../context/CatalogProvider';
import { DataSurface } from '../../components/DataSurface';
import { SectionHeader } from '../../components/SectionHeader';
import { SECTION_COPY, dialogProps } from '../../lib/sectionCopy';
import { finishScope } from '../../lib/finishScope.pure';
import { ConvertGateDialog } from '../../components/ConvertGateDialog';
import { JobTriggerDialog } from '../../components/JobTriggerDialog';
import { LocationPlanForScope } from '../../components/LocationPlanForScope';
import { ledgerWorker, OP_LABELS } from '../../components/appliedFreeze.pure';
import { WorkerLink } from '../../components/WorkloadNotice';
import { WORKLOAD_COPY as copy } from '../../components/workloadCopy';
import { streamingWorkloads } from './streamingCockpit.pure';
import { actionKindLabel } from '../overview/actionCopy.pure';
import {
  currentPlanId, guidedConvertScope, matchesWaveLink, memberScopes, reviewCount,
} from '../overview/guidedConvertScope.pure';
import { count } from '../overview/remainingWork.pure';
import { HistoricalGates } from '../overview/HistoricalGates';
import { IssueName, WorkloadInspectionLinks } from './IssueEvidence';
import { REVIEW_ENTRY } from '../overview/reviewEntryCopy';

type StreamingWave = QueryRegistry['streaming_waves']['result'][number];
type Wave = QueryRegistry['wave_plan_status']['result'][number];

const unavailable = `${copy.unavailable}. Check the wave and original run before another action.`;

export function StreamingCockpit() {
  const [query] = useSearchParams();
  const origin = useIssueOrigin();
  const waves = useMigrationQuery('streaming_waves', {});
  const plan = useMigrationQuery('current_plan', {});
  const summaries = useMigrationQuery('wave_plan_status', {});
  const current = currentPlanId(plan.data);
  const failed = [plan, summaries, waves].some((r) => r.error !== null || (!r.loading && !Array.isArray(r.data)));
  return (
    <Card>
      <SectionHeader copy={REVIEW_ENTRY.streaming} icon={<Radio className="size-5" aria-hidden />} />
      <CardContent className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap gap-3 text-sm">
          <Link className="underline" to={issueHref('/waves', origin)}>Review plan</Link>
          <Link className="underline" to={issueHref('/freeze', origin)}>{copy.inspectLink}</Link>
          <Link className="underline" to={issueHref('/runs', origin)}>Inspect Activity</Link>
          <Link className="underline" to={issueHref('/workstreams/streaming', origin)}>All streaming waves</Link>
        </div>
        {failed ? <p role="status">{unavailable}</p>
          : plan.loading || summaries.loading ? <p role="status">Checking the streaming plan…</p>
          : (
            <DataSurface result={waves} skeletonRows={2} emptyTitle="No streaming waves listed"
              emptyDescription="Check the plan and inspect outstanding workload actions.">
              {(rows) => current && summaries.data && !waves.loading
                ? <StreamFinder key={JSON.stringify([query.toString(), current])}
                    query={query} rows={rows} current={current} summaries={summaries.data} />
                : <WorkloadInspectionLinks message={unavailable} />}
            </DataSurface>
          )}
      </CardContent>
    </Card>
  );
}

/** A URL may locate a wave but only a click on its name selects it. A streaming_waves row
 * can be filtered by schema, so compare it with the entire wave before exposing any jobs. */
function StreamFinder({ rows, summaries, current, query }: {
  rows: StreamingWave[]; summaries: Wave[]; current: string | null; query: URLSearchParams;
}) {
  const [selected, setSelected] = useState<StreamingWave | null>(null);
  const listId = useId();
  const highlight = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // A slow deep link must not steal focus once the operator has started navigating.
    if (!query.has('wave') || !highlight.current) return;
    if (document.activeElement !== document.body && document.activeElement?.id !== 'page-content') return;
    highlight.current.focus({ preventScroll: true });
    highlight.current.scrollIntoView({ block: 'center' });
  }, [query]);
  const matches = rows.filter((w) => matchesWaveLink(query, w));
  if (!matches.length) return <p role="status">Cannot find this streaming wave in the current plan. Review plan.</p>;
  return (
    <div className="space-y-4">
      {!selected && <p className="text-sm">{REVIEW_ENTRY.streamWarning}</p>}
      {matches.map((w, i) => {
        const panel = `${listId}-${i}`;
        const open = selected?.plan_run_id === w.plan_run_id && selected.wave_id === w.wave_id &&
          selected.group_key === w.group_key;
        const unique = open && matches.filter((r) => r.plan_run_id === w.plan_run_id && r.wave_id === w.wave_id).length === 1;
        const wave = unique && guidedConvertScope({ ...selected, bucket: 'streaming' }, current, summaries);
        const consistent = wave && count(w.total) === count(wave.total_tables)
          && count(w.converting) === 0 && count(w.dry_run_ok) === count(wave.dry_run_ok)
          && count(w.validated) === count(wave.validated) && count(wave.converted) !== null
          && count(wave.converted_external) !== null && count(w.converted) === Number(wave.converted) + Number(wave.converted_external);
        return (
          <div key={JSON.stringify([w.plan_run_id, w.wave_id, i])} id={`wave-${w.wave_id}`}
            ref={matches.length === 1 ? highlight : undefined} tabIndex={-1} role="group" aria-labelledby={`${panel}-label`}
            className="min-w-0 space-y-3 rounded-lg border p-3 sm:p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p id={`${panel}-label`} className="font-medium">{w.wave_label} · {w.group_key}</p>
                <p className="text-xs">Plan <code>{w.plan_run_id}</code> · {w.total} streaming table{count(w.total) === 1 ? '' : 's'}</p>
              </div>
              <Button size="sm" variant="secondary" className="review-trigger" aria-expanded={open}
                aria-controls={panel} onClick={() => setSelected(open ? null : w)}>
                {open ? 'Close' : 'Select'} streaming wave {w.wave_id}
              </Button>
            </div>
            <div id={panel} hidden={!open}>
              {open && (wave && consistent ? <StreamingDetails wave={wave} /> : <WorkloadInspectionLinks message={unavailable} />)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function StreamingDetails({ wave }: { wave: Wave }) {
  const origin = useIssueOrigin();
  const members = useMigrationQuery('wave_members', { wave_id: sql.string(wave.wave_id) });
  const streams = useMigrationQuery('streaming_plan', {});
  const actions = useMigrationQuery('action_queue_open', {});
  const ledger = useMigrationQuery('freeze_ledger_open', {});
  const { runs } = useActiveRuns();
  const workspace = useCatalog();
  const pin = finishScope({ planRunId: wave.plan_run_id, waveId: wave.wave_id });
  if (members.loading || streams.loading || actions.loading || ledger.loading) {
    return <p role="status">Checking streaming membership and workload records…</p>;
  }
  const scopes = members.error === null && memberScopes(wave, members.data);
  if (wave.bucket !== 'streaming' || !scopes || !scopes.length || !members.data || pin.grain !== 'wave' ||
      streams.error !== null || actions.error !== null || ledger.error !== null ||
      !streams.data || !actions.data || !ledger.data) {
    return <WorkloadInspectionLinks message={unavailable} />;
  }
  const active = members.data.filter((m) => m.state !== 'DROPPED');
  const work = streamingWorkloads(active, streams.data, actions.data, ledger.data);
  if (!work) return <WorkloadInspectionLinks message={unavailable} />;
  const validate = new Set(active.filter((m) => m.state === 'CONVERTED').map((m) => `${m.catalog}.${m.schema}`));
  const converted = active.every((m) => ['CONVERTED', 'VALIDATED', 'CONVERTED_EXTERNAL', 'CLEANED'].includes(m.state));
  const n = reviewCount(wave);
  const busy = runs.some((r) => r.alias === 'convert' || r.alias === 'bulk_convert');
  const url = new URLSearchParams({ plan: wave.plan_run_id, wave: wave.wave_id });
  return (
    <div className="space-y-3 border-t pt-3 text-sm">
      <p>Check the schema → Pause streams → Check permissions → Review conversion → Validate → Restart and verify</p>
      <p role="status">{wave.dry_run_ok} passed a dry run · {wave.converted} converted · {wave.validated} validated.</p>
      <div className="space-y-2 rounded-md border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-[var(--warning-foreground)]">
        <strong>{copy.restart}</strong>
        <p>{REVIEW_ENTRY.streamWarning} A restored schedule does not prove a run started.
          Check the new run or pipeline update for each affected stream, even after validation.</p>
        <p>For pending, failed or timed-out operations, inspect the original worker and live state.
          Do not repeat a pause or restart.</p>
        <WorkloadInspectionLinks />
      </div>
      <HistoricalGates plan={wave.plan_run_id} wave={wave.wave_id} />
      <div className="space-y-2 [overflow-wrap:anywhere]">
        <p>Recorded work for these tables and schemas, including earlier plans. Empty lists do not prove a restart.</p>
        {work.ledger.length > 0 && (
          <ul className="max-h-48 space-y-2 overflow-y-auto" aria-label="Workload records" tabIndex={0}>
            {work.ledger.map((r) => {
              const worker = r.display === 'unknown' ? null : ledgerWorker(r, workspace);
              return (
                <li key={JSON.stringify([r.ledger_key, r.freeze_run_id, r.status, r.updated_at])}>
                  <Badge variant="outline">{copy.status[r.display]}</Badge>{' '}
                  <code>{r.scope === 'SCHEMA' ? `${r.catalog}.${r.schema}` : <IssueName name={r.full_name} />}</code>
                  {' · '}{OP_LABELS[r.op_kind] ?? 'Unknown operation'} {r.target_id}
                  {r.prior_pause_status && <> · Prior setting: {r.prior_pause_status}</>}
                  {r.plan_run_id && <> · Plan <code>{r.plan_run_id}</code></>}
                  {r.wave_id && <> · Wave <code>{r.wave_id}</code></>}
                  {' · '}{r.updated_at ? <time>{r.updated_at}</time> : 'Time unknown'}
                  {worker && <> · <WorkerLink run={worker} /></>}
                </li>
              );
            })}
          </ul>
        )}
        {work.actions.length > 0 && (
          <div>
            <p className="font-medium">{copy.queue.title}: {work.actions.length}</p>
            <ul className="max-h-48 space-y-1 overflow-y-auto" aria-label={copy.queue.title} tabIndex={0}>
              {work.actions.map((a) => (
                <li key={a.action_key}>
                  <Badge variant="outline">{actionKindLabel(a.action_kind)}</Badge>{' '}
                  {a.scope === 'SCHEMA' ? <>Schema-wide Predictive Optimization · <code>{a.catalog}.{a.schema}</code></>
                    : <><code><IssueName name={a.full_name} /></code> · {a.target_id ? `${a.target_kind} ${a.target_id}` : 'Unattributed'}</>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {work.streams.length ? (
          <ul className="max-h-40 space-y-1 overflow-y-auto" aria-label="Stream records" tabIndex={0}>
            {work.streams.map((s, i) => (
              <li key={JSON.stringify([s.full_name, s.type, s.job_or_pipeline_id, s.role, i])}>
                <code><IssueName name={s.full_name} /></code> · {s.role} · {s.manual ? 'Unattributed — coordinate manually with the owner'
                  : `${s.type} ${s.job_or_pipeline_id}`}
              </li>
            ))}
          </ul>
        ) : <p>No stream records listed. Identify affected readers and writers with their owners.</p>}
        <p>Preview shared workloads beyond this wave. Forward restoration preserves earlier pauses.
          Maintenance-only jobs may remain paused if all dependent tables migrated and use Predictive Optimization.
          Never retire a shared writer or stream as maintenance. {copy.rollback}</p>
      </div>
      {(!converted || validate.size > 0) && <>
        <p>{REVIEW_ENTRY.schemaWarning} Choose one schema at a time.</p>
        {scopes.map((scope) => (
          <div key={scope.label} className="flex flex-wrap gap-2">
            {!converted && <JobTriggerDialog alias="dry_run" triggerSize="sm"
              {...dialogProps(REVIEW_ENTRY.dryRun, { scope: scope.label })} params={scope.params} />}
            {validate.has(scope.label) && <JobTriggerDialog alias="validate" triggerSize="sm"
              {...dialogProps(REVIEW_ENTRY.validate, { scope: scope.label })} params={scope.params} />}
          </div>
        ))}
      </>}
      {busy && <Link className="underline" to={issueHref('/runs', origin)}>Conversion in progress. Inspect Activity</Link>}
      {!busy && !converted && n && (
        <ConvertGateDialog planRunId={wave.plan_run_id} waveId={wave.wave_id} bucket="streaming" count={n} triggerSize="sm" />
      )}
      {converted && (
        <div className="flex flex-wrap gap-2">
          <JobTriggerDialog alias="unfreeze_verify" triggerSize="sm" triggerVariant="outline"
            {...dialogProps(REVIEW_ENTRY.restartPreview, { scope: pin.label })}
            params={{ ...pin.params, confirm_execute: false }} />
          <JobTriggerDialog alias="unfreeze_verify" triggerSize="sm" confirmText={wave.wave_id}
            {...dialogProps(REVIEW_ENTRY.restart, { scope: pin.label })}
            params={{ ...pin.params, confirm_execute: true }} />
        </div>
      )}
      <Link to={issueHref(`/waves?${url}`, origin)} className="underline">Inspect wave and follow-up work</Link>
      <LocationPlanForScope waveId={wave.wave_id} title={SECTION_COPY.shared.waveDataMoves.title} />
    </div>
  );
}
