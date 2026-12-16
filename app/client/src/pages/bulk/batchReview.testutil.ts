import { batchReadiness, type BulkGroupRow, type WaveStatusRow } from './bulkBatches.pure';

// Independent synthetic HTTP review, not the interrupted shared digest vector.
export function batchFixture() {
  const pin = { plan_run_id: 'p1', batch_id: 'b1' };
  const digest = 'a'.repeat(64);
  const as_of = '2026-12-13T12:00:00.105771Z';
  const remaining_reasons = 'Workload restart or restore is outstanding.';
  const rows: (BulkGroupRow & WaveStatusRow)[] = [1, 2].map((i) => ({
    ...pin, wave_id: `w${i}`, group_key: `c.s${i}`, bucket: 'normal', wave_order: i, batch_order: '1',
    blocked_from_parallel: false, parallel_degree: '2', table_count: '1', size_bytes: '100',
    est_copy_min: '1', max_downtime_min: '3', group_count: 2, plan_wave_count: '2',
    batch_decision_version: 'bulk-v1', batch_as_of: as_of, batch_disposition: 'ACTIVE',
    batch_next_step: 'bulk_convert', batch_remaining_reasons: remaining_reasons, batch_rollup: 'IN_PROGRESS',
    batch_started: true, batch_plan_finished: false, batch_evidence_complete: true, batch_recommended: true,
    batch_explicit_start: false, batch_all_validated: false, batch_open_freeze: '1',
    wave_state: i === 1 ? 'READY' : 'DONE', fully_migrated: i === 2,
    total_tables: 1, dry_run_ok: i === 1 ? '1' : '0', validated: i === 2 ? 1 : 0,
    converting: '0', converted: 0, blocked: 0, dropped: 0, rolled_back: 0, cleaned: 0, converted_external: 0,
    open_pre_convert: 0, open_pre_convert_auto: 0, open_pre_convert_manual: 0,
    open_pre_convert_lease_unverified: 0, open_post_convert: 0, open_post_convert_holding: 0,
    open_reshare: 0, open_compat: 0, open_blocking: 0, open_lease: 0, optimize_pending: false,
    readers_undecided: i === 1 ? 1 : 0, readers_fgac_required: 0, deferred_post_convert: i === 2 ? 1 : 0,
  }));
  const [rollup] = batchReadiness(rows, rows);
  const waves = [1, 2].map((i) => {
    const member = { full_name: `c.s${i}.café`, eligibility: 'ELIGIBLE',
      state: i === 1 ? 'DRY_RUN_OK' : 'VALIDATED', state_revision: i === 1 ? '9007199254740993' : null };
    return { plan_run_id: 'p1', wave_id: `w${i}`, bucket: 'normal', scope_digest: String(i).repeat(64),
      members: [member], actionable_members: i === 1 ? [{ ...member }] : [] };
  });
  const summary = {
    batch_id: 'b1', disposition: 'ACTIVE', evidence_complete: true, plan_finished: false, remaining_reasons,
    deferred_post_convert: 1, as_of, rollup: 'IN_PROGRESS', next_step: 'bulk_convert', next_step_reason: null,
    recommended: false, member_wave_ids: ['w1', 'w2'], ready_count: 1, total_count: 2, table_count: 2,
    open_pre_convert: 0, open_pre_convert_freeze: 0, open_pre_convert_lease: 0, open_pre_convert_lease_unverified: 0,
    open_lease_to_convert: 0, converted_unvalidated: 0, open_freeze: 1, started: true, resume_convert: true,
    finish_step: null, rolled_back_wave_ids: [], rolled_back_tables: 0, dry_run_scopes: [],
    batch_writer_verdict: 'UNKNOWN', readers_undecided: 1, readers_fgac_required: 0, readers_attention: 1,
  };
  const proposal = { step: 'bulk_convert', alias: 'bulk_convert', tool: 'mtm_bulk_convert',
    args: { ...pin, expected_batch_digest: digest, confirm_compaction_paused: true },
    mutating: true, exposed_over_mcp: false };
  const response = {
    ...pin, batch_digest: digest, scope: 'bulk', verdict: 'FOCUSED', waves, batches: [summary],
    recommended_batch: null, next_step: proposal, serial_waves: [], notes: [] as string[],
    authority: { source: 'stored', note: 'Stored permission checks' }, do_not: ['Check all clients.'],
  };
  return { rows, rollup, response, summary, proposal, waves };
}
