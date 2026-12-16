import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import * as reads from './read-query.js';
import { buildToolMap } from './register-mcp.js';

const text = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const query = (name: string) => text(`../../config/queries/${name}.sql`)
  .replace(/IDENTIFIER\(:catalog \|\| '\.' \|\| :schema \|\| '\.(\w+)'\)/g, '$1');
const columns = (file: string, tuple: string) => {
  const block = text(`../../../backend/src/migration/${file}.py`).split(`\n${tuple}:`)[1].split('\n)')[0];
  return [...block.matchAll(/^ +\("(\w+)", "/gm)].map((m) => m[1]);
};
const estate = 'migration_next_actions';
const scoped = `${estate}_by_scope`;
const fields = columns('conductor', 'NEXT_ACTIONS_COLUMNS');
const extra = columns('focus', 'BY_SCOPE_EXTRA_COLUMNS');

/** Exercise the actual latest-publication join before a result cap. Neither query
 * may fall back to an older, more convenient decision. */
function read(extraSql = '', hasPlan = true, unicodeLower = false) {
  const db = new DatabaseSync(':memory:');
  try {
    // SQLite's native LOWER is ASCII-only. Exercise a second, Unicode-aware
    // comparison without assuming a particular warehouse collation.
    if (unicodeLower) db.function('lower', (v) => v === null ? null : String(v).toLowerCase());
    db.exec(`
      CREATE TABLE ${estate} (${fields.join(',')});
      CREATE TABLE ${scoped} (${[...fields, ...extra].join(',')});
      CREATE TABLE wave_plan (plan_run_id, wave_id, group_key, full_name, bucket, planned_table_count, catalog, schema);
      CREATE TABLE wave_status (plan_run_id, wave_id, wave_state, fully_migrated, optimize_pending,
        open_post_convert_holding, open_reshare, open_compat, plan_stale, bucket, total_tables, dropped);
      CREATE TABLE table_manifest (state, updated_at, operation_id, optimize_run_at, full_name, catalog, schema, table_name,
        eligibility);
      CREATE TABLE migration_actions (updated_at, status);
      CREATE TABLE freeze_ledger (updated_at, status);
      CREATE TABLE audit_log (action, created_at, start_time, end_time);
      CREATE TABLE profiler_run_ledger (finished_at);
      ${hasPlan ? `INSERT INTO wave_plan VALUES ('p','w','cat.a','cat.a.t','normal',1,'cat','a');
        INSERT INTO wave_status VALUES ('p','w','DONE',1,0,0,0,0,0,'normal',1,0);` : ''}
      INSERT INTO table_manifest VALUES ('VALIDATED',2,NULL,2,'cat.a.t','cat','a','t','ELIGIBLE'),
        ('DROPPED',1,NULL,NULL,'cat.a.old','cat','a','old','ELIGIBLE');
      INSERT INTO ${estate} (as_of, scope_key, snapshot_id, plan_run_id, disposition,
        evidence_complete, plan_finished, remaining_reasons, next_step_kind, estate_discovered_tables, exact_command)
      VALUES (3, '*', 'new', 'p', 'FINISHED', 1, 1, '[]', 'done', 1, 'stale command');
      INSERT INTO ${scoped} (${fields.join(',')}) SELECT * FROM ${estate};
      UPDATE ${scoped} SET scope_key = 'cat.a';
      ${extraSql}
    `);
    const rows = (name: string) => db.prepare(`${query(name)}\nLIMIT 500`).all({ refresh_token: 'test' });
    return { estate: rows(estate), scoped: rows(scoped) };
  } finally {
    db.close();
  }
}

describe('published recommendation queries', () => {
  it('projects the producer columns once, including every decision field, with no done command', () => {
    const result = read();
    expect(Object.keys(result.estate[0]).sort()).toEqual([...fields].sort());
    expect(Object.keys(result.scoped[0]).sort()).toEqual([...fields, ...extra].sort());
    expect(result.scoped[0]).toMatchObject({ scope_key: 'cat.a', disposition: 'FINISHED', exact_command: null });
  });
  it.each([
    'UPDATE wave_plan SET planned_table_count=2', 'INSERT INTO wave_plan SELECT * FROM wave_plan',
    "UPDATE table_manifest SET table_name=NULL WHERE state='DROPPED'",
    "UPDATE table_manifest SET full_name='cat..old', schema='' WHERE state='DROPPED'",
    "UPDATE wave_plan SET catalog='CAT'", "UPDATE wave_plan SET schema='A'", "UPDATE wave_plan SET group_key='cat.b'",
  ])(
    'registered estate and focus tools withdraw the intact finish after %s', async (change) => {
      const next = buildToolMap({ MCP_TIER: 'v2' }).get('mtm_get_next_step')!;
      const publication = `
        ${[estate, scoped].map((table) => `UPDATE ${table} SET as_of='2026-12-13T12:01:02Z',
          resume_needed=0, directive='Finished', estate_remaining_tables=0, estate_blocked_tables=0,
          estate_ineligible_tables=0, estate_converted=0;`).join('\n')}
        UPDATE ${scoped} SET scope_status='DONE', plan_stale_waves=0, held_streaming_waves=0,
          rolled_back_waves=0, held_review_tables=0, held_blocked_tables=0, unplanned_tables=0;
      `;
      const sql = vi.spyOn(reads, 'runControlQuery');
      try {
        for (const mutation of ['', change]) {
          const result = read(publication + mutation);
          sql.mockImplementation((name) => {
            const rows = name === estate ? result.estate : result.scoped;
            return Promise.resolve(rows.map((row) => ({ ...row, evidence_complete: !!row.evidence_complete,
              plan_finished: !!row.plan_finished, resume_needed: !!row.resume_needed })));
          });
          for (const args of [{}, { target: 'cat.a' }]) {
            expect(await next.handler(args, { headers: {} } as never)).toMatchObject({
              disposition: mutation ? 'UNKNOWN' : 'FINISHED', next_step: null, exact_command: null,
            });
          }
        }
      } finally {
        sql.mockRestore();
      }
    },
  );
  it.each(['NULL', "''", "' '", "'other'"])('rejects a conflicting plan: %s', (plan) => {
    expect(read(`INSERT INTO wave_plan(plan_run_id) VALUES (${plan})`)).toEqual({ estate: [], scoped: [] });
  });
  it.each([
    'catalog=NULL', 'schema=NULL', 'table_name=NULL', "catalog='CAT'", "schema='A'", "table_name='OLD'",
    "full_name=NULL", "full_name='cat..old', schema=''", "full_name='cat.a.', table_name=''",
    "full_name='cat.a.o.ld', table_name='o.ld'", "full_name='cat.a.old.other', schema='a.old', table_name='other'",
    "full_name='cat. a.old', schema=' a'", "full_name='cat.a.old'||char(160), table_name='old'||char(160)",
    "full_name='cat.'||char(8195)||'a.old', schema=char(8195)||'a'",
    "full_name=char(28)||'cat.a.old', catalog=char(28)||'cat'",
    "full_name='cat.a.T', table_name='T'",
  ])('rejects invalid inventory outside the plan before publishing a finish or action: %s', (fields) => {
    const change = `UPDATE table_manifest SET ${fields} WHERE state='DROPPED';`;
    const active = [estate, scoped].map((table) => `UPDATE ${table} SET disposition='ACTIVE',
      plan_finished=0, next_step_kind='validate', next_wave_id='w', next_bucket='normal',
      next_group_key='cat.a', next_selector='cat.a', remaining_reasons='["VALIDATION"]';`).join('\n');
    expect(read(change)).toEqual({ estate: [], scoped: [] });
    expect(read(active + change)).toEqual({ estate: [], scoped: [] });
  });
  it.each([
    "catalog='CAT'", "schema='A'", 'catalog=NULL', "schema=''", "schema='b'", "catalog='cat '",
    "group_key='CAT.a'", "group_key='cat.b'", "group_key='cat.a.t'",
  ])('requires the plan side of each member to match exactly: %s', (change) => {
    // P6b: recommendations._index checks the redundant plan components, not only the manifest.
    const active = [estate, scoped].map((table) => `UPDATE ${table} SET disposition='ACTIVE',
      plan_finished=0, next_step_kind='validate', next_wave_id='w', next_bucket='normal',
      next_group_key='cat.a', next_selector='cat.a', remaining_reasons='["VALIDATION"]';`).join('\n');
    for (const seed of ['', active]) {
      expect(read(`${seed} UPDATE wave_plan SET ${change};`)).toEqual({ estate: [], scoped: [] });
    }
  });
  it('accepts a legal catalog-grain group, but not a drifted sibling outside the scope', () => {
    const grain = `UPDATE wave_plan SET group_key='cat'; UPDATE ${scoped} SET scope_key='cat';`;
    for (const rows of Object.values(read(grain))) expect(rows[0].disposition).toBe('FINISHED');
    const sibling = `INSERT INTO wave_plan VALUES ('p','w2','cat.b','cat.b.t','normal',1,'cat','b');
      INSERT INTO wave_status VALUES ('p','w2','DONE',1,0,0,0,0,0,'normal',1,0);
      INSERT INTO table_manifest VALUES ('VALIDATED',2,NULL,2,'cat.b.t','cat','b','t','ELIGIBLE');
      UPDATE ${estate} SET estate_discovered_tables=2; UPDATE ${scoped} SET estate_discovered_tables=2;`;
    expect(read(sibling).estate[0]?.disposition).toBe('FINISHED');
    expect(read(`${sibling} UPDATE wave_plan SET schema='B' WHERE wave_id='w2';`)).toEqual({ estate: [], scoped: [] });
  });
  it('accepts internal spaces and checks the actual component of a planned member too', () => {
    const valid = `UPDATE table_manifest SET full_name='cat.a.old name', table_name='old name' WHERE state='DROPPED';`;
    for (const rows of Object.values(read(valid))) expect(rows[0].disposition).toBe('FINISHED');
    expect(read(`${valid} UPDATE table_manifest SET schema='A' WHERE state='VALIDATED'`))
      .toEqual({ estate: [], scoped: [] });
  });
  it('withholds case-only aliases under Unicode lowercase, even between two unplanned rows', () => {
    const seed = `INSERT INTO table_manifest VALUES ('DROPPED',1,NULL,NULL,'cat.a.É','cat','a','É','ELIGIBLE');`;
    expect(read(seed, true, true).estate[0].disposition).toBe('FINISHED');
    expect(read(`${seed} UPDATE table_manifest SET full_name='cat.a.é', table_name='é' WHERE table_name='old'`,
      true, true)).toEqual({ estate: [], scoped: [] });
  });
  it.each([
    'UPDATE wave_plan SET planned_table_count=2',
    'UPDATE wave_plan SET planned_table_count=NULL',
    'INSERT INTO wave_plan SELECT * FROM wave_plan',
    "UPDATE wave_plan SET group_key=' '",
    "UPDATE wave_plan SET full_name='missing'",
    "UPDATE wave_plan SET full_name=' '; UPDATE table_manifest SET full_name=' ' WHERE state='VALIDATED'",
    "UPDATE table_manifest SET full_name='CAT.A.T' WHERE state='DROPPED'",
    'UPDATE wave_status SET total_tables=NULL',
    'UPDATE wave_status SET dropped=1',
    'UPDATE wave_status SET total_tables=0, dropped=1',
    'UPDATE wave_status SET plan_stale=1',
    'INSERT INTO wave_status SELECT * FROM wave_status',
    "INSERT INTO wave_status (plan_run_id, wave_id) VALUES ('p','extra')",
    `INSERT INTO table_manifest SELECT * FROM table_manifest WHERE full_name='cat.a.t';
     UPDATE ${estate} SET estate_discovered_tables=2;
     UPDATE wave_plan SET planned_table_count=2;
     UPDATE wave_status SET total_tables=2`,
  ])('withholds publication for malformed membership: %s', (change) => {
    expect(read(change)).toEqual({ estate: [], scoped: [] });
  });
  it('validates the full generation before focus, including distinct members across waves', () => {
    const other = `
      INSERT INTO wave_plan VALUES ('p','w2','cat.b','cat.b.t','normal',1,'cat','b');
      INSERT INTO table_manifest VALUES ('VALIDATED',2,NULL,2,'cat.b.t','cat','b','t','ELIGIBLE');
      INSERT INTO wave_status VALUES ('p','w2','DONE',1,0,0,0,0,0,'normal',1,0);
      UPDATE ${estate} SET estate_discovered_tables=2;
    `;
    expect(read(other).scoped[0].disposition).toBe('FINISHED');
    for (const change of [
      "UPDATE wave_plan SET full_name='cat.a.t' WHERE wave_id='w2'",
      "UPDATE wave_plan SET planned_table_count=2 WHERE wave_id='w2'",
      "UPDATE wave_status SET plan_run_id='old' WHERE wave_id='w2'",
      "UPDATE wave_status SET wave_id='w' WHERE wave_id='w2'",
    ]) expect(read(other + change), change).toEqual({ estate: [], scoped: [] });
  });
  it('counts dropped members and accepts multiple waves in a single scope', () => {
    const result = read(`
      INSERT INTO wave_plan VALUES ('p','w','cat.a','cat.a.old','normal',2,'cat','a');
      UPDATE wave_plan SET planned_table_count=2;
      UPDATE wave_status SET dropped=1;
      INSERT INTO wave_plan VALUES ('p','w2','cat.a','cat.a.t2','normal',1,'cat','a');
      INSERT INTO table_manifest VALUES ('VALIDATED',2,NULL,2,'cat.a.t2','cat','a','t2','ELIGIBLE');
      INSERT INTO wave_status VALUES ('p','w2','DONE',1,0,0,0,0,0,'normal',1,0);
      UPDATE ${estate} SET estate_discovered_tables=2;
      INSERT INTO migration_actions VALUES (2,'DEFERRED');
    `);
    for (const rows of Object.values(result)) expect(rows[0].disposition).toBe('FINISHED');
  });
  it.each(['VALIDATED', 'CLEANED', 'CONVERTED_EXTERNAL'])(
    'withholds both publications when the wave and status for a %s member disappear', (state) => {
      const intact = `
        INSERT INTO wave_plan VALUES ('p','w2','cat.a','cat.a.t2','normal',1,'cat','a');
        INSERT INTO table_manifest VALUES ('${state}',2,NULL,2,'cat.a.t2','cat','a','t2','ELIGIBLE');
        INSERT INTO wave_status VALUES ('p','w2','DONE',1,0,0,0,0,0,'normal',1,0);
        UPDATE ${estate} SET estate_discovered_tables=2;
        UPDATE ${scoped} SET estate_discovered_tables=2;
      `;
      for (const rows of Object.values(read(intact))) expect(rows[0].disposition).toBe('FINISHED');
      const lost = `${intact} DELETE FROM wave_plan WHERE wave_id='w2'; DELETE FROM wave_status WHERE wave_id='w2';`;
      expect(read(lost)).toEqual({ estate: [], scoped: [] });
      // The manifest check applies before filtering focus, even if the estate isn't finished.
      expect(read(`${lost} UPDATE ${estate} SET disposition='REVIEW', next_step_kind='blocked', plan_finished=0;
        UPDATE table_manifest SET optimize_run_at=NULL WHERE full_name='cat.a.t2';`)).toEqual({ estate: [], scoped: [] });
    },
  );
  it('does not require a separate held, unconverted member to belong to the plan', () => {
    const result = read(`
      INSERT INTO table_manifest VALUES ('ASSESSED',2,NULL,NULL,'cat.b.outside','cat','b','outside','NEEDS_REVIEW');
      UPDATE ${estate} SET estate_discovered_tables=2, disposition='REVIEW',
        next_step_kind='blocked', remaining_reasons='["HELD"]';
    `);
    expect(result.estate[0].disposition).toBe('REVIEW');
    expect(result.scoped[0].disposition).toBe('FINISHED');
  });
  it('requires any published wave reference to match the current group and bucket', () => {
    const active = [estate, scoped].map((table) => `UPDATE ${table} SET disposition='ACTIVE',
      plan_finished=0, next_step_kind='validate', next_wave_id='w', next_bucket='normal',
      next_group_key='cat.a', next_selector='cat.a', remaining_reasons='["VALIDATION"]';`).join('\n');
    for (const rows of Object.values(read(active))) expect(rows[0].disposition).toBe('ACTIVE');
    for (const change of ["next_wave_id='absent'", "next_bucket='pilot'", "next_group_key='other'"]) {
      expect(read(`${active} UPDATE ${estate} SET ${change}`), change).toEqual({ estate: [], scoped: [] });
      const onlyFocus = read(`${active} UPDATE ${scoped} SET ${change}`);
      expect(onlyFocus.estate[0].disposition).toBe('ACTIVE');
      expect(onlyFocus.scoped).toEqual([]);
    }
  });
  it('keeps empty and unplanned publications without allowing a finish with no generation', () => {
    const noPlan = `UPDATE ${estate} SET plan_run_id=NULL;`;
    expect(read(noPlan, false).estate).toHaveLength(0);
    const needsPlan = `${noPlan} UPDATE ${estate} SET disposition='NEEDS_PLAN', plan_finished=0,
      next_step_kind='replan', remaining_reasons='["UNPLANNED"]';`;
    expect(read(needsPlan, false).estate[0].disposition).toBe('NEEDS_PLAN');
    expect(read(`${noPlan} UPDATE table_manifest SET state='DROPPED';
      UPDATE ${estate} SET estate_discovered_tables=0, disposition='EMPTY', plan_finished=0;`, false)
      .estate[0].disposition).toBe('EMPTY');
    expect(read(`${noPlan} DELETE FROM table_manifest;
      UPDATE ${estate} SET estate_discovered_tables=0, disposition='EMPTY', plan_finished=0;`, false)
      .estate[0].disposition).toBe('EMPTY');
  });
  it.each([
    `INSERT INTO ${estate} SELECT * FROM ${estate}`,
    `INSERT INTO ${estate} (as_of, scope_key) VALUES (4, '*')`,
    `INSERT INTO ${estate} (as_of, scope_key) VALUES (NULL, '*')`,
    `UPDATE ${estate} SET plan_run_id = 'old'`,
  ])('refuses stale or ambiguous publication: %s', (statement) => {
    expect(read(statement)).toEqual({ estate: [], scoped: [] });
  });
  it.each([
    `UPDATE ${scoped} SET as_of = 2`,
    `UPDATE ${scoped} SET snapshot_id = 'other'`,
    `UPDATE ${scoped} SET plan_run_id = 'old'`,
    `UPDATE ${scoped} SET next_wave_id = 'w', next_group_key = 'cat.b', next_selector = 'cat.b'`,
    `INSERT INTO ${scoped} SELECT * FROM ${scoped}`,
    `INSERT INTO ${scoped} (as_of, scope_key, snapshot_id) VALUES (3, 'cat.a', 'other')`,
    `UPDATE ${estate} SET evidence_complete = 0`,
  ])('does not reuse an unmatched scoped row: %s', (statement) => {
    expect(read(statement).scoped).toEqual([]);
  });
  it('one older publication is not a tie', () => {
    const result = read(`INSERT INTO ${estate} (as_of, scope_key) VALUES (1, '*')`);
    expect(result.estate[0].snapshot_id).toBe('new');
    expect(result.scoped[0].snapshot_id).toBe('new');
  });
  it.each([
    "INSERT INTO migration_actions VALUES (4,'OPEN')", "INSERT INTO freeze_ledger VALUES (4,'UNFROZEN')",
    "INSERT INTO audit_log VALUES ('REOPEN_ACTION',4,NULL,NULL)",
    "INSERT INTO audit_log VALUES ('LIFECYCLE_CLAIM',NULL,4,NULL)",
    "INSERT INTO audit_log VALUES ('ENABLE_AUTO_LIQUID',2,2,4)",
    "UPDATE table_manifest SET operation_id = 'active' WHERE state = 'VALIDATED'",
    "UPDATE table_manifest SET optimize_run_at = NULL",
    "UPDATE table_manifest SET optimize_run_at = 4 WHERE state = 'VALIDATED'",
    "UPDATE wave_status SET open_post_convert_holding = 1",
    "UPDATE wave_status SET optimize_pending = 1",
  ])('withdraws both terminal recommendations after a material change: %s', (sql) => {
    expect(read(sql)).toEqual({ estate: [], scoped: [] });
  });
  it('does not suppress recovery or invalidate a snapshot with its own advisory writes', () => {
    const result = read(`
      UPDATE table_manifest SET operation_id = 'active';
      UPDATE ${estate} SET disposition = 'REVIEW', next_step_kind = 'blocked', plan_finished = 0;
      UPDATE ${scoped} SET disposition = 'REVIEW', next_step_kind = 'blocked', plan_finished = 0;
      INSERT INTO migration_actions VALUES (3,'DEFERRED');
      INSERT INTO audit_log VALUES ('PIN_AUTO_CLEARED',4,NULL,NULL),('CONVERT_AUTHORITY',4,NULL,NULL),
        ('GATE_OWNERSHIP_COVERAGE',4,NULL,NULL),('CONVERT',3,3,3);
    `);
    for (const rows of Object.values(result)) expect(rows[0]).toMatchObject({ disposition: 'REVIEW', exact_command: null });
  });
  it('checks a finished scope against its own members even while another wave needs recovery', () => {
    const recovery = `
      INSERT INTO table_manifest VALUES ('CONVERTING',2,'active',NULL,'cat.b.t','cat','b','t','ELIGIBLE');
      INSERT INTO wave_plan VALUES ('p','other','cat.b','cat.b.t','normal',1,'cat','b');
      INSERT INTO wave_status VALUES ('p','other','IN_PROGRESS',0,0,0,0,0,0,'normal',1,0);
      UPDATE ${estate} SET disposition='REVIEW', next_step_kind='blocked', remaining_reasons='["RECOVERY"]',
        estate_discovered_tables=2, plan_finished=0;
    `;
    expect(read(recovery).scoped[0].disposition).toBe('FINISHED');
    for (const change of ["UPDATE table_manifest SET operation_id='busy' WHERE full_name='cat.a.t'",
      "UPDATE wave_status SET open_post_convert_holding=1 WHERE wave_id='w'"]) {
      const result = read(recovery + change);
      expect(result.estate[0].disposition).toBe('REVIEW');
      expect(result.scoped).toEqual([]);
    }
  });
  it('requires a still-pending optimization on the published wave with no earlier obligation', () => {
    const step = `SET disposition = 'ACTIVE', plan_finished = 0, next_step_kind = 'optimize', next_wave_id = 'w',
      next_bucket = 'normal', next_group_key = 'cat.a', next_selector = 'cat.a', remaining_reasons = '["OPTIMIZE"]'`;
    const pending = `UPDATE ${estate} ${step}; UPDATE ${scoped} ${step};
      UPDATE table_manifest SET optimize_run_at = NULL;
      UPDATE wave_status SET wave_state = 'AWAITING_ACTIONS', optimize_pending = 1;`;
    for (const rows of Object.values(read(pending))) expect(rows[0].next_step_kind).toBe('optimize');
    for (const change of ['UPDATE wave_plan SET planned_table_count = 2',
      'UPDATE wave_status SET optimize_pending = 0', 'UPDATE wave_status SET fully_migrated = 0',
      'UPDATE wave_status SET open_post_convert_holding = 1', 'UPDATE table_manifest SET optimize_run_at = 2',
      "UPDATE table_manifest SET operation_id = 'busy'", 'DELETE FROM wave_status']) {
      expect(read(pending + change), change).toEqual({ estate: [], scoped: [] });
    }
  });
  it.each(['resume_needed = 1', 'resume_needed = NULL', 'plan_finished = NULL', 'remaining_reasons = NULL'])(
    'does not project executable commands for interrupted or incomplete decisions: %s', (field) => {
      const update = `SET disposition = 'NEEDS_PLAN', next_step_kind = 'replan', next_job_alias = 'wave_planner',
        resume_needed = 0, remaining_reasons = '["UNPLANNED"]', ${field}`;
      const result = read(`UPDATE ${estate} ${update}; UPDATE ${scoped} ${update}`);
      expect(result.estate[0].exact_command).toBeNull();
      expect(result.scoped[0].exact_command).toBeNull();
    },
  );
  it('keeps held-only decisions without a plan, but never a stale plan command after a profile', () => {
    const noPlan = `
      UPDATE ${estate} SET plan_run_id = NULL, disposition = 'REVIEW', next_step_kind = 'blocked';
      UPDATE ${scoped} SET plan_run_id = NULL, disposition = 'REVIEW', next_step_kind = 'blocked';
    `;
    expect(read(noPlan, false).scoped[0]).toMatchObject({ plan_run_id: null, exact_command: null });
    expect(read(`${noPlan} INSERT INTO profiler_run_ledger VALUES (4)`, false)).toEqual({ estate: [], scoped: [] });
    expect(read(`UPDATE table_manifest SET updated_at = 4`)).toEqual({ estate: [], scoped: [] });
  });
});

it('checks the selected plan/wave before the result cap and preserves incomplete membership', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const params = { scope_plan_run_id: 'p', scope_wave_id: 'w2' };
    const sql = reads.scopedControlSql('wave_plan_status', query('wave_plan_status'), params);
    const statusColumns = new Set([...sql.matchAll(/\bs\.(\w+)/g)].map((m) => m[1]));
    db.function('raise_error', (message) => { throw Error(String(message)); });
    db.exec(`
      CREATE TABLE wave_status (${[...statusColumns].join(',')});
      CREATE TABLE wave_plan (plan_run_id, wave_id, group_key, full_name, planned_table_count, bucket,
        planned_window, blast_radius, planned_total_bytes, catalog, schema);
      CREATE TABLE table_manifest (full_name, state, operation_id, catalog, schema, table_name);
      INSERT INTO wave_status (plan_run_id, wave_id, total_tables, dropped) VALUES ('p','w1',1,0), ('p','w2',1,0);
      INSERT INTO wave_plan VALUES ('p','w2','c.s','c.s.t',1,'normal',NULL,NULL,NULL,'c','s');
      INSERT INTO table_manifest VALUES ('c.s.t','ROLLING_BACK','op','c','s','t');
    `);
    const run = () => db.prepare(`${sql}\nLIMIT 1`).get({ ...params, refresh_token: 'test', scope_catalog: '', scope_schema: '' });
    expect(run()).toMatchObject({ wave_id: 'w2', membership_complete: 1, rolling_back: 1, claimed: 1 });
    db.exec(`INSERT INTO table_manifest SELECT * FROM table_manifest`);
    expect(run()?.membership_complete).toBe(0);
  } finally {
    db.close();
  }
});
