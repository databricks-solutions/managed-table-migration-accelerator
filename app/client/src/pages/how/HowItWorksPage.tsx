import { Link } from 'react-router';
import { ArrowUpRight, KeyRound, Layers, Route, ShieldCheck, TerminalSquare, Waves as WavesIcon, type LucideIcon } from 'lucide-react';
import { cn } from '@databricks/appkit-ui/react';
import { Scrollytelling, type ScrollStep } from './components/Scrollytelling';
import { EstateMap } from './components/EstateMap';
import { Legend } from './components/Legend';
import { NextLinks } from './components/NextLinks';
import { WaveJourney } from './components/WaveJourney';
import { useInView } from '../../hooks/useInView';
import './how.css';
import { ModuleHeading } from './components/ModuleHeading';
import { SECTION_COPY } from '../../lib/sectionCopy';
import { HOW_HELP, HOW_LABELS, HOW_LINKS, HOW_RULES, HOW_SECTIONS } from './howCopy';
import { ReviewLinks } from './components/ReviewLinks';

/**
 * How it works — the landing. A single bird's-eye "estate map" (EstateMap) narrated by scroll:
 * one pinned graphic advances through the lifecycle as the reader scrolls the steps, then the
 * safety rail and the four deep-dive modules. Static/educational (no query data). Terminology
 * matches the App and backend verbatim (Workstreams, Convert, freeze) — never "papercuts".
 * The narrative text below is the accessible source of truth; EstateMap is aria-hidden.
 */

const STEPS: ScrollStep[] = [
  {
    id: 'discover',
    title: HOW_LABELS.discover,
    body: (
      <>
        Check Migration first. Another operator may have already assessed these tables.
        Find a table in Tables, review issues in Needs attention and inspect runs in Activity.
        The profiler checks Unity Catalog metadata, history, sharing and sampled lineage. {HOW_HELP.assessment}
      </>
    ),
  },
  {
    id: 'plan',
    title: HOW_LABELS.plan,
    body: (
      <>
        <code className="font-mono text-[12px]">job_02_wave_planner</code> groups eligible tables into
        waves. Each belongs to one plan. A small pilot limits the first change.
        Check held tables separately, even if the plan is finished.
      </>
    ),
  },
  {
    id: 'prepare',
    title: HOW_LABELS.prepare,
    body: (
      <>
        A dry run checks the schema, which may include other waves. A pass alone does not approve conversion.
        Preview shared workloads and coordinate manual stops. Approve any pauses and missing grants separately.
        A preview is not proof that a job stopped.
        <ReviewLinks review="workloads" />
      </>
    ),
  },
  {
    id: 'convert',
    title: HOW_LABELS.convert,
    body: (
      <>
        {HOW_HELP.review} {HOW_HELP.maintenance} Check reader warnings and type the exact ID before approving.
        The job rechecks live conditions before changing tables.
        <ReviewLinks review="convert" />
      </>
    ),
  },
  {
    id: 'validate',
    title: HOW_LABELS.validate,
    body: (
      <>
        {HOW_HELP.outcome} Validation compares managed tables to their original snapshots.
        A failed required check leaves a table converted but not validated. {HOW_HELP.uncertain}
        <ReviewLinks review="results" />
      </>
    ),
  },
  {
    id: 'finish',
    title: HOW_LABELS.unfreeze,
    body: (
      <>
        {HOW_HELP.restart} {HOW_HELP.forward} Review sharing, external readers and optimization separately.
        Only sharing and external reader decisions can be deferred with a reason.
        <ReviewLinks review="workloads" />
      </>
    ),
  },
  {
    id: 'rollback',
    title: HOW_LABELS.rollback,
    body: (
      <>
        Rollback is an alternative, not the next step. {HOW_HELP.history} {HOW_HELP.deadlines}
        Inspect an interrupted operation separately with its owner.
        <ReviewLinks review="rollback" />
        <ReviewLinks review="recovery" />
      </>
    ),
  },
  {
    id: 'cleanup',
    title: HOW_LABELS.cleanup,
    body: (
      <>
        {HOW_HELP.cleanup} In this example, the owner verifies cleanup before reviewing permissions.
        <ReviewLinks review="cleanup" />
      </>
    ),
  },
  {
    id: 'grants',
    title: HOW_LABELS.grants,
    body: `${HOW_HELP.grants} Check every dependent table before removing a shared grant. Only proven additions by Authorize qualify.`,
  },
];

interface Module {
  to: string;
  title: string;
  teaser: string;
  icon: LucideIcon;
}

