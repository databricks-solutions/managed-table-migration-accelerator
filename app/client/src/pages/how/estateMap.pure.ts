/**
 * estateMap.pure — the view-state behind the landing's bird's-eye "estate map". Pure and
 * deterministic (no React) so the graphic stays dumb: it renders whatever `viewForStep(i)`
 * returns for the active scroll step. Encodes the control-plane truths as visual state:
 *   - which actor lane(s) are responsible at each step,
 *   - where the table-dot sits on the flow spine,
 *   - how far the lifecycle state ribbon has filled (monotonic),
 *   - whether the freeze bracket is clamped around convert (and released after),
 *   - whether the Authorize bracket is clamped (release needs its own approval),
 *   - whether the fails-closed gate is still blocked or has opened,
 *   - whether the 14-day rollback branch is visible.
 */

export type Actor = 'operator' | 'app' | 'job' | 'control';
export type Stage = 'discover' | 'plan' | 'prepare' | 'convert' | 'validate' | 'finish' | 'cleanup';
export type Lifecycle =
  | 'DISCOVERED'
  | 'DRY_RUN_OK'
  | 'CONVERTING'
  | 'CONVERTED'
  | 'VALIDATED'
  | 'CLEANED';

/** The spine nodes of the illustrative path. */
export const SPINE: readonly Stage[] = [
  'discover',
  'plan',
  'prepare',
  'convert',
  'validate',
  'finish',
  'cleanup',
] as const;

/** Lifecycle order — used to prove the ribbon only ever advances. */
export const LIFECYCLE_ORDER: readonly Lifecycle[] = [
  'DISCOVERED',
  'DRY_RUN_OK',
  'CONVERTING',
  'CONVERTED',
  'VALIDATED',
  'CLEANED',
] as const;

export interface StepView {
  activeStage: Stage;
  activeLanes: Actor[];
  /** Monotonic across steps. */
  ribbonReached: Lifecycle;
  bracket: 'none' | 'clamped' | 'released';
  /** The example retains Authorize grants until separately approved removal in Jobs. */
  leaseBracket: 'none' | 'clamped' | 'released';
  gate: 'idle' | 'blocked' | 'open';
  /** Only within the 14-day window (after convert, before cleanup). */
  showRollbackBranch: boolean;
}

/**
 * Example with separately verified restart, cleanup and grant removal. The rollback
 * branch is a review of the alternative, not another change to the example table.
 */
const STEP_VIEWS: readonly StepView[] = [
  { activeStage: 'discover', activeLanes: ['operator', 'app', 'job'], ribbonReached: 'DISCOVERED', bracket: 'none', leaseBracket: 'none', gate: 'idle', showRollbackBranch: false },
  { activeStage: 'plan', activeLanes: ['operator', 'job', 'control'], ribbonReached: 'DISCOVERED', bracket: 'none', leaseBracket: 'none', gate: 'idle', showRollbackBranch: false },
  { activeStage: 'prepare', activeLanes: ['operator', 'app', 'job'], ribbonReached: 'DRY_RUN_OK', bracket: 'clamped', leaseBracket: 'clamped', gate: 'blocked', showRollbackBranch: false },
  { activeStage: 'convert', activeLanes: ['operator', 'app', 'job'], ribbonReached: 'CONVERTED', bracket: 'clamped', leaseBracket: 'clamped', gate: 'open', showRollbackBranch: true },
  { activeStage: 'validate', activeLanes: ['operator', 'app', 'job'], ribbonReached: 'VALIDATED', bracket: 'clamped', leaseBracket: 'clamped', gate: 'open', showRollbackBranch: true },
  { activeStage: 'finish', activeLanes: ['operator', 'app', 'job'], ribbonReached: 'VALIDATED', bracket: 'released', leaseBracket: 'clamped', gate: 'open', showRollbackBranch: true },
  { activeStage: 'finish', activeLanes: ['operator', 'app', 'control'], ribbonReached: 'VALIDATED', bracket: 'released', leaseBracket: 'clamped', gate: 'open', showRollbackBranch: true },
  { activeStage: 'cleanup', activeLanes: ['operator', 'app', 'job'], ribbonReached: 'CLEANED', bracket: 'released', leaseBracket: 'clamped', gate: 'open', showRollbackBranch: false },
  { activeStage: 'cleanup', activeLanes: ['operator', 'job', 'control'], ribbonReached: 'CLEANED', bracket: 'released', leaseBracket: 'released', gate: 'open', showRollbackBranch: false },
];

export const STEP_COUNT = STEP_VIEWS.length;

const clampIndex = (i: number): number => Math.max(0, Math.min(STEP_VIEWS.length - 1, Math.trunc(i)));

/** View-state for a narrative step (index is clamped into range). */
export function viewForStep(i: number): StepView {
  return STEP_VIEWS[clampIndex(i)];
}

/** Left offset (%) of the table-dot for a stage — centred over its spine node. */
export function dotLeftPercent(stage: Stage): number {
  const idx = SPINE.indexOf(stage);
  const safe = idx < 0 ? 0 : idx;
  return ((safe + 0.5) / SPINE.length) * 100;
}

/** Ribbon fill fraction (0..1) for a reached lifecycle state. */
export function ribbonFill(state: Lifecycle): number {
  const idx = LIFECYCLE_ORDER.indexOf(state);
  const safe = idx < 0 ? 0 : idx;
  return (safe + 1) / LIFECYCLE_ORDER.length;
}
