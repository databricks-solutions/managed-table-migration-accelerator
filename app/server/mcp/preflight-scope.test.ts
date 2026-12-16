import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { Request } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerConvertPreflightRoute } from '../routes/convert-preflight.js';
import { reviewedJob } from '../jobs/reviewed-job.testutil.js';
import { call, fakeApp, fakeWorkspace, outcome } from '../sdk/fakeWorkspace.testutil.js';
import { setWorkspaceForTest } from '../sdk/workspace.js';
import { buildToolMap } from './register-mcp.js';
import { declaredParams, scopedControlSql } from './read-query.js';
import { rowsToPreflightInput } from './preflight.js';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const sql = readFileSync(resolve(APP, 'config/queries/preflight_scope.sql'), 'utf8');
const statusSql = readFileSync(resolve(APP, 'config/queries/wave_plan_status.sql'), 'utf8');
const localSql = (query: string) => query
  .replace(/IDENTIFIER\(:catalog \|\| '\.' \|\| :schema \|\| '\.(\w+)'\)/g, '$1')
  .replace(/ AS STRING\)/gi, ' AS TEXT)');

// Exercise the whole-wave proof before target filtering, including a sibling in a
// different schema. Use the same receipt shapes as migration.producer_evidence.
function seed(db: DatabaseSync) {
  const id = 'a'.repeat(32);
  const basis = 'b'.repeat(64);
  const digest = 'd'.repeat(64);
  db.function('regexp', (pattern, value) => Number(new RegExp(String(pattern)).test(String(value))));
  db.function('regexp_replace', (value, pattern, replacement) => String(value).replace(new RegExp(String(pattern), 'g'), String(replacement)));
  db.exec(`
      CREATE TABLE wave_plan (full_name, plan_run_id, wave_id, bucket, wave_order);
      INSERT INTO wave_plan VALUES ('c.s.a', 'p', 'w', 'normal', 1), ('c.other.b', 'p', 'w', 'normal', 1);
      CREATE TABLE wave_parallel_groups (plan_run_id, batch_id, wave_id);
      INSERT INTO wave_parallel_groups VALUES ('p', 'b', 'w'), ('old', 'b', 'w');
      CREATE TABLE migration_actions (full_name, action_key, action_kind, status, resolution);
      CREATE TABLE table_manifest (full_name, catalog, schema, state, eligibility, blockers, has_streaming_writer,
        has_path_based_access, needs_compatibility_mode, is_delta_shared, convert_window_ready, writer_classes,
        has_adhoc_writer, writer_schedule_verdict, writer_schedule_reason, next_scheduled_write_at, access_notes,
        operation_id, state_revision, producer_access, producer_stream, producer_compaction, producer_writer, producer_actions);
      INSERT INTO table_manifest (full_name, state, producer_access, producer_stream, producer_compaction, producer_writer, producer_actions)
      SELECT full_name, 'DRY_RUN_OK', 'OK:${id}', 'OK:profile:${id}:stream:v2:${digest}',
        'OK:profile:${id}:compaction:${digest}:${basis}', 'OK:profile:${id}:writer:v2:${digest}:${basis}',
        'OK:profile:${id}' FROM wave_plan;
  `);
}

function scope(extra = '', batch = false) {
  const db = new DatabaseSync(':memory:');
  try {
    seed(db);
    db.exec(extra);
    const pins: Record<string, string> = batch ? { scope_plan_run_id: 'p', scope_batch_id: 'b' } : {};
    const query = localSql(scopedControlSql('preflight_scope', sql, pins));
    return db.prepare(`${query}\nLIMIT 1`).get({
      refresh_token: 'test', target_full_name: batch ? '' : 'c.s.a', target_catalog: '', target_schema: '', target_wave_id: '', ...pins,
    });
  } finally {
    db.close();
  }
}

const evidence = (extra = '') => scope(extra)?.producer_evidence_ok;

