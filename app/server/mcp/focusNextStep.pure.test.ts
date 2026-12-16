import { describe, expect, it } from 'vitest';
import { FINISH_FOCUS, type PreflightOutput } from './conversionPreflight.pure.js';
import { pinConductorParams } from './job-tools.js';
import { migrationJobs } from '../jobs/job-params.js';
import { focusBlock, isScopeTarget, scopedNextStep, scopedRowFor, withFocus } from './focusNextStep.pure.js';
import { liveWave, recommendation } from './recommendation.testutil.js';

const member = { full_name: 'cat.a.t', eligibility: 'ELIGIBLE', state: 'DRY_RUN_OK', state_revision: '2' };
const review = {
  plan_run_id: 'plan_a', wave_id: 'w2', scope_digest: 'a'.repeat(64), bucket: 'pilot',
  members: [member], actionable_members: [member],
};
const pins = { wave_ids: 'w2', expected_plan_run_id: 'plan_a', expected_scope_digest: review.scope_digest };
const proposal = { tool: 'mtm_convert', args: pins, mutating: true, reversible: true };

const preflight = (over: Partial<PreflightOutput> = {}): PreflightOutput => ({
  target: 'wave:w2',
  resolved_as: 'wave',
  ...review,
  verdict: 'READY_TO_CONVERT',
  why: 'ok',
  recommendation: 'Review w2.',
  next_step: proposal,
  then: ['mtm_validate'],
  do_not: [],
  blockers: [],
  writers: { has_adhoc_writer: null, stop_coverage: null, jobs: [], will_be_paused: [] },
  ...over,
});

const scopedRow = (over: Record<string, unknown> = {}) => ({
  ...recommendation('convert'),
  scope_key: 'cat.a',
  plan_run_id: 'plan_a',
  next_bucket: 'pilot',
  next_group_key: 'cat.a',
  next_selector: 'cat.a',
  scope_status: 'ACTIVE',
  next_step_kind: 'convert',
  next_wave_id: 'w2',
  wave_index: '2',
  wave_count: '3',
  held_streaming_waves: '1',
  rolled_back_waves: 0,
  held_review_tables: '2',
  held_blocked_tables: 0,
  unplanned_tables: '4',
  plan_stale_waves: 0,
  pin_rank: '1',
  ...over,
});

const current = {
  readEstateRows: () => Promise.resolve([recommendation('convert', { plan_run_id: 'plan_a' })]),
  readWave: () => Promise.resolve({ ...liveWave, plan_run_id: 'plan_a', wave_id: 'w2', group_key: 'cat.a', bucket: 'pilot' }),
};

describe('isScopeTarget', () => {
  it('accepts a schema or a bare catalog, never a table / wave / everything', () => {
    expect(isScopeTarget('cat.a')).toBe(true);
    expect(isScopeTarget('big')).toBe(true);
    expect(isScopeTarget('cat.a.t')).toBe(false);
    expect(isScopeTarget('wave:w1')).toBe(false);
    expect(isScopeTarget('*')).toBe(false);
    expect(isScopeTarget('cat.')).toBe(false);
    expect(isScopeTarget('all of it')).toBe(false);
  });
});

describe('focusBlock / scopedRowFor', () => {
  it('coerces the stringified row', () => {
    expect(focusBlock(scopedRow())).toMatchObject({
      scope: 'cat.a',
      scope_status: 'ACTIVE',
      next_step_kind: 'convert',
      wave_id: 'w2',
      position: { wave_index: 2, wave_count: 3 },
      held: { streaming_waves: 1, rolled_back_waves: 0, review_tables: 2, blocked_tables: 0 },
      drift: { unplanned_tables: 4, plan_stale_waves: 0 },
      pin_rank: 1,
      as_of: '2026-12-13T12:01:02.345678Z',
      disposition: 'ACTIVE', plan_finished: false, evidence_complete: true, snapshot_id: 'snapshot-1',
      remaining_reasons: ['CONVERT'],
    });
    expect(focusBlock(scopedRow({ pin_rank: null, wave_index: null })).pin_rank).toBeNull();
  });
  it('picks the scope row', () => {
    expect(scopedRowFor([scopedRow(), scopedRow({ scope_key: 'cat.b' })], ' cat.b ')?.scope_key).toBe('cat.b');
    expect(scopedRowFor([scopedRow()], 'cat.zz')).toBeNull();
    expect(scopedRowFor([scopedRow(), scopedRow()], 'cat.a')).toBeNull();
  });
});

