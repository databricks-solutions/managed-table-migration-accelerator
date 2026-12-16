/**
 * waveJourney.pure — the journey one wave takes from dry-run to "next wave", as teaching data.
 * Pure (no React) so the order is unit-tested and the graphic just renders it. Bracketed
 * (`optional`) steps apply only when the wave needs them. This is an example, not a scheduler.
 */
import { HOW_HELP, HOW_LABELS } from './howCopy';

export type JourneyPhase = 'before' | 'convert' | 'after';

export interface JourneyStep {
  id: string;
  label: string;
  /** Recommended only when it applies to the wave; skipped otherwise. */
  optional: boolean;
  phase: JourneyPhase;
  /** The backend job the step runs. Absent only for the terminal "next wave" marker. */
  job?: string;
  /** When an optional step applies, or what a required step does. */
  when: string;
}

export const WAVE_JOURNEY: readonly JourneyStep[] = [
  {
    id: 'dry_run', label: HOW_LABELS.prepare, optional: false, phase: 'before', job: 'job_03_dry_run',
    when: 'Check the selected schema. A pass alone does not approve conversion.',
  },
  {
    id: 'freeze', label: HOW_LABELS.freeze, optional: true, phase: 'before', job: 'job_03c_freeze',
    when: 'Review maintenance, schema settings, streams and writers. Shared jobs can affect tables outside the wave.',
  },
  {
    id: 'lease', label: HOW_LABELS.lease, optional: true, phase: 'before', job: 'job_03d_lease_ownership',
    when: 'Authorize grants only missing privileges the convert identity can grant itself. Ownership never changes.',
  },
  {
    id: 'convert', label: HOW_LABELS.convert, optional: false, phase: 'convert', job: 'job_04_convert',
    when: HOW_HELP.review,
  },
  {
    id: 'validate', label: HOW_LABELS.validate, optional: false, phase: 'convert', job: 'job_05_validate',
    when: HOW_HELP.outcome,
  },
  {
    id: 'unfreeze', label: HOW_LABELS.unfreeze, optional: true, phase: 'after', job: 'job_05b_unfreeze_verify',
    when: HOW_HELP.restart,
  },
  {
    id: 'reshare', label: HOW_LABELS.reshare, optional: true, phase: 'after', job: 'job_08_reshare',
    when: 'Databricks-to-Databricks recipients do not get the new location automatically.',
  },
  {
    id: 'compat', label: HOW_LABELS.compat, optional: true, phase: 'after', job: 'job_08b_enable_compat',
    when: 'Prefer UC open APIs. Read-only Compatibility Mode needs a distinct empty location per table.',
  },
  {
    id: 'optimize', label: HOW_LABELS.optimize, optional: true, phase: 'after', job: 'job_08c_enable_optimization',
    when: HOW_HELP.optimize,
  },
  {
    id: 'next_wave', label: HOW_LABELS.next, optional: false, phase: 'after',
    when: 'Check the recommendation and held tables. Nothing starts automatically.',
  },
];

/** The journey as one line, optional steps in brackets: `dry-run → [freeze] → … → next wave`. */
export function journeyLine(steps: readonly JourneyStep[] = WAVE_JOURNEY): string {
  return steps.map((s) => (s.optional ? `[${s.label}]` : s.label)).join(' → ');
}

/** The optional steps of one phase, in journey order (for the "applies when" legend). */
export function optionalSteps(phase: JourneyPhase, steps: readonly JourneyStep[] = WAVE_JOURNEY): JourneyStep[] {
  return steps.filter((s) => s.optional && s.phase === phase);
}

/**
 * The order the recommendation picks work in (`migration.focus.resolve_with_pins`), as teaching
 * data. The same order runs inside one schema in focus mode, minus the team-priority rung.
 */
export interface OrderRung {
  id: 'replan' | 'started' | 'finishing' | 'pins' | 'default';
  label: string;
  why: string;
}

export const RECOMMENDATION_ORDER: readonly OrderRung[] = [
  { id: 'replan', label: HOW_LABELS.planCheck, why: 'Review setup or planning only when recommended. Missing evidence requires inspection.' },
  { id: 'started', label: HOW_LABELS.inProgress, why: 'Check interrupted work in Activity. A new review must wait for resolution.' },
  { id: 'finishing', label: HOW_LABELS.finishing, why: 'Check restarts, sharing, external readers and optimization before moving on.' },
  { id: 'pins', label: HOW_LABELS.pins, why: 'The first active pinned schema takes priority. Blocked pins stay visible.' },
  { id: 'default', label: HOW_LABELS.planOrder, why: 'A pilot typically comes first. Follow the current recommendation, not the first listed wave.' },
];

