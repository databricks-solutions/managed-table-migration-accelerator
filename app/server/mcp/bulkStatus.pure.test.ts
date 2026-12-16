import { describe, expect, it } from 'vitest';
import { batchGates } from '../../client/src/pages/bulk/batchGates.pure.js';
import { BulkStep, nextBulkStep, type BulkStepValue } from '../../client/src/pages/bulk/bulkBatches.pure.js';
import { triggerParams } from '../jobs/job-params.js';
import { TOOL_NAME } from './job-tools.js';
import { isMutating } from './tiers.js';
import { BULK_STEP_LAUNCH, buildBulkStatus, bulkLaunchArgs, bulkRollups, type BulkStatusInput } from './bulkStatus.pure.js';
import { groupRow } from './bulkStatus.testutil.js';
import { preconvertReaderWarning } from '../../client/src/lib/compatOpenApis.pure.js';
import { readerDoNot } from './convertImpacts.pure.js';
import { reviewBatch, reviewWave } from './reviewedScope.pure.js';

const NONE = new Set<string>();
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const ALL = new Set(Object.values(BULK_STEP_LAUNCH).map((l) => l.alias));
const W1 = groupRow();
const W2 = groupRow({ wave_id: 'w2', wave_order: '2', group_key: 'c.s2' });

// Explicit backend decisions, never inferred from the counts under test.
function published(rows: Record<string, unknown>[], step: BulkStepValue | null, rollup: string,
  overrides: Record<string, unknown> = {}) {
  return rows.map((row) => ({
    ...row, batch_next_step: step, batch_rollup: rollup,
    batch_disposition: step === BulkStep.DONE ? 'FINISHED' : !step || step === BulkStep.DRY_RUN ? 'REVIEW' : 'ACTIVE',
    batch_remaining_reasons: !step ? 'Review required.' : '',
    batch_recommended: step !== null && step !== BulkStep.DONE && step !== BulkStep.DRY_RUN,
    batch_plan_finished: step === BulkStep.DONE, batch_all_validated: step === BulkStep.DONE,
    ...overrides,
  }));
}

function reviewed(batch = 'batch_01', ids = ['w1', 'w2']) {
  return reviewBatch('p1', batch, ids.map((wave) => reviewWave('p1', wave, [{
    full_name: `c.s.${wave}`, wave_id: wave, bucket: 'normal', eligibility: 'ELIGIBLE', state: 'DRY_RUN_OK',
    wave_member_count: '1', plan_run_id: 'p1', current_plan_run_id: 'p1', state_revision: null, operation_id: null,
  }])!))!;
}

const run = (over: Partial<BulkStatusInput> = {}) =>
  buildBulkStatus({ planRunId: 'p1', groupRows: [W1, W2], freezeRows: [], exposed: NONE, review: reviewed(), ...over });

const validated = (over: Record<string, unknown> = {}) =>
  groupRow({ wave_state: 'DONE', fully_migrated: 'true', dry_run_ok: '0', validated: '3', ...over });

