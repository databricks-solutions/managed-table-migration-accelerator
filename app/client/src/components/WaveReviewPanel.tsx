import { useState } from 'react';
import { Link } from 'react-router';
import { AlertDialogCancel, AlertDialogFooter, Button, Checkbox, Input, Label } from '@databricks/appkit-ui/react';
import { BASIS_LABEL, MISSING_LABEL, PERMISSION_STATUS_LABEL } from '../lib/convertAuthority.pure';
import {
  CATALOG_COMMITS_DOC_URL, CROSS_ENGINE_ABAC_DOC_URL, OPEN_APIS_DOC_URL, preconvertReaderWarning,
} from '../lib/compatOpenApis.pure';
import { permissionPreviewPin, type ReviewedWave, type WaveReport, type WaveReview } from '../lib/reviewScope.pure';
import { PRIMER_COPY } from '../lib/sectionCopy';
import { HistoricalGates } from '../pages/overview/HistoricalGates';
import {
  checklistItems, convertGateOutstanding, convertGateReady, NO_ACKS, type GateChecklistInput,
} from './gateChecklist.pure';
import { defaultGateStageId, gateStages, type GateFlowInput, type GateStageId } from './gateFlow.pure';
import { GateFlowRail } from './GateFlowRail';
import { LocationPlanPanel } from './LocationPlanPanel';
import { Primer } from './Primer';
import { WaveConvertRights } from './WaveConvertRights';
import { tableCount, WAVE_REVIEW_COPY as copy } from './waveReviewCopy';

const card = 'space-y-2 rounded-lg border p-3';
const caution = `${card} border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning-foreground)]`;
const links = 'flex flex-wrap gap-x-4 gap-y-2 text-xs font-medium underline underline-offset-2';

function flowFor(review: WaveReview, remaining: number): GateFlowInput {
  const impacts = review.report?.impacts;
  const permission = impacts?.authority;
  const coverage = Object.values(impacts?.freeze.coverage ?? {});
  const ready = review.kind === 'ready';
  const gap = permission?.not_authorized || permission?.unverified;
  const recorded = permission?.actor && permission.total > 0 && !permission.unevaluated
    && !permission.tables.length && permission.total === permission.counts.AUTHORIZED;
  return {
    readinessPassed: ready ? true : review.report?.blockers.length ? false : null,
    ownershipSignal: gap ? 'gap' : recorded ? 'covered' : 'unevaluated',
    permissionNotAuthorized: permission?.not_authorized,
    permissionUnverified: permission?.unverified,
    permissionReadFailed: !recorded,
    freezeState: coverage.includes('UNVERIFIED') ? 'gap' : coverage.length === 3 && !coverage.includes(null) ? 'held' : 'unevaluated',
    isStreaming: review.report?.bucket === 'streaming' || !!impacts?.post_convert.needs_streaming_restart,
    inspectionOnly: !ready, outstandingCount: remaining,
  };
}