describe('preflight_scope.sql', () => {
  it('E02: the scoped manifest alone proves a lifecycle refusal despite ELIGIBLE assessment', () => {
    const row = scope(`UPDATE table_manifest SET eligibility = 'ELIGIBLE', state = 'BLOCKED',
      blockers = 'recent_vacuum_activity' WHERE full_name = 'c.s.a'`);
    expect(row).toMatchObject({
      full_name: 'c.s.a', plan_run_id: 'p', wave_id: 'w', eligibility: 'ELIGIBLE',
      state: 'BLOCKED', blockers: 'recent_vacuum_activity',
    });
    expect(rowsToPreflightInput('table', [row!], [], [], []).hasHardBlocker).toBe(true);
  });
  it('counts planned members before filters and statement caps, retaining exact bigint text', () => {
    expect(scope('UPDATE table_manifest SET state_revision = 9007199254740993')).toMatchObject({
      current_plan_run_id: 'p', scope_count: 1, wave_member_count: 2, operation_id: null, state_revision: '9007199254740993',
    });
    expect(scope(`INSERT INTO wave_plan VALUES ('missing', 'p', 'w', 'normal', 1)`)).toMatchObject({
      wave_member_count: 3, producer_evidence_ok: 0,
    });
    expect(scope(`INSERT INTO table_manifest SELECT * FROM table_manifest WHERE full_name = 'c.other.b'`))
      .toMatchObject({ wave_member_count: 2, producer_evidence_ok: 0 });
    expect(scope(`INSERT INTO wave_plan VALUES ('c.other.b', 'p', 'another', 'normal', 2)`))
      .toMatchObject({ wave_member_count: 2, producer_evidence_ok: 0 });
  });
  it('binds exact batch pins and counts all members before the cap in the same statement', () => {
    expect(scope('', true)).toMatchObject({ batch_id: 'b', batch_member_count: 2, wave_member_count: 2, state_revision: null });
  });
  it('retains a newly added group with no member join so the focused review cannot silently shrink', () => {
    expect(scope(`INSERT INTO wave_parallel_groups VALUES ('p', 'b', 'no_join')`, true)?.batch_member_count).toBe(3);
  });
  it.each(['NULL', "''", "'  '", "'p2'"])('detects a mixed plan outside the selected wave: %s', (bad) => {
    expect(scope(`INSERT INTO wave_plan VALUES ('elsewhere', ${bad}, 'w2', 'normal', 2)`)?.current_plan_run_id).toBeNull();
  });
  it('accepts complete publication including an empty action queue', () => {
    expect(evidence()).toBe(1);
  });
  it.each([
    'producer_access = NULL', `producer_access = 'OK:legacy'`, `producer_actions = 'OK:'`,
    `producer_actions = 'FAILED:${'a'.repeat(32)}'`, `producer_actions = 'DISABLED'`,
    `producer_actions = 'PENDING'`, `operation_id = 'profile:active'`,
    'producer_stream = NULL', 'producer_compaction = NULL', 'producer_writer = NULL',
    `producer_stream = 'OK:${'a'.repeat(32)}'`,
    `producer_stream = 'OK:${'a'.repeat(32)}:stream:${'d'.repeat(64)}'`,
    `producer_writer = 'OK:${'a'.repeat(32)}:writer:${'d'.repeat(64)}:${'b'.repeat(64)}'`,
    `producer_writer = 'OK:${'a'.repeat(32)}:writer:v2:${'d'.repeat(64)}:${'c'.repeat(64)}'`,
  ])('does not accept incomplete sibling proof for a table target: %s', (mutation) => {
    expect(evidence(`UPDATE table_manifest SET ${mutation} WHERE full_name = 'c.other.b'`)).toBe(0);
  });
  it('rejects missing or duplicate members, but ignores unrelated waves and completed members', () => {
    expect(evidence(`INSERT INTO wave_plan VALUES ('c.other.missing', 'p', 'w', 'normal', 1)`)).toBe(0);
    expect(evidence(`INSERT INTO wave_plan SELECT * FROM wave_plan WHERE full_name = 'c.other.b'`)).toBe(0);
    expect(evidence(`INSERT INTO wave_plan VALUES ('c.other.missing', 'p', 'other', 'normal', 2)`)).toBe(1);
    expect(evidence(`UPDATE table_manifest SET state = 'VALIDATED', producer_actions = NULL WHERE full_name = 'c.other.b'`)).toBe(1);
  });
  it('still requires whole-wave coverage receipts for completed members in mixed waves', () => {
    expect(evidence(`UPDATE table_manifest SET state = 'VALIDATED', producer_writer = NULL WHERE full_name = 'c.other.b'`)).toBe(0);
  });
  it('declares exactly the seven params the handler binds', () => {
    expect([...declaredParams(sql)].sort()).toEqual(
      ['catalog', 'refresh_token', 'schema', 'target_catalog', 'target_full_name', 'target_schema', 'target_wave_id'].sort(),
    );
  });
  it('LEFT JOINs wave_plan (so discovered-but-unplanned rows still return)', () => {
    expect(/left\s+join/i.test(sql)).toBe(true);
    expect(sql).toContain('wave_plan');
    expect(sql).toContain('table_manifest');
  });
  it('uses the empty-string wildcard sentinel for all four target filters', () => {
    expect(sql).toContain(":target_full_name = ''");
    expect(sql).toContain(":target_catalog = ''");
    expect(sql).toContain(":target_schema = ''");
    expect(sql).toContain(":target_wave_id = ''");
  });
  it('filters the wave target on the joined wave_plan.wave_id (exact per-wave scope)', () => {
    expect(sql).toContain('p.wave_id = :target_wave_id');
  });
  it('selects wave_plan.wave_order so preflight can pick the active wave (M5)', () => {
    expect(sql).toMatch(/\bp\.wave_order\b/);
  });
});

