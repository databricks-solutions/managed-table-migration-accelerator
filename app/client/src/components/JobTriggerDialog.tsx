import { useState, type ComponentProps, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  AlertTitle,
  Button,
  Checkbox,
  cn,
  Input,
  Label,
  Spinner,
} from '@databricks/appkit-ui/react';
import { ExternalLink, TriangleAlert } from 'lucide-react';
import { confirmLock, triggerScopeLine } from './jobTriggerConfirm.pure';
import { TRIGGER_COPY } from './triggerCopy';
import { WorkloadReview } from './WorkloadReview';
import { workloadPin } from './workloadReview.pure';
import { queuedPin, validTriggerParams } from '../hooks/jobTriggerContract';
import { useJobTrigger, type TriggerParams, type TriggerPhase } from '../hooks/useJobTrigger';
import { useActiveRuns } from '../context/ActiveRunsProvider';

/** Long reviews start at the title, not the potentially off-screen Cancel button.
 * AppKit restores the trigger on close. A submitted job can remove or disable it. */
export function ReviewDialogContent({
  className = 'sm:max-w-2xl', children, onEscapeKeyDown,
}: Pick<ComponentProps<typeof AlertDialogContent>, 'className' | 'children' | 'onEscapeKeyDown'>) {
  return (
    <AlertDialogContent
      className={`review-dialog w-[92vw] [&>.min-h-screen]:min-h-0 ${className}`}
      onEscapeKeyDown={onEscapeKeyDown}
      onOpenAutoFocus={(event) => {
        if (!(event.currentTarget instanceof HTMLElement)) return;
        const title = event.currentTarget.querySelector('[data-slot="alert-dialog-title"]');
        if (title instanceof HTMLElement) {
          event.preventDefault();
          title.focus({ preventScroll: true });
        }
      }}
      onCloseAutoFocus={() => {
        queueMicrotask(() => {
          if (document.activeElement === document.body) {
            document.getElementById('page-content')?.focus({ preventScroll: true });
          }
        });
      }}
    >
      {children}
    </AlertDialogContent>
  );
}

/** What a mutating job will change — the lead of every confirm dialog. `names` is a
 *  sample; `count` is the true total, so an overflow ("+N more") is shown honestly. */
export interface TablesAffected {
  count: number;
  scope: string;
  names: string[];
  /** Block heading. Default "Tables this will change" (convert semantics — the job mutates
   *  tables). A job that PAUSES rather than mutates (freeze) overrides it, e.g. "What this
   *  freeze will pause", so we never tell the operator freeze changes tables. */
  heading?: string;
  /** Singular unit noun for the count line (default "table"); the plural defaults to
   *  `${unit}s`, or set `unitPlural` for irregular plurals ("entity" → "entities"). */
  unit?: string;
  unitPlural?: string;
}

export interface JobTriggerDialogProps {
  /** Job alias — the app triggers via POST /api/jobs/:alias/trigger (never /run, which
   *  silently drops parameters). */
  alias: string;
  triggerLabel: ReactNode;
  /** Optional leading icon rendered before the label on the trigger button, for affordance. */
  icon?: ReactNode;
  triggerVariant?: 'default' | 'destructive' | 'outline' | 'secondary';
  triggerSize?: 'sm' | 'default';
  triggerDisabled?: boolean;
  /** Extra classes on the trigger button — used to make a demoted `outline` legible on a dark
   *  surface (stock outline renders near-white). Mirrors ConvertGateDialog.triggerClassName. */
  triggerClassName?: string;
  disabledReason?: string;
  title: string;
  description?: ReactNode;
  /** The exact job or command, shown as a muted "Technical detail" line under the description. */
  technical?: string;
  /** The safety block. Omit for a non-mutating job (e.g. a scan). */
  affected?: TablesAffected;
  /** Show the irreversibility note. */
  irreversible?: boolean;
  /** Extra honest disclosures rendered inside the "tables this will change" block —
   *  e.g. "N members are BLOCKED and will not convert" or "streaming writers are included". */
  notes?: ReactNode;
  /** Read-only facts rendered below the safety block (e.g. Bulk Convert's per-member pre-convert
   *  checks). A slot, so its reads fire only while the dialog is open. Omit → unchanged. */
  preflightSlot?: ReactNode;
  /** Job parameters — sent as-is under the client request_id. Empty/undefined dropped. */
  params?: TriggerParams;
  /** SR2 type-to-confirm: when set, the operator must type this exact string (the wave id
   *  or scope) before the confirm unlocks. Omit for lower-stakes triggers. */
  confirmText?: string;
  confirmLabel?: string;
  confirmVariant?: 'default' | 'destructive';
  /** A checkbox the operator must tick before the confirm unlocks. UI-only: nothing is sent to
   *  the job. Omit → unchanged. */
  acknowledgement?: { label: string };
  onSuccess?: (runId?: string) => void;
}

