import { useLayoutEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import {
  AlertDialog, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger, Button, Spinner,
} from '@databricks/appkit-ui/react';
import { useActiveRuns } from '../context/ActiveRunsProvider';
import { useCatalog } from '../context/CatalogProvider';
import { useConvertPreflight } from '../hooks/useConvertPreflight';
import { useJobTrigger, type TriggerPhase } from '../hooks/useJobTrigger';
import { jobRunUrl } from '../lib/readiness.pure';
import { inspection, sameWaveReview, waveSelection, type WaveReview, type WaveSelection } from '../lib/reviewScope.pure';
import { waveIntent } from '../lib/reviewWaveIntent';
import type { GateChecklistInput } from './gateChecklist.pure';
import { ReviewDialogContent } from './JobTriggerDialog';
import { TRIGGER_COPY } from './triggerCopy';
import { WAVE_REVIEW_COPY as copy } from './waveReviewCopy';
import { WaveReviewBoundary } from './WaveReviewBoundary';
import { WaveReviewPanel } from './WaveReviewPanel';

// Historical coverage consumers still use these display types. They are not launch inputs.
export type CoverageSignal = 'covered' | 'gap' | 'unevaluated';
export interface WaveCoverage {
  compaction: CoverageSignal;
  compactionGaps?: number | null;
  compactionReason?: string | null;
  compactionSource?: string | null;
  compactionAt?: string | null;
  stream: CoverageSignal;
  streamGaps?: number | null;
  streamReason?: string | null;
  streamSource?: string | null;
  streamAt?: string | null;
  writer: CoverageSignal;
  writerGaps?: number | null;
  writerReason?: string | null;
  writerSource?: string | null;
  writerAt?: string | null;
}

interface Props {
  planRunId: string | null | undefined;
  waveId: string | null | undefined;
  bucket: string | null | undefined;
  count?: number;
  triggerSize?: 'sm' | 'default';
  triggerClassName?: string;
  triggerDisabled?: boolean;
  disabledReason?: string;
}

type Session = {
  key: string;
  attempt: number;
  selected: WaveSelection;
  intent: ReturnType<typeof waveIntent>;
};

/** Callers select one group. Only opening this dialog starts the review reads. */
export function ConvertGateDialog({
  planRunId, waveId, bucket, count, triggerSize = 'default', triggerClassName, triggerDisabled, disabledReason,
}: Props) {
  const selected = waveSelection(planRunId, waveId, bucket);
  const location = useLocation();
  const { refreshToken, catalog, schema, user, workspaceHost, workspaceId } = useCatalog();
  const { runs, isActive } = useActiveRuns();
  const blocked = runs.length > 0 || isActive('convert');
  const key = JSON.stringify([selected, location.key, catalog, schema, user, workspaceHost, workspaceId, refreshToken]);
  const [session, setSession] = useState<Session | null>(null);
  const intent = session?.intent;
  useLayoutEffect(() => () => intent?.cancel(), [intent]);

  function openChange(open: boolean) {
    intent?.cancel();
    setSession(open && selected && !triggerDisabled && !blocked
      ? { key, selected, intent: waveIntent(), attempt: (session?.attempt ?? 0) + 1 }
      : null);
  }

  if (!selected && !session) return <Link to="/waves" className="text-sm underline">{copy.reviewPlan}</Link>;
  return (
    <AlertDialog open={!!session} onOpenChange={openChange}>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="destructive" size={triggerSize} className={`review-trigger ${triggerClassName ?? ''}`}
          disabled={!selected || triggerDisabled || blocked} title={blocked ? TRIGGER_COPY.active : triggerDisabled ? disabledReason : undefined}>
          {copy.open(count)}
        </Button>
      </AlertDialogTrigger>
      {session && (
        <ReviewDialogContent className="sm:max-w-3xl h-[min(85dvh,880px)]">
          <AlertDialogHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <AlertDialogTitle tabIndex={-1}>{copy.title}</AlertDialogTitle>
              <Button type="button" variant="ghost" size="sm" onClick={() => openChange(false)}>{copy.close}</Button>
            </div>
            <AlertDialogDescription>{copy.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <Attempt key={session.attempt} session={session} changed={session.key !== key}
            disabled={!selected || triggerDisabled || blocked} onReview={() => openChange(true)} />
        </ReviewDialogContent>
      )}
    </AlertDialog>
  );
}

type ResolveReview = (review: WaveReview) => void;

function Attempt({ session, changed, disabled, onReview }: {
  session: Session; changed: boolean; disabled: boolean; onReview: () => void;
}) {
  const { phase, trigger } = useJobTrigger();
  const [verify, setVerify] = useState<{ resolve: ResolveReview; previousToken: string } | null>(null);
  const [retired, setRetired] = useState(false);
  const invalid = disabled || changed;
  // Latch invalidation even if a run disappears or the same selection comes back.
  if (invalid && !retired) setRetired(true);
  useLayoutEffect(() => {
    if (invalid) session.intent.cancel();
  }, [invalid, session]);

  async function submit(input: GateChecklistInput, previousToken: string) {
    const result = await session.intent.confirm(input, (signal) => new Promise<WaveReview>((resolve) => {
      signal.addEventListener('abort', () => resolve(inspection('changed')), { once: true });
      setVerify({ resolve, previousToken });
    }), trigger);
    if (result.status === 'changed') setRetired(true);
  }

  if (phase.status !== 'idle') return <Submission phase={phase} onReview={disabled ? undefined : onReview} />;
  if (retired) return <WaveReviewPanel review={inspection('changed')} onReview={disabled ? undefined : onReview} />;
  // Swapping readers discards the entire form, including every local acknowledgement.
  return <WaveReviewBoundary key={verify ? 'verify' : 'display'} previousToken={verify?.previousToken} onReview={onReview}>
    {verify
      ? <Verify selected={session.selected} resolve={verify.resolve} />
      : <Review selected={session.selected} onConfirm={(input, token) => void submit(input, token)} onReview={onReview} />}
  </WaveReviewBoundary>;
}

function Review({ selected, onConfirm, onReview }: {
  selected: WaveSelection; onConfirm: (input: GateChecklistInput, token: string) => void; onReview: () => void;
}) {
  const { refreshToken } = useCatalog();
  const current = useConvertPreflight(selected);
  const [shown, setShown] = useState<WaveReview | null>(null);
  if (!shown && current) setShown(current);
  if (shown && shown !== current && (shown.kind === 'ready' || shown.reason !== 'changed')
    && (!current || !sameWaveReview(shown, current))) setShown(inspection('changed'));
  if (!shown) return <Progress message={copy.loading} />;
  return <WaveReviewPanel review={shown} onConfirm={(input) => onConfirm(input, refreshToken)} onReview={onReview}
    onGranted={() => setShown(inspection('changed'))} />;
}

/** Resolve just the read requested by the click handler; effects never start a conversion. */
function Verify({ selected, resolve }: { selected: WaveSelection; resolve: ResolveReview }) {
  const review = useConvertPreflight(selected);
  useLayoutEffect(() => {
    if (review) resolve(review);
  }, [resolve, review]);
  return <Progress message={copy.checking} />;
}

function Progress({ message }: { message: string }) {
  return <>
    <div role="status" className="flex items-center justify-center gap-2 text-sm"><Spinner aria-hidden />{message}</div>
    <AlertDialogFooter><AlertDialogCancel>{copy.cancel}</AlertDialogCancel></AlertDialogFooter>
  </>;
}

function Submission({ phase, onReview }: { phase: Exclude<TriggerPhase, { status: 'idle' }>; onReview?: () => void }) {
  const { runs } = useActiveRuns();
  const { workspaceHost } = useCatalog();
  if (phase.status === 'submitting') return <div role="status">{copy.submitting}</div>;
  const runId = phase.status === 'error' ? undefined : phase.runId;
  const link = phase.status === 'error' ? undefined : phase.runPageUrl ??
    runs.find((r) => r.alias === 'convert' && String(r.run_id) === runId)?.run_page_url ?? jobRunUrl(workspaceHost, runId);
  return <>
    <div role="status" className="space-y-3 overflow-y-auto break-words text-sm">
      <p>{phase.status === 'success' ? TRIGGER_COPY.submitted : phase.message}</p>
      {phase.status === 'success' && <p>{TRIGGER_COPY.unverified}</p>}
      {runId && <p>{link
        ? <a className="underline" href={link} target="_blank" rel="noreferrer">{copy.run} {runId}</a>
        : <code>{runId}</code>}</p>}
      <Link to="/runs" className="underline">{copy.inspectRuns}</Link>
    </div>
    <AlertDialogFooter>
      <AlertDialogCancel>{copy.close}</AlertDialogCancel>
      {phase.status === 'error' && onReview && !phase.message.startsWith(TRIGGER_COPY.uncertain) &&
        <Button type="button" variant="outline" onClick={onReview}>{copy.refresh}</Button>}
    </AlertDialogFooter>
  </>;
}
