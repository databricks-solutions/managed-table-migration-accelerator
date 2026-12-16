/**
 * The conductor owns the scope decision. A matching conversion preflight can add a
 * reviewed proposal, never replace a different step, held work or missing evidence.
 */
import { FINISH_FOCUS, type PreflightOutput } from './conversionPreflight.pure.js';
import { ALIAS_TO_TOOL, buildEstateNextStep, decisionFor, KIND_TO_ALIAS, unknownRecommendation, type Decision } from './estateNextStep.pure.js';
import { FINISH_TOOLS, finishSelector, matchesCurrentWave, type WaveFinishRow } from './finishSteps.pure.js';
import { MCP_CONVERT_SCHEMA } from './job-tools.js';

type Row = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const int = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** A scope target: `catalog.schema`, or a bare catalog (catalog-grain plans). Not a table / wave. */
export function isScopeTarget(target: string): boolean {
  const t = target.trim();
  if (!t || t === '*' || /^wave:/i.test(t) || /\s/.test(t)) return false;
  const parts = t.split('.');
  return (parts.length === 1 || parts.length === 2) && parts.every(Boolean);
}

/** The latest batch's row for `scope` (rows are already the latest batch), or `null`. */
export function scopedRowFor(rows: readonly Row[], scope: string): Row | null {
  const s = scope.trim();
  const matches = rows.filter((r) => r.scope_key === s);
  return matches.length === 1 ? matches[0] : null;
}

export interface FocusBlock extends Decision {
  scope: string;
  /** focus.SCOPE_*: ACTIVE / DONE / HELD_ELSEWHERE / ROLLED_BACK / NEEDS_REPLAN / BLOCKED. */
  scope_status: string;
  wave_id: string | null;
  position: { wave_index: number | null; wave_count: number };
  held: { streaming_waves: number; rolled_back_waves: number; review_tables: number; blocked_tables: number };
  drift: { unplanned_tables: number; plan_stale_waves: number };
  /** The scope's rank in the team priorities (1 = first), or null when not pinned. */
  pin_rank: number | null;
}

export function focusBlock(row: Row): FocusBlock {
  const decision = decisionFor(row, str(row.scope_key));
  if (!decision) throw new Error('Incomplete focus decision');
  const idx = int(row.wave_index);
  const rank = int(row.pin_rank);
  return {
    ...decision,
    scope: decision.scope_key,
    scope_status: str(row.scope_status),
    wave_id: str(row.next_wave_id) || null,
    position: { wave_index: idx > 0 ? idx : null, wave_count: int(row.wave_count) },
    held: {
      streaming_waves: int(row.held_streaming_waves),
      rolled_back_waves: int(row.rolled_back_waves),
      review_tables: int(row.held_review_tables),
      blocked_tables: int(row.held_blocked_tables),
    },
    drift: { unplanned_tables: int(row.unplanned_tables), plan_stale_waves: int(row.plan_stale_waves) },
    pin_rank: rank > 0 ? rank : null,
  };
}

const reviewPins = MCP_CONVERT_SCHEMA.pick({ wave_ids: true, expected_plan_run_id: true, expected_scope_digest: true });

/**
 * A wave ID can be reused after planning. Relay only a proposal matching both the live
 * preflight and (when present) the conductor's focus. Preflight owns membership, digest
 * and capability checks; the MCP adapter never computes an identity or attests for a user.
 */
