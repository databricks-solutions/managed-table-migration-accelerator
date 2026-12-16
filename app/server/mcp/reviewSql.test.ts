import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

function query(name: string, seed = '') {
  const db = new DatabaseSync(':memory:');
  try {
    db.function('raise_error', (message) => { throw new Error(String(message)); });
    db.function('to_json', (value) => value);
    db.exec(`
      CREATE TABLE wave_plan (plan_run_id, wave_id, full_name, wave_order, wave_label, recommended_cores,
        recommended_warehouse, bucket, planned_at);
      INSERT INTO wave_plan (plan_run_id, wave_id, full_name, bucket) VALUES ('p', 'w', 'c.s.a', 'normal');
      CREATE TABLE table_manifest (full_name, state, state_revision, operation_id, catalog, schema, table_name,
        size_band, table_size_bytes, est_data_copy_minutes, est_downtime_minutes, eligibility, has_streaming_writer,
        has_external_non_databricks_writer, has_path_based_access, needs_compatibility_mode, has_below_floor_consumer,
        has_adhoc_writer, writer_classes, downstream_consumer_count, convert_window_ready, convert_window_slack_min,
        convert_window_confidence, predicted_next_write_at, is_delta_shared, assessed_at);
      INSERT INTO table_manifest (full_name, state, state_revision) VALUES ('c.s.a', 'DRY_RUN_OK', 9007199254740993);
      CREATE TABLE convert_authority (full_name, status, actor, basis, basis_via, missing, grant_requests, grant_sql,
        self_grantable, metastore_admin, reason, reads_ok, source, evaluated_at, plan_run_id, wave_id);
      INSERT INTO convert_authority (full_name, status, evaluated_at) VALUES ('c.s.a', 'AUTHORIZED', '2026-12-13');
      CREATE TABLE wave_parallel_groups (plan_run_id, wave_id, batch_id, batch_order, parallel_degree, blocked_from_parallel,
        conflict_reason, wave_order, bucket, group_key, table_count, size_bytes, est_copy_min, max_downtime_min, recommended_warehouse);
      INSERT INTO wave_parallel_groups (plan_run_id, wave_id, batch_id) VALUES ('p', 'w', 'b');
      CREATE TABLE wave_status (plan_run_id, wave_id, wave_state, fully_migrated, open_blocking, open_pre_convert,
        open_pre_convert_auto, open_pre_convert_manual, open_pre_convert_lease_unverified, open_post_convert, open_lease,
        total_tables, dry_run_ok, converting, converted, validated, cleaned, converted_external, rolled_back,
        open_post_convert_holding, open_reshare, open_compat, optimize_pending, readers_undecided, readers_fgac_required,
        wave_writer_verdict, wave_next_scheduled_write_at);
      CREATE VIEW bulk_decisions AS SELECT g.*, s.*, count(*) OVER () AS group_count,
        0 AS blocked, 0 AS dropped, 0 AS deferred_post_convert, false AS convert_ready,
        'bulk-v1' AS batch_decision_version, CURRENT_TIMESTAMP AS batch_as_of, 'UNKNOWN' AS batch_disposition,
        'BLOCKED' AS batch_rollup, NULL AS batch_next_step, 'Review' AS batch_remaining_reasons,
        false AS batch_evidence_complete, false AS batch_plan_finished, NULL AS batch_open_freeze,
        false AS batch_explicit_start, false AS batch_started, false AS batch_all_validated, false AS batch_recommended
        FROM wave_parallel_groups g LEFT JOIN wave_status s USING(plan_run_id,wave_id);
      ${seed}
    `);
    const sql = readFileSync(new URL(`../../config/queries/${name}.sql`, import.meta.url), 'utf8')
      .replace(/IDENTIFIER\(:catalog \|\| '\.' \|\| :schema \|\| '\.(\w+)'\)/g, '$1')
      .replace(/ AS STRING\)/gi, ' AS TEXT)');
    return db.prepare(sql).all({ refresh_token: 'test', ...(sql.includes(':wave_id') ? { wave_id: 'w' } : {}) });
  } finally {
    db.close();
  }
}

describe('review SQL (local projection)', () => {
  it.each(['current_plan', 'wave_members', 'wave_parallel_groups'])('%s rejects a null generation beside the current one', (name) => {
    expect(() => query(name, "INSERT INTO wave_plan (wave_id) VALUES ('other')")).toThrow(/Invalid plan/);
  });
  it.each(['wave_members', 'convert_authority_for_wave'])('%s preserves pins and decimal revisions', (name) => {
    expect(query(name)).toMatchObject([{ plan_run_id: 'p', wave_id: 'w', state_revision: '9007199254740993' }]);
  });
  it('does not lose a missing manifest join in the wave display', () => {
    expect(query('wave_members', "INSERT INTO wave_plan (plan_run_id, wave_id, full_name) VALUES ('p','w','c.s.b')"))
      .toContainEqual(expect.objectContaining({ full_name: 'c.s.b', state: null, wave_member_count: 2 }));
  });
  it('does not choose an arbitrary AUTHORIZED result when latest evaluations conflict', () => {
    const rows = query('convert_authority_for_wave', `INSERT INTO convert_authority (full_name, status, evaluated_at)
      VALUES ('c.s.a', 'NEEDS_GRANT', '2026-12-13')`);
    expect(rows).toMatchObject([{ status: null }]);
  });
  it.each(["plan_run_id = 'old'", "wave_id = 'earlier'"])('does not relabel a conflicting authority pin: %s', (mutation) => {
    expect(query('convert_authority_for_wave', `UPDATE convert_authority SET ${mutation}`)).toMatchObject([{ status: null }]);
  });
  it('returns pre-cap counts that detect an incomplete group snapshot', () => {
    expect(query('wave_parallel_groups', "INSERT INTO wave_plan (plan_run_id, wave_id) VALUES ('p','other')"))
      .toMatchObject([{ group_count: 1, plan_wave_count: 2, wave_state: null, batch_disposition: 'UNKNOWN',
        batch_next_step: null, batch_decision_version: 'bulk-v1' }]);
  });
});
