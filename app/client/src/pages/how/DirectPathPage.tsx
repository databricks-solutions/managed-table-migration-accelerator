import { AppWindow, ShieldCheck, TerminalSquare, NotebookPen } from 'lucide-react';
import { ModuleShell } from './components/ModuleShell';
import { CommandBuilder } from './components/CommandBuilder';
import { StepGuides } from './components/StepGuides';
import { ReviewLinks } from './components/ReviewLinks';
import { NextLinks } from './components/NextLinks';
import { useInView } from '../../hooks/useInView';
import { HOW_HELP, HOW_LABELS, HOW_LINKS, HOW_SECTIONS } from './howCopy';
import { ModuleHeading } from './components/ModuleHeading';
import { SECTION_COPY } from '../../lib/sectionCopy';

/**
 * Run it directly — the operating-modes module. When the app is not an option (air-gapped,
 * SP-only, permissions), the same bundle jobs run headless. The centerpiece is the command
 * builder; the cockpit walkthrough covers the notebook path. Everything is pinned to the jobs.md
 * invoke contract. Static/educational — no queries, and it never runs a command.
 */
export function DirectPathPage() {
  return (
    <ModuleShell
      eyebrow="Module · 4 of 4"
      copy={HOW_SECTIONS.directModule}
      backTo="/how-it-works"
      backLabel="How it works"
    >
      <ThreeModes />
      <ReviewRoutes />

      <section className="rounded-xl border border-border bg-card p-5">
        <ModuleHeading copy={HOW_SECTIONS.commandBuilder} className="mb-4" />
        <CommandBuilder />
      </section>

      <StepGuides />
      <SafetyInHeadless />

      <NextLinks links={[HOW_LINKS.manual, HOW_LINKS.runs, HOW_LINKS.overview]} />
    </ModuleShell>
  );
}

function ThreeModes() {
  const { ref, inView } = useInView<HTMLDivElement>();
  const modes = [
    {
      icon: AppWindow,
      title: HOW_LABELS.app,
      body: 'Start on Migration. Review the current recommendation and its impact before deciding.',
    },
    {
      icon: TerminalSquare,
      title: HOW_LABELS.cli,
      body: 'Prepare a schema or preview a change. The examples can update migration records.',
    },
    {
      icon: NotebookPen,
      title: HOW_LABELS.cockpit,
      body: 'Read the briefing for one group or a complete batch. Approval is a separate step.',
    },
  ];
  return (
    <section ref={ref} className="how-reveal flex flex-col gap-3" data-inview={inView}>
      <ModuleHeading copy={HOW_SECTIONS.threeWays} />
      <div className="grid gap-3 sm:grid-cols-3">
        {modes.map(({ icon: Icon, title, body }) => (
          <div key={title} className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4">
            <span className="flex size-9 items-center justify-center rounded-lg bg-[var(--brand)]/10">
              <Icon className="size-5 text-[var(--brand)]" aria-hidden />
            </span>
            <span className="text-sm font-semibold text-foreground">{title}</span>
            <span className="text-xs leading-relaxed text-muted-foreground">{body}</span>
          </div>
        ))}
      </div>
      <p className="text-[11px] text-muted-foreground">
        {HOW_HELP.deployment} If a review is missing or incompatible, stop. Do not substitute a command.
      </p>
    </section>
  );
}

function ReviewRoutes() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section ref={ref} className="how-reveal rounded-xl border border-border bg-card p-5" data-inview={inView}>
      <ModuleHeading copy={HOW_SECTIONS.reviews} className="mb-3" />
      <div className="grid gap-3 sm:grid-cols-2">
        {(['convert', 'bulk', 'workloads', 'results', 'rollback', 'recovery', 'cleanup'] as const).map((review) => (
          <div key={review} className="rounded-lg border border-border p-3">
            <ReviewLinks review={review} />
          </div>
        ))}
      </div>
      <p className="mt-3 text-xs text-muted-foreground">{HOW_HELP.review} On compatible deployments, open Advanced → Bulk convert.</p>
      <p className="mt-2 text-xs text-muted-foreground"><strong>{HOW_LABELS.rollback}.</strong> {HOW_HELP.history}</p>
      <p className="mt-2 text-xs text-muted-foreground"><strong>{HOW_LABELS.recovery}.</strong> {HOW_HELP.uncertain}</p>
      <details className="mt-2 text-xs text-muted-foreground">
        <summary className="cursor-pointer font-medium">{HOW_LABELS.approval}</summary>
        <p className="mt-1">{HOW_HELP.recovery}</p>
      </details>
    </section>
  );
}

function SafetyInHeadless() {
  const { ref, inView } = useInView<HTMLDivElement>();
  const items = [
    HOW_HELP.maintenance,
    HOW_HELP.outcome,
    HOW_HELP.deadlines,
    `${HOW_HELP.cleanup} ${HOW_HELP.grants}`,
  ];
  return (
    <section ref={ref} className="how-reveal rounded-xl border border-border bg-card p-5" data-inview={inView}>
      <ModuleHeading
        copy={SECTION_COPY.how.headlessGates}
        icon={<ShieldCheck className="size-4 text-[var(--brand)]" aria-hidden />}
      />
      <ul className="mt-3 grid gap-2 sm:grid-cols-2">
        {items.map((t) => (
          <li key={t} className="flex gap-2 rounded-lg border border-border bg-background p-3 text-[12px] text-foreground">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--brand)]" aria-hidden />
            {t}
          </li>
        ))}
      </ul>
    </section>
  );
}