export function JobTriggerDialog({
  alias,
  triggerLabel,
  icon,
  triggerVariant = 'default',
  triggerSize = 'default',
  triggerDisabled,
  triggerClassName,
  disabledReason,
  title,
  description,
  technical,
  affected,
  irreversible,
  notes,
  preflightSlot,
  params,
  confirmText,
  confirmLabel = 'Run',
  confirmVariant = 'default',
  acknowledgement,
  onSuccess,
}: JobTriggerDialogProps) {
  const [openedReview, setOpenedReview] = useState<string | null>(null);
  const open = openedReview !== null;
  const { phase, trigger, reset } = useJobTrigger();
  const { runs, isActive } = useActiveRuns();
  const activeRun = runs.find((r) => r.alias === alias) ?? null;
  const pin = queuedPin(alias, params);
  const alreadyRunning = isActive(alias) && !pin;
  const needsConversionReview = alias === 'convert' || alias === 'bulk_convert';
  const needsRecoveryReview = alias === 'rollback' || alias === 'cleanup';
  const workload = workloadPin(alias, params);
  // Keep the exact parameters shown while a workload confirmation awaits fresh reads.
  const requestParams = workload ? { ...params } : params;
  const validParams = workload !== null && !needsConversionReview && !needsRecoveryReview && validTriggerParams(alias, params);
  const review = JSON.stringify([
    alias,
    params,
    confirmText,
    acknowledgement,
    affected,
    irreversible,
    title,
    technical,
    typeof description === 'string' ? description : null,
    typeof notes === 'string' ? notes : null,
    workload && runs.map((r) => `${r.alias}:${r.run_id}`).sort(),
  ]);
  const reviewChanged =
    open &&
    phase.status === 'idle' &&
    (review !== openedReview || Boolean(triggerDisabled) || !validParams || alreadyRunning);
  // Latch invalidation even if the original scope returns or the run disappears.
  if (reviewChanged && openedReview !== '') {
    setOpenedReview('');
  }

  function onOpenChange(next: boolean) {
    if (next) {
      if (!open && !triggerDisabled && !alreadyRunning) setOpenedReview(review);
      return;
    }
    setOpenedReview(null);
    reset();
  }

  async function run() {
    if (!open || phase.status !== 'idle' || closeOnly || alreadyRunning) return;
    const result = await trigger(alias, requestParams);
    if (result.status === 'success') onSuccess?.(result.runId);
  }

  const overflow = affected ? Math.max(0, affected.count - affected.names.length) : 0;
  const submitting = phase.status === 'submitting';
  const finished = phase.status !== 'idle' && !submitting;
  const scopeLine = validParams ? triggerScopeLine(alias, params) : null;
  const closeOnly = finished || reviewChanged || !validParams || (!!workload && !open);
  const approval = {
    phase,
    alreadyRunning,
    reviewChanged,
    closeOnly,
    confirmText,
    acknowledgement,
    confirmVariant,
    confirmLabel,
  };
  const lead = workload ? scopeLine : description;

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogTrigger asChild>
        <Button
          variant={triggerVariant}
          size={triggerSize}
          // Gate the trigger itself (not just the confirm inside) while a run of this job is
          // active, so the button visibly agrees with the server's 409 de-dup. The link back
          // to the live run is surfaced by the card running-strips + header pill + Runs page.
          disabled={triggerDisabled || alreadyRunning}
          title={triggerDisabled ? disabledReason : alreadyRunning ? 'A run of this job is already active' : undefined}
          className={cn('review-trigger', icon && 'gap-1.5', triggerClassName)}
        >
          {icon}
          {triggerLabel}
        </Button>
      </AlertDialogTrigger>
      <ReviewDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle tabIndex={-1}>{title}</AlertDialogTitle>
          {lead ? <AlertDialogDescription>{lead}</AlertDialogDescription> : null}
          {technical ? (
            <p className="font-mono text-[11px] text-muted-foreground">Technical detail: {technical}</p>
          ) : null}
        </AlertDialogHeader>

        {open && workload && !closeOnly && !submitting ? (
          <WorkloadReview pin={workload} onSubmit={() => void run()}>
            {(impact, confirm) => (
              <Approval {...approval} onConfirm={confirm}>
                {impact}
                {notes}
                {preflightSlot}
              </Approval>
            )}
          </WorkloadReview>
        ) : (
          <Approval
            key={String(open)}
            {...approval}
            onConfirm={() => {
              if (workload === undefined) void run();
            }}
          >
            {!workload && scopeLine ? <p className="break-words text-sm font-medium">{scopeLine}</p> : null}
            {!workload && affected ? (
              <div className="rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-[var(--warning-foreground)]">
                <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.1em]">
                  <TriangleAlert className="size-4" aria-hidden />
                  {affected.heading ?? 'Tables this will change'}
                </div>
                <div className="mt-1.5 text-sm">
                  <span className="font-semibold tabular-nums">{affected.count}</span>{' '}
                  {affected.count === 1
                    ? (affected.unit ?? 'table')
                    : (affected.unitPlural ?? `${affected.unit ?? 'table'}s`)}{' '}
                  in <span className="font-mono break-all">{affected.scope}</span>
                </div>
                {affected.names.length ? (
                  <ul aria-label={affected.heading ?? 'Tables this will change'} tabIndex={0}
                    className="mt-2 flex max-h-40 flex-col gap-0.5 overflow-y-auto break-all font-mono text-[11px]">
                    {affected.names.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                    {overflow > 0 ? <li>+{overflow} more</li> : null}
                  </ul>
                ) : null}
                {notes ? <div className="mt-2 flex flex-col gap-1 text-xs">{notes}</div> : null}
                {irreversible ? (
                  <div className="mt-2 text-xs font-medium">
                    This is irreversible — it cannot be undone once it runs.
                  </div>
                ) : null}
              </div>
            ) : !workload && notes ? (
              <div className="text-sm">{notes}</div>
            ) : null}
            {open && !workload ? preflightSlot : null}

            {alreadyRunning && phase.status === 'idle' ? (
              <Alert>
                <AlertTitle>Already running</AlertTitle>
                <AlertDescription>
                  {TRIGGER_COPY.active}
                  {activeRun?.run_page_url ? (
                    <a
                      href={activeRun.run_page_url}
                      target="_blank"
                      rel="noreferrer"
                      className="ml-1 inline-flex items-center gap-0.5 font-medium underline underline-offset-2"
                    >
                      open run
                      <ExternalLink className="size-3" aria-hidden />
                    </a>
                  ) : null}
                </AlertDescription>
              </Alert>
            ) : null}
            {!validParams && phase.status === 'idle' ? (
              <p role="alert" className="text-sm">
                {needsConversionReview ? TRIGGER_COPY.needsConversionReview : TRIGGER_COPY.invalid}
              </p>
            ) : reviewChanged && !alreadyRunning ? (
              <p role="alert" className="text-sm">
                {TRIGGER_COPY.changed}
              </p>
            ) : null}
            <TriggerNotice phase={phase} />
          </Approval>
        )}
      </ReviewDialogContent>
    </AlertDialog>
  );
}