export function reviewedAdvice(out: PreflightOutput, row?: Row): PreflightOutput {
  const step = out.next_step;
  const { confirm: _approval, confirm_compaction_paused: _pause, confirm_vacuum_window: _vacuum, ...args } = step?.args ?? {};
  const interrupted = out.members?.some((m) => ['CONVERTING', 'ROLLING_BACK'].includes(m.state));
  const focus = out[FINISH_FOCUS];
  if (out.verdict === 'NEEDS_FINISH' || out.verdict === 'ALREADY_DONE' || FINISH_TOOLS.some((tool) => tool === step?.tool)) {
    const matches = focus && focus.plan_run_id === out.plan_run_id && (out.verdict === 'ALREADY_DONE'
      ? focus.disposition === 'FINISHED' && !step
      : out.verdict === 'NEEDS_FINISH' && focus.disposition === 'ACTIVE' && focus.wave_id === out.wave_id
        && step?.tool === ALIAS_TO_TOOL[KIND_TO_ALIAS[focus.next_step_kind]]);
    if (!matches) {
      const why = 'Refresh the conductor and verify outstanding workload and finish steps before proceeding.';
      return { ...out, verdict: 'BLOCKED', next_step: null, then: [], why, recommendation: why, do_not: ['Do not launch a finish job.'] };
    }
  }
  if (out.verdict !== 'READY_TO_CONVERT' && step?.tool !== 'mtm_convert') {
    if (!step?.mutating) return out;
    // The internal preflight template includes confirm=true in both args and prose.
    // Keep the proposed execution mode but never supply the operator's consent.
    const selector = finishSelector(args.plan_run_id, args.wave_id, args.target_schema);
    const pinned = selector.wave_id && selector.wave_id === out.wave_id && selector.plan_run_id === out.plan_run_id;
    const scoped = selector.target_schema && (step.tool === 'mtm_freeze' || (!out.wave_id && !out.plan_run_id));
    if (interrupted || (!pinned && !scoped)) {
      return { ...out, verdict: 'BLOCKED', next_step: null, then: [],
        recommendation: 'Inspect the operation and refresh the exact scope before proposing a job.' };
    }
    return { ...out, next_step: { ...step, args },
      recommendation: `Proposed ${step.tool}(${JSON.stringify(args)}). Obtain explicit human approval with confirm=true before submitting.` };
  }
  const pins = reviewPins.safeParse(args);
  const matchesFocus = !row || (decisionFor(row, str(row.scope_key))?.next_step_kind === 'convert'
    && row.plan_run_id === out.plan_run_id && row.next_wave_id === out.wave_id);
  const matchesReview = pins.success && pins.data.wave_ids === out.wave_id
    && pins.data.expected_plan_run_id === out.plan_run_id && pins.data.expected_scope_digest === out.scope_digest;
  let why = 'The conversion review is incomplete or no longer matches the recommended plan and wave.';
  if (matchesFocus && matchesReview && out.verdict === 'READY_TO_CONVERT' && step?.tool === 'mtm_convert'
    && out.bucket && out.members?.length && out.actionable_members?.length
    && !interrupted
    && out.actionable_members.every((m) => m.state === 'DRY_RUN_OK')) {
    // A schema-to-wave lookup is not deliberate selection of a streaming or wider wave.
    if (row && (out.bucket === 'streaming' || out.members.some((m) => !m.full_name.startsWith(`${str(row.scope_key)}.`)))) {
      why = `The wave is streaming or extends beyond this focus. Review wave:${out.wave_id} explicitly.`;
    } else {
      return {
        ...out,
        next_step: { ...step, args: pins.data },
        do_not: [...out.do_not, 'Do not submit until the human explicitly approves confirm, confirm_compaction_paused and confirm_vacuum_window for this exact wave.'],
      };
    }
  }
  return {
    target: out.target, resolved_as: out.resolved_as, wave_id: null, verdict: 'BLOCKED', why,
    recommendation: `${why} Do not submit. Refresh the recommendation and review the intended wave with mtm_conversion_preflight.`,
    next_step: null, then: [], do_not: ['Never reuse an earlier approval or digest.'],
    blockers: [], writers: { has_adhoc_writer: null, stop_coverage: null, jobs: [], will_be_paused: [] },
  };
}

/** The only focus step for which preflight can supply more than the stored proposal. */
export function withFocus(preflight: PreflightOutput, scope: string, row: Row) {
  const decision = decisionFor(row, scope);
  if (decision?.next_step_kind !== 'convert' || preflight.resolved_as !== 'wave'
    || preflight.plan_run_id !== decision.plan_run_id || preflight.wave_id !== row.next_wave_id
    || preflight.bucket !== row.next_bucket || preflight.verdict !== 'READY_TO_CONVERT') return unknownRecommendation(scope);
  const out = reviewedAdvice(preflight, row);
  if (!out.next_step) return { ...unknownRecommendation(scope), recommendation: out.recommendation };
  return { ...decision, ...out, target: scope, scope, focus: focusBlock(row) };
}

export interface FocusDeps {
  readEstateRows: () => Promise<Row[]>;
  readScopedRows: () => Promise<Row[]>;
  readWave: (row: Row) => Promise<WaveFinishRow | null>;
  runPreflight: (target: string) => Promise<PreflightOutput>;
}

/** Estate and scope are separate append operations. Never use an older successful
 * scope batch after a newer estate publication, even if wave IDs still match. */
export async function readScopedPublication(scope: string, deps: Pick<FocusDeps, 'readEstateRows' | 'readScopedRows'>) {
  const [estates, scopes] = await Promise.all([deps.readEstateRows(), deps.readScopedRows()]);
  const estate = estates.length === 1 ? decisionFor(estates[0], '*') : null;
  const row = scopedRowFor(scopes, scope);
  return row && estate && row.plan_run_id === estate.plan_run_id && row.snapshot_id === estate.snapshot_id
    && row.as_of === estate.as_of ? row : null;
}

export async function scopedNextStep(target: string, deps: FocusDeps) {
  const scope = target.trim();
  try {
    if (!isScopeTarget(target)) {
      const live = await deps.runPreflight(target);
      // A table check alone cannot prove completion or tell held-only inventory from plan drift.
      if (live.verdict === 'NEEDS_PLAN' || (!live[FINISH_FOCUS]
        && (live.verdict === 'NEEDS_FINISH' || live.verdict === 'ALREADY_DONE'))) return unknownRecommendation(scope);
      return reviewedAdvice(live);
    }
    const row = await readScopedPublication(scope, deps);
    if (!row) return unknownRecommendation(scope);
    const decision = decisionFor(row, scope);
    if (!decision) return unknownRecommendation(scope, row);
    const wave = decision.disposition === 'ACTIVE' ? await deps.readWave(row) : null;
    if (decision.disposition === 'ACTIVE' && !matchesCurrentWave(row, wave)) return unknownRecommendation(scope);
    if (decision.next_step_kind === 'convert') {
      return withFocus(await deps.runPreflight(`wave:${str(row.next_wave_id)}`), scope, row);
    }
    return { ...buildEstateNextStep(row, { scope, wave }), target: scope, focus: focusBlock(row) };
  } catch {
    return unknownRecommendation(scope);
  }
}
