import { Undo2, Trash2, Clock, Info } from 'lucide-react';
import { Link } from 'react-router';
import { ModuleShell } from './components/ModuleShell';
import { Scrollytelling, type ScrollStep } from './components/Scrollytelling';
import { Swimlane, type SwimlaneStage } from './components/Swimlane';
import { NextLinks } from './components/NextLinks';
import { useInView } from '../../hooks/useInView';
import { ModuleHeading } from './components/ModuleHeading';
import { rollbackCopy, SECTION_COPY } from '../../lib/sectionCopy';
import { HOW_HELP, HOW_LABELS, HOW_LINKS } from './howCopy';
import { ReviewLinks } from './components/ReviewLinks';

/**
 * Happy path — the normal-table lifecycle end to end, taught as scrollytelling: a pinned
 * Swimlane (app-vs-you) advances through the lifecycle states as the reader scrolls the
 * steps. Keep each narrative with its matching example so they advance together.
 */

const STAGES: (SwimlaneStage & ScrollStep)[] = [
  {
    id: 'discover',
    label: 'Discover',
    state: 'DISCOVERED',
    job: 'job_00_profiler',
    appDoes: ['Shows recorded sizes, history, runtimes and sharing.', 'Lists known consumers and issues.'],
    youDo: ['Check existing results and coverage.', 'Confirm missing consumers with table owners.'],
    title: HOW_LABELS.discover,
    body: (
      <>
        Start on Migration. Another operator may have assessed the tables or published a plan already.{' '}
        {HOW_HELP.assessment} Sampled lineage can miss readers and writers.
        An empty scan does not mean migration is finished.
      </>
    ),
  },
  {
    id: 'plan',
    label: 'Plan',
    state: 'ELIGIBLE',
    job: 'job_02_wave_planner',
    appDoes: ['Shows planned groups, known dependencies and held tables.'],
    youDo: ['Inspect wave membership and size.', 'Coordinate any new plan with the team.'],
    title: HOW_LABELS.plan,
    body: 'One schema can span several waves. Replanning replaces the current plan for everyone. Check for active work first and review the new groups before acting.',
  },
  {
    id: 'dry_run',
    label: 'Check',
    state: 'DRY_RUN_OK',
    job: 'job_03_dry_run',
    appDoes: ['Shows the dry run results and reasons for any holds.'],
    youDo: ['Check the schema filters and the recorded evidence.', 'Resolve holds with the owners.'],
    title: HOW_LABELS.prepare,
    body: (
      <p>
        Check the schema, including other waves that may be affected. A blocked table waits for you;
        a passing check is not approval. A schedule estimate is advice, not proof that writers stopped.
      </p>
    ),
  },
  {
    id: 'freeze',
    label: 'Pause',
    state: 'FROZEN',
    job: 'job_03c_freeze',
    appDoes: ['Shows known jobs, streams and schema settings.', 'Reports recorded pauses separately from previews.'],
    youDo: ['Coordinate manual stops.', 'Approve required pauses and verify the result.'],
    title: HOW_LABELS.freeze,
    body: (
      <>
        <p>
          Check all users of shared jobs. Pausing triggers or cancelling active runs can affect other tables.
          Inspect the freeze ledger and actual workload status. A preview does not stop a job.
        </p>
        <ReviewLinks review="workloads" />
      </>
    ),
  },
  {
    id: 'lease',
    label: 'Grant',
    state: 'AUTHORIZED',
    job: 'job_03d_lease_ownership',
    appDoes: ['Shows missing privileges and who can grant them.'],
    youDo: ['Verify the convert identity.', 'Forward the exact request to the named grantor if needed.'],
    title: HOW_LABELS.lease,
    body: 'Review the affected objects. Authorize can add only missing privileges the convert identity can grant itself. It never changes ownership. Check that every table is authorized.',
  },
  {
    id: 'convert',
    label: 'Convert',
    state: 'CONVERTING → CONVERTED',
    job: 'job_04_convert',
    appDoes: ['Shows the plan, members, exclusions and reader warnings.', 'Submits the approved review to the job.'],
    youDo: ['Review impact and recovery limits.', 'Confirm each condition and type the exact wave or batch ID.'],
    title: HOW_LABELS.convert,
    body: (
      <>
        {HOW_HELP.review} {HOW_HELP.maintenance}
        <p className="mt-2">
          Your approval covers this review only;
          the job rechecks live conditions before changing tables. Use {HOW_HELP.runtime}.
        </p>
        <ReviewLinks review="convert" />
      </>
    ),
  },
  {
    id: 'validate',
    label: 'Verify',
    state: 'VALIDATED',
    job: 'job_05_validate',
    appDoes: ['Shows run evidence and validation results.'],
    youDo: ['Check the scope before validation.', 'Inspect any failed comparison with the original snapshot.'],
    title: HOW_LABELS.validate,
    body: (
      <>
        {HOW_HELP.outcome} A failed required validation check leaves the table converted. {HOW_HELP.uncertain}
        <ReviewLinks review="results" />
      </>
    ),
  },
  {
    id: 'unfreeze',
    label: 'Restart',
    state: 'VALIDATED',
    job: 'job_05b_unfreeze_verify',
    appDoes: ['Shows outstanding restoration and restart evidence.'],
    youDo: ['Check future triggers for VACUUM conflicts.', 'Approve restoration separately and verify the result.'],
    title: HOW_LABELS.unfreeze,
    body: (
      <>
        {HOW_HELP.restart} {HOW_HELP.forward}
        <ReviewLinks review="workloads" />
      </>
    ),
  },
  {
    id: 'finish',
    label: 'Finish',
    state: 'VALIDATED',
    job: 'job_08_reshare · job_08b_enable_compat · job_08c_enable_optimization',
    appDoes: ['Shows remaining decisions for this wave.'],
    youDo: ['Review each change separately.', 'Only defer sharing or external reader decisions, with a reason.'],
    title: HOW_LABELS.next,
    body: (
      <>
        Re-share affected Databricks-to-Databricks tables and verify membership. Prefer UC open APIs for external readers.
        Read-only Compatibility Mode needs a distinct empty location per table.
        <strong className="mt-2 block">{HOW_LABELS.optimize}</strong>
        {HOW_HELP.optimize}
      </>
    ),
  },
  {
    id: 'cleanup',
    label: 'Clean up',
    state: 'CLEANED',
    job: 'job_07_post_convert_cleanup',
    appDoes: ['Shows the recorded conversion cycle and cleanup deadline.'],
    youDo: ['Verify timing and table identity.', 'Inspect the outcome before any other action.'],
    title: HOW_LABELS.cleanup,
    body: (
      <>
        {HOW_HELP.cleanup} {HOW_HELP.grants}
        <ReviewLinks review="cleanup" />
      </>
    ),
  },
];