describe('scopedNextStep routing (conductor picks the wave, preflight explains it)', () => {
  const calls: string[] = [];
  const deps = (rows: Record<string, unknown>[] | Error) => ({
    ...current,
    readScopedRows: () => (rows instanceof Error ? Promise.reject(rows) : Promise.resolve(rows)),
    runPreflight: (t: string) => {
      calls.push(t);
      return Promise.resolve(preflight({ target: t }));
    },
  });

  it('a planned schema answers for the scoped wave and carries the focus block', async () => {
    calls.length = 0;
    const out = await scopedNextStep('cat.a', deps([scopedRow()]));
    expect(calls).toEqual(['wave:w2']);
    expect(out).toMatchObject({ target: 'cat.a', scope: 'cat.a', focus: { wave_id: 'w2', pin_rank: 1 } });
    expect(out.verdict).toBe('READY_TO_CONVERT');
    expect(out).toMatchObject(review);
    expect(out.next_step).toEqual(proposal);
  });

  it.each([
    { plan_run_id: 'plan_b' }, { plan_run_id: null }, { next_wave_id: 'w3' }, { next_wave_id: null },
  ])('withholds a conversion when the stored focus does not match the live review: %j', (over) => {
    const out = withFocus(preflight(), 'cat.a', scopedRow(over));
    expect(out).toMatchObject({ disposition: 'UNKNOWN' });
    expect(out.next_step).toBeNull();
    expect(out.recommendation).toMatch(/refresh/i);
    expect(out.then).toEqual([]);
    expect(out).not.toHaveProperty('scope_digest');
  });

  it.each([
    { scope_digest: undefined }, { members: [] }, { actionable_members: undefined },
    { next_step: { ...proposal, args: { wave_ids: 'w2' } } },
    { next_step: { ...proposal, args: { ...pins, expected_scope_digest: 'b'.repeat(64) } } },
    { next_step: { ...proposal, args: { ...pins, wave_ids: 'w3' } } },
    { next_step: { ...proposal, args: { ...pins, target_schema: 'cat.a' } } },
    { members: [{ ...member, state: 'CONVERTING' }] },
    { members: [{ ...member, state: 'ROLLING_BACK' }] },
    { next_step: null },
  ])('does not convert on a ready verdict without the exact complete review: %j', async (over) => {
    for (const target of ['cat.a', 'wave:w2', 'cat.a.t']) {
      const out = await scopedNextStep(target, {
        ...current,
        readScopedRows: () => Promise.resolve([scopedRow()]),
        runPreflight: () => Promise.resolve({ ...preflight(), ...over, recommendation: 'Call mtm_convert now.' }),
      });
      expect(out.next_step).toBeNull();
      if (target === 'cat.a') expect(out).toMatchObject({ disposition: 'UNKNOWN', evidence_complete: false });
      else expect(out.recommendation).toContain('mtm_conversion_preflight');
      expect(out.recommendation).not.toContain('mtm_convert(');
      expect(out.then).toEqual([]);
      expect(out).not.toHaveProperty('scope_digest');
    }
  });

  it.each([
    { bucket: 'streaming' },
    { members: [member, { ...member, full_name: 'cat.b.t' }] },
  ])('a schema focus cannot select a streaming or wider wave on the user’s behalf: %j', async (over) => {
    const runPreflight = () => Promise.resolve(preflight(over));
    const bucket = over.bucket ?? 'pilot';
    const deps = {
      ...current,
      readScopedRows: () => Promise.resolve([scopedRow({ next_bucket: bucket })]),
      readWave: async () => ({ ...await current.readWave(), bucket }),
      runPreflight,
    };
    const implicit = await scopedNextStep('cat.a', deps);
    expect(implicit.next_step).toBeNull();
    expect(implicit.recommendation).toContain('wave:w2');
    expect(implicit.recommendation).toContain('mtm_conversion_preflight');
    const explicit = await scopedNextStep('wave:w2', deps);
    expect(explicit.next_step).toEqual(proposal);
  });

  it('a catalog-grain scope is routed too', async () => {
    calls.length = 0;
    await scopedNextStep('big', {
      ...deps([scopedRow({ scope_key: 'big', next_group_key: 'big', next_selector: 'big', next_wave_id: 'w7' })]),
      readWave: async () => ({ ...await current.readWave(), group_key: 'big', wave_id: 'w7' }),
    });
    expect(calls).toEqual(['wave:w7']);
  });

  it('a scope without a wave relays the decision, never a competing schema preflight', async () => {
    calls.length = 0;
    const out = await scopedNextStep('cat.a', deps([scopedRow({
      ...recommendation('done'), scope_key: 'cat.a', plan_run_id: 'plan_a', scope_status: 'DONE',
      held_streaming_waves: 0, held_review_tables: 0, unplanned_tables: 0,
    })]));
    expect(calls).toEqual([]);
    expect(out).toHaveProperty('focus.scope_status', 'DONE');
    expect(out).toMatchObject({ disposition: 'FINISHED', next_step: null });
    const held = await scopedNextStep('cat.a', {
      ...deps([recommendation('blocked', {
        scope_key: 'cat.a', scope_status: 'BLOCKED', plan_run_id: null, directive: 'Review held tables.',
        remaining_reasons: '["HELD"]', exact_command: 'run planner',
      })]),
      readEstateRows: () => Promise.resolve([recommendation('blocked', { plan_run_id: null })]),
    });
    expect(held).toMatchObject({ disposition: 'REVIEW', next_step: null, recommendation: 'Review held tables.' });
    expect(calls).toEqual([]);
  });

  it('only a table or explicit wave routes directly to preflight', async () => {
    calls.length = 0;
    const plain = await scopedNextStep('cat.new', deps([scopedRow()]));
    expect(plain).toMatchObject({ disposition: 'UNKNOWN', next_step: null });
    await scopedNextStep('cat.a.t', deps([scopedRow()]));
    await scopedNextStep('wave:w9', deps([scopedRow()]));
    const broken = await scopedNextStep('cat.a', deps(new Error('TABLE_OR_VIEW_NOT_FOUND')));
    expect(broken).toMatchObject({ disposition: 'UNKNOWN', next_step: null });
    expect(calls).toEqual(['cat.a.t', 'wave:w9']);
  });

  it.each(['ALREADY_DONE', 'NEEDS_PLAN'] as const)('a table preflight alone cannot decide %s', async (verdict) => {
    const out = await scopedNextStep('cat.a.t', {
      ...deps([]), runPreflight: () => Promise.resolve(preflight({ verdict, next_step: null })),
    });
    expect(out).toMatchObject({ disposition: 'UNKNOWN', next_step: null, then: [] });
  });

  it.each(['cat.a.t', 'wave:w2'])('does not relay a pinned finish proposal for %s without matching conductor evidence', async (target) => {
    const held = focusBlock(recommendation('blocked', {
      scope_key: 'cat.a', plan_run_id: 'plan_a', scope_status: 'BLOCKED', remaining_reasons: '["PENDING_RESTART"]',
    }));
    const restart = focusBlock(scopedRow({
      next_step_kind: 'unfreeze', next_job_alias: 'unfreeze_verify', remaining_reasons: '["PENDING_RESTART"]',
    }));
    const proposalForTarget = preflight({
      target, resolved_as: target === 'cat.a.t' ? 'table' : 'wave', verdict: 'NEEDS_FINISH',
      members: [{ ...member, state: 'VALIDATED' }], actionable_members: [],
      recommendation: 'Call mtm_enable_optimization', then: ['mtm_enable_optimization'],
      next_step: { ...proposal, tool: 'mtm_enable_optimization', args: { plan_run_id: 'plan_a', wave_id: 'w2', confirm_execute: true } },
    });
    for (const focus of [undefined, held, restart]) {
      const out = await scopedNextStep(target, {
        ...deps([]), runPreflight: () => Promise.resolve({ ...proposalForTarget, [FINISH_FOCUS]: focus }),
      });
      expect(out).toMatchObject({ next_step: null, then: [] });
      expect(out.recommendation).not.toMatch(/mtm_enable_optimization|no .*step left/i);
    }
  });

  it.each([
    { snapshot_id: 'older' }, { as_of: '2026-12-13T12:01:02.345677Z' }, { plan_run_id: 'old' },
    { next_group_key: 'cat.b' }, { evidence_complete: 'false' }, { plan_stale_waves: '1' },
    { remaining_reasons: 'null' }, { disposition: null }, { next_step_kind: 'resume' }, { scope_status: 'DONE' },
    { scope_status: 'HELD_ELSEWHERE' }, { scope_status: null },
  ])('rejects a stale, incomplete or conflicting batch before preflight: %j', async (over) => {
    calls.length = 0;
    const out = await scopedNextStep('cat.a', deps([scopedRow(over)]));
    expect(out).toMatchObject({ disposition: 'UNKNOWN', next_step: null, then: [], scope_key: 'cat.a' });
    expect(calls).toEqual([]);
  });

  it.each(['DONE', 'BLOCKED'])('preserves a verified streaming restart even in a %s wave', async (state) => {
    calls.length = 0;
    const out = await scopedNextStep('cat.a', {
      ...deps([scopedRow({
        next_step_kind: 'unfreeze', next_job_alias: 'unfreeze_verify', next_bucket: 'streaming',
        remaining_reasons: '["STREAMING","PENDING_RESTART","BLOCKED"]',
      })]),
      readWave: async () => ({ ...await current.readWave(), wave_state: state, bucket: 'streaming' }),
    });
    expect(out).toMatchObject({
      disposition: 'ACTIVE', next_step_kind: 'unfreeze',
      next_step: { tool: 'mtm_unfreeze', args: { wave_id: 'w2', plan_run_id: 'plan_a' } },
    });
    expect(out.next_step?.args).not.toHaveProperty('confirm');
    expect(calls).toEqual([]);
  });

  it('a disagreement cannot substitute a different job', () => {
    const freeze = { tool: 'mtm_freeze', args: { target_schema: 'cat.a' }, mutating: true, reversible: true };
    const out = withFocus(preflight({ verdict: 'NEEDS_FREEZE', next_step: freeze }), 'cat.a', scopedRow());
    expect(out).toMatchObject({ disposition: 'UNKNOWN', next_step: null, then: [] });
  });
});

describe('pinConductorParams', () => {
  const ok = (p: unknown) => migrationJobs.jobs?.conductor?.params?.safeParse(p).success === true;
  it('maps every action to valid conductor params', () => {
    expect(pinConductorParams({ action: 'add', schema: ' cat.a ', reason: ' Q4 ', rank: 2 })).toEqual({
      pin_action: 'add', pin_scope: 'cat.a', pin_rank: 2, pin_reason: 'Q4',
    });
    for (const a of [
      { action: 'add', schema: 'cat.a', reason: 'Q4' },
      { action: 'remove', schema: 'cat.a' },
      { action: 'move', schema: 'cat.a', rank: 1 },
      { action: 'clear' },
    ] as const) {
      expect(ok(pinConductorParams(a)), JSON.stringify(a)).toBe(true);
    }
    expect(pinConductorParams({ action: 'clear', schema: 'cat.a' })).toEqual({ pin_action: 'clear' });
  });
});
