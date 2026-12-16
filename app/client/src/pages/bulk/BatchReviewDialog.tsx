import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import {
  AlertDialog, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger, Button, Checkbox, Input, Label, Spinner,
} from '@databricks/appkit-ui/react';
import { useActiveRuns } from '../../context/ActiveRunsProvider';
import { useJobTrigger } from '../../hooks/useJobTrigger';
import { ReviewDialogContent } from '../../components/JobTriggerDialog';
import { TRIGGER_COPY } from '../../components/triggerCopy';
import { SECTION_COPY } from '../../lib/sectionCopy';
import type { BatchReview, BatchTarget } from './batchReview.pure';
import { BATCH_REVIEW_COPY as copy } from './batchReviewCopy';
import { batchConfirmed, beginBatchReview, emptyBatchConsent, type BatchReviewState } from './batchReviewSession';

export function BatchReviewDialog({ target, reason }: { target: BatchTarget | null; reason?: string }) {
  const job = useJobTrigger();
  const { runs, isActive } = useActiveRuns();
  // An intervening run unmounts the review, aborting even a pending final read.
  const busy = (runs.length > 0 || isActive('bulk_convert')) && job.phase.status === 'idle';
  if (!target || busy) {
    return (
      <>
        <Button disabled size="sm" variant="secondary" className="review-trigger" title={busy ? TRIGGER_COPY.active : reason ?? copy.unavailable}>
          {copy.title}
        </Button>
        {target && busy && <Link className="text-xs underline" to="/runs">{TRIGGER_COPY.inspect}</Link>}
      </>
    );
  }
  return <Review target={target} job={job} />;
}

