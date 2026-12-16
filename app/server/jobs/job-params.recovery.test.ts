import { describe, expect, it } from 'vitest';
import { migrationJobs, rollbackImpactArgs, triggerParams } from './job-params.js';

const digest = '0123456789abcdef'.repeat(4);
const table = { full_name: 'prod-1.sales.orders' };
const wave = { plan_run_id: 'old-plan', wave_id: 'wave_01' };
const recover = { ...table, recover_operation_id: 'rollback-007' };
const review = { reason: 'restore the prior layout', expected_recovery_digest: digest };
const cleanup = { ...table, confirm_vacuum: true };

describe('reviewed recovery inputs', () => {
  it('keeps the exact table, operation or complete historical pair for review and rollback', () => {
    for (const scope of [table, recover, wave]) {
      expect(rollbackImpactArgs.parse(scope)).toEqual(scope);
      expect(triggerParams('rollback')!.parse({ ...scope, ...review })).toEqual({ ...scope, ...review });
    }
    expect(rollbackImpactArgs.safeParse({ ...table, ...review }).success).toBe(false);
  });

  it('refuses partial, padded or competing scopes, including recovery of a wave', () => {
    for (const scope of [
      {}, { wave_id: 'w' }, { plan_run_id: 'p' }, { ...table, ...wave }, { ...table, plan_run_id: '' },
      { ...wave, full_name: '' }, { ...table, wave_id: 'w' }, { ...wave, recover_operation_id: 'op' },
      { ...table, recover_operation_id: '' }, { ...wave, plan_run_id: ' p' }, { ...wave, wave_id: 'w1,w2' },
      { ...table, recover_operation_id: ' op' }, { ...table, recover_operation_id: 'op ' },
      { ...table, recover_operation_id: 'op\n' }, { ...table, recover_operation_id: 'op;other' },
      { ...table, recover_operation_id: null }, { ...table, recover_operation_id: ['op'] },
      { ...wave, wave_id: '*' }, { ...wave, plan_run_id: 'p\u0000' }, { ...table, require_owning_workspace: false },
    ]) {
      expect(rollbackImpactArgs.safeParse(scope).success, JSON.stringify(scope)).toBe(false);
      expect(triggerParams('rollback')!.safeParse({ ...scope, ...review }).success, JSON.stringify(scope)).toBe(false);
    }
  });

  it('requires a nonblank reason and reviewed SHA-256 even on single-operation recovery', () => {
    for (const scope of [table, recover, wave]) {
      for (const reason of [undefined, '', '  \t\n', null, 123]) {
        expect(triggerParams('rollback')!.safeParse({ ...review, ...scope, reason }).success).toBe(false);
      }
      for (const value of [undefined, '', digest.slice(1), `${digest}0`, ` ${digest}`, digest.toUpperCase(), 'g'.repeat(64), 123]) {
        expect(triggerParams('rollback')!.safeParse({ ...scope, ...review, expected_recovery_digest: value }).success).toBe(false);
      }
    }
  });

  it('never normalizes a table name, accepts lists, or silently widens scope', () => {
    for (const full_name of [null, '', ' ', 'c.s', 'c..t', 'c.s.*', 'c.s.t.', 'c.s. t', ' c.s.t', 'c.s.t\n',
      'c.s.t ', 'c.s.t,c.s.u', 'c.s.t;c.s.u', 'c.s.t c.s.u', 'c.s.`t`', ['c.s.t']]) {
      expect(triggerParams('cleanup')!.safeParse({ ...cleanup, full_name }).success).toBe(false);
      expect(triggerParams('rollback')!.safeParse({ ...review, full_name }).success).toBe(false);
      expect(rollbackImpactArgs.safeParse({ full_name }).success).toBe(false);
    }
  });

  it('requires separate literal VACUUM approval and exposes no estate, handback or bypass knobs', () => {
    const schema = triggerParams('cleanup')!;
    expect(schema.parse(cleanup)).toEqual(cleanup);
    expect(schema.parse({ ...cleanup, max_tables: 1 })).toEqual({ ...cleanup, max_tables: 1 });
    for (const confirm_vacuum of [undefined, false, null, 'true', 1]) {
      expect(schema.safeParse({ ...table, confirm_vacuum }).success).toBe(false);
    }
    for (const extras of [
      { allow_estate_cleanup: true }, { confirm_estate: true }, { confirm_execute: true },
      { operator: 'other' }, { max_tables: 0 }, { max_tables: 1.5 }, { require_owning_workspace: false },
      { confirm_vacuum_window: true }, { wave_id: 'w' },
    ]) expect(schema.safeParse({ ...cleanup, ...extras }).success).toBe(false);
  });

  it('keeps the plugin /run closed even to valid /trigger parameters: it cannot verify the deployed job', () => {
    for (const [alias, params] of [['cleanup', cleanup], ['rollback', { ...review, ...table }]] as const) {
      expect(migrationJobs.jobs![alias].params!.safeParse(params).success).toBe(false);
      expect(migrationJobs.jobs![alias].params!.safeParse({}).success).toBe(false);
    }
  });
});