/** A review owns its approval fields. Replacing the review (including the
 * final workload recheck) unmounts every prior acknowledgement. */
function Approval({
  children,
  phase,
  alreadyRunning,
  reviewChanged,
  closeOnly,
  confirmText,
  acknowledgement,
  confirmVariant,
  confirmLabel,
  onConfirm,
}: Pick<JobTriggerDialogProps, 'confirmText' | 'acknowledgement' | 'confirmVariant' | 'confirmLabel'> & {
  children: ReactNode;
  phase: TriggerPhase;
  alreadyRunning: boolean;
  reviewChanged: boolean;
  closeOnly: boolean;
  onConfirm: () => void;
}) {
  const [typed, setTyped] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const submitting = phase.status === 'submitting';
  const needsConfirmText = typeof confirmText === 'string';
  const lock = confirmLock({
    submitting,
    alreadyRunning,
    reviewChanged,
    confirmText,
    acknowledgement,
    acknowledged,
    confirmMismatch: needsConfirmText && (!confirmText.trim() || typed !== confirmText),
    deterministicFailure: phase.status === 'error',
    failureMessage: phase.status === 'error' ? phase.message : undefined,
  });

  return (
    <>
      <div className="min-h-0 space-y-3 overflow-y-auto p-1">
        {children}
        {needsConfirmText && !closeOnly ? (
          <div className="flex flex-col gap-1.5">
            <Label id="confirm-text-label" className="block select-text text-xs">
              Type <span className="font-mono font-semibold break-all">{confirmText}</span> to confirm
            </Label>
            <Input
              id="confirm-text"
              aria-labelledby="confirm-text-label"
              value={typed}
              disabled={submitting}
              autoComplete="off"
              spellCheck={false}
              placeholder={confirmText}
              onChange={(e) => setTyped(e.target.value)}
            />
          </div>
        ) : null}
        {acknowledgement && !closeOnly ? (
          <div className="flex items-start gap-2 text-xs">
            <Checkbox
              id="job-trigger-ack"
              checked={acknowledged}
              disabled={submitting}
              onCheckedChange={(v) => setAcknowledged(v === true)}
              className="mt-0.5"
            />
            <label htmlFor="job-trigger-ack" className="text-foreground">
              {acknowledgement.label}
            </label>
          </div>
        ) : null}
      </div>

      <AlertDialogFooter>
        {closeOnly ? (
          <AlertDialogCancel>Close</AlertDialogCancel>
        ) : (
          <>
            <AlertDialogCancel disabled={submitting}>Cancel</AlertDialogCancel>
            <Button
              variant={confirmVariant}
              onClick={() => {
                if (!lock.disabled) onConfirm();
              }}
              disabled={lock.disabled}
              title={lock.reason}
              className="gap-2"
            >
              {submitting ? <Spinner className="size-4" aria-hidden /> : null}
              {confirmLabel}
            </Button>
          </>
        )}
      </AlertDialogFooter>
    </>
  );
}

