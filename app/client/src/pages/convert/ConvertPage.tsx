import { useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Button, Card, CardContent, Checkbox, Label, type QueryRegistry } from '@databricks/appkit-ui/react';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { useActiveRuns } from '../../context/ActiveRunsProvider';
import { DataSurface } from '../../components/DataSurface';
import { PagedTable, type Column } from '../../components/PagedTable';
import { JobTriggerDialog } from '../../components/JobTriggerDialog';
import { ConvertGateDialog } from '../../components/ConvertGateDialog';
import { LocationPlanForScope } from '../../components/LocationPlanForScope';
import { WavePicker } from '../../components/WavePicker';
import { BucketPicker } from '../../components/BucketPicker';
import { SchemaPicker } from '../../components/SchemaPicker';
import { SectionHeader } from '../../components/SectionHeader';
import { FOCUS_COPY, SECTION_COPY, dialogProps } from '../../lib/sectionCopy';
import { focusHref } from '../../lib/focus.pure';
import {
  currentPlanId, exactSchemaScope, guidedConvertScope, matchesWaveLink, reviewCount,
} from '../overview/guidedConvertScope.pure';
import { HistoricalGates } from '../overview/HistoricalGates';
import { REVIEW_ENTRY } from '../overview/reviewEntryCopy';
import { CleanupCard } from './CleanupCard';
import { RollbackCard } from './RollbackCard';

type Wave = QueryRegistry['wave_plan_status']['result'][number];

export function ConvertPage() {
  const [query] = useSearchParams();
  return (
    <div className="flex flex-col gap-6">
      <SectionHeader copy={REVIEW_ENTRY.group} variant="inline" className="border-b border-border pb-1.5" />
      <ExpertFinder key={query.toString()} query={query} />
      <SectionHeader copy={SECTION_COPY.convert.rollbackGroup} variant="inline" className="mt-2 border-b border-border pb-1.5" />
      <RollbackCard />
      <SectionHeader copy={SECTION_COPY.convert.cleanupGroup} variant="inline" className="mt-2 border-b border-border pb-1.5" />
      <CleanupCard />
    </div>
  );
}

/** Keep campaign parameters separate from both the finder and the reviewed launch. */
export function SchemaCheck({ schema, onSelect, plan }: {
  schema: string; onSelect: (schema: string) => void; plan: string | null;
}) {
  const [streaming, setStreaming] = useState(false);
  const scope = exactSchemaScope(schema);
  const gates = useMigrationQuery('wave_gate_latest', {});
  const observations = plan && scope && !gates.loading && gates.error === null
    ? gates.data?.filter((r) => r.plan_run_id === plan && r.wave_id === null &&
      r.group_key === scope.label && r.gate_kind === 'CAMPAIGN_GO_NOGO' &&
      r.source === '08_campaign_gate:decide' && r.include_streaming === streaming) : null;
  const past = observations?.length === 1 ? observations[0] : null;
  return (
    <Card>
      <SectionHeader copy={SECTION_COPY.convert.readiness} />
      <CardContent className="flex flex-col gap-3">
        <Field label="target_schema" htmlFor="cp-schema">
          <div className="max-w-md">
            <SchemaPicker id="cp-schema" value={schema} onSelect={onSelect} placeholder="Select a schema…" />
          </div>
        </Field>
        {!plan ? <Link to="/waves" className="underline">Review plan before choosing a schema</Link> : scope ? <>
          <p className="text-sm">{REVIEW_ENTRY.schemaWarning}</p>
          {scope.campaign ? <>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={streaming} onCheckedChange={(v) => setStreaming(v === true)} />
              Include streaming waves in this schema’s verdict
            </label>
            <div>
              <JobTriggerDialog
                key={String(streaming)}
                alias="campaign"
                {...dialogProps(REVIEW_ENTRY.campaign, { scope: scope.label })}
                triggerVariant="secondary"
                notes={`Streaming waves are ${streaming ? 'included in' : 'excluded from'} the verdict.`}
                params={{
                  target_schema: scope.campaign,
                  confirm_compaction_paused: false,
                  include_streaming: streaming,
                }}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              {past?.evaluation_id && past.evaluated_at && past.verdict
                ? `Recorded ${past.verdict} at ${past.evaluated_at} by ${past.source} · ${past.reason ?? ''}`
                : 'Previous campaign result unknown.'} A past result does not approve conversion.
            </p>
          </> : <>
            <p>{REVIEW_ENTRY.campaignUnavailable}</p>
            <JobTriggerDialog alias="dry_run" {...dialogProps(REVIEW_ENTRY.dryRun, { scope: scope.label })}
              params={scope.params} />
          </>}
          <Link className="text-sm underline" to={focusHref(scope.label)}>{FOCUS_COPY.workOnThis} →</Link>
        </> : schema ? <p>Choose an exact catalog.schema to check.</p> : null}
      </CardContent>
    </Card>
  );
}

