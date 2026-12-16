import { cn } from '@databricks/appkit-ui/react';
import { ArrowRight, Ban, Check } from 'lucide-react';

/**
 * Stepper — shared step model with layouts for different surfaces.
 *   - "group":    current guided subtask, with no implied completion of earlier stages.
 *   - "phases":   a few big labelled phases with connectors.
 *   - "pipeline": the wave tracker — a dense segmented bar of many short stages.
 *   - "bracket":  the freeze bracket — a small "A → B → C" pill sequence.
 * All variants share one step model; only the layout differs.
 */
export type StepStatus = 'done' | 'active' | 'pending' | 'blocked';

export interface StepperStep {
  id: string;
  label: string;
  /** Secondary line (phases: state/job word; bracket: detail). */
  sublabel?: string;
  status: StepStatus;
}

export type StepperVariant = 'group' | 'phases' | 'pipeline' | 'bracket';

type LayoutProps = {
  steps: StepperStep[];
  className?: string;
  label?: string;
};

export function Stepper({
  variant,
  steps,
  className,
  label,
}: LayoutProps & { variant: StepperVariant }) {
  if (variant === 'group') return (
    <ol aria-label={label} className={cn('grid gap-2 [overflow-wrap:anywhere]', className)}
      style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 7rem), 1fr))' }}>
      {steps.map((step, index) => (
        <li key={step.id} aria-current={step.status === 'active' ? 'step' : undefined}
          className={cn('flex min-w-0 items-center gap-2 border-b-2 pb-2 text-xs',
            step.status === 'active'
              ? 'border-[var(--fg-on-dark)] font-semibold text-[var(--fg-on-dark)]'
              : 'border-[var(--border-on-dark)] text-[var(--fg-on-dark-2)]')}>
          <span aria-hidden className={cn('grid size-5 shrink-0 place-items-center rounded-full border tabular-nums',
            step.status === 'active'
              ? 'border-[var(--fg-on-dark)] bg-[var(--fg-on-dark)] text-[var(--surface-deep)]'
              : 'border-[var(--border-on-dark)]')}>{index + 1}</span>
          {step.label}
        </li>
      ))}
    </ol>
  );
  if (variant === 'bracket') return <Bracket steps={steps} className={className} label={label} />;
  if (variant === 'pipeline') return <Pipeline steps={steps} className={className} label={label} />;
  return <Phases steps={steps} className={className} label={label} />;
}

const CIRCLE: Record<StepStatus, string> = {
  done: 'border-[var(--success-foreground)] bg-[var(--success-foreground)] text-[var(--db-white)]',
  active: 'border-[var(--brand-hover)] bg-[var(--brand-hover)] text-[var(--fg-on-dark)]',
  pending: 'border-border bg-muted text-foreground',
  blocked:
    'border-[var(--destructive-border)] bg-[var(--destructive-bg)] text-[var(--destructive-foreground)]',
};

const SEG: Record<StepStatus, string> = {
  done: 'bg-[var(--success)]',
  active: 'bg-[var(--brand)]',
  pending: 'bg-muted',
  blocked: 'bg-[var(--destructive)]',
};

const PILL: Record<StepStatus, string> = {
  done: 'border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success-foreground)]',
  active: 'border-[var(--brand-hover)] bg-[var(--brand-hover)] text-[var(--fg-on-dark)]',
  pending: 'border-border bg-muted text-foreground',
  blocked:
    'border-[var(--destructive-border)] bg-[var(--destructive-bg)] text-[var(--destructive-foreground)]',
};

function marker(status: StepStatus, index: number) {
  if (status === 'done') return <Check className="size-4" aria-hidden />;
  if (status === 'blocked') return <Ban className="size-3.5" aria-hidden />;
  return index + 1;
}

function Phases({ steps, className, label }: LayoutProps) {
  return (
    <div className={cn('relative', className)}>
      <div className="absolute inset-x-0 top-4 h-px bg-border" aria-hidden />
      <ol aria-label={label} className="relative flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
        {steps.map((s, i) => (
          <li key={s.id} aria-current={s.status === 'active' ? 'step' : undefined}
            className="flex min-w-0 grow basis-20 flex-col items-center gap-1.5 text-center">
            <span
              className={cn(
                'flex size-8 items-center justify-center rounded-full border text-xs font-semibold',
                CIRCLE[s.status],
              )}
            >
              {marker(s.status, i)}
            </span>
            <span className={cn('text-xs font-medium text-foreground', s.status === 'active' && 'underline')}>
              {s.label}<span className="sr-only"> · {s.status}</span>
            </span>
            {s.sublabel ? (
              <span className="max-w-full font-mono text-xs text-muted-foreground">
                {s.sublabel}
              </span>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Pipeline({ steps, className, label }: LayoutProps) {
  return (
    <ol aria-label={label} className={cn('flex flex-wrap gap-1 text-center text-xs [overflow-wrap:anywhere]', className)}>
      {steps.map((s) => (
        <li key={s.id} aria-current={s.status === 'active' ? 'step' : undefined} className="min-w-0 grow basis-20">
          <div aria-hidden className={cn('mb-1 h-1.5 rounded-full', SEG[s.status])} />
          {s.label} · {s.status}
          {s.sublabel && <span className="block text-muted-foreground">{s.sublabel}</span>}
        </li>
      ))}
    </ol>
  );
}

function Bracket({ steps, className, label }: LayoutProps) {
  return (
    <ol aria-label={label} className={cn('flex flex-wrap items-center gap-2 [overflow-wrap:anywhere]', className)}>
      {steps.map((s, i) => (
        <li key={s.id} aria-current={s.status === 'active' ? 'step' : undefined} className="flex min-w-0 items-center gap-2">
          <div
            className={cn(
              'flex min-w-0 items-center gap-2 rounded-2xl border px-3 py-1.5',
              PILL[s.status],
            )}
          >
            <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-current/30 text-xs font-semibold">
              {marker(s.status, i)}
            </span>
            <div className="flex min-w-0 flex-col leading-tight">
              <span className={cn('text-xs font-medium', s.status === 'active' && 'underline')}>
                {s.label}<span className="sr-only"> · {s.status}</span>
              </span>
              {s.sublabel ? <span className="text-xs">{s.sublabel}</span> : null}
            </div>
          </div>
          {i < steps.length - 1 ? (
            <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          ) : null}
        </li>
      ))}
    </ol>
  );
}
