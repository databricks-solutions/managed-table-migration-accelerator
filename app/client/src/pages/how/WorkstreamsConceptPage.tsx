import { Link } from 'react-router';
import { ModuleShell } from './components/ModuleShell';
import { WorkstreamTimeline } from './components/WorkstreamTimeline';
import { CodeReveal } from './components/CodeReveal';
import { NextLinks } from './components/NextLinks';
import { useInView } from '../../hooks/useInView';
import { TRACKS } from './workstreams.data';
import { ModuleHeading } from './components/ModuleHeading';
import { HOW_HELP, HOW_LABELS, HOW_LINKS, HOW_SECTIONS } from './howCopy';

/**
 * Workstreams — the edge cases that need handling around convert. The App calls these
 * "Workstreams" (never "papercuts"); under the hood each is a track raised by one manifest
 * signal and tracked in the migration_actions queue. Each track is a lifecycle of one or two
 * action steps that BRACKET convert — a PRE_CONVERT action and, for freeze/stop, its
 * POST_CONVERT partner (UNFREEZE_COMPACTION / RESTART_STREAM). The timeline puts CONVERT at
 * the centre; selecting any step opens its whole bracket so the required post-convert restart
 * is never hidden. Path-based access gets a dedicated code-reveal.
 */

/** The sample tracks and the signals behind them. */
const TRACK_CHIPS: { label: string; signal: string }[] = TRACKS.map((t) => ({
  label: t.label,
  signal: t.signal,
}));

export function WorkstreamsConceptPage() {
  return (
    <ModuleShell
      eyebrow="Module · 2 of 4"
      copy={HOW_SECTIONS.workstreamsModule}
      backTo="/how-it-works"
      backLabel="How it works"
    >
      <QueueIntro />

      <section className="rounded-xl border border-border bg-card p-5">
        <ModuleHeading copy={HOW_SECTIONS.workstreamTimeline} className="mb-4" />
        <WorkstreamTimeline tracks={TRACKS} />
        <p className="mt-3 text-[12px] text-muted-foreground">
          These examples distinguish queue blockers from other steps. Conversion also checks required
          stream stops independently. Restarting affected streams is mandatory, even with an empty queue.
        </p>
      </section>

      <section className="rounded-xl border border-border bg-card p-5">
        <ModuleHeading copy={HOW_SECTIONS.pathAccess} className="mb-4" />
        <CodeReveal
          before={'df = spark.read.format("delta") \\\n  .load("s3://lake/prod/sales/orders")'}
          after={'df = spark.table("prod.sales.orders")'}
          caption={HOW_HELP.path}
        />
      </section>

      <NextLinks
        links={[
          { to: '/workstreams', label: 'Workstreams', description: 'The live queue and per-track evidence.' },
          HOW_LINKS.workloads,
          HOW_LINKS.held,
          HOW_LINKS.manual,
        ]}
      />
    </ModuleShell>
  );
}

function QueueIntro() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section ref={ref} className="how-reveal rounded-xl border border-border bg-card p-5" data-inview={inView}>
      <ModuleHeading copy={HOW_SECTIONS.actionQueue} />
      <p className="mt-2 text-sm text-muted-foreground">
        Explore {TRACKS.length} examples from the work queue. Select a pause or stop to see its
        matching follow-up. Check actual shared workload status with the owners before acting.
        A note or assignment does not resolve a hold.
      </p>
      <p className="mt-2 text-xs text-muted-foreground">
        Check <Link to="/workstreams/ownership" className="underline">{HOW_LABELS.permissions}</Link> for
        missing grants. Authorize never changes ownership. Review redundant schedules under{' '}
        <Link to="/workstreams/maintenance" className="underline">{HOW_LABELS.retirement}</Link>.
      </p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {TRACK_CHIPS.map((t) => (
          <span
            key={t.label}
            className="flex items-center gap-1.5 rounded-full border border-border bg-muted px-2.5 py-1 text-[11px] text-muted-foreground"
          >
            {t.label}
            <code className="break-all font-mono text-[9px] opacity-70">{t.signal}</code>
          </span>
        ))}
      </div>
      <p className="mt-3 text-xs text-muted-foreground">
        Check held tables separately. For example, a missing or unverified managed location can
        block conversion even when there are no open actions.
      </p>
    </section>
  );
}