function ExpertFinder({ query }: { query: URLSearchParams }) {
  const plan = useMigrationQuery('current_plan', {});
  const waves = useMigrationQuery('wave_plan_status', {});
  const current = plan.loading || plan.error !== null ? null : currentPlanId(plan.data);
  const rows = waves.loading || waves.error !== null ? [] : waves.data ?? [];
  const { runs } = useActiveRuns();
  const busy = runs.some((r) => r.alias === 'convert' || r.alias === 'bulk_convert');
  const [schema, setSchema] = useState(query.get('schema') ?? '');
  const [bucket, setBucket] = useState(query.get('bucket') ?? (query.get('streaming') === '1' ? 'streaming' : ''));
  const [link, setLink] = useState(query);
  const [selected, select] = useState<Wave | null>(null);
  const [campaign, setCampaign] = useState<{ schema: string; plan: string | null } | null>(null);
  const campaignCard = useRef<HTMLDivElement>(null);
  const selectionCard = useRef<HTMLDivElement>(null);
  function pickCampaign(schema: string) {
    select(null);
    setCampaign({ schema, plan: current });
  }
  const campaignPlan = current && rows.length && rows.every((w) => w.plan_run_id === current) ? current : null;
  const campaignSchema = campaign?.plan === campaignPlan ? campaign.schema : '';
  const candidates = rows.filter((r) => matchesWaveLink(link, r) && (!schema || r.group_key === schema)
    && (!bucket || r.bucket === bucket));
  const columns: Column<Wave>[] = [
    { key: 'wave', header: 'Wave', render: (w) => <>{w.wave_label} · <code>{w.wave_id}</code></>, copyValue: (w) => w.wave_id },
    { key: 'scope', header: 'Group', render: (w) => w.group_key, copyValue: (w) => w.group_key },
    { key: 'bucket', header: 'Bucket', render: (w) => w.bucket },
    { key: 'state', header: 'Plan state', render: (w) => w.wave_state },
    { key: 'tables', header: 'Planned', render: (w) => w.total_tables },
    { key: 'dry', header: 'Passed dry run', render: (w) => w.dry_run_ok ?? 'Unknown' },
    { key: 'check', header: 'Schema check', render: (w) => exactSchemaScope(w.group_key) ? (
      <Button size="sm" variant="outline" onClick={() => {
        pickCampaign(w.group_key);
        campaignCard.current?.scrollIntoView({ block: 'center' });
      }}>Choose {w.group_key}</Button>
    ) : <Link className="underline" to={`/waves?${new URLSearchParams({ plan: w.plan_run_id, wave: w.wave_id })}`}>Choose a schema</Link> },
    { key: 'select', header: 'Inspect', render: (w) => (
      <Button size="sm" variant="secondary" onClick={() => {
        select(w);
        selectionCard.current?.scrollIntoView({ block: 'center' });
      }}>Select {w.wave_id}</Button>
    ) },
  ];

  return <>
    <div ref={campaignCard}>
      <SchemaCheck key={JSON.stringify([campaignPlan, campaignSchema])} schema={campaignSchema}
        onSelect={pickCampaign} plan={campaignPlan} />
    </div>
    <Card data-tour="convert-scope">
      <SectionHeader copy={REVIEW_ENTRY.finder} />
      <CardContent className="flex flex-col gap-4">
        <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-3">
          <Field label="target_schema" htmlFor="cv-schema">
            <SchemaPicker id="cv-schema" value={schema} onSelect={(v) => { select(null); setSchema(v); }} />
          </Field>
          <Field label="bucket" htmlFor="cv-bucket">
            <BucketPicker id="cv-bucket" value={bucket} planRows={rows} onSelect={(v) => { select(null); setBucket(v); }} />
          </Field>
          <Field label="wave" htmlFor="cv-waves">
            <WavePicker id="cv-waves" value={link.get('wave') ?? ''} onSelect={(option) => {
              select(null);
              setLink(new URLSearchParams(option ? { plan: option.plan_run_id, wave: option.wave_id } : {}));
            }} />
          </Field>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <Field label="recent_write_minutes (read-only)" htmlFor="cv-rwm">
            <output id="cv-rwm" className="text-sm text-muted-foreground">Server default — not sent</output>
          </Field>
          <Button variant="outline" size="sm" onClick={() => {
            select(null); setSchema(''); setBucket(''); setLink(new URLSearchParams());
          }}>Clear filters</Button>
          <Link to="/waves" className="underline">Review plan</Link>
          <Link to="/runs" className="underline">Inspect Activity</Link>
        </div>
        <div ref={selectionCard} data-tour="convert-gate" className="space-y-2">
          <ExpertSelection selected={selected} current={current} rows={rows} candidates={candidates} busy={busy} />
        </div>
      </CardContent>
    </Card>
    <Card data-tour="convert-preview">
      <SectionHeader copy={REVIEW_ENTRY.preview} />
      <CardContent>
        <DataSurface result={waves} emptyTitle="No waves listed" emptyDescription="Inspect the plan before selecting a wave.">
          {() => <PagedTable rows={candidates} columns={columns}
            caption={`${candidates.length} matching wave${candidates.length === 1 ? '' : 's'} · plan ${current ?? 'unknown'}`}
            getRowKey={(r, i) => JSON.stringify([r.plan_run_id, r.wave_id, i])}
            renderExpanded={(r) => <HistoricalGates plan={r.plan_run_id} wave={r.wave_id} />} />}
        </DataSurface>
      </CardContent>
    </Card>
  </>;
}

