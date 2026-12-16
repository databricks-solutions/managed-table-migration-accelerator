import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { count, readDecision, remainingView, snapshotMatches } from './remainingWork.pure';

const cases = JSON.parse(readFileSync(
  new URL('../../../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url), 'utf8',
)) as { id: string; inputs: Record<string, unknown>; decision: string; reason: string }[];

function fixture(id: string) {
  const row = cases.find((item) => item.id === id);
  if (!row) throw new Error(`Missing hardening fixture ${id}`);
  return row;
}

// Synthetic publications after useMigrationQuery: booleans normalized, counts still strings.
const finished = {
  as_of: '2026-12-13T12:01:02.345678Z', snapshot_id: 'snapshot-1', plan_run_id: 'p1', scope_key: '*',
  evidence_complete: true, plan_finished: true, resume_needed: false, disposition: 'FINISHED',
  next_step_kind: 'done', next_job_alias: null, remaining_reasons: '[]',
  next_wave_id: null, next_bucket: null, next_group_key: null, next_selector: null, next_selector_kind: null,
  pin_applied_scope: null, focus_pins: '[]',
  estate_total_tables: '1', estate_discovered_tables: '1', estate_ineligible_tables: '0',
  estate_migrated_tables: '1', estate_validated_tables: '1', estate_converted: '0',
  estate_remaining_tables: '0', estate_blocked_tables: '0', estate_open_pre_convert: '0',
  estate_total_schemas: '1', schemas_done: '1', schemas_in_progress: '0', schemas_blocked: '0',
  remaining_tables: '0', needs_streaming_restart: false, needs_reshare: false, needs_compat: false,
};
const empty = {
  ...finished, plan_run_id: null, plan_finished: false, disposition: 'EMPTY',
  estate_total_schemas: 0, schemas_done: 0, estate_total_tables: 0, estate_migrated_tables: 0,
  estate_validated_tables: 0, estate_discovered_tables: 0,
};
const work = {
  ...finished, plan_finished: false, estate_migrated_tables: 0, estate_validated_tables: 0,
  estate_remaining_tables: 1, schemas_done: 0, disposition: 'REVIEW', next_step_kind: 'blocked',
};
const active = {
  ...work, disposition: 'ACTIVE', next_step_kind: 'convert', next_job_alias: 'convert',
  next_wave_id: 'w1', next_group_key: 'cat.a', next_selector: 'cat.a', next_selector_kind: 'target_schema',
  next_bucket: 'pilot', remaining_reasons: '["CONVERT"]', remaining_tables: 1,
};
const scope = {
  scope_key: 'cat.a', scope_status: 'ACTIVE', wave_index: '1', wave_count: '1',
  held_streaming_waves: '0', rolled_back_waves: '0', held_review_tables: '0', held_blocked_tables: '0',
  unplanned_tables: '0', plan_stale_waves: '0', pin_rank: null, focus_pins: null,
};

describe('cross-read contradictions never promote a recommendation', () => {
  const wave = {
    plan_run_id: 'p1', wave_id: 'w1', group_key: 'cat.a', bucket: 'pilot', membership_complete: true,
    plan_stale: false, total_tables: 1, wave_state: 'DONE', fully_migrated: true, claimed: '0',
    rolling_back: 0, converting: 0, converted: 0, rolled_back: 0, blocked: 0, remaining_tables: 0,
    open_post_convert_holding: 0, optimize_pending: false, deferred_post_convert: 1,
    open_compat: 0, open_reshare: 0, validated: 1, cleaned: 0, converted_external: 0,
  };
  const proof = { plans: [{ plan_run_id: 'p1' }], waves: [wave], held: [], ledger: [] };
  it('allows verified missing restore work on a data-complete wave', () => {
    const restore = { ...active, next_step_kind: 'unfreeze', next_job_alias: 'unfreeze_verify',
      remaining_reasons: '["PENDING_RESTART"]', estate_remaining_tables: 0, estate_migrated_tables: 1,
      estate_validated_tables: 1, remaining_tables: 0 };
    const frozen = { ledger_key: 'PAUSE_JOB|cat.a.t|7', dry_run: false, status: 'FROZEN',
      catalog: 'cat', schema: 'a', plan_run_id: 'p1', wave_id: 'w1' };
    expect(snapshotMatches(restore, { ...proof, ledger: [frozen] })).toBe(true);
    expect(snapshotMatches(restore, proof)).toBe(false);
    expect(snapshotMatches({ ...restore, next_step_kind: 'optimize' }, { ...proof, ledger: [frozen] })).toBe(false);
  });
  it('retains a published validation when a different wave needs recovery', () => {
    const validation = { ...active, next_step_kind: 'validate', next_job_alias: 'validate',
      remaining_reasons: '["RECOVERY","VALIDATION"]', estate_remaining_tables: 1, estate_migrated_tables: 1,
      estate_total_tables: 2, estate_discovered_tables: 2, estate_converted: 1, remaining_tables: 0 };
    const started = { ...wave, wave_state: 'IN_PROGRESS', validated: 0, fully_migrated: false, converted: 1 };
    const interrupted = { ...started, wave_id: 'w2', group_key: 'cat.b', converted: 0, converting: 1,
      claimed: 1, remaining_tables: 1 };
    const current = { ...proof, waves: [started, interrupted] };
    expect(snapshotMatches(validation, current)).toBe(true);
    expect(snapshotMatches({ ...validation, remaining_reasons: '["VALIDATION"]' }, current)).toBe(false);
  });
  it('requires independent current membership and no contradictory obligations', () => {
    expect(snapshotMatches(finished, proof)).toBe(true);
    for (const override of [
      { waves: [] }, { waves: [wave, wave] }, { plans: [] }, { plans: [{ plan_run_id: 'old' }] },
      { held: [{ full_name: 'cat.a.t', eligibility: 'BLOCKED' }] },
      { ledger: [{ status: 'FROZEN', dry_run: false }] }, { ledger: [{}] },
    ]) expect(snapshotMatches(finished, { ...proof, ...override })).toBe(false);
    for (const override of [
      { plan_stale: true }, { membership_complete: false }, { claimed: 1 }, { converted: 1 },
      { optimize_pending: true }, { wave_state: 'AWAITING_ACTIONS' }, { rolled_back: 1 },
      { open_post_convert_holding: 1 }, { remaining_tables: null }, { total_tables: 2 },
    ]) expect(snapshotMatches(finished, { ...proof, waves: [{ ...wave, ...override }] })).toBe(false);
  });
  it('does not assume a finished wave, wrong group or an interrupted wave is executable', () => {
    const ready = { ...wave, fully_migrated: false, remaining_tables: 1, wave_state: 'READY', validated: 0 };
    expect(snapshotMatches(active, { ...proof, waves: [ready] })).toBe(true);
    for (const other of [wave, { ...ready, claimed: 1 }, { ...ready, group_key: 'cat.b' },
      { ...ready, bucket: 'normal' }, { ...ready, plan_run_id: 'old' }]) {
      expect(snapshotMatches(active, { ...proof, waves: [other] })).toBe(false);
    }
  });
  it('can verify held-only evidence without a plan, counting tables not reasons', () => {
    const row = { ...empty, disposition: 'REVIEW', estate_discovered_tables: 1, estate_ineligible_tables: 1,
      next_step_kind: 'blocked', remaining_reasons: '["HELD"]' };
    const held = { full_name: 'cat.a.t', eligibility: 'NEEDS_REVIEW' };
    const noPlan = { plans: [], waves: [], held: [held, held], ledger: [] };
    expect(snapshotMatches(row, noPlan)).toBe(true);
    expect(snapshotMatches(row, { ...noPlan, held: [] })).toBe(false);
    // A lifecycle-BLOCKED table need not appear in the eligibility-only query.
    expect(snapshotMatches({ ...row, remaining_reasons: '["BLOCKED","HELD"]' }, { ...noPlan, held: [] })).toBe(true);
  });
});

describe('readDecision', () => {
  it('distinguishes a finished plan from a finished estate (D03)', () => {
    expect(readDecision(finished)).toEqual({ disposition: 'FINISHED', reasons: [], planFinished: true });
    expect(remainingView(readDecision(finished, undefined, 'p1'))).toBe('finished');
    const held = fixture('D03');
    const review = readDecision({
      ...finished, disposition: 'REVIEW', next_step_kind: 'blocked',
      estate_ineligible_tables: held.inputs.held, remaining_reasons: '["HELD"]',
    });
    expect(review).toEqual({ disposition: held.decision, reasons: [held.reason], planFinished: true });
    expect(remainingView(review)).toBe('review');
  });

  it('keeps four held tables without a plan under review, including in focus', () => {
    const held = {
      ...empty, disposition: 'REVIEW', next_step_kind: 'blocked', remaining_reasons: '["HELD"]',
      estate_discovered_tables: 4, estate_ineligible_tables: 4,
    };
    const focused = { ...held, ...scope, scope_status: 'BLOCKED', held_review_tables: 4, wave_count: 0, wave_index: null };
    expect(readDecision(held, undefined, null)).toEqual({ disposition: 'REVIEW', reasons: ['HELD'], planFinished: false });
    expect(readDecision(held, focused, null).disposition).toBe('REVIEW');
    expect(readDecision(held, focused, 'p1').disposition).toBe('UNKNOWN');
  });

  it('keeps setup and empty distinct even when the step token is shared', () => {
    const assess = {
      ...empty, disposition: 'NOT_ASSESSED', next_step_kind: 'replan', next_job_alias: 'profiler',
      remaining_reasons: '["NOT_ASSESSED"]',
    };
    const plan = {
      ...assess, disposition: 'NEEDS_PLAN', next_job_alias: 'wave_planner',
      estate_discovered_tables: '2', remaining_reasons: '["UNPLANNED"]',
    };
    expect(remainingView(readDecision(assess, undefined, null))).toBe('not_assessed');
    expect(remainingView(readDecision(empty, undefined, null))).toBe('empty');
    expect(remainingView(readDecision(plan, undefined, null))).toBe('needs_plan');
    expect(readDecision({ ...assess, next_job_alias: 'wave_planner' }).disposition).toBe('UNKNOWN');
    expect(readDecision({ ...plan, next_job_alias: 'profiler' }).disposition).toBe('UNKNOWN');
    expect(readDecision({ ...plan, remaining_reasons: '["HELD"]' }).disposition).toBe('UNKNOWN');
    expect(readDecision({ ...plan, estate_discovered_tables: 0 }).disposition).toBe('UNKNOWN');
    expect(readDecision({ ...assess, estate_discovered_tables: 2 }).disposition).toBe('UNKNOWN');
    expect(readDecision({ ...assess, estate_total_schemas: 1 }).disposition).toBe('UNKNOWN');
    expect(readDecision({ ...empty, estate_discovered_tables: 2 }).disposition).toBe('UNKNOWN');
  });

  it('accepts manual actions only as review, never as an active alias', () => {
    const actions = { ...active, next_step_kind: 'actions', next_job_alias: null,
      disposition: 'REVIEW', remaining_reasons: '["ACTIONS"]' };
    expect(readDecision(actions, { ...actions, ...scope }).disposition).toBe('REVIEW');
    expect(readDecision({ ...actions, disposition: 'ACTIVE' }).disposition).toBe('UNKNOWN');
    expect(readDecision({ ...actions, next_job_alias: 'freeze' }).disposition).toBe('UNKNOWN');
  });

  it('does not confuse unavailable evidence (E01) or a refusal (E02) with successful completion', () => {
    const unavailable = fixture('E01');
    expect(readDecision({ ...finished, evidence_complete: unavailable.inputs.reads_ok }).disposition)
      .toBe(unavailable.decision);
    // A historical gate outcome is not a recommendation.
    expect(readDecision(fixture('E02')).disposition).toBe('UNKNOWN');
  });

  it('preserves interrupted streaming (D01) separately from a held stream', () => {
    const interrupted = fixture('D01');
    const recovery = {
      ...active, next_bucket: interrupted.inputs.bucket, next_step_kind: 'blocked', next_job_alias: null,
      disposition: 'REVIEW', remaining_reasons: '["RECOVERY","STREAMING"]',
    };
    expect(readDecision(recovery)).toEqual({
      disposition: interrupted.decision, reasons: [interrupted.reason, 'STREAMING'], planFinished: false,
    });
    const held = { ...work, remaining_reasons: '["STREAMING"]' };
    const focused = {
      ...held, ...scope, scope_status: 'HELD_ELSEWHERE', wave_count: 0, wave_index: null, held_streaming_waves: 1,
    };
    expect(readDecision(held, focused)).toEqual({ disposition: 'REVIEW', reasons: ['STREAMING'], planFinished: false });
  });

  it('never treats a rounded 100% (D02) or a rollback (D04) as finished', () => {
    const blocked = fixture('D02');
    const almost = {
      ...work, estate_total_tables: blocked.inputs.total_tables, estate_discovered_tables: blocked.inputs.total_tables,
      estate_validated_tables: blocked.inputs.validated, estate_migrated_tables: blocked.inputs.validated,
      estate_pct_validated: 100, estate_blocked_tables: blocked.inputs.blocked, remaining_reasons: '["BLOCKED"]',
    };
    expect(readDecision(almost)).toEqual({ disposition: blocked.decision, reasons: [blocked.reason], planFinished: false });
    expect(readDecision({ ...almost, disposition: 'FINISHED', plan_finished: true, next_step_kind: 'done',
      remaining_reasons: '[]' }).disposition).toBe('UNKNOWN');
    const rollback = fixture('D04');
    const rolled = { ...work, remaining_reasons: '["ROLLED_BACK"]' };
    const focused = { ...rolled, ...scope, scope_status: 'ROLLED_BACK', wave_index: null, rolled_back_waves: rollback.inputs.rolled_back };
    expect(readDecision(rolled, focused)).toEqual({ disposition: rollback.decision, reasons: [rollback.reason], planFinished: false });
  });

  it.each([
    ['prep', 'campaign', 'PREP'], ['convert', 'convert', 'CONVERT'], ['freeze', 'freeze', 'FREEZE'],
    ['lease', 'lease_ownership', 'AUTHORIZE'], ['validate', 'validate', 'VALIDATION'],
    ['unfreeze', 'unfreeze_verify', 'PENDING_RESTART'], ['reshare', 'reshare', 'RESHARE'],
    ['compat', 'enable_compat', 'COMPAT'], ['optimize', 'enable_optimization', 'OPTIMIZE'],
  ])('validates the published %s alias and reason without selecting a step', (kind, alias, reason) => {
    const row = { ...active, next_step_kind: kind, next_job_alias: alias, remaining_reasons: JSON.stringify([reason]) };
    expect(remainingView(readDecision(row))).toBe('active');
    expect(readDecision({ ...row, next_job_alias: 'wave_planner' }).disposition).toBe('UNKNOWN');
    expect(readDecision({ ...row, remaining_reasons: '["HELD"]' }).disposition).toBe('UNKNOWN');
  });

  it('keeps every independent obligation when the backend publishes a finish step', () => {
    const reasons = ['COMPAT', 'OPTIMIZE', 'PENDING_RESTART', 'RECOVERY', 'RESHARE', 'STREAMING', 'VALIDATION'];
    const finish = {
      ...active, estate_migrated_tables: 1, estate_validated_tables: 1, estate_remaining_tables: 0,
      remaining_tables: 0, next_step_kind: 'unfreeze', next_job_alias: 'unfreeze_verify',
      next_bucket: 'streaming', remaining_reasons: JSON.stringify(reasons),
    };
    expect(readDecision(finish)).toEqual({ disposition: 'ACTIVE', reasons, planFinished: false });
    expect(readDecision({ ...finish, next_step_kind: 'optimize', next_job_alias: 'enable_optimization',
      remaining_reasons: '["OPTIMIZE"]' }).disposition).toBe('ACTIVE');
  });

  it('retains unfamiliar or unusable codes for inspection, without trusting the decision', () => {
    for (const code of ['INCOMPLETE_EVIDENCE', 'STALE_MEMBERSHIP', 'FUTURE_CHECK_2']) {
      const reasons = ['CONVERT', code];
      expect(readDecision({ ...active, remaining_reasons: JSON.stringify(reasons) }))
        .toEqual({ disposition: 'UNKNOWN', reasons, planFinished: false });
    }
  });

  it('rejects missing, malformed or contradictory evidence instead of trusting done', () => {
    const invalid = [
      undefined, null, [], [finished], { next_step_kind: 'done' },
      ...[undefined, null, [], 'not JSON', 'null', '{}', '["lower"]', '["A B"]', '[null]', '["PENDING_RESTART"]']
        .map((remaining_reasons) => ({ ...finished, remaining_reasons })),
      ...[
        { evidence_complete: false }, { evidence_complete: 'yes' }, { snapshot_id: null }, { snapshot_id: ' ' },
        { as_of: 'not-a-date' }, { as_of: '2026-02-31T12:00:00Z' }, { scope_key: 'cat.a' },
        { resume_needed: true }, { resume_needed: null }, { plan_finished: false }, { plan_finished: null },
        { plan_run_id: null }, { plan_run_id: ' p1' }, { next_wave_id: 'w1' }, { next_selector: 'cat.a' },
        { next_job_alias: 'convert' }, { disposition: 'REVIEW' }, { disposition: 'UNKNOWN' },
        { estate_remaining_tables: 1 }, { estate_converted: '1' }, { estate_open_pre_convert: 1 },
        { estate_blocked_tables: 1 }, { estate_ineligible_tables: '4' }, { estate_discovered_tables: 2 },
        { estate_migrated_tables: 0 }, { estate_remaining_tables: '' }, { estate_validated_tables: null },
        { estate_total_tables: -1 }, { remaining_tables: '1' }, { schemas_in_progress: 1 },
        { needs_streaming_restart: true }, { needs_reshare: true }, { needs_compat: true },
      ].map((patch) => ({ ...finished, ...patch })),
    ];
    for (const row of invalid) {
      expect(remainingView(readDecision(row)), JSON.stringify(row)).toBe('unknown');
      expect(readDecision(row).planFinished).toBe(false);
    }
    expect(readDecision(finished, undefined, null).disposition).toBe('UNKNOWN');
    expect(readDecision(finished, undefined, 'p2').disposition).toBe('UNKNOWN');
  });

  it('rejects stale, widened or mismatched wave selectors and legacy resume', () => {
    for (const patch of [
      { next_wave_id: null }, { next_wave_id: 'w1,w2' }, { next_wave_id: ' w1' }, { next_wave_id: 'w1;w2' },
      { next_group_key: 'cat.b' }, { next_group_key: 'cat.*', next_selector: 'cat.*' }, { next_selector: 'cat' },
      { next_selector_kind: 'bucket' }, { next_bucket: 'unsupported' }, { next_bucket: null },
      { plan_run_id: null }, { plan_finished: true }, { next_step_kind: 'resume' }, { next_step_kind: 'constructor' },
      { pin_applied_scope: 'cat.b' }, { remaining_reasons: '[]' }, { next_job_alias: null },
    ]) expect(readDecision({ ...active, ...patch }).disposition, JSON.stringify(patch)).toBe('UNKNOWN');
  });

  it('matches snapshot, raw microseconds, plan, scope and status before trusting a focused row', () => {
    const focused = { ...active, ...scope };
    expect(readDecision(active, focused, 'p1').disposition).toBe('ACTIVE');
    expect(readDecision(active, null).disposition).toBe('UNKNOWN');
    expect(readDecision({ ...active, evidence_complete: false }, focused).disposition).toBe('UNKNOWN');
    for (const patch of [
      { snapshot_id: 'older' }, { as_of: '2026-12-13T12:01:02.345677Z' }, { plan_run_id: 'old' },
      { scope_key: '*' }, { scope_key: 'cat.b' }, { scope_key: 'cat.a.table' }, { scope_status: 'DONE' },
      { scope_status: null }, { evidence_complete: false }, { plan_stale_waves: 1 }, { plan_stale_waves: '' },
      { wave_index: 2 }, { pin_rank: -1 }, { held_streaming_waves: null },
    ]) expect(readDecision(active, { ...focused, ...patch }).disposition, JSON.stringify(patch)).toBe('UNKNOWN');
  });

  it('a local completion is scoped and cannot clear an outstanding estate obligation', () => {
    const estate = {
      ...active, estate_total_tables: 2, estate_discovered_tables: 2, estate_migrated_tables: 1, estate_validated_tables: 1,
    };
    const done = { ...finished, ...scope, scope_key: 'cat.b', scope_status: 'DONE', wave_index: null };
    expect(readDecision(estate, done).disposition).toBe('FINISHED');
    expect(readDecision(estate).disposition).toBe('ACTIVE');
    expect(readDecision(finished, { ...active, ...scope }).disposition).toBe('UNKNOWN');
    expect(readDecision(estate, { ...done, scope_key: 'cat.a' }).disposition).toBe('UNKNOWN');
    for (const key of ['held_streaming_waves', 'rolled_back_waves', 'held_review_tables', 'held_blocked_tables', 'unplanned_tables']) {
      expect(readDecision(estate, { ...done, [key]: '1' }).disposition).toBe('UNKNOWN');
    }
  });

  it('rejects a reused wave with a conflicting bucket even within one publication', () => {
    expect(readDecision(active, { ...active, ...scope, next_bucket: 'streaming' }).disposition).toBe('UNKNOWN');
  });

  it('does not count CONVERTED_EXTERNAL as validated or reject it from migrated totals', () => {
    expect(readDecision({ ...finished, estate_validated_tables: '0' }).disposition).toBe('FINISHED');
    expect(readDecision({ ...finished, estate_total_schemas: '0' }).disposition).toBe('UNKNOWN');
    expect(readDecision({ ...finished, schemas_done: '2' }).disposition).toBe('UNKNOWN');
  });

  it('keeps in-flight priority distinct from an applied pin and checks the focused rank', () => {
    const pins = [{ scope_key: 'cat.b', rank: 1, status: 'waiting' }, { scope_key: 'cat.a', rank: 2, status: 'in_flight' }];
    const started = { ...active, focus_pins: JSON.stringify(pins) };
    const focused = { ...active, ...scope, pin_rank: '2' };
    expect(readDecision(started, focused).disposition).toBe('ACTIVE');
    expect(readDecision(started, { ...focused, pin_rank: 1 }).disposition).toBe('UNKNOWN');
    expect(readDecision({ ...started, pin_applied_scope: 'cat.a' }).disposition).toBe('UNKNOWN');
    const applied = { ...active, pin_applied_scope: 'cat.a', focus_pins: '[{"scope_key":"cat.a","rank":1,"status":"applied"}]' };
    expect(readDecision(applied).disposition).toBe('ACTIVE');
    expect(readDecision({ ...applied, pin_applied_scope: null }).disposition).toBe('UNKNOWN');
    expect(readDecision(applied, { ...focused, pin_rank: 1, next_wave_id: 'w2' }).disposition).toBe('UNKNOWN');
    const blocked = { ...finished, focus_pins: [{ scope_key: 'cat.a', rank: 1, status: 'skipped_blocked' }] };
    const done = { ...finished, ...scope, scope_status: 'DONE', wave_index: null, pin_rank: 1 };
    expect(readDecision(blocked, done).disposition).toBe('UNKNOWN');
  });
});

it('only accepts exact nonnegative safe counts, including AppKit decimal strings', () => {
  for (const value of [0, 1, Number.MAX_SAFE_INTEGER]) {
    expect(count(value)).toBe(value);
    expect(count(String(value))).toBe(value);
  }
  for (const value of [null, undefined, '', ' ', ' 1', '01', '+1', '-1', '1.0', '1e2', '0x10', '1,000',
    '9007199254740992', -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, false, true, [], {}]) {
    expect(count(value)).toBeNull();
  }
});
