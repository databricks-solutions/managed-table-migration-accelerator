import type { StepperStep } from '../../components/Stepper';
import { STEP_COPY } from '../../lib/sectionCopy';
import { hasReadinessVerdict } from './readinessVerdict.pure';

const STAGES = ['Discover', 'Prepare', 'Convert', 'Verify', 'Finish'] as const;
export type JourneyPhase = (typeof STAGES)[number];

/** Project a supplied step, never select one. `profile` is a local landing label only. */
export function displayStage(step: string): JourneyPhase | null {
  if (step === 'profile') return 'Discover';
  if (['replan', 'prep', 'freeze', 'lease'].includes(step)) return 'Prepare';
  if (step === 'convert') return 'Convert';
  if (step === 'validate') return 'Verify';
  if (['unfreeze', 'reshare', 'compat', 'optimize'].includes(step)) return 'Finish';
  return null;
}

/** Only conversion gets live review facts. Interrupted work is inspection only. */
export function isConvertStep(kind: string | null | undefined): boolean {
  return kind === 'convert';
}

/**
 * How a wave-level convert fact should be presented for a given `next_step_kind`:
 *   - `live`    — describes THIS step now (render normally).
 *   - `preview` — describes the UPCOMING convert, not this step (render under a preview group,
 *                 labelled so it never reads as "needed now").
 *   - `na`      — does not apply to this step (omit, or render an explicit N/A).
 */
export type FactMode = 'live' | 'preview' | 'na';

export interface StepPresentation {
  /** One-line, step-specific description for the card's CardDescription. */
  description: string;
  /** Recommended-compute sizing (advisory convert sizing of the wave's largest table). */
  recommendedCompute: FactMode;
  /** Rollback for conversion; prior settings for workload changes. */
  reversible: FactMode;
  /** ETA / max-downtime (both are convert-copy figures). */
  downtime: FactMode;
  /** Downstream blast radius of the (eventual) convert. */
  blastRadius: FactMode;
  /** POST_CONVERT follow-ups (streaming restart / re-share / compat / below-floor). */
  followUps: FactMode;
}

// No conversion facts for steps we don't recognize.
type StepModes = Omit<StepPresentation, 'description'>;

const _READONLY_DEFAULT: StepModes = {
  recommendedCompute: 'na',
  reversible: 'na',
  downtime: 'na',
  blastRadius: 'na',
  followUps: 'na',
};

const _READONLY_DESCRIPTION = 'Review the current migration status and any outstanding work.';

// Keep subtask-specific facts separate from the broad stage on the rail.
const _LIVE: StepModes = { recommendedCompute: 'live', reversible: 'live', downtime: 'live', blastRadius: 'live', followUps: 'live' };
const _FINISH: StepModes = { ..._READONLY_DEFAULT, followUps: 'live' };

const _STEP_MODES: Record<string, StepModes> = {
  convert: _LIVE,
  prep: { recommendedCompute: 'preview', reversible: 'na', downtime: 'preview', blastRadius: 'preview', followUps: 'preview' },
  validate: _READONLY_DEFAULT,
  freeze: { ..._READONLY_DEFAULT, reversible: 'preview', followUps: 'preview' },
  lease: { ..._READONLY_DEFAULT, followUps: 'preview' },
  unfreeze: { ..._FINISH, reversible: 'preview' },
  reshare: _FINISH,
  compat: _FINISH,
  optimize: _FINISH,
  actions: _READONLY_DEFAULT,
  replan: _READONLY_DEFAULT,
};

/**
 * Presentation profile for a `next_step_kind` (pure). Unknown/absent kinds fall to the
 * read-only default so a card never presents convert facts as live for a step that isn't one.
 */
export function stepPresentation(kind: string | null | undefined): StepPresentation {
  const k = (kind ?? '').toLowerCase();
  return {
    ...(Object.hasOwn(_STEP_MODES, k) ? _STEP_MODES[k] : _READONLY_DEFAULT),
    description: k !== 'done' && Object.hasOwn(STEP_COPY, k) ? STEP_COPY[k].description : _READONLY_DESCRIPTION,
  };
}

/**
 * One block of the next-step card. Face blocks show without opening anything; the rest sit in its
 * collapsed Details. `technicalSummary` (the conductor's directive) and `convertWindow`
 * (`min_slack_min`) are also gated on their data in the component.
 */
export type CardBlock =
  | 'spine'
  | 'verdict'
  | 'scope'
  | 'tables'
  | 'reversible'
  | 'maxDowntime'
  | 'prepWaves'
  | 'job'
  | 'owners'
  | 'time'
  | 'recommendedCompute'
  | 'blastRadius'
  | 'convertWaves'
  | 'upcomingConvert'
  | 'followUps'
  | 'technicalSummary'
  | 'convertWindow';

