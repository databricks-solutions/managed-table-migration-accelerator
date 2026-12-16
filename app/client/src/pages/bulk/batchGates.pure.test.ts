import { describe, expect, it } from 'vitest';
import { BulkStep, type BatchRollup } from './bulkBatches.pure';
import { PLAN_REASON, batchGates, remainingToConvert } from './batchGates.pure';

function rollup(overrides: Partial<BatchRollup>): BatchRollup {
  return {
    plan_run_id: 'p1', batch_id: 'batch_00', batch_order: 0, parallel_degree: 2, bucket: 'normal',
    member_wave_ids: ['w0', 'w1'], table_count: 2, size_bytes: 200, est_copy_min: 2, max_downtime_min: 2,
    ready_count: 2, total_count: 2, open_pre_convert: 0, open_post_convert: 0, open_blocking: 0,
    open_lease: 0, open_lease_to_convert: 0, converted_unvalidated: 0, waves_need_freeze: 0,
    convert_ready: false, all_validated: false, open_freeze: 0, started: false, resume_convert: false,
    finish_step: null, batch_writer_verdict: 'UNKNOWN', batch_next_scheduled_write_at: null, rollup: 'READY',
    ...overrides,
  };
}

describe('batchGates', () => {
  it('nothing fires until the plan resolves', () => {
    const g = batchGates(rollup({ convert_ready: true, open_pre_convert: 1 }), false);
    for (const gate of [g.dryRun, g.freeze, g.lease, g.convert, g.validate, g.unfreeze]) {
      expect(gate).toEqual({ enabled: false, reason: PLAN_REASON });
    }
  });

  it('freeze when pre-convert actions are open', () => {
    expect(batchGates(rollup({ open_pre_convert: 2 }), true).freeze.enabled).toBe(true);
    expect(batchGates(rollup({}), true).freeze.enabled).toBe(false);
  });

  it('lease reads the to-convert count, not the raw sum (a converted member never re-offers a lease)', () => {
    expect(batchGates(rollup({ open_lease: 5, open_lease_to_convert: 0 }), true).lease.enabled).toBe(false);
    expect(batchGates(rollup({ open_lease: 5, open_lease_to_convert: 2 }), true).lease.enabled).toBe(true);
  });

  it('an open lease action enables lease and not freeze', () => {
    const g = batchGates(rollup({ open_pre_convert: 1, open_pre_convert_freeze: 0, open_pre_convert_lease: 1 }), true);
    expect(g.lease.enabled).toBe(true);
    expect(g.freeze.enabled).toBe(false);
  });

  const published = {
    disposition: 'ACTIVE', evidence_complete: true, plan_finished: false,
    as_of: '2026-12-13T12:00:00Z', next_step: BulkStep.CONVERT, convert_ready: true,
  } as const;
  it('offers a fresh review for the published step, including remaining work with migrated siblings', () => {
    expect(batchGates(rollup(published), true).convert.enabled).toBe(true);
    const partial = { ...published, started: true, convert_ready: false, resume_convert: true, rollup: 'IN_PROGRESS' as const };
    expect(batchGates(rollup(partial), true).convert.enabled).toBe(true);
  });

  it('never promotes a legacy ready/resume bit, conflicting publication or unverified plan', () => {
    for (const patch of [
      { next_step: null }, { next_step: BulkStep.LEASE }, { disposition: 'UNKNOWN' as const },
      { disposition: 'REVIEW' as const }, { evidence_complete: false }, { plan_finished: true },
      { as_of: null }, { rollup: 'BLOCKED' as const }, { all_validated: true },
    ]) expect(batchGates(rollup({ ...published, ...patch }), true).convert.enabled).toBe(false);
    expect(batchGates(rollup({ resume_convert: true }), true).convert.enabled).toBe(false);
    expect(batchGates(rollup({ convert_ready: true }), true).convert.enabled).toBe(false);
    expect(batchGates(rollup(published), false).convert.enabled).toBe(false);
  });

  it('offers inspection, not retries or an all-clear, when the publication withholds every step', () => {
    const reason = 'Inspect the interrupted operation before continuing.';
    const g = batchGates(rollup({ ...published, next_step: null, remaining_reasons: reason,
      disposition: 'REVIEW', rollup: 'BLOCKED' }), true);
    for (const gate of [g.dryRun, g.freeze, g.lease, g.convert, g.validate, g.unfreeze]) {
      expect(gate).toEqual({ enabled: false, reason });
    }
    expect(g.finishKind).toBeNull();
  });

  it('does not use zero actionable counts to clear outstanding work', () => {
    const g = batchGates(rollup({ ...published, started: true, rollup: 'IN_PROGRESS',
      observed: { freeze: 1, lease: 1, permissions: 1, converted: 1 } }), true);
    expect(g.freeze.reason).toMatch(/pause.*not the current/i);
    expect(g.lease.reason).toMatch(/authoriz.*not the current/i);
    expect(g.validate.reason).toMatch(/validation.*not the current/i);
    expect(g.unfreeze.reason).toMatch(/validation.*batch/i);
    expect(g.unfreeze.reason).not.toMatch(/green/i);
  });

  it('convert names the real case: BLOCKED, a rolled-back wave, validate next, finished, or not ready', () => {
    const reason = (o: Partial<BatchRollup>) => batchGates(rollup(o), true).convert.reason;
    expect(reason({ rollup: 'BLOCKED', ready_count: 1 })).toMatch(/BLOCKED/);
    expect(reason({ started: true, rollup: 'ROLLED_BACK', rolled_back_wave_ids: ['wave_08'] })).toBe(
      'wave_08 was rolled back; re-run its dry run (job_03_dry_run, one per schema) before this batch can convert again.',
    );
    expect(reason({ started: true, rollup: 'IN_PROGRESS', converted_unvalidated: 2 })).toMatch(/await validation/i);
    expect(reason({ started: true, all_validated: true, rollup: 'DONE' })).toMatch(/follow-up/i);
    expect(reason({ started: true, ready_count: 1, rollup: 'IN_PROGRESS' })).toMatch(/1 of 2 ready/);
    expect(reason({ ready_count: 1, rollup: 'IN_PROGRESS' })).toMatch(/1 of 2 ready/);
  });

  it('validate only when a table is CONVERTED and not yet validated', () => {
    expect(batchGates(rollup({ converted_unvalidated: 3, rollup: 'IN_PROGRESS' }), true).validate.enabled).toBe(true);
    const stalled = batchGates(rollup({ started: true, rollup: 'IN_PROGRESS' }), true).validate;
    expect(stalled).toEqual({ enabled: false, reason: 'Validation is not the current batch step.' });
    const rolled = batchGates(
      rollup({ started: true, rollup: 'ROLLED_BACK', rolled_back_wave_ids: ['wave_08'] }),
      true,
    ).validate;
    expect(rolled.enabled).toBe(false);
    expect(rolled.reason).toMatch(/wave_08 was rolled back/);
  });

  it('the dry run is offered per recorded scope of a rolled-back wave, and never without one', () => {
    const scope = { wave_id: 'wave_08', catalog_filter: 'c', schema_filter: 'a' };
    const owed = { rollup: 'ROLLED_BACK' as const, rolled_back_wave_ids: ['wave_08'] };
    expect(batchGates(rollup({ ...owed, dry_run_scopes: [scope] }), true).dryRun).toEqual({ enabled: true });
    expect(batchGates(rollup({ ...owed, dry_run_scopes: [] }), true).dryRun.reason).toMatch(/Waves page/);
    expect(batchGates(rollup({}), true).dryRun.reason).toMatch(/readiness.*not the current/i);
    expect(batchGates(rollup({ ...owed, dry_run_scopes: [scope] }), false).dryRun).toEqual({
      enabled: false,
      reason: PLAN_REASON,
    });
  });

  it('unfreeze is owed on either signal once validated (D2)', () => {
    const v = { all_validated: true, rollup: 'AWAITING_ACTIONS' as const };
    expect(batchGates(rollup({ ...v, finish_step: BulkStep.UNFREEZE }), true).unfreeze.enabled).toBe(true);
    expect(batchGates(rollup({ ...v, open_freeze: 2, finish_step: BulkStep.UNFREEZE }), true).unfreeze.enabled).toBe(true);
    expect(batchGates(rollup({ ...v, finish_step: BulkStep.RESHARE }), true).unfreeze.enabled).toBe(false);
    expect(batchGates(rollup({ open_freeze: 2 }), true).unfreeze.reason).toMatch(/validation.*batch/i);
    expect(batchGates(rollup(v), true).unfreeze.reason).toMatch(/verify.*workloads/i);
  });

  it('maps the finish step to the shared CTA kind; unfreeze stays on the bulk buttons', () => {
    const v = { all_validated: true, rollup: 'AWAITING_ACTIONS' as const };
    expect(batchGates(rollup({ ...v, finish_step: BulkStep.RESHARE }), true).finishKind).toBe('reshare');
    expect(batchGates(rollup({ ...v, finish_step: BulkStep.COMPAT }), true).finishKind).toBe('compat');
    expect(batchGates(rollup({ ...v, finish_step: BulkStep.OPTIMIZE }), true).finishKind).toBe('optimize');
    expect(batchGates(rollup({ ...v, finish_step: BulkStep.UNFREEZE }), true).finishKind).toBeNull();
    expect(batchGates(rollup({ finish_step: BulkStep.OPTIMIZE }), true).finishKind).toBeNull(); // not validated
  });

  it('no finish CTA until the plan resolves', () => {
    expect(batchGates(rollup({ all_validated: true, finish_step: BulkStep.OPTIMIZE }), false).finishKind).toBeNull();
  });
});

describe('remainingToConvert', () => {
  it('counts only dry-run members for a review label, never an interrupted conversion', () => {
    expect(remainingToConvert([
      { wave_id: 'w0', group_key: 'c.a', dry_run_ok: 2, converting: 0 },
      { wave_id: 'w1', group_key: 'c.b', dry_run_ok: 0, converting: 0 },
      { wave_id: 'w2', group_key: null, dry_run_ok: '1', converting: '0' },
    ])).toEqual({ tables: 3, waves: ['c.a', 'w2'] });
    for (const patch of [{ converting: 1 }, { converting: null }, { dry_run_ok: '' }, { dry_run_ok: -1 }]) {
      expect(remainingToConvert([{ wave_id: 'w0', dry_run_ok: 2, converting: 0, ...patch }])).toBeNull();
    }
  });
});
