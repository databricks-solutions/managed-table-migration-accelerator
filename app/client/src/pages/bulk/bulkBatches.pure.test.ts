import { describe, expect, it } from 'vitest';
import { preconvertReaderWarning } from '../../lib/compatOpenApis.pure';
import { batchGates } from './batchGates.pure';
import {
  BulkStep, batchReadiness, dryRunFilters, leaseStepNote, nextBulkStep,
  orderBatchesForRecommendation, readerStepNote, recommendedBatch, rolledBackStepNote,
  type BulkGroupRow, type WaveStatusRow,
} from './bulkBatches.pure';

// Decision rules live in test_bulk_decisions.py (the production SELECT). Here
// we test the actual page input: a single, possibly capped SQL result.
type Row = BulkGroupRow & WaveStatusRow;
function row(n: number, overrides: Partial<Row> = {}): Row {
  return {
    plan_run_id: 'p', wave_id: `w${n}`, wave_order: String(n), group_key: `c.s${n}`, bucket: 'normal',
    batch_id: 'b1', batch_order: 1, parallel_degree: '2', blocked_from_parallel: false,
    table_count: '1', size_bytes: '100', est_copy_min: '1.5', max_downtime_min: '2',
    wave_state: 'READY', dry_run_ok: 1, total_tables: 1, converting: 0, converted: 0,
    validated: 0, cleaned: 0, rolled_back: 0, converted_external: 0, dropped: 0, blocked: 0,
    fully_migrated: false, open_blocking: 0, open_pre_convert: 0, open_pre_convert_auto: 0,
    open_pre_convert_manual: 0, open_pre_convert_lease_unverified: 0, open_lease: 0,
    open_post_convert: 0, open_post_convert_holding: 0, open_reshare: 0, open_compat: 0,
    readers_undecided: 0, readers_fgac_required: 0, deferred_post_convert: 0, optimize_pending: false,
    plan_wave_count: '2', group_count: '2', batch_decision_version: 'bulk-v1',
    batch_as_of: '2026-12-13T10:00:00Z', batch_disposition: 'ACTIVE', batch_rollup: 'READY',
    batch_next_step: BulkStep.CONVERT, batch_remaining_reasons: '', batch_plan_finished: 'false',
    batch_evidence_complete: 'true', batch_recommended: 'true', batch_explicit_start: 'false',
    batch_started: 'false', batch_all_validated: 'false', batch_open_freeze: '0', ...overrides,
  };
}
const pair = (over: Partial<Row> = {}) => [row(2, over), row(1, over)];
const read = (rows: Row[]) => batchReadiness(rows, rows);
const disabled = (rows: Row[], statuses: Row[] = rows) => {
  const results = batchReadiness(rows, statuses);
  expect(results.length).toBeGreaterThan(0);
  expect(recommendedBatch(results)).toBeNull();
  for (const result of results) {
    expect(result).toMatchObject({ next_step: null, convert_ready: false, resume_convert: false, plan_finished: false });
    expect(Object.values(BulkStep)).not.toContain(nextBulkStep(result));
    const gates = batchGates(result, true);
    expect(gates.finishKind).toBeNull();
    for (const g of [gates.dryRun, gates.freeze, gates.lease, gates.convert, gates.validate, gates.unfreeze])
      expect(g.enabled).toBe(false);
  }
};

