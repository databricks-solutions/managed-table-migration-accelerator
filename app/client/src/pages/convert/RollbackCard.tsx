import { memo, useState } from 'react';
import { Link, useLocation } from 'react-router';
import {
  AlertDialog, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger, Button, Card, CardContent, Input, Label, Spinner,
} from '@databricks/appkit-ui/react';
import { ReviewDialogContent } from '../../components/JobTriggerDialog';
import { SectionHeader } from '../../components/SectionHeader';
import { TablePicker } from '../../components/TablePicker';
import { useActiveRuns } from '../../context/ActiveRunsProvider';
import { useCatalog } from '../../context/CatalogProvider';
import { useJobTrigger, type TriggerPhase } from '../../hooks/useJobTrigger';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { useRollbackImpact } from '../../hooks/useRollbackImpact';
import { jobRunUrl } from '../../lib/readiness.pure';
import { SECTION_COPY, tableCount, TRIGGER_COPY } from '../../lib/sectionCopy';
import {
  dispositions, rollbackParams, rollbackSelector, rollbackTarget, utcTime,
  type Approval, type RecoveryReview, type RollbackSelector,
} from './recoveryReview.pure';
import { rollbackCopy as copy } from './rollbackCopy';

type Candidate = { full_name: string; conversion_cycle_id: string; uc_table_id: string };

function utc(value: string | null) {
  return utcTime(value)?.replace('T', ' ').replace('Z', ' UTC') ?? 'Unknown';
}

export function RollbackCard() {
  const location = useLocation();
  const { user, workspaceHost, workspaceId, catalog, schema, refreshToken } = useCatalog();
  const context = JSON.stringify([location.key, catalog, schema, user, workspaceHost, workspaceId, refreshToken]);
  // A link is a visual cue only. Navigation and refresh discard any prior selection.
  return <Picker key={context} highlight={new URLSearchParams(location.search).get('table')} />;
}