describe('buildBulkStatus', () => {
  it('does not substitute client decisions for missing backend evidence', () => {
    const groupRows = [W1, W2].map((g) => ({ ...g, batch_disposition: null }));
    const result = run({ groupRows });
    expect(result.next_step).toBeNull();
    expect(result.recommended_batch).toBeNull();
    expect(result.recommendation).toMatch(/review|unknown/i);
  });
  it('withholds conversion for a missing or mismatched review even with READY counts', () => {
    for (const review of [undefined, reviewed('batch_02'), reviewed('batch_01', ['w1'])]) {
      const status = run({ review });
      expect(status.next_step).toBeNull();
      expect(status.batches[0]).toMatchObject({ next_step: null, rollup: 'UNKNOWN', ready_count: null });
    }
  });
  it('reads string cells as the SQL API returns them ("false" is not a skip)', () => {
    const s = run();
    expect(s.verdict).toBe('RECOMMENDED');
    expect(s.recommended_batch).toBe('batch_01');
    expect(s.batches.map((b) => [b.batch_id, b.rollup, b.next_step, b.recommended])).toEqual([
      ['batch_01', 'READY', 'bulk_convert', true],
    ]);
    expect(s.next_step).toMatchObject({
      step: 'bulk_convert',
      alias: 'bulk_convert',
      tool: 'mtm_bulk_convert',
      mutating: true,
      args: { plan_run_id: 'p1', batch_id: 'batch_01', expected_batch_digest: reviewed().batch_digest, confirm_compaction_paused: true },
    });
    expect(s.serial_waves).toEqual([]);
  });

  it('lists serial waves with their reason and keeps them out of every batch', () => {
    const serial = groupRow({ wave_id: 'w9', group_key: 'c.s9', batch_id: 'serial_w9', blocked_from_parallel: 'true', conflict_reason: 'streaming' });
    const s = run({ groupRows: [W1, W2, { ...serial, parallel_degree: '1', batch_recommended: 'false' }]
      .map((r) => ({ ...r, group_count: 3, plan_wave_count: 3 })) });
    expect(s.serial_waves).toEqual([{ wave_id: 'w9', group_key: 'c.s9', conflict_reason: 'streaming' }]);
    expect(s.batches.map((b) => b.batch_id)).toEqual(['batch_01']);
  });

  it('neither a hidden nor an exposed bulk conversion pre-confirms the VACUUM window', () => {
    const hidden = run({ exposed: NONE });
    expect(hidden.next_step?.exposed_over_mcp).toBe(false);
    expect(hidden.recommendation).toMatch(/mtm_bulk_convert is not on this MCP endpoint/);
    expect(hidden.recommendation).not.toMatch(/\/bulk/);
    const open = run({ exposed: ALL });
    expect(open.next_step?.exposed_over_mcp).toBe(true);
    expect(open.recommendation).toMatch(/mtm_bulk_convert.*confirm=true/);
    for (const result of [hidden, open]) {
      expect(result.next_step?.args).not.toHaveProperty('confirm_vacuum_window');
      expect(result.recommendation).toContain('confirm_vacuum_window');
      expect(result.do_not.join(' ')).toMatch(/no VACUUM.*120 min/i);
      expect(result.do_not.join(' ')).toMatch(/logging.*incomplete/i);
    }
  });

  it('takes open_lease from wave_status as is: Authorize while any member is not authorized', () => {
    const rows = [groupRow({ open_lease: '2' }), groupRow({ wave_id: 'w2', wave_order: '2', open_lease: '1' })];
    const s = run({ groupRows: published(rows, BulkStep.LEASE, 'READY') });
    expect(s.next_step?.step).toBe('bulk_lease');
    expect(s.next_step?.tool).toBe('mtm_authorize_convert');
    expect(s.next_step?.args).toEqual({ plan_run_id: 'p1', batch_id: 'batch_01', confirm_execute: true });
    expect(s.authority).toEqual({ source: 'stored', note: s.lease.note });
    expect(s.lease.evaluated).toBe(true);
    expect(s.lease.note).not.toMatch(/App SP/);
    const clear = run({ groupRows: [groupRow({ open_lease: '0' }), groupRow({ wave_id: 'w2', wave_order: '2', open_lease: '0' })] });
    expect(clear.next_step?.step).toBe('bulk_convert');
  });

  it('names the freeze/lease split behind the step (the freeze is owed first)', () => {
    const held = groupRow({ wave_state: 'AWAITING_ACTIONS', open_pre_convert: '3', open_pre_convert_auto: '1', open_pre_convert_manual: '0' });
    const b = run({ groupRows: published([held, W2], BulkStep.FREEZE, 'AWAITING_ACTIONS') }).batches[0];
    expect([b.open_pre_convert_freeze, b.open_pre_convert_lease, b.next_step]).toEqual([1, 2, 'bulk_freeze']);
  });

  it('an applied-but-unverified lease says to re-run the lease', () => {
    const held = groupRow({ wave_state: 'AWAITING_ACTIONS', open_pre_convert: '1', open_pre_convert_auto: '0',
      open_pre_convert_manual: '0', open_pre_convert_lease_unverified: '1' });
    const s = run({ groupRows: published([held, W2], BulkStep.LEASE, 'AWAITING_ACTIONS'), batchId: 'batch_01' });
    expect(s.next_step?.step).toBe('bulk_lease');
    expect(s.batches[0].open_pre_convert_lease_unverified).toBe(1);
    expect(s.recommendation).toMatch(/applied but are not verified yet\. Re-run Authorize/);
    expect(run().recommendation).not.toMatch(/not verified/);
  });

  it('a convert-bound batch carries the reader counts and the shared warning (advisory)', () => {
    const rows = [groupRow({ readers_undecided: '2' }), groupRow({ wave_id: 'w2', wave_order: '2', group_key: 'c.s2', readers_fgac_required: '1' })];
    const s = run({ groupRows: rows });
    const b = s.batches[0];
    expect([b.readers_undecided, b.readers_fgac_required, b.readers_attention]).toEqual([2, 1, 3]);
    expect(s.next_step?.step).toBe('bulk_convert');
    expect(s.recommendation).toContain(`Before converting: ${preconvertReaderWarning(2, 1)}`);
    expect(s.do_not).toEqual(expect.arrayContaining(readerDoNot(2, 1)));
    const plain = run();
    expect(plain.batches[0].readers_attention).toBe(0);
    expect(plain.recommendation).not.toMatch(/external readers/);
  });

  it('the Compat finish step stays a dry run and carries the location guardrail', () => {
    const rows = [
      groupRow({ wave_state: 'AWAITING_ACTIONS', fully_migrated: 'true', dry_run_ok: '0', validated: '3', open_post_convert: '1', open_post_convert_holding: '1', open_compat: '1' }),
      validated({ wave_id: 'w2', wave_order: '2' }),
    ];
    const s = run({ groupRows: published(rows, BulkStep.COMPAT, 'AWAITING_ACTIONS', {
      batch_started: true, batch_all_validated: true,
    }) });
    expect(s.next_step).toMatchObject({ step: 'bulk_compat', tool: 'mtm_enable_compat', args: { plan_run_id: 'p1', batch_id: 'batch_01' } });
    expect(s.next_step?.args).not.toHaveProperty('confirm_execute');
    expect(s.do_not.join(' ')).toMatch(/Do NOT invent a compat_location/);
  });

  it('the view owns outstanding work even if the separate ledger read disagrees', () => {
    const rows = [validated(), validated({ wave_id: 'w2', wave_order: '2' })];
    const frozen = run({ groupRows: published(rows, BulkStep.UNFREEZE, 'AWAITING_ACTIONS', {
      batch_open_freeze: 1, batch_started: true, batch_all_validated: true,
    }), freezeRows: [] });
    expect(frozen.next_step).toMatchObject({ step: 'bulk_unfreeze', args: { plan_run_id: 'p1', batch_id: 'batch_01', confirm_execute: true } });
    const dry = run({ groupRows: published(rows, BulkStep.DONE, 'DONE'), freezeRows: [
      { plan_run_id: 'p1', wave_id: 'w1', status: 'FROZEN', dry_run: 'true' },
    ] });
    expect(dry.verdict).toBe('IDLE');
    expect(dry.next_step).toBeNull();
    expect(dry.recommendation).toMatch(/\(1 DONE\)/);
    expect(dry.recommendation).toMatch(/Every parallel batch is finished/);
  });

  it('interruptions veto resume even with a stale dispatchable review', () => {
    const rows = [groupRow({ wave_state: 'IN_PROGRESS', dry_run_ok: '0', converting: '1' }), W2];
    const s = run({ groupRows: rows });
    expect(s.next_step).toBeNull();
    expect(s.batches[0]).toMatchObject({ resume_convert: false, next_step: null });
    expect(s.recommendation).toMatch(/inspect/i);
  });

  it('shows legitimate deferrals without reopening a finished batch', () => {
    const groupRows = published([validated({ deferred_post_convert: 1 }), validated({ wave_id: 'w2' })],
      BulkStep.DONE, 'DONE');
    for (const batchId of [undefined, 'batch_01']) {
      const result = run({ groupRows, batchId });
      expect(result.next_step).toBeNull();
      expect(result.batches[0]).toMatchObject({ plan_finished: true, deferred_post_convert: 1 });
      expect(result.recommendation).toMatch(/1 deferred advisory/);
    }
  });

  it('a started batch with only DRY_RUN_OK work left can continue', () => {
    const s = run({ groupRows: published([validated(), W2], BulkStep.CONVERT, 'IN_PROGRESS', { batch_started: true }) });
    expect(s.next_step?.step).toBe('bulk_convert');
    expect(s.recommendation).toMatch(/resume the convert for the waves still left/);
  });

  it('no plan → NO_PLAN and no launch (every bulk step is pinned to plan_run_id)', () => {
    const serial = groupRow({ wave_id: 'w9', group_key: 'c.s9', batch_id: 'serial_w9', blocked_from_parallel: 'true' });
    const s = run({ planRunId: null, groupRows: [W1, W2, serial], notes: ['The current plan could not be read (boom).'] });
    expect(s.verdict).toBe('NO_PLAN');
    expect(s.next_step).toBeNull();
    expect(s.batches).toEqual([]);
    expect(s.serial_waves).toEqual([]);
    expect(s.recommended_batch).toBeNull();
    expect(s.recommendation).toMatch(/Resolve the plan first/);
    expect(s.notes).toEqual(['The current plan could not be read (boom).']);
  });

  it('no parallel batch → NO_BATCHES, routed to the one-wave journey', () => {
    const s = run({ groupRows: [groupRow({ blocked_from_parallel: 'true', batch_id: 'serial_w1' })] });
    expect(s.verdict).toBe('NO_BATCHES');
    expect(s.recommendation).toMatch(/mtm_get_next_step/);
  });

  it('an unknown batch_id names the known batches', () => {
    const s = run({ batchId: 'batch_99' });
    expect(s.verdict).toBe('UNKNOWN_BATCH');
    expect(s.next_step).toBeNull();
    expect(s.recommendation).toMatch(/batch_99/);
    expect(s.recommendation).toMatch(/batch_01/);
  });

  it('a focused batch gets its own step and names the recommended one', () => {
    const b2 = [
      groupRow({ wave_id: 'w3', wave_order: '3', batch_id: 'batch_02', batch_order: '2', group_key: 'c.s3' }),
      groupRow({ wave_id: 'w4', wave_order: '4', batch_id: 'batch_02', batch_order: '2', group_key: 'c.s4' }),
    ];
    const s = run({ groupRows: [W1, W2, ...b2].map((r) => ({
      ...r, batch_recommended: r.batch_id === 'batch_01', group_count: 4, plan_wave_count: 4,
    })), batchId: 'batch_02', review: reviewed('batch_02', ['w3', 'w4']) });
    expect(s.verdict).toBe('FOCUSED');
    expect(s.next_step?.args).toMatchObject({ batch_id: 'batch_02' });
    expect(s.recommendation).toMatch(/The recommended batch is batch_01/);
  });

  it('never recommends a validate the card would refuse — it says why instead', () => {
    const rows = [groupRow({ wave_state: 'BLOCKED' }), W2];
    const s = run({ groupRows: published(rows, null, 'BLOCKED', { batch_remaining_reasons: 'Clear blocked or held tables and reassess.' }), batchId: 'batch_01' });
    expect(s.next_step).toBeNull();
    expect(s.recommendation).toContain('Clear blocked or held tables and reassess.');
  });
});