function Membership({ review }: { review: ReviewedWave }) {
  const { members, actionable_members: targets } = review.report;
  const selected = new Set(targets.map((m) => m.full_name));
  const excluded = members.filter((m) => !selected.has(m.full_name));
  return <section className={card}>
    <h3 className="font-semibold">{copy.planned}: {tableCount(members.length)}</h3>
    <p>{copy.preview}</p>
    {[{ label: copy.targeted, rows: targets }, { label: copy.excluded, rows: excluded }].map(({ label, rows }) =>
      <div key={label}>
        <h4 className="font-medium">{label}: {tableCount(rows.length)}</h4>
        <ul className="divide-y">
          {rows.map((m) => <li className="flex flex-wrap justify-between gap-x-2 py-1" key={m.full_name}>
            <code>{m.full_name}</code>
            <span className="text-xs text-muted-foreground">{m.eligibility} · {m.state} · {copy.revision}: {m.state_revision ?? copy.unavailable}</span>
          </li>)}
        </ul>
      </div>)}
    <p>{copy.data} {copy.exactPaths}</p>
    <LocationPlanPanel rows={review.locations} />
    <p>{copy.rollback}</p>
    <details className="text-xs">
      <summary className="cursor-pointer font-medium">{copy.detail}</summary>
      <p className="mt-2">{copy.digest}: <code>{review.report.scope_digest}</code></p>
      <p>{copy.pausedDuration}</p>
      {review.members.filter((m) => selected.has(m.full_name)).map((m) => (
        <div key={m.full_name} className="mt-2">
          <code>{m.full_name}</code>
          <p>{copy.copyEstimate}: {m.est_data_copy_minutes ?? copy.unavailable} · {copy.switchEstimate}: {m.est_downtime_minutes ?? copy.unavailable}</p>
          <p>{copy.warehouse}: {m.recommended_warehouse ?? copy.unavailable} · {copy.cores}: {m.recommended_cores ?? copy.unavailable}</p>
        </div>
      ))}
    </details>
  </section>;
}

function CopyText({ text }: { text: string }) {
  const [message, setMessage] = useState<string>(copy.copy);
  async function copyText() {
    try {
      await navigator.clipboard.writeText(text);
      setMessage(copy.copied);
    } catch {
      setMessage(copy.copyFailed);
    }
  }
  return <Button type="button" size="sm" variant="outline" onClick={() => void copyText()}>
    <span role="status">{message}</span>
  </Button>;
}

function Permission({ report }: { report: WaveReport }) {
  const a = report.impacts.authority;
  const canAuthorize = report.verdict === 'NEEDS_PERMISSION' && a.authorize_can_close;
  return <section id="wave-review-permissions" tabIndex={-1} aria-label={copy.rail.permissions} className={card}>
    <h3 className="font-semibold">{copy.identity}: <code>{a.actor ?? copy.unavailable}</code></h3>
    <p>{a.text}</p>
    {!!(a.not_authorized || a.unverified) && <p>{canAuthorize ? copy.authorizeNote : copy.manualNote}</p>}
    {a.tables.map((t) => <div key={t.full_name} className="space-y-1 border-t pt-2">
      <p><code>{t.full_name}</code> · {PERMISSION_STATUS_LABEL[t.status ?? 'NOT_CHECKED']}</p>
      {t.reason && <p>{t.reason}</p>}
      {t.basis && <p>{copy.basis}: {BASIS_LABEL[t.basis] ?? t.basis} {t.basis_via}</p>}
      {!!t.missing.length && <p>{copy.missing}: {t.missing.map((m) => MISSING_LABEL[m] ?? m).join(', ')}</p>}
      {t.grant_requests.map((request) => <div key={request.statement} className="space-y-1">
        <p className="font-medium">{copy.ask}</p>
        <p className="whitespace-pre-wrap">{request.ask_text}</p>
        <code className="block whitespace-pre-wrap text-xs">{request.statement}</code>
        <CopyText text={request.ask_text} />
      </div>)}
    </div>)}
    {a.grant_script && <>
      <pre className="whitespace-pre-wrap rounded-md bg-muted p-2 text-xs">{a.grant_script}</pre>
      <div className="flex flex-wrap items-center gap-3">
        <CopyText text={a.grant_script} />
        <a className="underline" download="convert-grants.sql"
          href={`data:text/plain;charset=utf-8,${encodeURIComponent(a.grant_script)}`}>{copy.download}</a>
      </div>
    </>}
    <Link className="inline-block underline" to="/workstreams/ownership">{canAuthorize ? copy.authorize : copy.permissions}</Link>
  </section>;
}