export interface CardLayout {
  /** Shown without opening anything, in this order, above the step's button. */
  face: CardBlock[];
  /** Inside the collapsed Details, in this order. */
  details: CardBlock[];
}

/**
 * Which of the next-step card's blocks show on its face and which wait in Details. Derived from
 * `stepPresentation` so the two cannot drift: the same blocks render as before, only the layer
 * changes. The face answers "what is it, how much, can I undo it, and the downtime"; everything
 * else is one click away.
 */
export function cardLayout(kind: string | null | undefined): CardLayout {
  const p = stepPresentation(kind);
  const prep = kind === 'prep';
  const face: CardBlock[] = [];
  // The freeze card draws this same bar itself (cardSpine('freeze')): never two on one card.
  if (kind !== 'freeze' && cardSpine(kind) !== null) face.push('spine');
  if (hasReadinessVerdict(kind)) face.push('verdict');
  face.push('scope');
  // Schema checks and post-conversion work don't target the group's remaining tables.
  if (hasReadinessVerdict(kind)) face.push('tables');
  if (p.reversible !== 'na') face.push('reversible');
  if (p.downtime === 'live') face.push('maxDowntime');
  if (prep) face.push('prepWaves');

  const details: CardBlock[] = ['job', 'owners'];
  if (p.downtime === 'live') details.push('time');
  if (p.recommendedCompute === 'live') details.push('recommendedCompute');
  if (p.blastRadius === 'live') details.push('blastRadius');
  if (isConvertStep(kind)) details.push('convertWaves');
  if ([p.recommendedCompute, p.downtime, p.blastRadius].includes('preview')) details.push('upcomingConvert');
  if (p.followUps !== 'na') details.push('followUps');
  details.push('technicalSummary', 'convertWindow');
  return { face, details };
}

/** The caller matches the publication to a group. Its position is not evidence
 * of earlier job outcomes. Discovery and planning have no selected group. */
export function cardSpine(kind: string | null | undefined): StepperStep[] | null {
  if (!kind || kind === 'profile' || kind === 'replan') return null;
  const active = displayStage(kind);
  if (!active) return null;
  return STAGES.map((label): StepperStep => {
    const id = label.toLowerCase();
    return label === active
      ? { id, label, status: 'active', sublabel: STEP_COPY[kind].title }
      : { id, label, status: 'pending' };
  });
}

const SIZING_BLOCKS: readonly CardBlock[] = ['time', 'recommendedCompute', 'blastRadius', 'upcomingConvert'];

/** The closed Details row's hint: what opening it shows, e.g. "Job, owners, sizing, waves, follow-ups". */
export function detailsSummary({ details }: CardLayout): string {
  const parts = ['Job', 'owners'];
  if (details.some((b) => SIZING_BLOCKS.includes(b))) parts.push('sizing');
  if (details.includes('convertWaves')) parts.push('waves');
  if (details.includes('followUps')) parts.push('follow-ups');
  return parts.join(', ');
}

export type MutationTone = 'mutates' | 'metadata' | 'readonly';

export interface MutationDescriptor {
  /** Short uppercase badge label. */
  label: string;
  /** Colour tone the badge renders in (warning / info / success). */
  tone: MutationTone;
}

/** `mutates` identifies a table conversion. A false value alone does not mean
 * the proposed job is read-only or that its effects can be reversed. */
export function mutationBadge(
  kind: string | null | undefined,
  mutates: boolean,
): MutationDescriptor {
  if (mutates) return { label: 'Mutates tables', tone: 'mutates' };
  switch (kind?.toLowerCase()) {
    case 'lease': return { label: 'Changes permissions', tone: 'metadata' };
    case 'freeze':
    case 'unfreeze': return { label: 'Changes workloads', tone: 'metadata' };
    case 'reshare': return { label: 'Changes sharing', tone: 'metadata' };
    case 'compat':
    case 'optimize': return { label: 'Can change table settings', tone: 'metadata' };
    case 'profile':
    case 'replan':
    case 'prep':
    case 'validate': return { label: 'Updates migration records', tone: 'metadata' };
    default: return { label: 'Review only', tone: 'readonly' };
  }
}

export interface JourneyInput {
  kind: string | null | undefined;
  /** Retained for existing callers, never used to infer a step or completion. */
  waveState?: string | null;
  discovered: number;
  planned: number;
  frozenOwed: number | string;
  converted: number;
  validated: number;
}

export function journeySteps(input: JourneyInput): StepperStep[] {
  return cardSpine(input.kind) ?? [];
}

export function journeyNow(steps: readonly StepperStep[]): string | null {
  const i = steps.findIndex((s) => s.status === 'active');
  return i < 0 ? null : `Now at: ${steps[i].label} · ${i + 1} of ${steps.length}`;
}