/** Never substitute the active poll's latest link for a receipt or a conflict. */
export function TriggerNotice({ phase }: { phase: TriggerPhase }) {
  if (phase.status === 'idle') return null;
  if (phase.status === 'submitting') return <p role="status" className="text-sm">Submitting…</p>;
  return (
    <Alert role={phase.status === 'success' ? 'status' : 'alert'}>
      <AlertTitle>
        {phase.status === 'success'
          ? TRIGGER_COPY.submitted
          : phase.status === 'conflict'
            ? 'Already running'
            : 'Submission needs review'}
      </AlertTitle>
      <AlertDescription className="break-words">
        {phase.status === 'success' ? TRIGGER_COPY.unverified : phase.message}
        {phase.status !== 'error' && phase.runId ? (
          <span className="block font-mono">
            {phase.status === 'success' && phase.alias ? `${phase.alias} · ` : ''}Run {phase.runId}
          </span>
        ) : null}
        <div className="flex flex-wrap gap-3">
          {phase.status !== 'error' && phase.runPageUrl ? (
            <a
              href={phase.runPageUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 underline"
            >
              Inspect run <ExternalLink className="size-3" aria-hidden />
            </a>
          ) : null}
          <Link className="underline" to="/runs">
            {TRIGGER_COPY.inspect}
          </Link>
        </div>
      </AlertDescription>
    </Alert>
  );
}