function Workloads({ review, report }: { review: WaveReview; report: WaveReport }) {
  const { writers, impacts: { freeze } } = report;
  const { streams, compaction_actors, writer_jobs } = freeze.will_freeze;
  const scope = review.kind === 'ready' ? review.scope : [];
  const adhoc = writers.has_adhoc_writer || scope.some((m) => m.has_adhoc_writer);
  const unknown = writers.has_adhoc_writer === null || scope.some((m) => m.has_adhoc_writer === null);
  return <section id="wave-review-freeze" tabIndex={-1} aria-label={copy.affected} className={card}>
    <h3 className="font-semibold">{copy.affected}</h3>
    <h4 className="font-medium">{copy.pause}</h4>
    <div className="flex flex-wrap gap-2 text-xs">
      {(['compaction', 'stream', 'writer'] as const).map((kind) => (
        <span key={kind} className="rounded-md bg-muted px-2 py-1">
          {copy.coverage[kind]}: {freeze.coverage[kind] ?? copy.unavailable}
        </span>
      ))}
    </div>
    <p>{copy.advisory} {copy.stops}</p>
    <p>{copy.writers}</p>
    {adhoc && <p className={caution}>{copy.adhoc}</p>}
    {unknown && <p>{copy.unknownWriter}</p>}
    {streams.length + compaction_actors.length + writer_jobs.length > 0 && <h4 className="font-medium">{copy.workloadList}</h4>}
    {[...compaction_actors, ...streams].map((u) => <div key={JSON.stringify(u)} className="border-t pt-2">
      <p><code>{u.full_name}</code> · {u.title} · {u.target_kind} {u.target_id ?? copy.unknownTarget}</p>
      {u.remediation && <code className="whitespace-pre-wrap text-xs">{u.remediation}</code>}
    </div>)}
    {(writers.jobs.length > 0 || review.kind === 'ready') && <p>{copy.scheduleNote}</p>}
    {writers.jobs.map((j) => <div key={JSON.stringify(j)} className="border-t pt-2">
      <p><code>{j.full_name}</code> · {copy.writerJob}: {j.job_id ?? copy.unknownTarget} · {j.writer_class}</p>
      <p>{copy.jobSchedule}: {j.writer_schedule_verdict ?? copy.unavailable} · {copy.nextWrite}: {j.next_scheduled_write_at ?? copy.unavailable}</p>
      {j.reason && <p>{j.reason}</p>}
    </div>)}
    {review.kind === 'ready' && <p>{copy.groupSchedule}: {review.summary.wave_writer_verdict ?? copy.unavailable}</p>}
    {scope.filter((m) => m.state === 'DRY_RUN_OK' && (m.writer_schedule_verdict || m.writer_schedule_reason || m.next_scheduled_write_at))
      .map((m) => <p key={m.full_name} className="text-xs">
        {copy.tableSchedule}: <code>{m.full_name}</code> · {m.writer_schedule_verdict ?? copy.unavailable} {m.writer_schedule_reason}
        {m.next_scheduled_write_at && <> · {copy.nextWrite}: {m.next_scheduled_write_at}</>}
      </p>)}
    {review.locations.length > 0 && <p>{copy.pauseScope}</p>}
    <div className={links}>
      {review.locations.map((r) => {
        const schema = `${r.catalog}.${r.schema}`;
        return <Link key={schema} to={`/freeze?scope=${encodeURIComponent(schema)}`}>{copy.freeze}: {schema}</Link>;
      })}
      <Link to="/freeze">{copy.paused}</Link>
      <Link to="/workstreams/streaming">{copy.coverage.stream}</Link>
      <Link to="/workstreams/writer_jobs">{copy.coverage.writer}</Link>
    </div>
  </section>;
}

