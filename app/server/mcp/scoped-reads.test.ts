import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { declaredParams, scopedControlSql } from './read-query.js';
import { READ_TOOLS } from './read-tools.js';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// A read tool is "scopeable" iff it advertises a `schema` arg (the SCOPE_ARGS fragment).
const scopeable = READ_TOOLS.filter((t) => {
  const shape = (t.args as { shape?: Record<string, unknown> } | undefined)?.shape;
  return !!shape && 'schema' in shape;
});

describe('scopeable read tools', () => {
  // NB: a plain loop (not it.each) so an EMPTY scopeable set registers zero cases and never
  // throws "no test cases" — the set is empty until Task 2 marks tools scopeable.
  for (const t of scopeable) {
    it(`${t.name} advertises optional schema/catalog and rejects unknown keys`, () => {
      expect(t.args!.safeParse({}).success).toBe(true);
      expect(t.args!.safeParse({ schema: 'cat.sch' }).success).toBe(true);
      expect(t.args!.safeParse({ catalog: 'cat' }).success).toBe(true);
      expect(t.args!.safeParse({ bogus: 'x' }).success).toBe(false);
    });
    it(`${t.name} backing query declares scope_* and uses the empty-string sentinel`, () => {
      const sql = readFileSync(resolve(APP, `config/queries/${t.query}.sql`), 'utf8');
      const declared = declaredParams(sql);
      expect(declared.has('scope_catalog')).toBe(true);
      expect(declared.has('scope_schema')).toBe(true);
      expect(sql).toContain(":scope_catalog = ''");
      expect(sql).toContain(":scope_schema = ''");
    });
  }
});

