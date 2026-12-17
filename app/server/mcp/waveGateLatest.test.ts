import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { declaredParams, MAX_ROWS, resolveControlParams, scopedControlSql } from './read-query.js';

// Exercise the app query against synthetic latest-view rows. Only translate Databricks
// IDENTIFIER bindings; plan scoping and source selection run as written.
const sql = readFileSync(new URL('../../config/queries/wave_gate_latest.sql', import.meta.url), 'utf8')
  .replace(/IDENTIFIER\(:catalog \|\| '\.' \|\| :schema \|\| '\.(\w+)'\)/g, '$1');
const columns = [
  'evaluation_id', 'evaluated_at', 'gate_kind', 'plan_run_id', 'wave_id', 'group_key', 'catalog',
  'schema', 'verdict', 'passed', 'reason', 'item_count', 'detail', 'selector', 'include_streaming',
  'source', 'operator', 'job_run_id', 'notes',
];

function readGates(extra: string, catalog = '', schema = '', pins: Record<string, string> = {}) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE wave_plan (plan_run_id, wave_id, catalog, schema, full_name);
      INSERT INTO wave_plan VALUES ('p', 'w', 'c', 's', 'c.s.t');
      CREATE TABLE audit_log (full_name, action, phase, created_at);
      CREATE TABLE wave_gate_evaluation (${columns.join(', ')});
      CREATE TABLE wave_gate_latest AS SELECT * FROM wave_gate_evaluation;
      INSERT INTO wave_gate_latest
        (evaluation_id, evaluated_at, gate_kind, plan_run_id, wave_id, source, verdict, passed, item_count, job_run_id)
      VALUES ('preview', '2026-12-13T02:00:00Z', 'COMPACTION_COVERAGE', 'p', 'w', '03c_freeze', 'PASS', 1, 0, '2');
      ${extra}
    `);
    const query = scopedControlSql('wave_gate_latest', sql, pins);
    const params = resolveControlParams(declaredParams(query), { scope_catalog: catalog, scope_schema: schema, ...pins }, 'c', 's');
    const bindings = Object.fromEntries(params.filter(({ name }) => name !== 'catalog' && name !== 'schema')
      .map(({ name, value }) => [name, value]));
    return db.prepare(`${query}\nLIMIT ${MAX_ROWS}`).all(bindings);
  } finally {
    db.close();
  }
}

const execution = `
  INSERT INTO wave_gate_evaluation
    (evaluation_id, evaluated_at, gate_kind, plan_run_id, wave_id, source, verdict, passed, item_count, job_run_id)
  VALUES ('execution', '2026-12-13T01:00:00Z', 'COMPACTION_COVERAGE', 'p', 'w', '04_convert', 'FAIL', 0, 1, '1');`;

describe('wave_gate_latest.sql (E01)', () => {
  it('keeps the shared AppKit bindings unchanged; only MCP preflight adds a pin', () => {
    expect([...declaredParams(sql)].sort()).toEqual(['catalog', 'refresh_token', 'schema', 'scope_catalog', 'scope_schema']);
    expect(scopedControlSql('wave_gate_latest', sql, {})).toBe(sql);
  });
  it('returns all three checks at 167 waves, before the 500-row cap', () => {
    const estate = `
      WITH RECURSIVE waves(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM waves WHERE n < 166)
      INSERT INTO wave_plan SELECT 'p', 'other-' || n, 'c', 's', 'c.s.t' || n FROM waves;
      INSERT INTO wave_gate_latest
        (evaluation_id, evaluated_at, gate_kind, plan_run_id, wave_id, source, verdict, passed, item_count, job_run_id)
      SELECT wave_id || kind, '2026-12-13T03:00:00Z', kind, plan_run_id, wave_id, '03_dry_run', 'PASS', 1, 0, '2'
      FROM wave_plan CROSS JOIN (SELECT 'COMPACTION_COVERAGE' kind UNION ALL SELECT 'STREAM_STOP_COVERAGE'
        UNION ALL SELECT 'WRITER_STOP_COVERAGE') WHERE wave_id <> 'w' OR kind <> 'COMPACTION_COVERAGE';`;
    const unpinned = readGates(estate);
    expect(unpinned).toHaveLength(MAX_ROWS);
    expect(unpinned.some((r) => r.evaluation_id === 'preview')).toBe(false);
    const pinned = readGates(estate, '', '', { scope_plan_run_id: 'p', scope_wave_id: 'w' });
    expect(pinned.map((r) => r.gate_kind).sort()).toEqual(['COMPACTION_COVERAGE', 'STREAM_STOP_COVERAGE', 'WRITER_STOP_COVERAGE']);
    expect(pinned.every((r) => r.plan_run_id === 'p' && r.wave_id === 'w')).toBe(true);
    expect(readGates(estate, '', '', { scope_plan_run_id: 'old', scope_wave_id: 'w' })).toEqual([]);
  });
  it.each(['03_dry_run', '03c_freeze'])('preserves labelled %s previews without a run id', (source) => {
    expect(readGates(`UPDATE wave_gate_latest SET source = '${source}', job_run_id = NULL`))
      .toMatchObject([{ source, job_run_id: null, evaluation_id: 'preview' }]);
  });
  it('rejects ambiguous preview identity', () => {
    expect(readGates(`UPDATE wave_gate_latest SET job_run_id = NULL;
      INSERT INTO wave_gate_latest SELECT * FROM wave_gate_latest;`)).toEqual([]);
  });
  it('lets a newer preview replace an older execution refusal, never an execution PASS', () => {
    // 04 refused (writer still running), then 03c froze the writer: the freeze is the newer evidence.
    const rows = readGates(`${execution} INSERT INTO wave_gate_latest SELECT * FROM wave_gate_evaluation;`);
    expect(rows.map((r) => [r.source, r.verdict])).toEqual([['03c_freeze', 'PASS']]);
    expect(Object.keys(rows[0])).toEqual(columns);
    const passed = `${execution} UPDATE wave_gate_evaluation SET verdict = 'PASS', passed = 1, item_count = 0;
      INSERT INTO wave_gate_latest SELECT * FROM wave_gate_evaluation;
      UPDATE wave_gate_latest SET verdict = 'FAIL', passed = 0, item_count = 1 WHERE source = '03c_freeze';`;
    expect(readGates(passed).map((r) => [r.source, r.verdict])).toEqual([['04_convert', 'PASS']]);
  });
  it('keeps an execution refusal that is newer than the preview', () => {
    const newer = `${execution} UPDATE wave_gate_evaluation SET evaluated_at = '2026-12-13T03:00:00Z';
      INSERT INTO wave_gate_latest SELECT * FROM wave_gate_evaluation;`;
    expect(readGates(newer).map((r) => [r.source, r.verdict])).toEqual([['04_convert', 'FAIL']]);
    // A legacy view that hid the newer refusal must not surface the older preview PASS.
    expect(readGates(newer.replace('INSERT INTO wave_gate_latest SELECT * FROM wave_gate_evaluation;', ''))).toEqual([]);
  });
  describe('a completed rollback ends the conversion cycle', () => {
    const cycle1 = `${execution} UPDATE wave_gate_evaluation SET verdict = 'PASS', passed = 1, item_count = 0;
      INSERT INTO wave_gate_latest SELECT * FROM wave_gate_evaluation;
      UPDATE wave_gate_latest SET evaluated_at = '2026-12-13T00:30:00Z' WHERE source = '03c_freeze';`;
    const rollback = `INSERT INTO audit_log VALUES ('c.s.t', 'ROLLBACK', 'SUCCESS', '2026-12-13T05:00:00Z');`;
    it('drops coverage from before the rollback instead of reporting a restored writer as stopped', () => {
      expect(readGates(cycle1).map((r) => [r.source, r.verdict])).toEqual([['04_convert', 'PASS']]);
      expect(readGates(`${cycle1} ${rollback}`)).toEqual([]);
    });
    it('reads the new cycle\'s checks, newest first, and ignores the old execution PASS', () => {
      const fresh = `${cycle1} ${rollback}
        INSERT INTO wave_gate_latest
          (evaluation_id, evaluated_at, gate_kind, plan_run_id, wave_id, source, verdict, passed, item_count, job_run_id)
        VALUES ('dry', '2026-12-13T06:00:00Z', 'COMPACTION_COVERAGE', 'p', 'w', '03_dry_run', 'FAIL', 0, 1, '3');`;
      expect(readGates(fresh).map((r) => [r.evaluation_id, r.verdict])).toEqual([['dry', 'FAIL']]);
      // Hidden by a legacy view, the old execution still does not block the new preview.
      expect(readGates(`${fresh} DELETE FROM wave_gate_latest WHERE source = '04_convert';`)
        .map((r) => r.evaluation_id)).toEqual(['dry']);
    });
    it.each([
      [`INSERT INTO audit_log VALUES ('c.s.t', 'ROLLBACK', 'FAILED', '2026-12-13T05:00:00Z')`, 'a failed rollback'],
      [`INSERT INTO audit_log VALUES ('c.s.t', 'ROLLBACK', 'STARTED', '2026-12-13T05:00:00Z')`, 'a started rollback'],
      [`INSERT INTO audit_log VALUES ('c.s.other', 'ROLLBACK', 'SUCCESS', '2026-12-13T05:00:00Z')`, 'another table'],
      [`INSERT INTO audit_log VALUES ('c.s.t', 'ROLLBACK', 'SUCCESS', '2026-12-13T00:00:00Z')`, 'an earlier cycle'],
    ])('keeps the current execution PASS after %s (%s)', (extra) => {
      expect(readGates(`${cycle1} ${extra};`).map((r) => [r.source, r.verdict])).toEqual([['04_convert', 'PASS']]);
    });
  });
  it('preserves a newer execution UNKNOWN and never substitutes the runless preview for an unbound execution PASS', () => {
    const both = `${execution} UPDATE wave_gate_evaluation SET evaluated_at = '2026-12-13T03:00:00Z';
      INSERT INTO wave_gate_latest SELECT * FROM wave_gate_evaluation;
      UPDATE wave_gate_latest SET job_run_id = NULL;`;
    expect(readGates(`${both} UPDATE wave_gate_latest SET verdict = 'UNKNOWN', item_count = NULL WHERE source = '04_convert';`))
      .toMatchObject([{ source: '04_convert', verdict: 'UNKNOWN' }]);
    // The PASS outranks the preview whatever its age; unbound, it is rejected, not replaced.
    expect(readGates(`${both} UPDATE wave_gate_latest SET verdict = 'PASS', passed = 1, item_count = 0;`)).toEqual([]);
    expect(readGates(`${both} UPDATE wave_gate_latest SET verdict = 'PASS', passed = 1, item_count = 0,
      evaluated_at = '2026-12-13T01:00:00Z' WHERE source = '04_convert';`)).toEqual([]);
  });
  it('does not fall back to a preview if a legacy view has hidden an execution PASS or a newer refusal', () => {
    expect(readGates(`${execution} UPDATE wave_gate_evaluation SET verdict = 'PASS', passed = 1, item_count = 0;`)).toEqual([]);
    expect(readGates(`${execution} UPDATE wave_gate_evaluation SET evaluated_at = '2026-12-13T03:00:00Z';`)).toEqual([]);
    // A hidden refusal older than the preview is superseded either way.
    expect(readGates(execution).map((r) => r.evaluation_id)).toEqual(['preview']);
  });
  it('does not expose an older preview PASS when the newer preview lacks provenance', () => {
    expect(readGates(`
      INSERT INTO wave_gate_latest
        (evaluation_id, evaluated_at, gate_kind, plan_run_id, wave_id, source, verdict, passed, item_count, job_run_id)
      VALUES (NULL, '2026-12-13T03:00:00Z', 'COMPACTION_COVERAGE', 'p', 'w', '03_dry_run', 'PASS', 1, 0, NULL);
    `)).toEqual([]);
  });
  it('keeps a scoped, labelled preview before the first execution, even with null row catalog/schema', () => {
    const earlier = `${execution} UPDATE wave_gate_evaluation SET plan_run_id = 'old';`;
    expect(readGates(earlier, 'c', 's')).toMatchObject([{ source: '03c_freeze', verdict: 'PASS' }]);
    expect(readGates(earlier, 'c', 'other')).toEqual([]);
  });
  it.each([
    `UPDATE wave_gate_latest SET plan_run_id = 'old'`,
    `UPDATE wave_gate_latest SET plan_run_id = NULL`,
    `UPDATE wave_gate_latest SET wave_id = 'another'`,
    `UPDATE wave_gate_latest SET source = NULL`,
    `UPDATE wave_gate_latest SET evaluation_id = ''`,
    `UPDATE wave_gate_latest SET evaluated_at = NULL`,
    `UPDATE wave_gate_latest SET source = '04_convert', job_run_id = NULL`,
    `UPDATE wave_gate_latest SET item_count = NULL`,
    `UPDATE wave_gate_latest SET passed = 0`,
    `UPDATE wave_gate_latest SET notes = 'compaction_sources/freeze_ledger unavailable'`,
    `INSERT INTO wave_plan VALUES ('mixed', 'w', 'c', 's', 'c.s.u')`,
  ])('never returns an unbound or degraded PASS: %s', (extra) => {
    expect(readGates(extra)).toEqual([]);
  });
  it('retains schema-level campaign verdicts, which have no wave id', () => {
    const campaign = `UPDATE wave_gate_latest SET gate_kind = 'CAMPAIGN_GO_NOGO', wave_id = NULL,
      source = '08_campaign_gate:decide', verdict = 'GO', catalog = 'c', schema = 's';`;
    expect(readGates(campaign, 'c', 's')).toMatchObject([{ verdict: 'GO', wave_id: null }]);
  });
});
