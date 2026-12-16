import { useId, useState, type ReactNode } from 'react';
import { Button, Card } from '@databricks/appkit-ui/react';
import { Link } from 'react-router';
import { ChevronDown } from 'lucide-react';
import { Disclosure } from '../../components/Disclosure';
import { Stepper } from '../../components/Stepper';
import { PRIMARY_ON_DARK } from '../../components/outlineOnDark';
import { formatBytes } from '../../lib/bytes';
import { formatMinutes } from '../../lib/formatMinutes';
import { GUIDED_COPY as copy } from './guidedCopy';
import { displayStage } from './journey.pure';
import { count } from './remainingWork.pure';
import type { Evidence } from './OverviewEvidence';
import type { ReadinessVerdict } from './readinessVerdict.pure';

type Step = keyof typeof copy.steps;
type Row = Evidence['row'];
type Wave = Evidence['waves'][number];
const stages = ['Discover', 'Prepare', 'Convert', 'Verify', 'Finish'] as const;
function estimate(minutes: number | string | null | undefined) {
  const formatted = formatMinutes(minutes);
  return formatted === '—' ? 'unknown' : formatted;
}

/** The published counts apply to the current view. None is a launch count. */
export function GuidedProgress({ row }: { row: Row }) {
  const planned = count(row.estate_total_tables);
  const migrated = count(row.estate_migrated_tables);
  const validated = count(row.estate_validated_tables);
  const held = count(row.estate_ineligible_tables);
  const awaiting = count(row.estate_converted);
  const left = count(row.estate_remaining_tables);
  const discovered = count(row.estate_discovered_tables);
  if (!planned || migrated === null || validated === null || left === null || discovered === null) return null;
  return (
    <section aria-label={copy.progress} className="min-w-0 space-y-1.5 text-sm tabular-nums">
      <p className="font-medium">
        {copy.planned(migrated, planned)}
        {held ? ` · ${held} held for review` : null}
      </p>
      <p className="text-muted-foreground">
        {`${discovered} discovered · ${copy.tables(validated)} validated · ${left} left to convert`}
        {awaiting ? ` · ${awaiting} awaiting validation` : null}
      </p>
    </section>
  );
}

/** Only secondary evidence may persist across closes. Reviews below reset on close. */
export function EvidenceDetails({ title, layer, children }: {
  title: string; layer: string; children: ReactNode;
}) {
  return (
    <Disclosure layer={layer} title={title} lazy>
      <div className="min-w-0 space-y-4 text-sm">{children}</div>
    </Disclosure>
  );
}

/** Opening a review only mounts the existing scope-specific evidence and controls.
 * Closing it discards the review. Keep the toggle mounted for keyboard focus. */
export function ReviewEntry({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="min-w-0">
      <Button type="button" aria-controls={id} aria-expanded={open} onClick={() => setOpen(!open)}
        variant={open ? 'ghost' : 'default'} className={open ? 'underline' : PRIMARY_ON_DARK}>
        {open ? copy.close : label}
      </Button>
      <div id={id} hidden={!open} className="mt-3">{open && children}</div>
    </div>
  );
}

/** No queries or job selection: the parent supplies a checked group, its action
 * and any safety notes. The stage marker describes the group, not progress. */