function FollowUp({ report }: { report: WaveReport }) {
  const { external_readers: readers, post_convert: post } = report.impacts;
  const warning = preconvertReaderWarning(readers.undecided.length, readers.fgac_required.length);
  return <section id="wave-review-after" tabIndex={-1} aria-label={copy.after} className={card}>
    <h3 className="font-semibold">{copy.after}</h3>
    <p>{copy.separate}</p>
    {(report.bucket === 'streaming' || post.needs_streaming_restart) && <p className={caution}>{copy.streaming}</p>}
    {post.needs_reshare && <p>{copy.reshare}</p>}
    <h4 className="font-medium">{copy.readers}</h4>
    <p>{copy.readerDecisions(readers.open_apis, readers.compat_on)}</p>
    {warning && <div className={caution}>
      <p>{warning}</p>
      {!!readers.undecided.length && <p>{copy.undecided}: <code>{readers.undecided.join(', ')}</code></p>}
      {!!readers.fgac_required.length && <p>{copy.filtered}: <code>{readers.fgac_required.join(', ')}</code></p>}
    </div>}
    {(post.needs_compat || warning) && <p>{copy.compat}</p>}
    <div className={links}>
      <Link to="/workstreams/compat_mode">{copy.readers}</Link>
      <a href={OPEN_APIS_DOC_URL} target="_blank" rel="noreferrer">{copy.openApis}</a>
      {!!readers.fgac_required.length && <>
        <a href={CROSS_ENGINE_ABAC_DOC_URL} target="_blank" rel="noreferrer">{copy.abac}</a>
        <a href={CATALOG_COMMITS_DOC_URL} target="_blank" rel="noreferrer">{copy.commits}</a>
      </>}
    </div>
  </section>;
}

/** The rail navigates within one scroll surface; it never hides review evidence
 * behind a different tab or a separate confirmation route. */