function Review({ target, job }: { target: BatchTarget; job: ReturnType<typeof useJobTrigger> }) {
  const [state, setState] = useState<BatchReviewState | null>(null);
  const session = useRef<ReturnType<typeof beginBatchReview> | null>(null);
  const { phase, trigger, reset } = job;
  const submitting = phase.status === 'submitting';
  useLayoutEffect(() => () => session.current?.cancel(), []);

  function open(next: boolean) {
    if (submitting) return;
    session.current?.cancel();
    if (next) {
      session.current = beginBatchReview(target, setState);
    } else {
      session.current = null;
      setState(null);
      reset();
    }
  }

  async function confirm(consent: typeof emptyBatchConsent) {
    if (state?.status !== 'ready') return;
    await session.current?.confirm(state.review, consent, trigger);
  }

  return (
    <AlertDialog open={state !== null} onOpenChange={open}>
      <AlertDialogTrigger asChild>
        <Button type="button" size="sm" variant="destructive" className="review-trigger">{copy.review(target.actionable)}</Button>
      </AlertDialogTrigger>
      {state && (
        <ReviewDialogContent
          onEscapeKeyDown={(event) => { if (submitting) event.preventDefault(); }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle tabIndex={-1}>{copy.title}</AlertDialogTitle>
            <AlertDialogDescription>{copy.description}</AlertDialogDescription>
          </AlertDialogHeader>
          {phase.status === 'idle' && state.status === 'ready' ? (
            <BatchConsent review={state.review} onConfirm={(consent) => void confirm(consent)} />
          ) : (
            <>
              <div className="min-h-0 overflow-y-auto p-1 text-sm"
                role={phase.status === 'error' || state.status === 'invalid' ? undefined : 'status'}>
                {phase.status === 'success' || phase.status === 'conflict' ? (
                  <>
                    <p>{phase.status === 'success' ? TRIGGER_COPY.submitted : phase.message} · bulk_convert · {phase.runId}</p>
                    {phase.status === 'success' && <p>{TRIGGER_COPY.unverified}</p>}
                    {phase.runPageUrl && <a className="underline" href={phase.runPageUrl} target="_blank" rel="noreferrer">View run</a>}
                  </>
                ) : phase.status === 'error' ? (
                  <p role="alert">{phase.message}</p>
                ) : state.status === 'invalid' ? (
                  <p role="alert">{copy.invalid} {copy.unavailable}</p>
                ) : (
                  <div className="flex gap-2">
                    <Spinner aria-hidden />
                    {submitting ? copy.submitting : state.status === 'checking' ? copy.checking : copy.loading}
                  </div>
                )}
                {!submitting && (phase.status !== 'idle' || state.status === 'invalid') && (
                  <Link to="/runs" className="block underline">{TRIGGER_COPY.inspect}</Link>
                )}
              </div>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={submitting}>{phase.status === 'idle' ? 'Cancel' : 'Close'}</AlertDialogCancel>
                {phase.status === 'idle' && state.status === 'invalid' && (
                  <Button onClick={() => open(true)}>{copy.refresh}</Button>
                )}
              </AlertDialogFooter>
            </>
          )}
        </ReviewDialogContent>
      )}
    </AlertDialog>
  );
}

// This subtree only exists for one displayed snapshot. Loading, cancellation
// and the synchronous transition to checking all discard the form.
export function BatchConsent({ review, onConfirm }: {
  review: BatchReview;
  onConfirm: (consent: typeof emptyBatchConsent) => void;
}) {
  const [consent, setConsent] = useState(emptyBatchConsent);
  const id = useId();
  function check(field: Exclude<keyof typeof consent, 'typed'>, label: string) {
    return (
      <div className="flex items-start gap-2">
        <Checkbox
          id={`${id}-${field}`} checked={consent[field]} className="mt-0.5"
          onCheckedChange={(v) => setConsent((old) => ({ ...old, [field]: v === true }))}
        />
        <label htmlFor={`${id}-${field}`}>{label}</label>
      </div>
    );
  }

  return (
    <>
      <div className="min-h-0 space-y-3 overflow-y-auto p-1 text-sm">
        <div role="status" className="font-medium">
          {copy.tables(review.actionable)} to convert · {review.total} reviewed · {review.waves.length} waves
        </div>
        <p className="break-all font-mono text-xs">Plan {review.plan_run_id} · {review.batch_id} · {review.asOf}</p>
        <p>{copy.consequences} {copy.rollback}</p>
        <ul aria-label="Reviewed tables" tabIndex={0}
          className="max-h-52 space-y-2 overflow-y-auto rounded-md border border-border p-3 text-xs">
          {review.waves.map((w) => (
            <li key={w.wave_id}>
              <p className="break-all font-medium">{w.wave_id} · {w.bucket} · {w.actionable_members.length} of {w.members.length} to convert</p>
              <ul>
                {w.members.map((m) => (
                  <li key={m.full_name} className="break-all">
                    <span className="font-mono">{m.full_name}</span> · {m.state === 'DRY_RUN_OK' ? 'Convert' : 'Excluded'} · {m.state}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
        <div className="space-y-1 text-xs">
          <p>{review.authority}</p>
          <p>Writer schedule (advisory): {review.writerVerdict} · Recorded pause obligations: {review.openFreeze}</p>
          {review.reasons && <p>{review.reasons}</p>}
          {review.deferred > 0 && <p>{copy.deferred(review.deferred)}</p>}
          <p>{copy.live}</p>
          <details>
            <summary className="cursor-pointer">{copy.technical}</summary>
            <p className="break-all font-mono">{review.batch_digest}</p>
            <ul className="ml-4 list-disc">
              {review.warnings.map((warning) => <li key={warning}>{warning}</li>)}
            </ul>
          </details>
        </div>
        {review.readerWarning && (
          <>
            <p className="text-[var(--warning-foreground)]">{review.readerWarning}</p>
            {check('readers', SECTION_COPY.gate.readersAck.subtitle)}
          </>
        )}
        {check('recency', copy.recency)}
        {check('compaction', copy.compaction)}
        {check('vacuum', copy.vacuum)}
        <p className="text-xs text-[var(--warning-foreground)]">{copy.vacuumNote}</p>
        <Label htmlFor={id} className="block select-text break-all">Type {review.batch_id} to confirm</Label>
        <Input id={id} value={consent.typed} autoComplete="off" spellCheck={false}
          onChange={(e) => setConsent({ ...consent, typed: e.target.value })} />
      </div>
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <Button variant="destructive" disabled={!batchConfirmed(review, consent)} onClick={() => onConfirm(consent)}>
          {copy.confirm(review.actionable)}
        </Button>
      </AlertDialogFooter>
    </>
  );
}