const MODULES: Module[] = [
  {
    to: '/how-it-works/happy-path',
    title: SECTION_COPY.how.happyPath.title,
    teaser: SECTION_COPY.how.happyPath.subtitle,
    icon: Route,
  },
  {
    to: '/how-it-works/workstreams',
    title: HOW_SECTIONS.workstreamsModule.title,
    teaser: HOW_SECTIONS.workstreamsModule.subtitle,
    icon: Layers,
  },
  {
    to: '/how-it-works/waves',
    title: HOW_SECTIONS.wavesModule.title,
    teaser: HOW_SECTIONS.wavesModule.subtitle,
    icon: WavesIcon,
  },
  {
    to: '/how-it-works/direct',
    title: HOW_SECTIONS.directModule.title,
    teaser: HOW_SECTIONS.directModule.subtitle,
    icon: TerminalSquare,
  },
];

export function HowItWorksPage() {
  return (
    <div className="how-academy mx-auto flex max-w-4xl flex-col gap-6">
      <Hero />
      <Legend />
      <WaveJourney />

      <section className="flex flex-col gap-2">
        <ModuleHeading copy={SECTION_COPY.how.atAGlance} />
        <div className="mt-2">
          <Scrollytelling steps={STEPS} renderGraphic={(active) => <EstateMap activeStep={active} />} />
        </div>
      </section>

      <SafetyRail />
      <WhoCanConvert />
      <ModulesGrid />

      <NextLinks
        links={[
          HOW_LINKS.overview,
          HOW_LINKS.held,
          { to: '/dashboard', label: 'Estate dashboard', description: 'The live migration KPIs and burn-down.' },
        ]}
      />
    </div>
  );
}

function Hero() {
  return (
    <section className="rounded-xl border-0 bg-[var(--surface-deep)] p-6 text-[var(--fg-on-dark)]">
      <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[var(--label-on-dark)]">
        How it works
      </span>
      <h1 className="mt-1 text-[24px] font-semibold text-[var(--fg-on-dark)]">{SECTION_COPY.how.hub.title}</h1>
      <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[var(--fg-on-dark-2)]">
        {SECTION_COPY.how.hub.subtitle}{' '}
        <strong className="text-[var(--fg-on-dark)]">{SECTION_COPY.how.hub.detail}</strong>
      </p>
    </section>
  );
}

function SafetyRail() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section ref={ref} className="how-reveal rounded-xl border border-border bg-card p-5" data-inview={inView}>
      <ModuleHeading
        copy={HOW_SECTIONS.safetyRail}
        icon={<ShieldCheck className="size-4 text-[var(--brand)]" aria-hidden />}
      />
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {HOW_RULES.map((r) => (
          <div key={r.title} className="flex flex-col gap-1 rounded-lg border border-border bg-background p-3">
            <span className="text-[12px] font-semibold text-foreground">{r.title}</span>
            <span className="text-[11px] leading-snug text-muted-foreground">{r.detail}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

const CONVERT_RULE: { title: string; detail: string }[] = [
  { title: 'USE CATALOG and USE SCHEMA', detail: 'On the catalog and the schema that hold the table.' },
  { title: 'Ownership or MANAGE', detail: 'On the table, its schema or its catalog: direct, inherited, or through a group.' },
  { title: 'SELECT and MODIFY', detail: 'On the table, unless the convert identity owns it.' },
  { title: 'Who grants the rest', detail: 'Authorize grants what the convert identity can grant itself. The grant script names who must grant the rest.' },
];

function WhoCanConvert() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section ref={ref} className="how-reveal rounded-xl border border-border bg-card p-5" data-inview={inView}>
      <ModuleHeading
        copy={SECTION_COPY.how.whoCanConvert}
        icon={<KeyRound className="size-4 text-[var(--brand)]" aria-hidden />}
      />
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        {CONVERT_RULE.map((r) => (
          <div key={r.title} className="flex flex-col gap-1 rounded-lg border border-border bg-background p-3">
            <span className="text-[12px] font-semibold text-foreground">{r.title}</span>
            <span className="text-[11px] leading-snug text-muted-foreground">{r.detail}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function ModulesGrid() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section className="flex flex-col gap-3">
      <ModuleHeading copy={SECTION_COPY.how.goDeeper} />
      <div ref={ref} className="how-stagger grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-inview={inView}>
        {MODULES.map((m, i) => {
          const Icon = m.icon;
          return (
            <Link
              key={m.to}
              to={m.to}
              style={{ ['--i' as string]: i }}
              className={cn(
                'how-press group flex flex-col gap-3 rounded-xl border border-border bg-card p-4',
                'hover:border-[var(--brand)]',
              )}
            >
              <span className="flex size-9 items-center justify-center rounded-lg bg-[var(--brand)]/10">
                <Icon className="size-5 text-[var(--brand)]" aria-hidden />
              </span>
              <span className="flex flex-col gap-1">
                <span className="flex items-center gap-1 text-sm font-semibold text-foreground">
                  {m.title}
                  <ArrowUpRight
                    className="size-3.5 text-muted-foreground transition-colors group-hover:text-[var(--brand)]"
                    aria-hidden
                  />
                </span>
                <span className="text-xs leading-relaxed text-muted-foreground">{m.teaser}</span>
              </span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}