export function GuidedSummary({ step, row, wave, target, verdict, safety, action, related, technical, pinned }: {
  step: Step; row: Row; wave: Wave; target: number | null; verdict: ReadinessVerdict | null;
  safety: ReactNode; action: ReactNode; related: ReactNode; technical: ReactNode; pinned: boolean;
}) {
  const stage = displayStage(step);
  const converting = step === 'convert';
  const label = step === 'prep' || step === 'validate' ? copy.schemaCheck
    : stage === 'Finish' && step !== 'unfreeze' ? copy.finishDecision : copy.group;
  const size = count(wave.planned_total_bytes);
  const dependencies = count(row.downstream_count);
  const groupSize = count(wave.total_tables);
  const info = copy.steps[step];
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Card className="min-w-0 gap-4 border-[var(--border-on-dark)] bg-[var(--surface-deep)] p-4 text-[var(--fg-on-dark)] sm:p-6">
        {stage && <Stepper variant="group" label={copy.groupStages} steps={stages.map((label) => ({
          id: label, label, status: label === stage ? 'active' : 'pending',
        }))} />}
        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2 lg:gap-6">
          <div className="min-w-0 space-y-2">
            <p className="text-xs font-medium text-[var(--fg-on-dark-2)]">
              {label} · <code>{wave.wave_id}</code>
              {groupSize !== null && ` · ${copy.tables(groupSize)} in this group`}
            </p>
            <h2 className="text-xl font-semibold leading-snug tracking-tight">
              {copy.next(converting && target ? copy.reviewCount(target) : info.title)}
              <span className="select-text">{wave.group_key}</span>
            </h2>
            <p className="text-sm leading-relaxed text-[var(--fg-on-dark-2)]">
              {converting ? target === 1 ? copy.reviewOne : copy.review : info.subtitle}
            </p>
            {verdict && <p data-verdict={verdict.tone} className={verdict.tone === 'warning'
              ? 'rounded-md bg-[var(--warning-bg)] p-2 text-sm text-[var(--warning-foreground)]'
              : 'text-sm text-[var(--fg-on-dark-2)]'}>{verdict.text}</p>}
            <p className="text-sm font-medium">{copy.approval}</p>
          </div>
          <div className="min-w-0 space-y-2 border-t border-[var(--border-on-dark)] pt-3 text-sm leading-relaxed lg:border-t-0 lg:border-l lg:pt-0 lg:pl-6">
            {(converting || step === 'freeze') && <>
              <p>{copy.switchTime}: {estimate(row.max_downtime_min)} · {copy.copyTime}: {estimate(row.eta_copy_min)}</p>
              <p>{copy.copyCaution} {copy.paused}</p>
            </>}
            {converting && <><p>{copy.maintenance}</p><p>{copy.rollback}</p></>}
            {step === 'unfreeze' && <p>{copy.restore}</p>}
            {step === 'optimize' && <><p>{copy.optimization}</p><p>{copy.skip}</p></>}
            {wave.wave_writer_verdict === 'MUST_STOP' && (step === 'freeze' || converting) && <p>{copy.writer}</p>}
            {row.needs_streaming_restart === true && <p>{copy.stream}{' '}
              <Link className="underline" to="/freeze">{copy.workloadLink}</Link>
            </p>}
            {safety}
          </div>
        </div>
        <div className="flex min-w-0 flex-col items-start gap-3 text-sm [&>*]:max-w-full [&_button]:h-auto [&_button]:max-w-full [&_button]:whitespace-normal">
          {action}
        </div>
      </Card>
      {related}
      <details data-layer="why" className="group min-w-0 rounded-lg border bg-card px-4 text-sm text-card-foreground">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-3 font-medium">
          {copy.why}<ChevronDown className="size-4 shrink-0 group-open:rotate-180" aria-hidden />
        </summary>
        <div className="space-y-2 border-t py-3">
          <p><strong>{wave.bucket}</strong> · {copy.buckets[wave.bucket as keyof typeof copy.buckets]}</p>
          <p>{groupSize === null ? 'Unknown group size' : copy.tables(groupSize)}
            {' · '}{size === null ? 'Size unknown' : `${formatBytes(size)} planned`}
            {' · '}{dependencies === null ? 'Downstream count unknown' : `${dependencies} downstream dependencies recorded`}
          </p>
          {pinned && <p>{copy.pinned}</p>}
          {row.owners && <p>Recorded owners: {row.owners}</p>}
          <p className="text-muted-foreground">{copy.dependencyNote}</p>
        </div>
      </details>
      <EvidenceDetails layer="details" title={copy.technical}>{technical}</EvidenceDetails>
    </div>
  );
}