export function WaveReviewPanel({ review, onReview, onConfirm, onGranted }: {
  review: WaveReview;
  onReview?: () => void;
  onGranted?: () => void;
  onConfirm?: (input: GateChecklistInput) => void;
}) {
  const [typed, setTyped] = useState('');
  const [acknowledged, setAcknowledged] = useState(NO_ACKS);
  const confirmText = review.kind === 'ready' ? copy.type(review.report.wave_id) : '';
  const input = { review, typed, acknowledged, blockedByRun: !onConfirm };
  const { remaining } = convertGateOutstanding(input);
  const flow = flowFor(review, remaining);
  const [active, setActive] = useState(() => defaultGateStageId(flow));
  const { report } = review;
  const history = review.kind === 'ready' ? review.scope.filter((row) => row.blockers) : [];
  const rights = permissionPreviewPin(review);
  function select(id: GateStageId) {
    setActive(id);
    const section = document.getElementById(`wave-review-${id}`);
    section?.focus({ preventScroll: true });
    section?.scrollIntoView({ block: 'start' });
  }
  return <>
    <div className="min-h-0 space-y-3 overflow-y-auto scroll-py-1 p-1 text-sm [overflow-wrap:anywhere]">
      {review.kind === 'inspect' && <section role="alert" className={caution}>
        <h3 className="font-semibold">{copy.inspect}</h3>
        <p>{copy.reasons[review.reason]}</p>
        <div className={links}>
          <Link to="/waves">{copy.reviewPlan}</Link>
          <Link to="/runs">{copy.inspectRuns}</Link>
          <Link to="/overview">{copy.check}</Link>
          <Link to="/runbook">{copy.runbook}</Link>
        </div>
      </section>}
      {report && <>
        <section id="wave-review-readiness" tabIndex={-1} aria-label={copy.rail.readiness} className="space-y-2">
          <p className="font-medium">{copy.group}: <code>{report.wave_id}</code> · {copy.plan}: <code>{report.plan_run_id}</code>
            {report.bucket && <> · {copy.bucket}: {report.bucket}</>}</p>
          {review.kind === 'ready' && <Primer id="convert-gate" title={PRIMER_COPY.convertGate.title}
            toggleLabel={PRIMER_COPY.convertGate.toggle} learnMoreHref="/how-it-works/happy-path">
            {copy.changeReview}
          </Primer>}
          <GateFlowRail stages={gateStages(flow)} activeId={active} onSelect={select} className="review-rail p-1" />
          {review.kind === 'inspect' && report.verdict === 'READY_TO_CONVERT'
            ? <p>{copy.scopeMismatch}</p>
            : <p>{report.why}</p>}
          {report.blockers.map((b) => <div className={caution} key={JSON.stringify(b)}>
            <code>{b.full_name}</code> · {b.blocker_code}
            {b.remediation_statement && <pre className="whitespace-pre-wrap">{b.remediation_statement}</pre>}
          </div>)}
          {history.length > 0 && <div className={caution}>
            <p>Previously recorded blockers can remain in the manifest after a dry run passes.
              The current preflight does not list these blockers. Check each condition before confirming.</p>
            {history.map((row) => <p key={row.full_name}><code>{row.full_name}</code> · {row.blockers}</p>)}
          </div>}
          <HistoricalGates plan={report.plan_run_id} wave={report.wave_id} />
        </section>
        {review.kind === 'ready' ? <Membership review={review} /> : review.locations.length > 0 && <>
          <section className={card}>
            <h3 className="font-semibold">{copy.reviewed}</h3>
            {report.members?.map((m) => <p key={m.full_name}>
              <code>{m.full_name}</code> · {m.eligibility} · {m.state} · {copy.revision}: {m.state_revision ?? copy.unavailable}
            </p>)}
          </section>
          <LocationPlanPanel rows={review.locations} />
        </>}
        <Permission report={report} />
        {rights && <section className={card}>
          <p>{copy.grantScope}</p>
          <WaveConvertRights waveId={rights.wave_id} planRunId={rights.plan_run_id} onGranted={onGranted} />
        </section>}
        <Workloads review={review} report={report} />
        <FollowUp report={report} />
        <section className={caution}>
          <h3 className="font-semibold">{copy.warnings}</h3>
          <ul className="list-disc space-y-1 pl-4">
            {[...report.do_not, ...(report.suggestions ?? [])].map((line) => <li key={line}>{line}</li>)}
          </ul>
          <p>{copy.vacuumWarning}</p>
        </section>
      </>}
      {review.kind === 'ready' ? <section className={card} id="wave-review-convert" tabIndex={-1} aria-label={copy.before}>
        <h3 className="font-semibold">{copy.before}</h3>
        {checklistItems(input).map(({ id, label: topic, detail, done }) => <div key={id} className="flex items-start gap-2">
          <Checkbox id={`ack-${id}`} checked={done} className="mt-1"
            onCheckedChange={(value) => setAcknowledged((old) => ({ ...old, [id]: value === true }))} />
          <Label htmlFor={`ack-${id}`} className="block leading-5"><span className="font-semibold">{topic}. </span>{detail}</Label>
        </div>)}
        <Label id="convert-confirm-label" className="block select-text">{confirmText}</Label>
        <Input id="convert-confirm" aria-labelledby="convert-confirm-label" value={typed} onChange={(e) => setTyped(e.target.value)}
          autoComplete="off" spellCheck={false} autoCapitalize="none" className="font-mono" />
      </section> : <p id="wave-review-convert" tabIndex={-1}>{copy.noOffer}</p>}
    </div>
    <AlertDialogFooter className="items-center">
      {review.kind === 'ready' && <span role="status" className="mr-auto text-xs">{copy.outstanding(remaining)}</span>}
      <AlertDialogCancel>{copy.cancel}</AlertDialogCancel>
      {review.kind === 'ready'
        ? <Button type="button" variant="destructive" disabled={!convertGateReady(input)}
            onClick={() => { if (convertGateReady(input)) onConfirm?.(input); }}>{copy.submit(review.report.actionable_members.length)}</Button>
        : onReview && <Button type="button" variant="outline" onClick={onReview}>{copy.refresh}</Button>}
    </AlertDialogFooter>
  </>;
}
