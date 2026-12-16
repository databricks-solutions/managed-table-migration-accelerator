import { Snowflake, ArrowLeftRight, Play, AlertTriangle, KeyRound } from 'lucide-react';
import { ModuleShell } from './components/ModuleShell';
import { WaveBucketViz } from './components/WaveBucketViz';
import { NextLinks } from './components/NextLinks';
import { Stepper, type StepperStep } from '../../components/Stepper';
import { useInView } from '../../hooks/useInView';
import { ModuleHeading } from './components/ModuleHeading';
import { SECTION_COPY } from '../../lib/sectionCopy';
import { RECOMMENDATION_ORDER } from './waveJourney.pure';
import { HOW_HELP, HOW_LABELS, HOW_LINKS, HOW_SECTIONS } from './howCopy';
import { ReviewLinks } from './components/ReviewLinks';

/**
 * Schemas & waves — why migration runs in batches, how the planner shapes them, what a replan
 * does to the plan and to campaign readiness, and two separate decisions around conversion:
 * freeze (what it pauses and why) and Authorize (what it grants and why). Ownership never changes.
 * Grounded in the planner + freeze + convert-permission contracts; terminology matches the App and backend.
 */

const FREEZE_BRACKET: StepperStep[] = [
  { id: 'freeze', label: HOW_LABELS.freeze, status: 'done', sublabel: 'job_03c_freeze' },
  { id: 'convert', label: HOW_LABELS.convert, status: 'active', sublabel: 'job_04_convert' },
  { id: 'validate', label: HOW_LABELS.validate, status: 'pending', sublabel: 'job_05_validate' },
  { id: 'unfreeze', label: HOW_LABELS.unfreeze, status: 'pending', sublabel: 'job_05b' },
];

const FREEZE_INCLUDES = [
  { op: 'PAUSE_JOB', text: 'Pause the attributed compaction, OPTIMIZE, or VACUUM job.' },
  { op: 'PAUSE_WRITER_JOB', text: 'Pause the writer schedule or trigger and cancel active runs. Check shared impact first.' },
  { op: 'DISABLE_PO', text: 'Disable Predictive Optimization on the schema.' },
  { op: 'STOP_STREAM_JOB', text: 'Stop an attributed structured-streaming job.' },
  { op: 'STOP_PIPELINE', text: 'Stop an attributed DLT pipeline.' },
];

// Removing Authorize grants is a separate Jobs decision, not a side effect of VACUUM.
const LEASE_BRACKET: StepperStep[] = [
  { id: 'lease', label: HOW_LABELS.lease, status: 'done', sublabel: 'job_03d (Authorize)' },
  { id: 'convert', label: HOW_LABELS.convert, status: 'active', sublabel: 'job_04_convert' },
  { id: 'restore', label: HOW_LABELS.grants, status: 'pending', sublabel: HOW_LABELS.approval },
];

const LEASE_INCLUDES = [
  { op: 'GRANT', text: 'Add only missing privileges the convert identity can grant itself.' },
  { op: 'REVOKE', text: 'Review only proven additions. Keep existing privileges and grants still needed by other tables.' },
];

export function WavesConceptPage() {
  return (
    <ModuleShell
      eyebrow="Module · 3 of 4"
      copy={HOW_SECTIONS.wavesModule}
      backTo="/how-it-works"
      backLabel="How it works"
    >
      <SchemaVsWave />

      <section className="rounded-xl border border-border bg-card p-5">
        <ModuleHeading copy={HOW_SECTIONS.buckets} className="mb-4" />
        <WaveBucketViz />
      </section>

      <Planning />
      <Campaign />
      <FocusOrder />
      <FreezeBracket />
      <LeaseBracket />

      <NextLinks
        links={[
          { to: '/waves', label: 'Waves', description: 'The live plan, per-wave readiness and drift.' },
          HOW_LINKS.workloads,
          HOW_LINKS.runs,
        ]}
      />
    </ModuleShell>
  );
}