describe('every step the payload names is one the card enables (batchGates parity)', () => {
  // One batch per journey position, each with its own waves, schemas and order.
  const decisions = [
    [BulkStep.FREEZE, 'AWAITING_ACTIONS'], [BulkStep.LEASE, 'READY'], [BulkStep.CONVERT, 'READY'],
    [BulkStep.CONVERT, 'IN_PROGRESS'], [BulkStep.VALIDATE, 'IN_PROGRESS'], [null, 'BLOCKED'],
    [null, 'BLOCKED'], [null, 'BLOCKED'], [BulkStep.UNFREEZE, 'AWAITING_ACTIONS'],
    [BulkStep.RESHARE, 'AWAITING_ACTIONS'], [BulkStep.COMPAT, 'AWAITING_ACTIONS'],
    [BulkStep.OPTIMIZE, 'AWAITING_ACTIONS'], [BulkStep.DONE, 'DONE'], [BulkStep.DRY_RUN, 'ROLLED_BACK'],
  ] as const;
  const batch = (n: number, rows: Record<string, unknown>[]) => {
    const [step, rollup] = decisions[n - 1];
    return published(rows, step, rollup, {
      group_count: 28, plan_wave_count: 28, batch_recommended: n === 4, batch_started: n >= 4 && n !== 7 && n !== 8,
      batch_all_validated: n >= 9 && n <= 13, batch_open_freeze: n === 9 ? 1 : 0,
    }).map((r, i) => ({ ...r, wave_id: `b${n}w${i}`, wave_order: String(n * 10 + i), group_key: `c.b${n}s${i}`, batch_id: `batch_${n}`, batch_order: String(n) }));
  };
  const awaiting = (over: Record<string, unknown>) => validated({ wave_state: 'AWAITING_ACTIONS', ...over });
  const groupRows: Record<string, unknown>[] = [
    ...batch(1, [groupRow({ wave_state: 'AWAITING_ACTIONS', open_pre_convert: '1', open_pre_convert_auto: '1' }), groupRow()]), // freeze
    ...batch(2, [groupRow({ open_lease: '2' }), groupRow()]), // lease
    ...batch(3, [groupRow(), groupRow()]), // convert
    ...batch(4, [validated(), groupRow()]), // remaining ready wave, no interrupted members
    ...batch(5, [groupRow({ wave_state: 'IN_PROGRESS', dry_run_ok: '0', converted: '3' }), validated()]), // validate
    ...batch(6, [groupRow({ wave_state: 'IN_PROGRESS', dry_run_ok: '0', validated: '1' }), groupRow({ wave_state: 'PLANNED', dry_run_ok: '0' })]), // started, nothing CONVERTED
    ...batch(7, [groupRow({ wave_state: 'PLANNED', dry_run_ok: '0' }), groupRow({ wave_state: 'PLANNED', dry_run_ok: '0' })]), // not started
    ...batch(8, [groupRow({ wave_state: 'BLOCKED' }), groupRow()]), // BLOCKED
    ...batch(9, [validated(), validated()]), // unfreeze (frozen ledger below)
    ...batch(10, [awaiting({ open_post_convert: '1', open_post_convert_holding: '1', open_reshare: '1' }), validated()]), // reshare
    ...batch(11, [awaiting({ open_post_convert: '1', open_post_convert_holding: '1', open_compat: '1' }), validated()]), // compat
    ...batch(12, [awaiting({ optimize_pending: 'true' }), validated()]), // optimize
    ...batch(13, [validated(), validated()]), // done
    ...batch(14, [validated(), groupRow({ wave_state: 'ROLLED_BACK', dry_run_ok: '0', rolled_back: '3' })]), // dry run
  ];
  it('missing rollback scope invalidates the publication', () => {
    const rows = published([groupRow({ group_key: null, rolled_back: '3' }), W2], BulkStep.DRY_RUN, 'ROLLED_BACK');
    expect(run({ groupRows: rows, batchId: 'batch_01' })).toMatchObject({ next_step: null, recommended_batch: null });
  });
  const input: BulkStatusInput = {
    planRunId: 'p1',
    groupRows,
    freezeRows: [{ plan_run_id: 'p1', wave_id: 'b9w0', status: 'FROZEN', dry_run: 'false' }],
    exposed: ALL,
  };
  const rollups = new Map(bulkRollups(input).map((r) => [r.batch_id, r]));
  const FINISH: Partial<Record<BulkStepValue, string>> = {
    [BulkStep.RESHARE]: 'reshare',
    [BulkStep.COMPAT]: 'compat',
    [BulkStep.OPTIMIZE]: 'optimize',
  };
  const enabled = (batchId: string, step: BulkStepValue): boolean => {
    const r = rollups.get(batchId);
    if (!r) return false;
    const g = batchGates(r, true);
    switch (step) {
      case BulkStep.FREEZE: return g.freeze.enabled;
      case BulkStep.LEASE: return g.lease.enabled;
      case BulkStep.CONVERT: return g.convert.enabled;
      case BulkStep.VALIDATE: return g.validate.enabled;
      case BulkStep.UNFREEZE: return g.unfreeze.enabled;
      case BulkStep.DONE: return r.rollup === 'DONE';
      case BulkStep.DRY_RUN: return g.dryRun.enabled;
      default: return g.finishKind !== null && g.finishKind === FINISH[step];
    }
  };
  const all = buildBulkStatus({ ...input, review: reviewed('batch_4', ['b4w0', 'b4w1']) });

  it('the fixtures cover every step, the resume, and both refused validates', () => {
    const steps = all.batches.map((b) => [b.batch_id, b.next_step]);
    expect(Object.fromEntries(steps)).toEqual({
      batch_1: 'bulk_freeze',
      batch_2: 'bulk_lease',
      batch_3: null, // only the recommended batch_4 has a review in this response
      batch_4: 'bulk_convert',
      batch_5: 'bulk_validate',
      batch_6: null,
      batch_7: null,
      batch_8: null,
      batch_9: 'bulk_unfreeze',
      batch_10: 'bulk_reshare',
      batch_11: 'bulk_compat',
      batch_12: 'bulk_optimize',
      batch_13: BulkStep.DONE,
      batch_14: 'bulk_dry_run',
    });
    expect(rollups.get('batch_14')?.rollup).toBe('ROLLED_BACK');
    expect(rollups.get('batch_4')?.resume_convert).toBe(true);
    expect(rollups.get('batch_8')?.rollup).toBe('BLOCKED');
    for (const id of ['batch_6', 'batch_7', 'batch_8']) expect(nextBulkStep(rollups.get(id)!), id).toBe('review:REVIEW');
  });

  it('every non-null per-batch next_step is an enabled gate; a null one carries the card reason', () => {
    for (const b of all.batches) {
      if (b.next_step === null) {
        expect(b.next_step_reason, b.batch_id).toMatch(/\S/);
      } else {
        expect(enabled(b.batch_id, b.next_step), `${b.batch_id} ${b.next_step}`).toBe(true);
        expect(b.next_step_reason, b.batch_id).toBeNull();
      }
    }
    const reason = (id: string) => all.batches.find((b) => b.batch_id === id)?.next_step_reason;
    for (const id of ['batch_6', 'batch_7', 'batch_8']) expect(reason(id)).toBe('Review required.');
  });

  it('a rolled-back member names the wave and launches the per-schema dry run (never Bulk validate)', () => {
    const s = buildBulkStatus({ ...input, batchId: 'batch_14' });
    expect(s.next_step).toMatchObject({
      step: 'bulk_dry_run',
      alias: 'dry_run',
      tool: 'mtm_dry_run',
      mutating: false,
      args: { catalog_filter: 'c', schema_filter: 'b14s1' },
    });
    expect(s.recommendation).toBe(
      'batch_14 (plan p1, ROLLED_BACK): next is bulk_dry_run — re-run the dry run for each schema of a rolled-back wave. b14w1 was rolled back; re-run its dry run (job_03_dry_run, one per schema) before this batch can convert again. The recommended batch is batch_4. Call mtm_dry_run with next_step.args.',
    );
    const b = s.batches.find((x) => x.batch_id === 'batch_14');
    expect(b).toMatchObject({
      rolled_back_wave_ids: ['b14w1'],
      rolled_back_tables: 3,
      dry_run_scopes: [{ wave_id: 'b14w1', catalog_filter: 'c', schema_filter: 'b14s1' }],
    });
    // A rollback never holds the recommendation.
    expect(all.recommended_batch).not.toBe('batch_14');
  });

  it('several rolled-back schemas: the args cover the first and the rest are named', () => {
    const rows = [
      groupRow({ wave_state: 'ROLLED_BACK', dry_run_ok: '0', rolled_back: '1' }),
      groupRow({ wave_id: 'w2', wave_order: '2', group_key: 'c.s2', wave_state: 'ROLLED_BACK', dry_run_ok: '0', rolled_back: '2' }),
    ];
    const s = run({ groupRows: published(rows, BulkStep.DRY_RUN, 'ROLLED_BACK'), batchId: 'batch_01', exposed: new Set(['dry_run']) });
    expect(s.next_step?.args).toEqual({ catalog_filter: 'c', schema_filter: 's1' });
    expect(s.recommendation).toMatch(/w1, w2 were rolled back; re-run their dry runs/);
    expect(s.recommendation).toMatch(/next_step\.args covers c\.s1; also dry-run c\.s2 \(see batches\[\]\.dry_run_scopes\)\./);
  });

  it('every non-null top-level next_step is an enabled gate, focused on any batch or not', () => {
    const focuses = [undefined, ...rollups.keys()];
    let launches = 0;
    for (const batchId of focuses) {
      const id = batchId ?? 'batch_4';
      const s = buildBulkStatus({ ...input, batchId, review: reviewed(id, rollups.get(id)!.member_wave_ids) });
      if (!s.next_step) continue;
      launches += 1;
      // The dry run has no batch selector; it is only ever the focused batch's step.
      const target = str(s.next_step.args.batch_id) || String(batchId);
      expect(enabled(target, s.next_step.step), `${batchId ?? '(recommended)'} → ${target} ${s.next_step.step}`).toBe(true);
    }
    expect(launches).toBe(11);
  });
});

