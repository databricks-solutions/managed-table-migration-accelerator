import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeWorkspace, outcome } from '../sdk/fakeWorkspace.testutil.js';
import { setWorkspaceForTest } from '../sdk/workspace.js';
import { declaredParams, runControlQuery } from './read-query.js';

const columns = [
  'receipt_id', 'workspace_id', 'job_id', 'job_run_id', 'repair_count', 'task_key', 'task_run_id',
  'execution_count', 'stage', 'receipt_kind', 'child_key', 'keys_json', 'target_key', 'full_name',
  'operation_id', 'conversion_cycle_id', 'target_id', 'outcome', 'reason', 'check_num', 'check_name',
  'status', 'detail', 'evidence_digest', 'recorded_at',
];
const pin = { workspace_id: '11', job_id: '21', job_run_id: '31', repair_count: '2', stage: 'validate' };
const common = { refresh_token: 'test' };

// SQLite spells QUALIFY as an outer filter over a window expression.
function sql(name: string): string {
  const query = readFileSync(new URL(`../../config/queries/${name}.sql`, import.meta.url), 'utf8')
    .replace(/IDENTIFIER\(:catalog \|\| '\.' \|\| :schema \|\| '\.(\w+)'\)/g, '$1')
    .replace(/ AS STRING\)/gi, ' AS TEXT)');
  return query.replace(/^([\s\S]*?)\nFROM ([\s\S]*?)\nQUALIFY (ROW_NUMBER\(\) OVER .*?) = 1\n/,
    'SELECT * FROM (\n$1, $3 AS rn\nFROM $2\n) WHERE rn = 1\n');
}

describe('operational reads (local SQL)', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.function('raise_error', (message) => { throw new Error(String(message)); });
    db.exec(`
      CREATE TABLE operation_receipts (${columns.join(', ')});
      CREATE TABLE wave_plan (plan_run_id, wave_id);
      INSERT INTO wave_plan VALUES ('p','wave_01'),('p','wave_01');
      CREATE TABLE audit_log (plan_run_id, wave_id, action, phase, from_state, to_state, operator,
        start_time, end_time, created_at, error_class, error_message, audit_id);
      INSERT INTO audit_log (plan_run_id, wave_id, action, created_at, audit_id) VALUES
        ('p','wave_01','CONVERT',1,'a'), ('p','wave_01','CONVERT',2,'b'),
        ('old','wave_01','CONVERT',3,'c'), (NULL,'wave_01','VALIDATE',4,'d'),
        ('p','absent','CONVERT',5,'e');
    `);
  });
  afterEach(() => db.close());

  it('scopes before the count and cap; keeps every task attempt and every sealed column', () => {
    const query = sql('run_receipts');
    expect(declaredParams(query)).toEqual(new Set(['catalog', 'schema', 'refresh_token', ...Object.keys(pin)]));
    db.exec(`
      INSERT INTO operation_receipts (workspace_id,job_id,job_run_id,repair_count,stage,task_run_id,execution_count)
      VALUES ('12','21','31','2','validate','1','1'), ('11','22','31','2','validate','2','1'),
             ('11','21','32','2','validate','3','1'), ('11','21','31','1','validate','4','1'),
             ('11','21','31','2','convert','5','1'), ('11','21','31','2','validate','6','1'),
             ('11','21','31','2','validate','7','2');
    `);
    const rows = db.prepare(query).all({ ...pin, ...common });
    expect(Object.keys(rows[0]).sort()).toEqual([...columns, 'receipt_count'].sort());
    expect(rows.map((r) => [r.task_run_id, r.execution_count, r.receipt_count]).sort()).toEqual([
      ['6', '1', 2], ['7', '2', 2],
    ]);
    expect(query).toMatch(/LIMIT 50001/i);
    const capped = db.prepare(query.replace(/LIMIT \d+/i, 'LIMIT 1')).all({ ...pin, ...common });
    expect(capped).toMatchObject([{ receipt_count: 2 }]);
  });

  it('never attributes an old or unpinned event to a reused wave ordinal', () => {
    expect(db.prepare(sql('wave_process_state')).all(common)).toMatchObject([{ plan_run_id: 'p', audit_id: 'b' }]);
  });
  it.each([null, ' ', 'other'])('rejects a mixed snapshot containing %s', (generation) => {
    db.prepare("INSERT INTO wave_plan VALUES (?, 'wave_02')").run(generation);
    expect(() => db.prepare(sql('wave_process_state')).all(common)).toThrow(/Invalid plan/);
  });
  it('keeps the raw stage summary and skipped counts without claiming conversion success', () => {
    db.exec(`
      CREATE TABLE stage_run_ledger (ledger_id, stage, status, job_id, job_run_id, plan_run_id, wave_id,
        selector, workspace_id, principal, tables_targeted, tables_converted, tables_failed, tables_skipped,
        tables_reconciled, no_op, started_at, finished_at, notes);
      INSERT INTO stage_run_ledger (ledger_id,stage,status,tables_targeted,tables_skipped,no_op)
      VALUES ('a','CONVERT','SUCCESS',2,2,0);
    `);
    const row = db.prepare(sql('stage_run_ledger')).get({ ...common, row_limit: 1 });
    expect(row).toMatchObject({ ledger_status: 'SUCCESS', status: 'UNVERIFIED', tables_skipped: 2, no_op: 0 });
  });
});

describe('run_receipts statement boundary', () => {
  afterEach(() => { setWorkspaceForTest(null); vi.unstubAllEnvs(); });
  it('rejects incomplete selectors and clipped or ambiguous results before mapping rows', async () => {
    vi.stubEnv('MIGRATION_CATALOG', 'control');
    const executeStatement = vi.fn(() => Promise.resolve(outcome({ truncated: false })));
    const sdk = fakeWorkspace({ executeStatement });
    setWorkspaceForTest({ app: () => sdk, warehouseId: () => Promise.resolve('test') });
    for (const field of Object.keys(pin)) {
      await expect(runControlQuery('run_receipts', { ...pin, [field]: '' })).rejects.toThrow();
    }
    expect(executeStatement).not.toHaveBeenCalled();
    for (const partial of [
      { truncated: true }, { truncated: undefined },
      { truncated: false, columns: ['status', 'status'], rows: [['FAIL', 'PASS']] },
      { truncated: false, columns: ['receipt_id', 'status'], rows: [['id']] },
      { truncated: false, columns: ['receipt_id'], rows: Array<string[]>(50_001).fill(['id']) },
    ]) {
      executeStatement.mockResolvedValueOnce(outcome(partial));
      await expect(runControlQuery('run_receipts', pin)).rejects.toThrow(/truncat|incomplete/i);
    }
    expect(sdk.calls[0].args[0]).toMatchObject({ row_limit: 50001 });
  });
});
