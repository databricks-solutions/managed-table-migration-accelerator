// Synthetic HTTP + AppKit reads. Never use the interrupted digest vector as a launch fixture.
export const selection = { plan_run_id: 'p', wave_id: 'w', bucket: 'pilot' };
export const member = { full_name: 'c.s.t', eligibility: 'ELIGIBLE', state: 'DRY_RUN_OK', state_revision: '3' as string | null };
export const digest = 'a'.repeat(64);

export function waveFixture(members = [member], selected = selection) {
  const { plan_run_id, wave_id, bucket } = selected;
  const actionable = members.filter((m) => ['DRY_RUN_OK', 'CONVERTING'].includes(m.state));
  const count = (state: string) => members.filter((m) => m.state === state).length;
  const streaming = bucket === 'streaming';
  const summary = {
    ...selected, group_key: 'c.s', membership_complete: true, plan_stale: false,
    total_tables: String(members.length - count('DROPPED')), dropped: count('DROPPED'),
    converting: count('CONVERTING'), rolling_back: 0, claimed: '0', blocked: 0, rolled_back: 0,
    dry_run_ok: count('DRY_RUN_OK'), converted: count('CONVERTED'), validated: count('VALIDATED'),
    cleaned: count('CLEANED'), converted_external: count('CONVERTED_EXTERNAL'),
    remaining_tables: actionable.length,
    wave_state: members.length > actionable.length + count('DROPPED') ? 'IN_PROGRESS' : 'READY',
    open_blocking: 0, open_pre_convert: 0, open_pre_convert_lease_unverified: 0, open_post_convert: 0,
    fully_migrated: false, wave_writer_verdict: 'UNKNOWN', schema_count: 1, wave_schema: 's', flags_outranking: 0,
  };
  const rows = members.map((m) => ({
    ...m, ...selected, operation_id: null as string | null, wave_member_count: String(members.length),
    has_streaming_writer: streaming, needs_compatibility_mode: false, bucket_would_change: false,
    has_adhoc_writer: false, has_path_based_access: false, writer_classes: null, convert_window_ready: null,
    drift_kind: null, catalog: 'c', schema: 's', table_name: m.full_name.split('.')[2],
  }));
  const scope = rows.map((r) => ({
    ...r, current_plan_run_id: plan_run_id, scope_count: members.length, producer_evidence_ok: true,
    reader_readiness: 'NONE', is_delta_shared: false, blockers: null,
    next_scheduled_write_at: null, writer_schedule_reason: null, writer_schedule_verdict: 'UNKNOWN',
  }));
  const roots = [{
    wave_id, catalog: 'c', schema: 's', table_count: members.length, source_root_count: '1',
    source_root: 'source-root', managed_location: 'managed-root', managed_scope_type: 'SCHEMA',
    managed_status: 'CONFIGURED',
  }];
  const report = {
    ...selected, target: `wave:${wave_id}`, resolved_as: 'wave', scope_digest: digest,
    members, actionable_members: actionable, verdict: 'READY_TO_CONVERT', why: 'Advisory checks only.',
    recommendation: 'Review the confirmation.', then: ['mtm_validate'], do_not: ['Do not assume coverage.'],
    next_step: { tool: 'mtm_convert', reversible: true, mutating: true, args: {
      wave_ids: wave_id, expected_plan_run_id: plan_run_id, expected_scope_digest: digest,
      confirm_compaction_paused: true, confirm: true,
    } },
    blockers: [],
    writers: { has_adhoc_writer: false, stop_coverage: 'VERIFIED', jobs: [], will_be_paused: [] },
    impacts: {
      authority: {
        actor: 'test-identity', total: actionable.length, not_authorized: 0, unevaluated: 0,
        self_grantable: 0, unverified: 0, authorize_can_close: false, tables: [], grant_script: '',
        counts: { AUTHORIZED: actionable.length, NEEDS_GRANT: 0, SELF_AUTHORIZABLE: 0, UNKNOWN: 0 },
        text: 'Authorized.',
      },
      freeze: {
        coverage: { compaction: 'VERIFIED', stream: 'VERIFIED', writer: 'VERIFIED' },
        will_freeze: { streams: [], compaction_actors: [], writer_jobs: [] },
      },
      post_convert: { needs_streaming_restart: streaming, needs_reshare: false, needs_compat: false },
      external_readers: { undecided: [] as string[], fgac_required: [] as string[], open_apis: 0, compat_on: 0 },
    },
  };
  return { selected, current: [{ plan_run_id }], summaries: [summary], members: rows, scope, roots, report };
}

/** writer_sources orders by table and class, not by ID within a class. */
export function writerWaveFixture(ids = ['41', '42']) {
  const f = waveFixture();
  const { writers, impacts } = f.report;
  const writer_classes = 'SCHEDULED_JOB';
  const schedule = {
    writer_schedule_verdict: 'MUST_STOP', writer_schedule_reason: 'Scheduled writer needs a pause.',
    next_scheduled_write_at: '2026-12-12T20:00:00Z',
  };
  const paused = ids.map((job_id) => ({
    full_name: member.full_name, job_id, writer_class: writer_classes,
    next_scheduled_write_at: schedule.next_scheduled_write_at,
  }));
  const jobs = paused.map((job) => ({
    ...job, writer_schedule_verdict: schedule.writer_schedule_verdict, reason: schedule.writer_schedule_reason,
    remediation: 'mtm_freeze({"target_schema":"c.s","confirm_execute":true})',
  }));
  return {
    ...f,
    summaries: [{ ...f.summaries[0], wave_writer_verdict: schedule.writer_schedule_verdict }],
    members: [{ ...f.members[0], writer_classes }],
    scope: [{ ...f.scope[0], writer_classes, ...schedule }],
    report: {
      ...f.report,
      writers: { ...writers, jobs, will_be_paused: paused },
      impacts: { ...impacts, freeze: {
        ...impacts.freeze, will_freeze: { ...impacts.freeze.will_freeze, writer_jobs: paused.map((job) => ({ ...job })) },
      } },
    },
  };
}
