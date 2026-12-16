import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AlertDialogCancel, AlertDialogFooter, Button, Checkbox, Input, Label } from '@databricks/appkit-ui/react';
import { pickerUtc } from '../../components/maintenance.pure';
import { CatalogProvider, useCatalog } from '../../context/CatalogProvider';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { CLEANUP_COPY as copy } from './cleanupCopy';
import { watchCleanupFocus } from './cleanupFocus';
import {
  cleanupApproved, cleanupIntent, matchCleanup, readCleanupCandidates,
  type Approval, type CleanupCandidate, type CleanupRead, type CleanupTrigger,
} from './cleanupReview.pure';

type BoundaryProps = { previous?: string; children: ReactNode };
type Props = { selected: CleanupCandidate; trigger: CleanupTrigger };
type Check = { previous: string; resolve: (read: CleanupRead) => void };

/** As for wave reviews, a keyed query alone could retain a page subscriber's cached result. */
export function CleanupBoundary(props: BoundaryProps) {
  const page = useCatalog();
  return <CatalogProvider><Bound page={page} {...props} /></CatalogProvider>;
}

function Bound({ page, previous, children }: BoundaryProps & { page: ReturnType<typeof useCatalog> }) {
  const read = useCatalog();
  if (!read.refreshToken || read.refreshToken === page.refreshToken || read.refreshToken === previous ||
    read.catalog !== page.catalog || read.schema !== page.schema || read.user !== page.user ||
    read.workspaceId !== page.workspaceId || read.workspaceHost !== page.workspaceHost) {
    return <p role="alert">{copy.changed}</p>;
  }
  return children;
}

export function CleanupReview({ selected, trigger }: Props) {
  const [version, refresh] = useState(0);
  const [check, setCheck] = useState<Check>();
  const [changed, setChanged] = useState(false);
  const intent = useRef<ReturnType<typeof cleanupIntent> | null>(null);

  useLayoutEffect(() => {
    const current = cleanupIntent();
    intent.current = current;
    const stop = watchCleanupFocus(current.cancel, () => {
      setCheck(undefined);
      refresh((v) => v + 1);
    });
    return () => {
      stop();
      current.cancel();
      intent.current = null;
    };
  }, [version]);

  async function approve(approval: Approval, previous: string) {
    const result = await intent.current?.confirm(approval, (signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve('failed'), { once: true });
      setCheck({ previous, resolve });
    }), trigger);
    if (result?.status === 'changed') setChanged(true);
  }

  return <>
    {changed ? <p role="alert">{copy.changed}</p> : (
      <CleanupBoundary key={`${version}:${check ? 'verify' : 'display'}`} previous={check?.previous}>
        <Evidence selected={selected} check={check} onApprove={(approval, token) => void approve(approval, token)} />
      </CleanupBoundary>
    )}
    <AlertDialogFooter><AlertDialogCancel>{copy.cancel}</AlertDialogCancel></AlertDialogFooter>
  </>;
}

type Approve = (approval: Approval, token: string) => void;

function Evidence({ selected, check, onApprove }: { selected: CleanupCandidate; check?: Check; onApprove: Approve }) {
  const { refreshToken } = useCatalog();
  const read = readCleanupCandidates(useMigrationQuery('cleanup_candidates', {}));
  // Only resolve the read requested by the click. Focus and effects never initiate a job.
  useLayoutEffect(() => {
    if (check && read !== 'loading') check.resolve(read);
  }, [check, read]);
  if (check || read === 'loading') return <p role="status">{check ? copy.checking : copy.reading}</p>;
  const review = matchCleanup(selected, read);
  if (!review) return <p role="alert">{read === 'failed' ? copy.unavailable : copy.changed}</p>;
  return <Consent key={review.evaluated_at} review={review} onApprove={(approval) => onApprove(approval, refreshToken)} />;
}

function Consent({ review, onApprove }: { review: CleanupCandidate; onApprove: (approval: Approval) => void }) {
  const [typed, setTyped] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const approval = { review, typed, confirmed };
  return (
    <div className="min-h-0 space-y-3 overflow-y-auto break-words text-sm">
      <div className="space-y-1 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-[var(--warning-foreground)]">
        <p className="break-all font-mono font-semibold">{review.full_name}</p>
        <p>{copy.after}: {pickerUtc(review.deadline_at)}</p>
        <p>{copy.checked}: {pickerUtc(review.evaluated_at)}</p>
        <p>{copy.cycle}: <code className="break-all">{review.conversion_cycle_id}</code></p>
        <p>{copy.object}: <code className="break-all">{review.uc_table_id}</code></p>
      </div>
      <p>{copy.identity} {copy.live}</p>
      <p>{copy.effects}</p>
      <p>{copy.compatibility} <a className="underline" href={copy.guide} target="_blank" rel="noreferrer">{copy.guideLabel}</a></p>
      <Label htmlFor="cleanup-name" className="select-text">{copy.type}</Label>
      <Input id="cleanup-name" autoComplete="off" spellCheck={false} value={typed}
        onChange={(event) => setTyped(event.target.value)} />
      <div className="flex items-start gap-2">
        <Checkbox id="cleanup-confirm" checked={confirmed} onCheckedChange={(value) => setConfirmed(value === true)} />
        <Label htmlFor="cleanup-confirm" className="select-text">{copy.approve}</Label>
      </div>
      <Button type="button" variant="destructive" disabled={!cleanupApproved(approval)}
        onClick={() => onApprove(approval)}>{copy.confirm}</Button>
    </div>
  );
}