function SchemaVsWave() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section ref={ref} className="how-reveal grid gap-3 sm:grid-cols-2" data-inview={inView}>
      <div className="rounded-xl border border-border bg-card p-4">
        <h3 className="text-sm font-semibold text-foreground">A schema</h3>
        <p className="mt-1.5 text-[12px] text-muted-foreground">
          Use <code className="font-mono text-[11px]">catalog.schema</code> to check readiness or find a group.
          It can include several waves. Neither a schema nor a bucket is approval to convert.
        </p>
      </div>
      <div className="rounded-xl border border-border bg-card p-4">
        <h3 className="text-sm font-semibold text-foreground">A wave</h3>
        <p className="mt-1.5 text-[12px] text-muted-foreground">
          A planned group identified by{' '}
          <code className="font-mono text-[11px]">(plan_run_id, wave_id)</code>. A pilot limits the first change;
          streaming needs an explicitly selected, isolated wave.
        </p>
      </div>
    </section>
  );
}

function Planning() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section ref={ref} className="how-reveal rounded-xl border border-border bg-card p-5" data-inview={inView}>
      <ModuleHeading copy={SECTION_COPY.how.replan} />
      <p className="mt-2 text-sm text-muted-foreground">
        Replanning replaces the current plan for everyone. Review the new plan ID, wave ID and members.
        In Advanced → Bulk convert, review the whole batch again, including finished waves.
        A new plan does not change historical rollback membership. {HOW_HELP.history}
      </p>
      <div className="mt-3 flex items-start gap-2 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" aria-hidden />
        <p className="text-[12px] text-foreground">
          Do not replan during active or unresolved work. {HOW_HELP.uncertain}
        </p>
      </div>
      <ReviewLinks review="recovery" />
    </section>
  );
}

function FocusOrder() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section ref={ref} className="how-reveal rounded-xl border border-border bg-card p-5" data-inview={inView}>
      <ModuleHeading copy={HOW_SECTIONS.focusOrder} />
      <p className="mt-2 text-sm text-muted-foreground">
        Focusing on a schema in Migration does not change the team recommendation. Shared workloads can
        affect other schemas. Team priorities can change the order of recommendations, not the checks:
      </p>
      <ol className="mt-3 flex flex-col gap-2">
        {RECOMMENDATION_ORDER.map((r, i) => (
          <li key={r.id} className="flex items-start gap-3 text-sm">
            <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border text-[11px] tabular-nums">
              {i + 1}
            </span>
            <span>
              <strong>{r.label}.</strong> <span className="text-muted-foreground">{r.why}</span>
            </span>
          </li>
        ))}
      </ol>
      <p className="mt-3 text-[12px] text-muted-foreground">
        A pin can clear when every planned wave finishes. Check held and unplanned tables separately.
      </p>
    </section>
  );
}

function Campaign() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section ref={ref} className="how-reveal rounded-xl border border-border bg-card p-5" data-inview={inView}>
      <ModuleHeading copy={SECTION_COPY.how.campaign} />
      <p className="mt-2 text-sm text-muted-foreground">
        A campaign (<code className="font-mono text-[12px]">job_10_campaign</code>) is per-schema{' '}
        <em>prep</em>: it resolves scope, runs the dry-run, refreshes the recommendation, and writes a{' '}
        <code className="font-mono text-[12px]">GO / NO-GO</code> verdict. It <strong>never converts</strong>.
        A verdict is a point-in-time reading for a schema — so a re-plan that reshuffles wave membership
        underneath it means a prior GO must be re-checked (verdicts also go stale after a freshness window).
      </p>
    </section>
  );
}

