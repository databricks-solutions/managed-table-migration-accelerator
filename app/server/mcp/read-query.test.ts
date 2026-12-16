import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { declaredParams, resolveControlParams, runControlQuery, scopedControlSql } from './read-query.js';
import type { StatementRequest } from '../sdk/types.js';
import { outcome } from '../sdk/fakeWorkspace.testutil.js';

const execute = vi.hoisted(() => vi.fn<(req: StatementRequest) => Promise<ReturnType<typeof outcome>>>());
vi.mock('../sdk/workspace.js', async (original) => ({
  ...await original<typeof import('../sdk/workspace.js')>(),
  appSdk: () => ({ executeStatement: execute }), contextWarehouseId: () => Promise.resolve('test'),
}));
vi.mock('../config/catalog.js', () => ({ resolveMigrationCatalog: () => 'test', resolveMigrationSchema: () => 'review' }));

const batch = { scope_plan_run_id: 'p', scope_batch_id: 'b' };
const memberPin = { ...batch, target_catalog: '', target_schema: '', target_wave_id: '', target_full_name: '' };

describe('bounded review reads', () => {
  beforeEach(() => { execute.mockReset().mockResolvedValue(outcome()); });
  it('binds the exact historical selector and every unused field before applying the overflow probe', async () => {
    execute.mockResolvedValue(outcome({ truncated: false }));
    await runControlQuery('rollback_impact', { plan_run_id: 'past', wave_id: 'w' });
    await runControlQuery('rollback_impact', { full_name: 'c.s.t', recover_operation_id: 'rollback:op' });
    expect(execute.mock.calls.map(([r]) => r.row_limit)).toEqual([10001, 10001]);
    const fixed = { catalog: 'test', schema: 'review', refresh_token: 'mcp' };
    expect(execute.mock.calls.map(([r]) => Object.fromEntries(r.parameters!.map(({ name, value }) => [name, value]))))
      .toEqual([
        { ...fixed, full_name: '', plan_run_id: 'past', wave_id: 'w', recover_operation_id: '' },
        { ...fixed, full_name: 'c.s.t', plan_run_id: '', wave_id: '', recover_operation_id: 'rollback:op' },
      ]);
  });
  it('never runs an unbounded rollback read or returns incomplete inline results', async () => {
    await expect(runControlQuery('rollback_impact')).rejects.toThrow();
    await expect(runControlQuery('rollback_impact', { wave_id: 'w' })).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    for (const partial of [
      { truncated: true }, { truncated: undefined }, { truncated: false, rows: Array<string[]>(10_001).fill(['c.s.t']) },
      { truncated: false, columns: ['complete', 'complete'], rows: [['false', 'true']] },
      { truncated: false, columns: ['complete', 'reason'], rows: [['true']] },
    ]) {
      execute.mockResolvedValue(outcome({ columns: ['full_name'], rows: [['c.s.t']], ...partial }));
      await expect(runControlQuery('rollback_impact', { full_name: 'c.s.t' })).rejects.toThrow(/incomplete|truncat/i);
    }
  });
  it('uses a 10,001-row overflow probe only for bounded reviews, never broad MCP data reads', async () => {
    await runControlQuery('preflight_scope', memberPin);
    await runControlQuery('action_queue_open', { scope_plan_run_id: 'p', scope_wave_id: 'w' });
    await runControlQuery('freeze_ledger_open', batch);
    await runControlQuery('freeze_ledger_open');
    await runControlQuery('action_queue_open', { scope_catalog: 'c' });
    await runControlQuery('writer_sources');
    expect(execute.mock.calls.map(([r]) => r.row_limit)).toEqual([10001, 10001, 10001, 500, 500, 500]);
  });
  it('rejects SDK-reported truncation even below the statement cap', async () => {
    const truncated = { ...outcome(), truncated: true };
    execute.mockResolvedValue(truncated);
    await expect(runControlQuery('preflight_scope', memberPin)).rejects.toThrow(/truncat|incomplete/i);
    await expect(runControlQuery('preflight_scope', { target_full_name: 'c.s.a' })).rejects.toThrow(/truncat|incomplete/i);
    await expect(runControlQuery('current_plan')).rejects.toThrow(/truncat|incomplete/i);
    await expect(runControlQuery('action_queue_open', { scope_plan_run_id: 'p', scope_wave_id: 'w' }))
      .rejects.toThrow(/truncat|incomplete/i);
  });
  it('allows the full bound but never accepts the overflow probe', async () => {
    const rows = Array<string[]>(10_000).fill(['w']);
    execute.mockResolvedValue(outcome({ rows, columns: ['wave_id'] }));
    expect(await runControlQuery('preflight_scope', memberPin)).toHaveLength(10_000);
    rows.push(['w']);
    await expect(runControlQuery('preflight_scope', memberPin)).rejects.toThrow(/truncat|incomplete/i);
  });
  it('filters a focused batch before limiting without dropping plan-wide integrity counts', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE groups (plan_run_id, batch_id, wave_id);
        INSERT INTO groups VALUES ('p','other','w0'), ('p','b','w1'),('p','b','w2');
      `);
      const sql = scopedControlSql('wave_parallel_groups', 'SELECT *, COUNT(*) OVER () AS group_count FROM groups', batch);
      expect(db.prepare(`${sql}\nLIMIT 2`).all(batch)).toMatchObject([
        { wave_id: 'w1', group_count: 3 }, { wave_id: 'w2', group_count: 3 },
      ]);
    } finally {
      db.close();
    }
  });
  it('scopes ledger rows before counting, excluding unrelated freezes and an old plan reusing the wave id', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE wave_parallel_groups (plan_run_id, batch_id, wave_id);
        INSERT INTO wave_parallel_groups VALUES ('p','b','w'), ('p','elsewhere','other'), ('old','b','w');
        CREATE TABLE ledger (plan_run_id, wave_id, status, dry_run);
        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1200)
          INSERT INTO ledger SELECT 'p','other','FROZEN',false FROM seq;
        INSERT INTO ledger VALUES ('old','w','FROZEN',false), ('p','w','FROZEN',false);
      `);
      const sql = scopedControlSql('freeze_ledger_open', 'SELECT * FROM ledger', batch)
        .replace(/IDENTIFIER\(:catalog \|\| '\.' \|\| :schema \|\| '\.(\w+)'\)/g, '$1');
      expect(db.prepare(`${sql}\nLIMIT 500`).all(batch)).toMatchObject([{ plan_run_id: 'p', wave_id: 'w', review_count: 1 }]);
    } finally {
      db.close();
    }
  });
  it('scopes open actions to the exact tables and every member schema before applying the row cap', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE wave_plan (plan_run_id, wave_id, full_name, catalog, schema);
        INSERT INTO wave_plan VALUES ('p','w','c.one.a','c','one'), ('p','w','c.two.b','c','two'),
          ('q','w','c.three.d','c','three');
        CREATE TABLE actions (action_key, scope, full_name, catalog, schema);
        INSERT INTO actions VALUES ('sibling','TABLE','c.one.b','c','one'), ('old','SCHEMA',NULL,'c','three'),
          ('actor','TABLE','c.one.a','c','one'), ('po','SCHEMA',NULL,'c','two');
      `);
      const pin = { scope_plan_run_id: 'p', scope_wave_id: 'w' };
      const sql = scopedControlSql('action_queue_open', 'SELECT * FROM actions', pin)
        .replace(/IDENTIFIER\(:catalog \|\| '\.' \|\| :schema \|\| '\.(\w+)'\)/g, '$1');
      expect(db.prepare(sql).all(pin)).toMatchObject([
        { action_key: 'actor', review_count: 2 }, { action_key: 'po', review_count: 2 },
      ]);
      expect(db.prepare(`${sql}\nLIMIT 1`).get(pin)?.review_count).toBe(2);
    } finally {
      db.close();
    }
  });
  it('rejects partial or blank pins instead of falling back to the unpinned read', () => {
    expect(() => scopedControlSql('preflight_scope', 'SELECT 1', { scope_batch_id: 'b' })).toThrow();
    expect(() => scopedControlSql('action_queue_open', 'SELECT 1', { scope_wave_id: '' })).toThrow();
    expect(() => scopedControlSql('freeze_ledger_open', 'SELECT 1', { scope_batch_id: 'b' })).toThrow();
    expect(() => scopedControlSql('wave_parallel_groups', 'SELECT 1', { scope_plan_run_id: 'p', scope_batch_id: '' })).toThrow();
  });
});

describe('declaredParams', () => {
  it('extracts every -- @param name', () => {
    const sql = [
      '-- @param catalog STRING = foo',
      '-- @param schema STRING = migration',
      '-- @param wave_id STRING = wave-001',
      '-- @param refresh_token STRING',
      'SELECT 1',
    ].join('\n');
    const p = declaredParams(sql);
    expect([...p].sort()).toEqual(['catalog', 'refresh_token', 'schema', 'wave_id']);
  });
  it('returns an empty set when no params are declared', () => {
    expect(declaredParams('SELECT 1').size).toBe(0);
  });
});

describe('resolveControlParams', () => {
  const declared = new Set(['catalog', 'schema', 'scope_catalog', 'scope_schema', 'refresh_token']);
  it('always binds scope_* (empty default) when the query declares them', () => {
    const p = resolveControlParams(declared, {}, 'ctrl_cat', 'migration');
    const byName = Object.fromEntries(p.map((x) => [x.name, x.value]));
    expect(byName.scope_catalog).toBe('');
    expect(byName.scope_schema).toBe('');
  });
  it('lets caller scope override the empty default', () => {
    const p = resolveControlParams(declared, { scope_schema: 'e2e_real_bronze' }, 'ctrl_cat', 'migration');
    expect(Object.fromEntries(p.map((x) => [x.name, x.value])).scope_schema).toBe('e2e_real_bronze');
  });
  it('keeps control-plane catalog/schema server-owned (caller cannot override)', () => {
    const p = resolveControlParams(declared, { catalog: 'HACK', schema: 'HACK' }, 'ctrl_cat', 'migration');
    const byName = Object.fromEntries(p.map((x) => [x.name, x.value]));
    expect(byName.catalog).toBe('ctrl_cat');
    expect(byName.schema).toBe('migration');
  });
  it('binds only declared params (scope_* dropped when not declared)', () => {
    const p = resolveControlParams(new Set(['catalog', 'schema', 'refresh_token']), {}, 'c', 'migration');
    expect(p.some((x) => x.name.startsWith('scope_'))).toBe(false);
  });
});