describe('BULK_STEP_LAUNCH (guards)', () => {
  it('covers every bulk step except done', () => {
    expect(Object.keys(BULK_STEP_LAUNCH).sort()).toEqual(
      Object.values(BulkStep).filter((s) => s !== BulkStep.DONE).sort(),
    );
  });
  it('every launch matches its MCP tool, mutating class, and job schema after human confirmation', () => {
    for (const [step, l] of Object.entries(BULK_STEP_LAUNCH)) {
      expect(TOOL_NAME[l.alias], step).toBe(l.tool);
      // The dry run is the read-only 03 stage; every other bulk launch mutates.
      expect(isMutating(l.alias), step).toBe(step !== BulkStep.DRY_RUN);
      const params = triggerParams(l.alias);
      expect(params, step).toBeDefined();
      const [rolled] = bulkRollups({
        planRunId: 'p1',
        groupRows: published([groupRow({ wave_state: 'ROLLED_BACK', rolled_back: '1' }), W2], BulkStep.DRY_RUN, 'ROLLED_BACK'),
        freezeRows: [],
            exposed: NONE,
      });
      const args = bulkLaunchArgs(step as BulkStepValue, 'p1', 'batch_01', rolled, reviewed());
      expect(args, step).not.toBeNull();
      if (step === BulkStep.CONVERT) {
        expect(params?.safeParse(args).success, step).toBe(false);
        expect(params?.safeParse({ ...args, confirm_vacuum_window: true }).success, step).toBe(true);
      } else {
        expect(params?.safeParse(args).success, step).toBe(true);
      }
    }
  });
});