function FreezeBracket() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section ref={ref} className="how-reveal rounded-xl border border-border bg-card p-5" data-inview={inView}>
      <ModuleHeading
        copy={SECTION_COPY.how.freezeBracket}
        icon={<Snowflake className="size-4 text-[var(--info)]" aria-hidden />}
      />
      <div className="mt-4">
        <p className="text-xs text-muted-foreground">{HOW_LABELS.sample}</p>
        <Stepper variant="bracket" steps={FREEZE_BRACKET} />
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-lg border border-border bg-background p-3">
          <h3 className="text-[9px] font-semibold uppercase tracking-[0.12em] text-[var(--info)]">
            What freeze includes
          </h3>
          <ul className="mt-2 flex flex-col gap-1.5">
            {FREEZE_INCLUDES.map((f) => (
              <li key={f.op} className="flex items-start gap-2 text-[12px] text-foreground">
                <code className="mt-0.5 rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {f.op}
                </code>
                {f.text}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-muted-foreground">
            {HOW_HELP.forward} {HOW_HELP.restart}
          </p>
        </div>

        <div className="rounded-lg border border-border bg-background p-3">
          <h3 className="text-[9px] font-semibold uppercase tracking-[0.12em] text-[var(--brand)]">
            Why it{'\u2019'}s necessary
          </h3>
          <p className="mt-2 text-[12px] text-foreground">
            Concurrent OPTIMIZE, clustering or Predictive Optimization (PO) can disrupt conversion.
            VACUUM can remove files while the job checks them. {HOW_HELP.maintenance}
          </p>
        </div>
      </div>

      <div className="mt-3 flex flex-col gap-2 rounded-lg border border-border bg-background p-3">
        <div className="flex items-center gap-2 text-[12px] font-medium text-foreground">
          <ArrowLeftRight className="size-4 text-muted-foreground" aria-hidden />
          The honest boundary
        </div>
        <ul className="flex flex-col gap-1.5 text-[12px] text-muted-foreground">
          <li className="flex items-start gap-2">
            <Play className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            Approve pauses separately. Coordinate manual stops with owners, including external writers.
            Only a human in Jobs can confirm an ambiguous maintenance workspace after checking it independently.
          </li>
          <li className="flex items-start gap-2">
            <Play className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            Conversion never pauses workloads. It checks required coverage against the freeze ledger.
            Missing lineage is not proof that workloads are idle.
          </li>
        </ul>
        <ReviewLinks review="workloads" />
      </div>
    </section>
  );
}

function LeaseBracket() {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <section ref={ref} className="how-reveal rounded-xl border border-border bg-card p-5" data-inview={inView}>
      <ModuleHeading
        copy={SECTION_COPY.how.leaseBracket}
        icon={<KeyRound className="size-4 text-[var(--info)]" aria-hidden />}
      />
      <div className="mt-4">
        <p className="text-xs text-muted-foreground">{HOW_LABELS.sample}</p>
        <Stepper variant="bracket" steps={LEASE_BRACKET} />
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-lg border border-border bg-background p-3">
          <h3 className="text-[9px] font-semibold uppercase tracking-[0.12em] text-[var(--info)]">
            What Authorize includes
          </h3>
          <ul className="mt-2 flex flex-col gap-1.5">
            {LEASE_INCLUDES.map((f) => (
              <li key={f.op} className="flex items-start gap-2 text-[12px] text-foreground">
                <code className="mt-0.5 rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {f.op}
                </code>
                {f.text}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-muted-foreground">
            Check <code className="font-mono text-[10px]">ownership_ledger</code> for evidence.
            Approval for VACUUM does not include permission changes.
          </p>
        </div>

        <div className="rounded-lg border border-border bg-background p-3">
          <h3 className="text-[9px] font-semibold uppercase tracking-[0.12em] text-[var(--brand)]">
            Why it{'\u2019'}s necessary
          </h3>
          <p className="mt-2 text-[12px] text-foreground">
            <code className="font-mono text-[11px]">SET MANAGED</code> — and the rollback{"'"}s{' '}
            <code className="font-mono text-[11px]">UNSET MANAGED</code> — need the convert identity to hold{' '}
            <strong>ownership or MANAGE</strong> on the table, its schema or its catalog, plus USE CATALOG, USE
            SCHEMA, and SELECT and MODIFY unless it owns the table. Authorize grants what it can grant itself.
            The grant script names who must grant the rest. A table already authorized needs nothing.
          </p>
        </div>
      </div>

      <div className="mt-3 flex flex-col gap-2 rounded-lg border border-border bg-background p-3">
        <div className="flex items-center gap-2 text-[12px] font-medium text-foreground">
          <ArrowLeftRight className="size-4 text-muted-foreground" aria-hidden />
          The honest boundary
        </div>
        <ul className="flex flex-col gap-1.5 text-[12px] text-muted-foreground">
          <li className="flex items-start gap-2">
            <Play className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            Only <strong>grants</strong> change, never ownership — Authorize never runs{' '}
            <code className="font-mono text-[11px]">SET MANAGED</code>, never touches data, never VACUUMs.
          </li>
          <li className="flex items-start gap-2">
            <Play className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            Restarting workloads at 05b does not remove grants. {HOW_HELP.grants}
          </li>
          <li className="flex items-start gap-2">
            <Play className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            Dry-run by default and a <strong>separate launch</strong>. Tables already authorized are skipped.
          </li>
        </ul>
      </div>
    </section>
  );
}