describe('batchReadiness', () => {
  it('requires a backend decision even when old joined rows look ready', () => {
    disabled(pair({ batch_decision_version: undefined }));
    disabled(pair({ batch_next_step: undefined }));
    disabled(pair({ batch_evidence_complete: false }));
    disabled(pair({ batch_disposition: undefined }));
  });

  it('preserves the pin, timestamp, member order and advisory counts', () => {
    const rows = [row(2, { readers_fgac_required: '1', wave_writer_verdict: 'WARN_WINDOW',
      wave_next_scheduled_write_at: '2026-12-13T12:30:00Z' }),
    row(1, { readers_undecided: 2, wave_writer_verdict: 'SAFE_NOW',
      wave_next_scheduled_write_at: '2026-12-13T11:30:00Z', max_downtime_min: 4 })];
    const [r] = read(rows);
    expect(r).toMatchObject({ member_wave_ids: ['w1', 'w2'], batch_id: 'b1', plan_run_id: 'p',
      as_of: rows[0].batch_as_of, ready_count: 2, total_count: 2, table_count: 2, parallel_degree: 2,
      convert_ready: true, started: false, rollup: 'READY', size_bytes: 200, est_copy_min: 3,
      max_downtime_min: 4, readers_attention: 3, batch_writer_verdict: 'WARN_WINDOW',
      batch_next_scheduled_write_at: '2026-12-13T11:30:00Z' });
    expect(readerStepNote(r)).toBe(preconvertReaderWarning(2, 1));
    expect(leaseStepNote(r)).toBeNull();
    expect(nextBulkStep(r)).toBe(BulkStep.CONVERT);
    expect(recommendedBatch([r])).toBe(r);
  });

  it.each([['0.125', 0.12], ['0.375', 0.38], ['2.005', 2], ['2.015', 2.02], ['bad', 0]] as const)(
    'rounds display minutes %s like Python', (value, expected) => {
      expect(read([row(1, { est_copy_min: value }), row(2, { est_copy_min: null })])[0].est_copy_min).toBe(expected);
    });

  it.each([
    { plan_run_id: null }, { plan_run_id: 'other' }, { wave_id: '' }, { wave_id: 'w1' },
    { wave_state: null }, { wave_state: 'BAD' }, { group_key: '' }, { group_count: '3' },
    { plan_wave_count: 1 }, { parallel_degree: '3' }, { blocked_from_parallel: 'yes' },
    { dry_run_ok: null }, { total_tables: 2 }, { total_tables: '0.9' }, { open_lease: -1 },
    { open_compat: 'NaN' }, { open_pre_convert_auto: 1 }, { batch_started: true },
    { batch_next_step: 'bulk_magic' }, { batch_recommended: false }, { batch_open_freeze: null },
    { batch_as_of: '2026-12-13T10:00:01Z' }, { batch_as_of: 'bad' }, { converting: 1 },
    { batch_plan_finished: 'true' }, { batch_decision_version: 'future' },
  ])('rejects mismatched or malformed evidence %j', (bad) => disabled([row(1), row(2, bad)]));

  it('rejects caps, duplicate members, missing status and mixed reads', () => {
    disabled([row(1)]);
    disabled([row(1), row(1)]);
    disabled(pair(), [row(1)]);
    disabled(pair(), [row(1), row(1)]);
    disabled(pair(), [row(1), row(2, { plan_run_id: 'other' })]);
  });

  it.each([
    { batch_id: 'invalid batch' }, { batch_as_of: '0' }, { batch_rollup: 'BLOCKED' },
    { open_post_convert: 0, open_compat: 1 }, { batch_open_freeze: -1 },
    { batch_disposition: 'FINISHED', batch_plan_finished: true, batch_all_validated: true,
      batch_recommended: false, batch_rollup: 'DONE', batch_next_step: BulkStep.DONE },
  ])('does not execute a malformed publication even when every row agrees: %j', (bad) => disabled(pair(bad)));

  it('does not revive any card action for an interrupted batch', () => {
    const rows = pair({ wave_state: 'IN_PROGRESS', dry_run_ok: 0, converting: 1, open_pre_convert: 1,
      open_pre_convert_auto: 1, open_lease: 1, batch_recommended: false, batch_next_step: null,
      batch_disposition: 'REVIEW', batch_rollup: 'BLOCKED', batch_remaining_reasons: 'Inspect interrupted conversion.' });
    disabled(rows);
    expect(rolledBackStepNote(read(rows)[0])).toContain('Inspect');
  });

  it('does not substitute a local winner based on writer schedule or READY counts', () => {
    const rows = [...pair({ wave_writer_verdict: 'SAFE_NOW', batch_recommended: false }),
      ...[3, 4].map((n) => row(n, { batch_id: 'b2', batch_order: 2, batch_started: true,
        batch_rollup: 'IN_PROGRESS', wave_writer_verdict: 'MUST_STOP' }))].map((r) => ({
      ...r, group_count: 4, plan_wave_count: 4,
    }));
    const result = read(rows);
    expect(result.map((r) => r.batch_id)).toEqual(['b1', 'b2']);
    expect(recommendedBatch(result)).toMatchObject({ batch_id: 'b2', resume_convert: true });
    expect(orderBatchesForRecommendation(result)[0]).toBe(result[1]);
    expect(recommendedBatch(result.slice(0, 1))).toBeNull();
    disabled(rows.map((r) => ({ ...r, batch_recommended: true })));
  });

  it('uses the published freeze and lease decisions and keeps both counts', () => {
    const rows = pair({ open_pre_convert: '2', open_pre_convert_auto: 1, open_pre_convert_lease_unverified: 1,
      batch_rollup: 'AWAITING_ACTIONS', batch_next_step: BulkStep.FREEZE });
    const [r] = read(rows);
    expect(r.observed).toMatchObject({ freeze: 2, lease: 2 });
    expect(batchGates(r, true).lease.enabled).toBe(false);
    expect(leaseStepNote(r)).toBeNull();
    const [lease] = read(rows.map((g) => ({ ...g, open_pre_convert_auto: 0, open_pre_convert: 1,
      batch_next_step: BulkStep.LEASE })));
    expect(batchGates(lease, true).lease.enabled).toBe(true);
    expect(leaseStepNote(lease)).toMatch(/^2 .*not verified/);
  });

  it('reads actual restart debt only from the publication, including after re-planning', () => {
    const rows = pair({ dry_run_ok: 0, validated: 1, fully_migrated: true, wave_state: 'DONE',
      batch_all_validated: true, batch_started: true, batch_open_freeze: 1,
      batch_rollup: 'AWAITING_ACTIONS', batch_next_step: BulkStep.UNFREEZE });
    const [r] = batchReadiness(rows, rows, { b1: 0 });
    expect(r).toMatchObject({ all_validated: true, open_freeze: 1, finish_step: BulkStep.UNFREEZE });
    expect(batchGates(r, true).unfreeze.enabled).toBe(true);
    const finished = rows.map((g) => ({ ...g, batch_plan_finished: true, batch_rollup: 'DONE',
      batch_disposition: 'FINISHED', batch_next_step: BulkStep.DONE, batch_recommended: false,
      batch_open_freeze: 0, deferred_post_convert: 1 }));
    expect(batchReadiness(finished, finished, { b1: 100 })[0]).toMatchObject({
      deferred_post_convert: 2, open_freeze: 0, plan_finished: true, next_step: BulkStep.DONE,
    });
    disabled(finished.map((g) => ({ ...g, batch_open_freeze: 1 })));
  });

  it('separates explicit serial starts from validation and restart', () => {
    const serial = row(1, { group_count: 1, plan_wave_count: 1, parallel_degree: 1, blocked_from_parallel: true,
      bucket: 'streaming', batch_explicit_start: true, batch_recommended: false });
    expect(read([serial])).toEqual([]);
    expect(batchReadiness([serial], [serial], undefined, 'b1')[0].next_step).toBe(BulkStep.CONVERT);
    for (const step of [BulkStep.VALIDATE, BulkStep.UNFREEZE]) {
      const rows = [{ ...serial, wave_state: 'IN_PROGRESS', batch_started: true, batch_next_step: step,
        batch_explicit_start: false, batch_recommended: true, batch_open_freeze: 1, dry_run_ok: 0,
        converted: Number(step === BulkStep.VALIDATE), validated: Number(step === BulkStep.UNFREEZE),
        batch_all_validated: step === BulkStep.UNFREEZE, batch_rollup: 'IN_PROGRESS' }];
      expect(recommendedBatch(read(rows))?.next_step).toBe(step);
    }
  });

  it('retains a serial stream reader outside the writer bucket for inspection', () => {
    const reader = row(1, { group_count: 1, plan_wave_count: 1, parallel_degree: 1, blocked_from_parallel: true,
      conflict_reason: 'streaming_isolated', batch_rollup: 'BLOCKED', batch_next_step: null,
      batch_disposition: 'REVIEW', batch_remaining_reasons: 'Inspect restart evidence.', batch_recommended: false });
    disabled([reader]);
    expect(rolledBackStepNote(read([reader])[0])).toMatch(/restart/);
  });

  it('scopes rollback reassessments and never recommends the rollback', () => {
    const [r] = read(pair({ wave_state: 'ROLLED_BACK', dry_run_ok: 0, rolled_back: 1, group_key: 'c.a',
      batch_next_step: BulkStep.DRY_RUN, batch_disposition: 'REVIEW', batch_recommended: false, batch_rollup: 'ROLLED_BACK' }));
    expect(r.dry_run_scopes).toEqual([{ wave_id: 'w1', catalog_filter: 'c', schema_filter: 'a' }]);
    expect(rolledBackStepNote(r)).toMatch(/w1, w2 were rolled back/);
    expect(recommendedBatch([r])).toBeNull();
    expect(dryRunFilters('catalog')).toEqual(['catalog', '*']);
    for (const key of [null, undefined, ' ', '.schema']) expect(dryRunFilters(key)).toBeNull();
  });
});