describe('explicit wave advice from the two independent membership reads', () => {
  const tools = buildToolMap({ MCP_TIER: 'v2' });
  const query = { target: 'wave:w' };
  const gates = ['COMPACTION_COVERAGE', 'STREAM_STOP_COVERAGE', 'WRITER_STOP_COVERAGE'];
  const authorityMember = { plan: 'p', wave: 'w', name: 'c.s.a', state: 'DRY_RUN_OK', revision: '1' };
  const columns = new Set([...statusSql.matchAll(/\bs\.(\w+)/g)].map((m) => m[1]));
  afterEach(() => {
    setWorkspaceForTest(null);
    vi.unstubAllEnvs();
  });

  // Keep the joined member and every gate fixed. Only the status query sees
  // the unplanned alias or a contradictory declared count.
  async function read(change: string, gap?: string, clipStatus = false, authorityMembers = [authorityMember]) {
    const db = new DatabaseSync(':memory:');
    try {
      seed(db);
      db.function('raise_error', (message) => { throw Error(String(message)); });
      db.exec(`
        ALTER TABLE table_manifest ADD COLUMN table_name;
        UPDATE table_manifest SET catalog='c', schema=CASE WHEN full_name='c.s.a' THEN 's' ELSE 'other' END,
          table_name=substr(full_name,-1), state_revision=1, eligibility='ELIGIBLE';
        INSERT INTO table_manifest (full_name,catalog,schema,table_name,state) VALUES ('c.s.U','c','s','U','DROPPED');
        ALTER TABLE wave_plan ADD COLUMN group_key;
        ALTER TABLE wave_plan ADD COLUMN planned_table_count;
        ALTER TABLE wave_plan ADD COLUMN planned_window;
        ALTER TABLE wave_plan ADD COLUMN blast_radius;
        ALTER TABLE wave_plan ADD COLUMN planned_total_bytes;
        ALTER TABLE wave_plan ADD COLUMN catalog;
        ALTER TABLE wave_plan ADD COLUMN schema;
        UPDATE wave_plan SET catalog='c', schema='s', group_key='c.s', planned_table_count=1;
        UPDATE wave_plan SET wave_id='other', schema='other', group_key='c.other', wave_order=0 WHERE full_name='c.other.b';
        CREATE TABLE wave_status (${[...columns].join(',')});
        INSERT INTO wave_status (plan_run_id,wave_id,bucket,wave_state,total_tables,dry_run_ok,converting,converted,
          converted_external,validated,cleaned,blocked,rolled_back,dropped,remaining_tables,open_pre_convert,
          flags_outranking,plan_stale,fully_migrated,wave_order)
          VALUES ('p','w','normal','READY',1,1,0,0,0,0,0,0,0,0,1,0,0,0,0,1);
        ${change}
      `);
      vi.stubEnv('MIGRATION_CATALOG', 'control');
      vi.stubEnv('MIGRATION_SCHEMA', 'migration');
      vi.stubEnv('DATABRICKS_JOB_CONVERT', '123');
      vi.stubEnv('DATABRICKS_JOB_CONDUCTOR', '1');
      const observed: unknown[] = [];
      const at = '2026-12-13T01:00:00Z';
      const ws = fakeWorkspace({
        getJob: (id) => Promise.resolve(reviewedJob('convert', id)),
        executeStatement: ({ statement, parameters, row_limit }) => {
          if (statement.includes(sql) || statement.includes(statusSql)) {
            const params = Object.fromEntries((parameters ?? []).filter((p) => !['catalog', 'schema'].includes(p.name))
              .map((p) => [p.name, p.value ?? '']));
            const records = db.prepare(localSql(statement)).all(params);
            if (statement.includes(statusSql)) observed.push([params.scope_plan_run_id, params.scope_wave_id,
              row_limit, records.length, records[0]?.membership_complete]);
            const keys = Object.keys(records[0] ?? {});
            const bools = ['membership_complete', 'producer_evidence_ok', 'plan_stale', 'fully_migrated'];
            return Promise.resolve(outcome({ columns: keys, truncated: clipStatus && statement.includes(statusSql),
              rows: records.map((r) => keys.map((k) =>
              r[k] === null ? null : String(bools.includes(k) ? Boolean(r[k]) : r[k]))) }));
          }
          if (statement.includes('.wave_gate_latest')) return Promise.resolve(outcome({ truncated: false,
            columns: ['plan_run_id', 'wave_id', 'gate_kind', 'evaluation_id', 'evaluated_at', 'source', 'verdict', 'passed', 'item_count'],
            rows: gates.map((kind) => ['p', 'w', kind, kind, at, '03_dry_run',
              kind === gap ? 'FAIL' : 'PASS', String(kind !== gap), kind === gap ? '1' : '0']),
          }));
          if (statement.includes('.convert_authority')) return Promise.resolve(outcome({ truncated: false,
            columns: ['plan_run_id', 'wave_id', 'full_name', 'state', 'state_revision', 'actor', 'evaluated_at', 'status',
              'reads_ok', 'basis', 'missing_json', 'grant_requests_json', 'grant_sql_json'],
            rows: authorityMembers.map(({ plan, wave, name, state, revision }) =>
              [plan, wave, name, state, revision, 'sp', at, 'AUTHORIZED', 'true', 'TABLE_OWNER', '[]', '[]', '[]']),
          }));
          return Promise.resolve(outcome({ truncated: false }));
        },
      });
      setWorkspaceForTest({ app: () => ws, warehouseId: () => Promise.resolve('test') });
      const { app, get } = fakeApp();
      registerConvertPreflightRoute(app);
      const response = await call(get['/api/convert/preflight'], { query });
      expect(response.statusCode).toBe(200);
      const results = [response.body];
      for (const name of ['mtm_conversion_preflight', 'mtm_get_next_step']) {
        results.push(await tools.get(name)!.handler(query, {} as Request));
      }
      expect(ws.calls.every(({ method }) => method === 'executeStatement' || method === 'getJob')).toBe(true);
      return { results, observed };
    } finally {
      db.close();
    }
  }

  it.each([
    ...[{ name: 'c.s.new' }, { revision: '2' }, { state: 'BLOCKED' }, { plan: 'old' }, { wave: 'other' }]
      .map((change) => ({ label: Object.keys(change)[0], rows: [{ ...authorityMember, ...change }] })),
    { label: 'missing row', rows: [] }, { label: 'duplicate', rows: [authorityMember, authorityMember] },
  ])('S02: authority roster drift ($label) defeats all three freeze proposals', async ({ rows }) => {
    for (const gap of gates) {
      const { results, observed } = await read('', gap, false, rows);
      expect(observed).toEqual(Array(3).fill(['p', 'w', 10_001, 1, 1]));
      for (const result of results) {
        expect.soft(result, gap).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
        expect.soft(result).not.toHaveProperty('scope_digest');
      }
    }
  });

  it('withholds advice when the pinned unverified lease has disappeared from the queue', async () => {
    const change = `UPDATE wave_status SET wave_state='AWAITING_ACTIONS', open_pre_convert=1,
      open_pre_convert_lease_unverified=1, open_blocking=1`;
    for (const gap of [undefined, ...gates]) {
      const { results } = await read(change, gap);
      for (const result of results) {
        expect.soft(result, gap).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
        expect.soft(result).not.toHaveProperty('scope_digest');
      }
    }
  });

  it.each([
    { label: 'missing', change: "UPDATE wave_status SET wave_id='another'", count: 0 },
    { label: 'null status order', change: 'UPDATE wave_status SET wave_order=NULL', count: 1 },
    { label: 'null member order', change: "UPDATE wave_plan SET wave_order=NULL WHERE wave_id='w'", count: 1 },
    { label: 'wrong generation', change: "UPDATE wave_status SET plan_run_id='old'", count: 0 },
    { label: 'duplicate', change: 'INSERT INTO wave_status SELECT * FROM wave_status', count: 2 },
    { label: 'ambiguous', change: `INSERT INTO wave_status SELECT * FROM wave_status;
      UPDATE wave_status SET plan_stale=1 WHERE rowid=2`, count: 2 },
    { label: 'clipped', change: '', count: 1 },
    { label: 'unpinable', change: "UPDATE wave_plan SET plan_run_id='old' WHERE wave_id='other'", count: null },
  ])('S01: $label status cannot justify conversion or freeze on any reader', async ({ label, change, count }) => {
    for (const gap of [undefined, gates[0]]) {
      const { results, observed } = await read(change, gap, label === 'clipped');
      expect(observed).toEqual(count === null ? [] : Array(3).fill(['p', 'w', 10_001, count, count ? 1 : undefined]));
      for (const result of results) {
        expect(result).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
        expect(JSON.stringify(result)).not.toMatch(/scope_digest|mtm_(?:convert|freeze)|target_schema/);
      }
    }
  });

  // P6c: a dropped member stays in the reviewed membership and digest input, but
  // never turns finished or validation-owed work back into schema preparation.
  const dropInWave = `INSERT INTO wave_plan (full_name,plan_run_id,wave_id,bucket,wave_order,group_key,planned_table_count,catalog,schema)
      VALUES ('c.s.U','p','w','normal',1,'c.s',2,'c','s');
    UPDATE wave_plan SET planned_table_count=2 WHERE wave_id='w';
    UPDATE table_manifest SET eligibility='ELIGIBLE', state_revision=4,
      (producer_access, producer_stream, producer_compaction, producer_writer, producer_actions) =
      (SELECT producer_access, producer_stream, producer_compaction, producer_writer, producer_actions
        FROM table_manifest WHERE full_name='c.s.a') WHERE full_name='c.s.U';
    UPDATE wave_status SET dropped=1, dry_run_ok=0, remaining_tables=0;`;
  const inactive = [
    { label: 'validated_and_dropped', verdict: 'BLOCKED', tool: undefined, change: `${dropInWave}
      UPDATE table_manifest SET state='VALIDATED' WHERE full_name='c.s.a';
      UPDATE wave_status SET validated=1, fully_migrated=1, wave_state='DONE';` },
    { label: 'converted_and_dropped', verdict: 'NEEDS_VALIDATE', tool: 'mtm_validate', change: `${dropInWave}
      UPDATE table_manifest SET state='CONVERTED' WHERE full_name='c.s.a';
      UPDATE wave_status SET converted=1, wave_state='IN_PROGRESS';` },
    { label: 'all_dropped', verdict: 'BLOCKED', tool: undefined, change: `${dropInWave}
      UPDATE table_manifest SET state='DROPPED' WHERE full_name='c.s.a';
      UPDATE wave_status SET total_tables=0, dropped=2, wave_state='DONE';` },
  ];
  it.each(inactive.flatMap((c) => [undefined, ...gates].map((gap) => ({ ...c, gap }))))(
    '$label (gap: $gap) keeps both members but never proposes schema preparation', async ({ label, change, gap, verdict, tool }) => {
      const { results, observed } = await read(change, gap, false, []);
      expect(observed).toEqual(Array(3).fill(['p', 'w', 10_001, 1, 1]));
      for (const result of results) {
        expect(result).toMatchObject({ verdict, plan_run_id: 'p', wave_id: 'w' });
        if (label !== 'all_dropped') {
          expect(result).toMatchObject({ actionable_members: [] });
          expect((result as { members: { full_name: string }[] }).members.map((m) => m.full_name).sort())
            .toEqual(['c.s.U', 'c.s.a']);
        }
        expect(JSON.stringify(result)).not.toMatch(/mtm_(?:dry_run|freeze|authorize_convert|convert)\b/);
        if (tool) expect(result).toHaveProperty('next_step.tool', tool);
        else expect(result).toMatchObject({ next_step: null, then: [] });
      }
    },
  );

  const alias = "UPDATE table_manifest SET full_name='c.s.A', table_name='A' WHERE state='DROPPED'";
  const planDrift = [
    ['plan catalog', "UPDATE wave_plan SET catalog='C' WHERE wave_id='w'"],
    ['plan schema', "UPDATE wave_plan SET schema='S' WHERE wave_id='w'"],
    ['plan group', "UPDATE wave_plan SET group_key='C.s' WHERE wave_id='w'"],
  ] as const;
  it.each([
    { label: 'intact', change: '', gap: undefined, verdict: 'READY_TO_CONVERT' },
    { label: 'alias', change: alias, gap: undefined, verdict: 'BLOCKED' },
    { label: 'count drift', change: "UPDATE wave_plan SET planned_table_count=2 WHERE wave_id='w'", gap: undefined, verdict: 'BLOCKED' },
    // P6b: only the plan's own redundant catalog, schema or group changes.
    ...planDrift.map(([label, change]) => ({ label, change, gap: undefined, verdict: 'BLOCKED' })),
    ...gates.flatMap((gate, i) => [
      { label: 'intact', change: '', gap: gate, verdict: ['NEEDS_FREEZE', 'NEEDS_STREAM_STOP', 'NEEDS_WRITER_STOP'][i] },
      { label: 'alias', change: alias, gap: gate, verdict: 'BLOCKED' },
      ...planDrift.map(([label, change]) => ({ label, change, gap: gate, verdict: 'BLOCKED' })),
    ]),
  ])('$label (gap: $gap) → $verdict', async ({ change, gap, verdict }) => {
    const { results, observed } = await read(change, gap);
    expect(observed).toEqual(Array(3).fill(['p', 'w', 10_001, 1, change ? 0 : 1]));
    for (const [index, result] of results.entries()) {
      if (verdict === 'BLOCKED') {
        expect.soft(result).toMatchObject({ verdict, next_step: null, then: [] });
        expect.soft(result).not.toHaveProperty('scope_digest');
        expect.soft(result).not.toHaveProperty('actionable_members');
        expect.soft(result).toHaveProperty('recommendation', expect.not.stringMatching(/mtm_(?:convert|freeze)/));
      } else {
        expect(result).toMatchObject({ verdict, plan_run_id: 'p', wave_id: 'w', members: [{ full_name: 'c.s.a' }],
          actionable_members: [{ full_name: 'c.s.a' }], next_step: { tool: gap ? 'mtm_freeze' : 'mtm_convert' } });
        if (gap) {
          expect(result).toHaveProperty('next_step.args', { plan_run_id: 'p', wave_id: 'w', confirm_execute: true,
            ...(index === 0 && { confirm: true }) });
        } else {
          expect(result).toHaveProperty('next_step.args.expected_scope_digest', expect.stringMatching(/^[a-f0-9]{64}$/));
        }
      }
    }
  });
});