it('wave_plan_status filters by wave membership (EXISTS on wave_plan), not wave_status columns', () => {
  const sql = readFileSync(resolve(APP, 'config/queries/wave_plan_status.sql'), 'utf8');
  expect(/exists\s*\(/i.test(sql)).toBe(true);
  expect(sql).toContain('.wave_plan');
});

// Execute the shared projection and the MCP pin, translating only IDENTIFIER bindings.
const waveSql = readFileSync(resolve(APP, 'config/queries/wave_plan_status.sql'), 'utf8')
  .replace(/IDENTIFIER\(:catalog \|\| '\.' \|\| :schema \|\| '\.(\w+)'\)/g, '$1');
const statusColumns = new Set([...waveSql.matchAll(/\bs\.(\w+)/g)].map((m) => m[1]));
const pin = { scope_plan_run_id: 'p', scope_wave_id: 'w', scope_catalog: 'cat', scope_schema: 'sch' };

function waves(changes = '', scope: Record<string, string> = {}) {
  const db = new DatabaseSync(':memory:');
  try {
    db.function('raise_error', (message) => { throw Error(String(message)); });
    db.exec(`
      CREATE TABLE wave_status (${[...statusColumns].join(',')});
      CREATE TABLE wave_plan (plan_run_id, wave_id, group_key, full_name, planned_table_count, bucket,
        planned_window, blast_radius, planned_total_bytes, catalog, schema);
      CREATE TABLE table_manifest (full_name, state, operation_id, catalog, schema, table_name);
      INSERT INTO wave_status (plan_run_id, wave_id, wave_order, total_tables, dropped, validated, wave_state)
        VALUES ('p','w',0,1,0,1,'DONE');
      INSERT INTO wave_plan VALUES ('p','w','cat.sch','cat.sch.t',1,'normal',NULL,NULL,NULL,'cat','sch');
      INSERT INTO table_manifest VALUES ('cat.sch.t','VALIDATED',NULL,'cat','sch','t');
      ${changes}
    `);
    const sql = scopedControlSql('wave_plan_status', waveSql, scope);
    return db.prepare(sql).all({ refresh_token: 'test', scope_catalog: '', scope_schema: '', ...scope });
  } finally {
    db.close();
  }
}

describe('wave_plan_status membership proof', () => {
  const sibling = `
    INSERT INTO wave_status (plan_run_id, wave_id, wave_order, total_tables, dropped)
      VALUES ('p','w2',1,1,0);
    INSERT INTO wave_plan VALUES ('p','w2','cat.other','cat.other.t',1,'normal',NULL,NULL,NULL,'cat','other');
    INSERT INTO table_manifest VALUES ('cat.other.t','ROLLING_BACK','op','cat','other','t');`;

  it('keeps valid wave counts local, including planned drops, without claiming estate coverage', () => {
    const intact = `${sibling}
      INSERT INTO table_manifest VALUES ('cat.sch.U','DROPPED',NULL,'cat','sch','U'),
        ('cat.other.held','ASSESSED',NULL,'cat','other','held'),
        ('another.scope.done','CLEANED',NULL,'another','scope','done'),
        ('cat.sch.old name','DROPPED',NULL,'cat','sch','old name');
      ALTER TABLE table_manifest ADD COLUMN eligibility;
      UPDATE table_manifest SET eligibility='NEEDS_REVIEW' WHERE full_name='cat.other.held';
      INSERT INTO wave_plan VALUES ('p','w','cat.sch','cat.sch.old name',2,'normal',NULL,NULL,NULL,'cat','sch');
      UPDATE wave_plan SET planned_table_count=2 WHERE wave_id='w';
      UPDATE wave_status SET dropped=1 WHERE wave_id='w';`;
    expect(waves(intact)).toMatchObject([
      { wave_id: 'w', membership_complete: 1, total_tables: 1, dropped: 1, claimed: 0, rolling_back: 0 },
      { wave_id: 'w2', membership_complete: 1, total_tables: 1, dropped: 0, claimed: 1, rolling_back: 1 },
    ]);
    expect(waves(intact, pin)).toMatchObject([{ wave_id: 'w', membership_complete: 1 }]);
    expect(waves(intact, { ...pin, scope_schema: 'other' })).toEqual([]);
    expect(waves(intact, { ...pin, scope_plan_run_id: 'old' })).toEqual([]);
  });

  it.each([
    ['distinct dropped row', "('cat.sch.U','DROPPED',NULL,'cat','sch','U')", 1],
    ['dropped alias', "('cat.sch.T','DROPPED',NULL,'cat','sch','T')", 0],
    ['held alias', "('CAT.SCH.t','ASSESSED',NULL,'CAT','SCH','t')", 0],
    ['exact duplicate', "('cat.sch.t','VALIDATED',NULL,'cat','sch','t')", 0],
    ['two unplanned aliases outside scope', "('x.y.u','DROPPED',NULL,'x','y','u'), ('X.y.U','BLOCKED',NULL,'X','y','U')", 0],
  ])('checks the full inventory before scope and pin: %s', (_, rows, expected) => {
    const change = `INSERT INTO table_manifest VALUES ${rows};
      ALTER TABLE table_manifest ADD COLUMN eligibility;
      UPDATE table_manifest SET eligibility='NEEDS_REVIEW' WHERE state='ASSESSED';`;
    for (const scope of [undefined, pin]) {
      expect(waves(change, scope)).toMatchObject([{ wave_id: 'w', membership_complete: expected }]);
    }
  });

  it.each([
    'NULL', "''", "' '", "'other'", "'other.s'", "'other.s.t.extra'", "'.s.t'", "'other..t'", "'other.s.'",
    "' other.s.t'", "'other.s.t '", "'other .s.t'", "'other. s.t'", "'other.s .t'", "'other.s. t'",
    "'other.' || char(9) || 's.t'", "'other.s.t' || char(10)", "'other.s.' || char(160) || 't'",
  ])('rejects a missing or malformed unplanned identity: %s', (name) => {
    expect(waves(`INSERT INTO table_manifest VALUES (${name},'DROPPED',NULL,'other','s','t')`, pin))
      .toMatchObject([{ membership_complete: 0 }]);
  });

  it.each([
    ["'other'", "''", "'t'"], ["'other'", "'s'", "'t.extra'"], ["' other'", "'s'", "'t'"],
    ["'other'", "char(9)||'s'", "'t'"], ["'other'", "'s'||char(8195)", "'t'"],
    ["'other'", "'s'", "char(160)||'t'"], ["'other'", "'s'", "'t'||char(10)"],
  ])('rejects malformed components even when the name agrees: %s.%s.%s', (catalog, schema, table) => {
    const sql = `INSERT INTO table_manifest SELECT c||'.'||s||'.'||t,'DROPPED',NULL,c,s,t
      FROM (SELECT ${catalog} AS c, ${schema} AS s, ${table} AS t)`;
    expect(waves(sql, pin)).toMatchObject([{ membership_complete: 0 }]);
  });

  it.each(['catalog=NULL', 'schema=NULL', 'table_name=NULL', "catalog='CAT'", "schema='SCH'", "table_name='U'"])(
    'requires exact components for both planned and out-of-scope rows: %s', (change) => {
      for (const state of ['DROPPED', 'VALIDATED']) {
        const sql = `INSERT INTO table_manifest VALUES ('cat.sch.u','DROPPED',NULL,'cat','sch','u');
          UPDATE table_manifest SET ${change} WHERE state='${state}'`;
        for (const scope of [undefined, pin]) {
          expect(waves(sql, scope)).toMatchObject([{ wave_id: 'w', membership_complete: 0 }]);
        }
      }
    },
  );

  it.each([
    "UPDATE wave_plan SET full_name='cat.sch.T'",
    "UPDATE wave_plan SET full_name='cat.sch.missing'",
    "UPDATE wave_plan SET full_name='cat..t'; UPDATE table_manifest SET full_name='cat..t'",
    'UPDATE table_manifest SET state=NULL',
    'UPDATE wave_plan SET planned_table_count=NULL',
    'UPDATE wave_plan SET planned_table_count=2',
    'UPDATE wave_status SET total_tables=2',
    'UPDATE wave_status SET total_tables=0, dropped=1',
    'INSERT INTO wave_plan SELECT * FROM wave_plan',
  ])('requires exact joins and declared, active and dropped counts: %s', (change) => {
    expect(waves(change, pin)).toMatchObject([{ membership_complete: 0 }]);
  });

  // P6b: the plan's own redundant components, byte-exact, with a legal group key.
  const wavePin = { scope_plan_run_id: 'p', scope_wave_id: 'w' };
  it.each([
    "catalog='CAT'", "schema='SCH'", 'catalog=NULL', 'schema=NULL', "catalog=''", "schema='other'",
    "schema='sch '", "group_key='CAT.sch'", "group_key='cat.other'", "group_key='cat.sch.t'", "group_key=''",
  ])('requires the plan side of the join to match exactly: %s', (change) => {
    const sql = `UPDATE wave_plan SET ${change} WHERE wave_id='w'`;
    expect(waves(sql)).toMatchObject([{ wave_id: 'w', membership_complete: 0 }]);
    expect(waves(sql, wavePin)).toMatchObject([{ wave_id: 'w', membership_complete: 0 }]);
    // A schema-filtered read may not find the drifted wave at all, but never certifies it.
    expect(waves(sql, pin).every((r) => r.membership_complete === 0)).toBe(true);
  });

  it('accepts a legal catalog-grain group and keeps internal spaces', () => {
    expect(waves("UPDATE wave_plan SET group_key='cat'", wavePin)).toMatchObject([{ membership_complete: 1 }]);
    const spaced = `UPDATE wave_plan SET full_name='my cat.sales data.café', catalog='my cat', schema='sales data',
        group_key='my cat.sales data';
      UPDATE table_manifest SET full_name='my cat.sales data.café', catalog='my cat', schema='sales data', table_name='café';`;
    expect(waves(spaced, wavePin)).toMatchObject([{ membership_complete: 1 }]);
    expect(waves(`${spaced} UPDATE wave_plan SET schema='sales  data'`, wavePin))
      .toMatchObject([{ membership_complete: 0 }]);
  });

  it('reports a sibling wave with plan drift without certifying it', () => {
    const drift = `${sibling} UPDATE table_manifest SET state='VALIDATED', operation_id=NULL WHERE full_name='cat.other.t';
      UPDATE wave_plan SET catalog='Cat' WHERE wave_id='w2'`;
    expect(waves(drift)).toMatchObject([
      { wave_id: 'w', membership_complete: 1 }, { wave_id: 'w2', membership_complete: 0 },
    ]);
    expect(waves(drift, { scope_plan_run_id: 'p', scope_wave_id: 'w2' })).toMatchObject([{ membership_complete: 0 }]);
  });

  it.each(['cat.sch.t', 'CAT.sch.T'])('rejects a second assignment of %s even outside the pin', (name) => {
    const duplicate = `${sibling} UPDATE wave_plan SET full_name='${name}' WHERE wave_id='w2'`;
    expect(waves(duplicate)).toMatchObject([
      { wave_id: 'w', membership_complete: 0 }, { wave_id: 'w2', membership_complete: 0 },
    ]);
    expect(waves(duplicate, pin)).toMatchObject([{ wave_id: 'w', membership_complete: 0 }]);
  });

  it.each(['NULL', "''", "' '", "'old'"])('preserves the generation diagnostic outside the pin: %s', (id) => {
    expect(() => waves(`${sibling} UPDATE wave_plan SET plan_run_id=${id} WHERE wave_id='w2'`, pin))
      .toThrow('Invalid plan snapshot');
  });
});
