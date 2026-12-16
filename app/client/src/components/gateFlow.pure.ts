/**
 * gateFlow.pure — the five-stage process-flow model for the Convert gate (SPEC Screen 2).
 * Pure: no React, no Spark, no network. Mirrors pages/overview/journey.pure.ts — a step model
 * the rail renders. Deliberately takes primitives (not the dialog's WaveCoverage/GateState
 * types) so it stays decoupled and trivially testable; the two adapters below bridge the
 * dialog's prop shapes to those primitives so that derivation is unit-tested too.
 *
 * The rail reads: ① Readiness → ② Permissions → ③ Freeze → ④ Convert → ⑤ After. Each stage
 * carries an INTRINSIC status (done ✓ / attention ! / current ● / pending); which stage is
 * SELECTED is separate dialog state, not a status.
 */
import { WAVE_REVIEW_COPY } from './waveReviewCopy';

const rail = WAVE_REVIEW_COPY.rail;

export type GateStageId = 'readiness' | 'permissions' | 'freeze' | 'convert' | 'after';
export type GateStageStatus = 'done' | 'attention' | 'current' | 'pending';

export interface GateStage {
  id: GateStageId;
  label: string;
  sublabel?: string;
  status: GateStageStatus;
}

/** An unread permission is never something the user can waive. */
export type PermissionSignal = 'covered' | 'gap' | 'unevaluated';

export interface GateFlowInput {
  /** true = dry-run passed; false = blockers; null = evaluated-not-passed/unknown;
   *  undefined = not applicable (multi-wave / no readiness line). */
  readinessPassed: boolean | null | undefined;
  /** Convert permission from the stored convert_authority verdicts; unevaluated = not read yet
   *  (loading or failed); undefined = not applicable (nothing to convert / multi-wave). */
  ownershipSignal: PermissionSignal | undefined;
  /** The permission read failed (vs. still loading), for the unevaluated sublabel. */
  permissionReadFailed?: boolean;
  /** Tables the convert identity is not yet authorized for, for the sublabel ("10 not authorized"). */
  permissionNotAuthorized?: number;
  /** Grants Authorize applied but could not verify (the rail reads "grant not verified" when none is owed). */
  permissionUnverified?: number;
  /** Freeze-bracket coverage verdict (compaction + stream + writer folded by gateState). */
  freezeState: 'held' | 'gap' | 'unevaluated';
  /** Whether the scope has attributed streams (changes the After stage sublabel). */
  isStreaming: boolean;
  inspectionOnly?: boolean;
  /** Human confirmations still outstanding, including the exact typed ID. */
  outstandingCount?: number;
}

function readinessStatus(passed: boolean | null | undefined): {
  status: GateStageStatus;
  sublabel?: string;
} {
  if (passed === undefined) return { status: 'pending' };
  if (passed === true) return { status: 'done', sublabel: rail.passed };
  if (passed === false) return { status: 'attention', sublabel: rail.blockers };
  return { status: 'attention', sublabel: rail.unknown };
}

function permissionsStatus(
  signal: PermissionSignal | undefined,
  notAuthorized?: number,
  unverified?: number,
  readFailed?: boolean,
): { status: GateStageStatus; sublabel?: string } {
  if (signal === undefined) return { status: 'pending' };
  if (signal === 'covered') return { status: 'done', sublabel: rail.authorized };
  if (signal === 'unevaluated') return { status: 'attention', sublabel: readFailed ? rail.failed : rail.checking };
  return {
    status: 'attention',
    sublabel: notAuthorized && notAuthorized > 0
      ? rail.notAuthorized(notAuthorized)
      : unverified && unverified > 0 ? rail.unverifiedGrant : rail.notAuthorized(),
  };
}

function freezeStatus(
  state: 'held' | 'gap' | 'unevaluated',
): {
  status: GateStageStatus;
  sublabel?: string;
} {
  if (state === 'held') return { status: 'done', sublabel: rail.checked };
  if (state === 'gap') return { status: 'attention', sublabel: rail.unverified };
  return { status: 'pending', sublabel: rail.unknown };
}

export function gateStages(input: GateFlowInput): GateStage[] {
  const r = readinessStatus(input.readinessPassed);
  const p = permissionsStatus(
    input.ownershipSignal,
    input.permissionNotAuthorized,
    input.permissionUnverified,
    input.permissionReadFailed,
  );
  const f = freezeStatus(input.freezeState);
  const inspect = input.inspectionOnly || [r, p, f].some((step) => step.status !== 'done');
  return [
    { id: 'readiness', label: rail.readiness, status: r.status, sublabel: r.sublabel },
    { id: 'permissions', label: rail.permissions, status: p.status, sublabel: p.sublabel },
    { id: 'freeze', label: rail.freeze, status: f.status, sublabel: f.sublabel },
    {
      id: 'convert',
      label: rail.convert,
      status: inspect ? 'pending' : 'current',
      sublabel: inspect ? rail.inspect : input.outstandingCount ? rail.remaining(input.outstandingCount) : rail.confirm,
    },
    {
      id: 'after',
      label: rail.after,
      status: 'pending',
      sublabel: input.isStreaming ? rail.restart : rail.separate,
    },
  ];
}

/** Which stage the gate lands on when opened: surface the most common blocker first. */
export function defaultGateStageId(input: GateFlowInput): GateStageId {
  if (input.freezeState !== 'held') return 'freeze';
  if (input.ownershipSignal === 'gap' || input.ownershipSignal === 'unevaluated') return 'permissions';
  if (input.readinessPassed === false || input.readinessPassed === null) return 'readiness';
  if (input.inspectionOnly) return 'readiness';
  return 'convert';
}

/** Tailwind tone classes for a rail node, by intrinsic status. */
export function stageToneClass(status: GateStageStatus): string {
  switch (status) {
    case 'done':
      return 'border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success-foreground)]';
    case 'attention':
      return 'border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning-foreground)]';
    case 'current':
      return 'border-[var(--brand)] bg-[var(--brand)] text-[var(--fg-on-dark)]';
    default:
      return 'border-border bg-muted text-muted-foreground';
  }
}

/** The node marker: ✓ done, ! attention, ● current, else the 1-based index. */
export function stageMarker(status: GateStageStatus, index: number): string {
  if (status === 'done') return '✓';
  if (status === 'attention') return '!';
  if (status === 'current') return '●';
  return String(index + 1);
}

/** Adapter: the dialog's `readiness` prop → the tri-state passed flag gateStages expects.
 *  undefined (line not shown) stays undefined; null (unevaluated) stays null; else passed===true. */
export function readinessPassedFrom(
  readiness: { passed?: boolean | null } | null | undefined,
): boolean | null | undefined {
  if (readiness === undefined) return undefined;
  if (readiness === null) return null;
  return readiness.passed === true;
}

/** Adapter: the permission view's signal → the gate's. `none` (nothing to convert) is not
 *  applicable; no view at all is unevaluated while a preflight applies (it is loading or failed),
 *  so an unread permission is never mistaken for "nothing to check". */
export function ownershipSignalFrom(
  signal: string | null | undefined,
  opts: { preflightApplies?: boolean } = {},
): PermissionSignal | undefined {
  if (signal === 'gap' || signal === 'covered' || signal === 'unevaluated') return signal;
  if (signal == null && opts.preflightApplies) return 'unevaluated';
  return undefined;
}