export function HappyPathPage() {
  return (
    <ModuleShell
      eyebrow="Module · 1 of 4"
      copy={SECTION_COPY.how.happyPath}
      backTo="/how-it-works"
      backLabel="How it works"
    >
      <Scrollytelling
        steps={STAGES}
        renderGraphic={(active) => <Swimlane stages={STAGES} activeIndex={active} />}
      />

      <Implications />
      <RollbackNet />
      <OneSchemaAtATime />

      <NextLinks links={[HOW_LINKS.overview, HOW_LINKS.convert, HOW_LINKS.runs]} />
    </ModuleShell>
  );
}

function Implications() {
  const { ref, inView } = useInView<HTMLDivElement>();
  const items = [
    { icon: Info, text: 'The table name stays the same. Data moves from external to managed storage.' },
    { icon: Clock, text: HOW_HELP.deadlines },
    { icon: Trash2, text: 'Predictive Optimization may remove old external files. Check evidence instead of assuming deletion.' },
  ];
  return (
    <section
      ref={ref}
      className="how-reveal rounded-xl border border-[var(--info-border)] bg-[var(--info-bg)] p-5"
      data-inview={inView}
    >
      <ModuleHeading copy={SECTION_COPY.how.convertMeans} />
      <ul className="mt-3 flex flex-col gap-2">
        {items.map(({ icon: Icon, text }) => (
          <li key={text} className="flex items-start gap-2 text-sm text-foreground">
            <Icon className="mt-0.5 size-4 shrink-0 text-[var(--info)]" aria-hidden />
            {text}
          </li>
        ))}
      </ul>
    </section>
  );
}

function RollbackNet() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section
      ref={ref}
      className="how-reveal rounded-xl border border-border bg-card p-5"
      data-inview={inView}
    >
      <ModuleHeading
        copy={SECTION_COPY.how.rollback}
        icon={<Undo2 className="size-4 text-[var(--brand)]" aria-hidden />}
      />
      <p className="mt-2 text-sm text-muted-foreground">
        {HOW_HELP.history} {rollbackCopy.impact}
      </p>
      <ul className="mt-3 grid gap-2 sm:grid-cols-2">
        {[
          'Check every member and exclusion against the original table identity and conversion cycle.',
          rollbackCopy.pause,
          'Only approve with a fresh, complete review, its impact digest and a reason.',
          rollbackCopy.verify,
        ].map((t) => (
          <li key={t} className="flex gap-2 rounded-lg border border-border bg-background p-3 text-[12px] text-foreground">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--brand)]" aria-hidden />
            {t}
          </li>
        ))}
      </ul>
      <ReviewLinks review="rollback" />
      <p className="my-3 text-sm text-muted-foreground">{HOW_HELP.recovery}</p>
      <ReviewLinks review="recovery" />
    </section>
  );
}

function OneSchemaAtATime() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section ref={ref} className="how-reveal rounded-xl border border-border bg-card p-5" data-inview={inView}>
      <ModuleHeading copy={SECTION_COPY.how.happyFocus} />
      <p className="mt-2 text-sm text-muted-foreground">
        Focus on a schema in Migration to see its recommendation. Check held tables and isolated
        streaming waves separately. Missing guidance does not mean the schema is finished.{' '}
        <Link to="/how-it-works/waves" className="font-medium text-[var(--brand)] hover:underline">
          How the order is chosen
        </Link>
      </p>
    </section>
  );
}