function Picker({ highlight }: { highlight: string | null }) {
  const q = useMigrationQuery('rollback_candidates', {});
  const [table, setTable] = useState('');
  const [plan, setPlan] = useState('');
  const [wave, setWave] = useState('');
  const { runs, isActive } = useActiveRuns();
  const job = useJobTrigger();
  const busy = (runs.length > 0 || isActive('rollback')) && job.phase.status === 'idle';
  const error = q.error != null || q.errorCode != null;
  const loading = !error && (q.loading || !q.data);
  const rows = loading || error ? [] : q.data ?? [];
  const options = rows.map((r) => ({
    full_name: r.full_name, keywords: [r.catalog, r.schema, r.table_name],
    secondary: `${r.full_name === highlight ? 'Linked table · ' : ''}${r.state} · Rollback deadline: ${utc(r.deadline_at)}`,
  }));
  const matches = table ? rows.filter((r) => r.full_name === table) : [];
  const candidate = matches.length === 1 ? matches[0] : undefined;
  const byWave = !!(plan || wave);
  // The discovery query has no historical IDs. Never source them from wave_plan.
  const selector = table
    ? !byWave && candidate ? rollbackSelector({ full_name: table }) : null
    : rollbackSelector({ plan_run_id: plan, wave_id: wave });

  return (
    <Card>
      <SectionHeader copy={SECTION_COPY.convert.rollback} />
      <CardContent className="min-w-0 space-y-3 text-sm [overflow-wrap:anywhere]">
        <p>{copy.target}</p>
        {highlight && <p>Linked table: <mark className="bg-muted font-mono text-foreground">{highlight}</mark> · Highlight only</p>}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="min-w-0 space-y-2">
            <Label htmlFor="rb-table">One table</Label>
            <TablePicker id="rb-table" value={table} options={options} onSelect={(o) => setTable(o?.full_name ?? '')}
              loading={loading} error={error} disabled={byWave} disabledHint="Clear both IDs to pick a table"
              placeholder="Search converted tables…" emptyLabel="No rollback candidates listed" />
            <p role="status" className="text-xs text-muted-foreground">{error ? copy.tableError : copy.discovery}</p>
          </div>
          <div className="space-y-2">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="rb-plan">Original plan ID</Label>
                <Input id="rb-plan" autoComplete="off" disabled={!!table} value={plan} onChange={(e) => setPlan(e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="rb-wave">Original wave ID</Label>
                <Input id="rb-wave" autoComplete="off" disabled={!!table} value={wave} onChange={(e) => setWave(e.target.value)} />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">{copy.history}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {selector && !busy
            ? <ReviewDialog key={JSON.stringify([selector, candidate?.conversion_cycle_id, candidate?.uc_table_id])}
                selector={selector} candidate={candidate} job={job} />
            : <Button type="button" variant="outline" className="review-trigger" disabled>{copy.review}</Button>}
          {(table || byWave) && <Button type="button" variant="ghost" onClick={() => {
            setTable(''); setPlan(''); setWave('');
          }}>Clear selection</Button>}
          {busy && <p role="status">{TRIGGER_COPY.active} <Link className="underline" to="/runs">{TRIGGER_COPY.inspect}</Link></p>}
          {byWave && !selector && <p role="status">Enter both exact IDs without spaces or lists.</p>}
        </div>
        <Inspection />
      </CardContent>
    </Card>
  );
}

function ReviewDialog({ selector, candidate, job }: {
  selector: RollbackSelector; candidate?: Candidate; job: ReturnType<typeof useJobTrigger>;
}) {
  const { state, open, confirm } = useRollbackImpact(selector);
  const submitting = job.phase.status === 'submitting';
  async function submit(approval: Approval) {
    await confirm(approval, job.trigger);
  }
  return (
    <AlertDialog open={!!state} onOpenChange={(next) => {
      if (submitting) return;
      open(next);
      if (!next) job.reset();
    }}>
      <AlertDialogTrigger asChild><Button type="button" variant="outline" className="review-trigger">{copy.review}</Button></AlertDialogTrigger>
      {state && (
        <ReviewDialogContent className="sm:max-w-3xl"
          onEscapeKeyDown={(e) => { if (submitting) e.preventDefault(); }}>
          <AlertDialogHeader>
            <AlertDialogTitle tabIndex={-1}>{copy.review}</AlertDialogTitle>
            <AlertDialogDescription>{copy.reviewNote}</AlertDialogDescription>
          </AlertDialogHeader>
          {job.phase.status !== 'idle' ? <Submission phase={job.phase} />
            : state.status === 'ready' ? <RollbackReview key={state.generation} review={state.review} candidate={candidate}
                onConfirm={(input) => void submit(input)} />
            : <>
                <div className="min-h-0 overflow-y-auto text-sm" role="status">
                  {state.status === 'invalid' ? <p>{copy.invalid} <Link className="underline" to="/runs">{TRIGGER_COPY.inspect}</Link></p>
                    : <p className="flex items-center gap-2"><Spinner aria-hidden />{state.status === 'loading' ? copy.loading : copy.checking}</p>}
                </div>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  {state.status === 'invalid' && <Button type="button" onClick={() => open(true)}>Review updated impact</Button>}
                </AlertDialogFooter>
              </>}
        </ReviewDialogContent>
      )}
    </AlertDialog>
  );
}

/** Mounted for one read only. A clock refresh also discards the typed fields. */
export function RollbackReview({ review, candidate, onConfirm }: {
  review: RecoveryReview; candidate?: Candidate; onConfirm: (input: Approval) => void;
}) {
  const [reason, setReason] = useState('');
  const [typed, setTyped] = useState('');
  const { selector, members, complete, counts } = review;
  const target = rollbackTarget(selector);
  const changed = 'full_name' in selector && !!members.length && (
    candidate?.full_name !== selector.full_name || candidate.conversion_cycle_id !== members[0].conversion_cycle_id ||
    candidate.uc_table_id !== members[0].uc_table_id
  );
  const offer = !!review.digest && !changed;
  return <>
    <div className="min-h-0 space-y-3 overflow-y-auto p-1 text-sm [overflow-wrap:anywhere]">
      <div role="status" className="space-y-1">
        <p>{'full_name' in selector ? 'Table' : 'Original plan / wave'}: <code>{target}</code></p>
        <p className="font-medium">{complete ? `Complete · ${members.length} reviewed · ${counts.ELIGIBLE} eligible` : 'Incomplete review'}</p>
        {complete && <p className="text-xs">{dispositions.map((d) => `${d}: ${counts[d]}`).join(' · ')}</p>}
        {review.reason && <p>{review.reason}</p>}
        {!offer && !review.reason && <p>{changed ? copy.changed : copy.unsupported}</p>}
      </div>
      <p>{copy.timing} {copy.gap}</p>
      {!!members.length && <ReviewedTables members={members} />}
      {offer ? <>
        <p>{copy.impact}</p>
        <p>{copy.pause} {copy.verify}</p>
        <Label htmlFor="rb-reason">Reason (saved in the audit record)</Label>
        <Input id="rb-reason" autoComplete="off" value={reason} onChange={(e) => setReason(e.target.value)} />
        <Label htmlFor="rb-typed" className="block">Type <code>{target}</code> to confirm</Label>
        <Input id="rb-typed" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
      </> : <Inspection />}
    </div>
    <AlertDialogFooter>
      <AlertDialogCancel>Cancel</AlertDialogCancel>
      {offer && <Button type="button" variant="destructive" disabled={!rollbackParams(review, { typed, reason })}
        onClick={() => onConfirm({ typed, reason })}>Roll back {tableCount(counts.ELIGIBLE)}</Button>}
    </AlertDialogFooter>
  </>;
}

// A historical review may contain 10,000 rows. Typing the reason or target
// must not reformat every timestamp and rebuild every row on each keystroke.
const ReviewedTables = memo(function ReviewedTables({ members }: Pick<RecoveryReview, 'members'>) {
  return (
    <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded border border-border px-3 text-xs"
      aria-label="Reviewed tables" tabIndex={0}>
      {members.map((m) => <li key={m.full_name} className="space-y-1 py-2">
        <p className="font-medium"><code>{m.full_name}</code> · {m.state} · {m.disposition} · {m.reason}</p>
        <p>Evaluated: {utc(m.evaluated_at)}</p>
        <p>Rollback before: {utc(m.rollback_deadline)}</p>
        <p>Cleanup after: {utc(m.cleanup_deadline)}</p>
        <details>
          <summary className="cursor-pointer">Cycle, object and revision</summary>
          <p>Cycle: {m.conversion_cycle_id ?? 'Unknown'} · Unity Catalog object: {m.uc_table_id ?? 'Unknown'}</p>
          <p>Revision: {m.state_revision} · Operation: {m.operation_id ?? 'None recorded'}</p>
          <p>UTC microseconds · Rollback: {m.rollback_deadline_us ?? 'Unknown'} · Cleanup: {m.cleanup_deadline_us ?? 'Unknown'}</p>
        </details>
      </li>)}
    </ul>
  );
});

function Inspection() {
  return (
    <details className="space-y-2 text-sm">
      <summary className="cursor-pointer font-medium">{copy.inspect}</summary>
      <ol className="list-decimal space-y-2 pl-5">{copy.inspection.map((step) => <li key={step}>{step}</li>)}</ol>
      <ul className="list-disc space-y-1 pl-5">{copy.effects.map((effect) => <li key={effect}>{effect}</li>)}</ul>
      <div className="flex flex-wrap gap-3 underline">
        <Link to="/runs">{TRIGGER_COPY.inspect}</Link>
        <Link to="/freeze">Check workloads</Link>
        <a href={copy.inspectGuide} target="_blank" rel="noreferrer">Inspection guide</a>
        <a href={copy.recoveryGuide} target="_blank" rel="noreferrer">Recovery procedure</a>
      </div>
    </details>
  );
}

function Submission({ phase }: { phase: Exclude<TriggerPhase, { status: 'idle' }> }) {
  const { workspaceHost } = useCatalog();
  const run = phase.status === 'success' || phase.status === 'conflict' ? phase : null;
  const url = run?.runPageUrl ?? jobRunUrl(workspaceHost, run?.runId);
  return <>
    <div role="status" className="space-y-2 overflow-y-auto text-sm [overflow-wrap:anywhere]">
      {phase.status === 'submitting' ? copy.submitting : <>
        {phase.status === 'success' ? <>
          <p>{TRIGGER_COPY.submitted} · {phase.alias} · Request {phase.requestId}</p>
          <p>{TRIGGER_COPY.unverified}</p>
        </> : <p>{phase.message}</p>}
        {run?.runId && <p>{url ? <a className="underline" href={url} target="_blank" rel="noreferrer">Run {run.runId}</a>
          : <>Run {run.runId}</>}</p>}
        <Link className="underline" to="/runs">{TRIGGER_COPY.inspect}</Link>
      </>}
    </div>
    <AlertDialogFooter><AlertDialogCancel disabled={phase.status === 'submitting'}>Close</AlertDialogCancel></AlertDialogFooter>
  </>;
}