export function ExpertSelection({ selected, current, rows, candidates, busy }: {
  selected: Wave | null; current: string | null; rows: Wave[]; candidates: Wave[]; busy: boolean;
}) {
  if (!selected && current && candidates.length) {
    return <p>Select a named wave below. Filters alone cannot start a conversion.</p>;
  }
  // Check uniqueness against the *unfiltered* snapshots. A finder must never hide a duplicate.
  const wave = selected && guidedConvertScope(selected, current, rows);
  if (!wave || !candidates.includes(wave)) {
    return <p role="status">Cannot verify this selection in the current plan. Review plan and check Activity.</p>;
  }
  const n = reviewCount(wave);
  const query = new URLSearchParams({ plan: wave.plan_run_id, wave: wave.wave_id });
  return <>
    <p>Plan <code>{wave.plan_run_id}</code> · {wave.group_key} · {wave.bucket} · wave <code>{wave.wave_id}</code></p>
    {wave.bucket === 'streaming' && <p>{REVIEW_ENTRY.streamWarning}</p>}
    {n && !busy ? (
      <ConvertGateDialog key={JSON.stringify([wave.plan_run_id, wave.wave_id, wave.bucket])}
        planRunId={wave.plan_run_id} waveId={wave.wave_id} bucket={wave.bucket} count={n} />
    ) : <p>{busy ? 'Conversion in progress. Inspect Activity.' : 'Review this wave’s checks and follow-up work in the plan.'}</p>}
    <div className="flex flex-wrap gap-3 text-sm">
      <Link className="underline" to={`/waves?${query}`}>Inspect tables and follow-up work</Link>
      {wave.bucket === 'streaming' && (
        <Link className="underline" to={`/workstreams/streaming?${query}`}>Inspect stream stops and restarts</Link>
      )}
      <Link className="underline" to={focusHref(wave.group_key)}>{FOCUS_COPY.workOnThis} →</Link>
    </div>
    <HistoricalGates plan={wave.plan_run_id} wave={wave.wave_id} />
    <LocationPlanForScope waveId={wave.wave_id} title={SECTION_COPY.shared.waveDataMoves.title} />
  </>;
}

function Field({ label, htmlFor, children }: { label: string; htmlFor: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={htmlFor} className="select-text font-mono text-[11px]">{label}</Label>
      {children}
    </div>
  );
}
