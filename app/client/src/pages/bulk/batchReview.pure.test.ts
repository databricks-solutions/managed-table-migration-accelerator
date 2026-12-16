import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { batchReadiness } from './bulkBatches.pure';
import { batchFixture } from './batchReview.testutil';
import { batchReviewTarget, readBatchReview, sameBatchReview } from './batchReview.pure';

function review(value: unknown) {
  const { rollup, rows } = batchFixture();
  const target = batchReviewTarget(rollup, rows, 'p1');
  if (!target) throw new Error('Expected the published conversion to be reviewable');
  return readBatchReview(target, value);
}

describe('whole parallel batch', () => {
  it('accepts the focused HTTP proposal without an estate winner or MCP exposure, preserving all waves', () => {
    const { response } = batchFixture();
    const result = review(response);
    expect(result).toMatchObject({ plan_run_id: 'p1', batch_id: 'b1', waves: response.waves,
      batch_digest: 'a'.repeat(64), actionable: 1, total: 2, deferred: 1 });
    expect(result?.readerWarning).toMatch(/1 table.*external readers/);
  });

  it('accepts a deliberate non-winner but not a contradictory claim that it is the plan recommendation', () => {
    const { rows, response, summary } = batchFixture();
    const other = rows.map((row) => ({ ...row, batch_recommended: false }));
    const [rollup] = batchReadiness(other, other);
    const target = batchReviewTarget(rollup, other, 'p1')!;
    expect(readBatchReview(target, response)).not.toBeNull();
    expect(readBatchReview(target, { ...response, recommended_batch: 'b1',
      batches: [{ ...summary, recommended: true }] })).toBeNull();
  });

  it('reviews every member in a fresh batch even when the review and decision orders differ', () => {
    const { response, rows, summary, waves } = batchFixture();
    const fresh = rows.map((r) => ({ ...r, wave_state: 'READY', batch_started: false, batch_rollup: 'READY',
      dry_run_ok: 1, validated: 0, fully_migrated: false, readers_undecided: 0, deferred_post_convert: 0,
      batch_remaining_reasons: '' }));
    const [rollup] = batchReadiness(fresh, fresh);
    const target = batchReviewTarget(rollup, fresh, 'p1');
    expect(target).toBeTruthy();
    waves[1].members[0].state = 'DRY_RUN_OK';
    waves[1].actionable_members = waves[1].members;
    Object.assign(summary, { recommended: true, started: false, resume_convert: false, rollup: 'READY',
      readers_attention: 0, readers_undecided: 0, remaining_reasons: '', deferred_post_convert: 0, ready_count: 2 });
    expect(readBatchReview(target!, { ...response, recommended_batch: 'b1', waves: [...waves].reverse() }))
      .toMatchObject({ actionable: 2, total: 2, readerWarning: null });
  });

  it('rejects contradictory status, reader counts and previously started work in the publication', () => {
    const { rows } = batchFixture();
    for (const patch of [{ wave_state: 'BLOCKED' }, { fully_migrated: true }, { readers_undecided: 2 },
      { batch_started: false, batch_rollup: 'READY' }]) {
      const changed = rows.map((r, i) => i && !('batch_started' in patch) ? r : { ...r, ...patch });
      const [r] = batchReadiness(changed, changed);
      expect(batchReviewTarget(r, changed, 'p1')).toBeNull();
    }
  });

  it('requires an exact complete current publication, not a filtered subset or an isolated start', () => {
    const { rows, rollup } = batchFixture();
    expect(batchReviewTarget(rollup, rows, 'p2')).toBeNull();
    expect(batchReviewTarget(rollup, rows.slice(0, 1), 'p1')).toBeNull();
    for (const patch of [
      { batch_decision_version: 'legacy' }, { batch_explicit_start: true, batch_recommended: false },
      { group_count: 3, plan_wave_count: 3 }, { batch_as_of: null }, { batch_remaining_reasons: null },
      { bucket: 'streaming' }, { converting: 1 }, { batch_disposition: 'REVIEW' },
      { batch_evidence_complete: false }, { batch_next_step: 'bulk_freeze' }, { batch_plan_finished: true },
    ]) {
      const changed = rows.map((r) => ({ ...r, ...patch }));
      const [r] = batchReadiness(changed, changed);
      expect(batchReviewTarget(r, changed, 'p1')).toBeNull();
    }
  });

  it('rejects IDLE, interrupted, unsupported, clipped, legacy and conflicting envelopes', () => {
    const { response, summary, proposal, waves } = batchFixture();
    for (const patch of [
      { verdict: 'IDLE' }, { verdict: 'RECOMMENDED' }, { scope: 'wave' }, { plan_run_id: 'p2' },
      { batch_id: 'b2' }, { batch_digest: 'A'.repeat(64) }, { batch_digest: 'a'.repeat(63) },
      { next_step: null }, { notes: ['The deployed job could not be verified.'] }, { notes: ['capped'] },
      { batches: [] }, { batches: [summary, summary] }, { waves: [] }, { waves: waves.slice(0, 1) },
      { waves: [waves[0], waves[0]] }, { waves: [waves[1], waves[1]] },
      { serial_waves: [{ wave_id: 'w1' }] }, { operation_id: 'active' }, { resume_needed: true },
    ]) expect(review({ ...response, ...patch })).toBeNull();
    for (const patch of [
      { batch_id: 'b2' }, { disposition: 'UNKNOWN' }, { disposition: 'REVIEW' }, { evidence_complete: false },
      { as_of: 'invalid' }, { plan_finished: true }, { next_step: null }, { next_step_reason: 'Inspect' },
      { member_wave_ids: ['w1', 'w1'] }, { total_count: 3 }, { table_count: 1 }, { rollup: 'BLOCKED' },
      { remaining_reasons: [] }, { deferred_post_convert: undefined }, { readers_attention: 0 },
      { readers_undecided: null }, { open_freeze: 0 }, { rolled_back_tables: 1 }, { finish_step: 'bulk_optimize' },
    ]) expect(review({ ...response, batches: [{ ...summary, ...patch }] })).toBeNull();
    for (const patch of [
      { alias: 'convert' }, { step: 'bulk_validate' }, { tool: 'mtm_convert' }, { mutating: false },
      ...[{ plan_run_id: 'p2' }, { batch_id: 'b2' }, { expected_batch_digest: 'b'.repeat(64) },
        { wave_ids: 'w1' }, { confirm_vacuum_window: true }].map((args) => ({ args: { ...proposal.args, ...args } })),
    ]) expect(review({ ...response, next_step: { ...proposal, ...patch } })).toBeNull();
  });

  it('checks membership, eligibility, revisions, ownership, risk and exactly the actionable subset', () => {
    const { response, waves: [wave, done] } = batchFixture();
    const [member] = wave.members;
    for (const patch of [
      { bucket: 'pilot' }, { bucket: 'streaming' }, { wave_id: 'w3' }, { plan_run_id: 'p2' },
      { scope_digest: '' }, { members: [] }, { members: [member, member] }, { actionable_members: [] },
      { actionable_members: [member, member] }, { actionable_members: [{ ...member, state_revision: '1' }] },
    ]) expect(review({ ...response, waves: [{ ...wave, ...patch }, done] })).toBeNull();
    for (const patch of [
      { full_name: 'c..t' }, { full_name: 'c.other.t' }, { full_name: ' c.s1.t' }, { full_name: 'c.s1.\u0000' },
      { state_revision: undefined }, { state_revision: 123 }, { state_revision: '9223372036854775808' },
      { state_revision: '00' }, { eligibility: 'BLOCKED' }, { state: 'ROLLING_BACK' }, { state: 'CONVERTING' },
      { operation_id: 'claim' },
    ]) {
      const bad = { ...member, ...patch };
      expect(review({ ...response, waves: [{ ...wave, members: [bad], actionable_members: [bad] }, done] })).toBeNull();
    }
    expect(review({ ...response, waves: [wave, { ...done, actionable_members: done.members }] })).toBeNull();
    expect(review({ ...response, waves: [wave, { ...done, members: [{ ...done.members[0], state: 'CONVERTING' }] }] })).toBeNull();
  });

  it('cannot launch the interrupted shared scope vector even when a proposal echoes its digest', () => {
    const { response, rows, proposal, summary } = batchFixture();
    const vector = JSON.parse(readFileSync(new URL(
      '../../../../../backend/src/tests/fixtures/reviewed_scope_cases.json', import.meta.url), 'utf8')) as {
      plan_run_id: string; batch_id: string; expected_batch_digest: string;
      waves: Omit<typeof response.waves[number], 'actionable_members' | 'plan_run_id'>[];
    };
    const pin = { plan_run_id: vector.plan_run_id, batch_id: vector.batch_id };
    const waves = vector.waves.map((w, i) =>
      ({ ...w, plan_run_id: pin.plan_run_id, actionable_members: i === 0 ? w.members : [] }));
    const groups = rows.map((r, i) => ({ ...r, ...pin, group_key: i ? 'c.b' : 'c.a',
      wave_id: waves[i].wave_id, table_count: i ? 1 : 2, total_tables: i ? 1 : 2, dry_run_ok: i ? 0 : 2 }));
    const [rollup] = batchReadiness(groups, groups);
    const target = batchReviewTarget(rollup, groups, pin.plan_run_id);
    expect(target).toBeTruthy();
    expect(readBatchReview(target!, { ...response, ...pin, waves, batch_digest: vector.expected_batch_digest,
      batches: [{ ...summary, batch_id: pin.batch_id, table_count: 3, member_wave_ids: rollup.member_wave_ids }],
      next_step: { ...proposal, args: { ...proposal.args, ...pin, expected_batch_digest: vector.expected_batch_digest } },
    })).toBeNull();
  });

  it('ignores observation time alone but detects same-count substitutions, revisions and material warnings', () => {
    const { response, summary, waves } = batchFixture();
    const initial = review(response)!;
    summary.as_of = '2026-12-13T12:01:20Z';
    expect(sameBatchReview(initial, review(response)!)).toBe(true);
    for (const change of [{ full_name: 'c.s1.different' }, { state_revision: '9007199254740992' }]) {
      const member = { ...waves[0].members[0], ...change };
      const wave = { ...waves[0], members: [member], actionable_members: [member] };
      expect(sameBatchReview(initial, review({ ...response, waves: [wave, waves[1]] })!)).toBe(false);
    }
    expect(sameBatchReview(initial, review({ ...response, do_not: ['A changed warning.'] })!)).toBe(false);
  });
});
