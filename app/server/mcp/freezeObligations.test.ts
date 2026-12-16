import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';

function query(name: string) {
  return readFileSync(new URL(`../../config/queries/${name}.sql`, import.meta.url), 'utf8')
    .replace(/IDENTIFIER\(:catalog \|\| '\.' \|\| :schema \|\| '\.(\w+)'\)/g, '$1')
    .replace(/get_json_object\(/g, 'json_extract(')
    .replace(/to_json\(array\(([^)]+)\)\)/g, 'json_array($1)')
    .replace(/try_cast\(/g, 'cast(')
    .replace(/ AS STRING\)/g, ' AS TEXT)');
}

it('keeps pending and legacy work visible without asserting an applied freeze', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE freeze_ledger_open (
      ledger_key, action_key, op_kind, scope, catalog, schema, table_name, full_name, target_kind,
      target_id, prior_pause_status, prior_po_enabled, prior_run_id, trigger_type, checkpoint_location,
      freeze_run_id, plan_run_id, wave_id, dry_run, status, frozen_at, frozen_by, evidence, notes, updated_at,
      resource_key, operation_id, original_json, verified_at, restore_operation_id, restore_started_at,
      restart_id, restore_verified_at
    )`);
    const add = db.prepare(`INSERT INTO freeze_ledger_open
      (ledger_key, op_kind, scope, catalog, schema, full_name, target_kind, target_id, status, dry_run,
       resource_key, operation_id, verified_at)
      VALUES (?, 'STOP_STREAM_JOB', 'TABLE', 'c', 's', 'c.s.t', 'JOB', ?, ?, ?, ?, ?, ?)`);
    for (const [i, status] of ['FREEZE_PENDING', 'RESTORE_PENDING', 'FAILED', 'PLANNED', 'FROZEN'].entries()) {
      add.run(`STOP_STREAM_JOB|c.s.t|${i + 1}`, String(i + 1), status, Number(status === 'PLANNED'),
        `["7","JOB","${i + 1}"]`, 'owner', status === 'FROZEN' ? '2025-01-01' : null);
    }
    add.run('STOP_STREAM_JOB|c.s.t|6', '6', 'FROZEN', 0, null, null, null);
    add.run('STOP_STREAM_JOB|c.s.t|7', '7', 'FROZEN', null, '["7","JOB","7"]', 'owner', '2025-01-01');
    add.run('STOP_STREAM_JOB|c.s.t|8', '8', 'FROZEN', 0, '["7","JOB","9"]', 'owner', '2025-01-01');
    add.run('STOP_STREAM_JOB|c.s.t|9', '9', 'FROZEN', 0, '["7","JOB","9"]', 'owner', '2025-01-01');
    add.run('STOP_STREAM_JOB|c.s.t|10', '10', 'FROZEN', 0, '["7","JOB","10"]', 'owner', '2025-01-01');
    db.exec(`UPDATE freeze_ledger_open SET schema='other' WHERE target_id='9';
      UPDATE freeze_ledger_open SET wave_id='w' WHERE target_id='10';
      INSERT INTO freeze_ledger_open
        (ledger_key, op_kind, scope, catalog, schema, target_kind, status, dry_run, resource_key, operation_id, verified_at)
      VALUES
        ('DISABLE_PO|c.s|-','DISABLE_PO','SCHEMA','c','s','NONE','FROZEN',0,'["PO","c","s"]','owner','2025-01-01'),
        ('DISABLE_PO|c.b|-','DISABLE_PO','SCHEMA','c','b','NONE','FROZEN',0,'["PO","c","s"]','owner','2025-01-01')`);
    const rows = db.prepare(query('freeze_ledger_open')).all({ refresh_token: '1' });
    expect(Object.fromEntries(rows.map(r => [String(r.target_id ?? r.schema), r.status]))).toEqual({
      '1': 'FREEZE_PENDING', '2': 'RESTORE_PENDING', '3': 'FAILED', '4': 'PLANNED', '5': 'FROZEN',
      '6': 'LEGACY_FROZEN', '7': 'UNKNOWN', '8': 'UNKNOWN', '9': 'UNKNOWN', '10': 'UNKNOWN',
      s: 'FROZEN', b: 'UNKNOWN',
    });
  } finally {
    db.close();
  }
});

it('does not promote a missing or inoperable freeze classification to an executable actor', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE freeze_plan_by_scope(scope_catalog, scope_schema, full_name, entity_kind, entity_id,
        entity_name, op_kind, next_scheduled_run_at, safety_class, is_recurring, operation_classes, has_open_freeze_action);
      INSERT INTO freeze_plan_by_scope(scope_catalog, scope_schema, full_name, entity_kind, op_kind, safety_class)
      VALUES ('c','s','c.s.t','STREAM','STOP_STREAM_JOB','DOWNTIME_UNTIL_UNFREEZE'),
             ('c','s','c.s.u','PO','DISABLE_PO','WONT_RUN'), ('c','x','c.x.t','STREAM',NULL,NULL)`);
    const rows = db.prepare(query('freeze_plan_for_scope')).all({
      refresh_token: '1', scope_catalog: 'c', scope_schema: 's',
    });
    expect(rows).toHaveLength(2);
    expect(rows.find(r => r.entity_kind === 'STREAM')).toMatchObject({ op_kind: null, safety_class: 'UNKNOWN' });
    expect(rows.find(r => r.entity_kind === 'PO')).toMatchObject({ op_kind: 'DISABLE_PO', safety_class: 'WONT_RUN' });
  } finally {
    db.close();
  }
});
