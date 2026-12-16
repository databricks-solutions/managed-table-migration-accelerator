import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { restartDisplay, workloadNotice } from './restartEvidence.pure';

const cases = JSON.parse(readFileSync(new URL(
  '../../../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url,
), 'utf8')) as Array<{ id: string; decision: string; inputs: {
  launch: { continuous: string }; runs: number[]; status: string; dry_run: boolean;
  ledger: Record<string, unknown>; missing: string[];
  waves: Array<{ full_name: string; wave_id: string; plan_run_id: string }>;
  compaction: Array<{ actor_id: string }>; writers: Array<{ entity_id: string }>;
} }>;
function fixture(id: string, decision: string) {
  const c = cases.find((c) => c.id === id);
  if (!c || c.decision !== decision) throw new Error(`Missing ${id} ${decision}`);
  return c.inputs;
}

const row = {
  scope_key: '*', plan_run_id: null, next_step_kind: 'blocked', next_job_alias: null,
  as_of: '2026-12-10T10:00:00.123456Z', snapshot_id: 's', evidence_complete: true,
  disposition: 'REVIEW', remaining_reasons: '["HELD"]', plan_finished: false, resume_needed: false,
  next_wave_id: null, next_bucket: null, next_selector_kind: null, next_selector: null, next_group_key: null,
  focus_pins: null, pin_applied_scope: null, remaining_tables: 0, needs_streaming_restart: false,
  needs_reshare: false, needs_compat: false, estate_discovered_tables: 1, estate_ineligible_tables: 1,
  estate_total_schemas: 0, estate_total_tables: 0, estate_migrated_tables: 0, estate_validated_tables: 0,
  estate_remaining_tables: 0, estate_blocked_tables: 0, estate_converted: 0, estate_open_pre_convert: 0,
  schemas_done: 0, schemas_in_progress: 0, schemas_blocked: 0,
};
const writer = {
  ledger_key: 'PAUSE_WRITER_JOB|c.b.t|42', catalog: 'c', schema: 'b', full_name: 'c.b.t',
  scope: 'TABLE', target_kind: 'JOB', target_id: '42', op_kind: 'PAUSE_WRITER_JOB',
  status: 'FROZEN', dry_run: false, updated_at: row.as_of, frozen_at: '2026-12-07 10:00:00',
  plan_run_id: 'old', wave_id: 'w2',
};
const action = {
  action_key: 'RESTART_STREAM|c.b.t|-', catalog: 'c', schema: 'b', full_name: 'c.b.t', scope: 'TABLE',
  action_kind: 'RESTART_STREAM', status: 'OPEN', target_kind: 'NONE', target_id: null,
  wave_id: null, updated_at: row.as_of,
};
const reads = { ledger: [], actions: [], now: Date.parse(row.as_of) };

it('never turns an open-ledger observation or old-cycle success into a verified restart', () => {
  expect(restartDisplay(null)).toBe('unknown');
  expect(restartDisplay('PLANNED')).toBe('preview');
  expect(restartDisplay('FREEZE_PENDING')).toBe('pause-pending');
  expect(restartDisplay('FROZEN')).toBe('pause-recorded');
  expect(restartDisplay('RESTORE_PENDING')).toBe('restore-pending');
  expect(restartDisplay('FAILED')).toBe('inspect-failure');
  expect(restartDisplay('LEGACY_FROZEN')).toBe('inspect-legacy');
  for (const value of ['UNKNOWN', 'UNFROZEN', 'ROLLED_BACK', 'DONE', ' FROZEN', {}, true]) {
    expect(restartDisplay(value)).toBe('unknown');
  }
});

it('W01: a continuous launch and multiple runs cannot be collapsed to an idle job by a null prior run', () => {
  const active = fixture('W01', 'REFUSED');
  expect(active.runs.length).toBeGreaterThan(1);
  const preview = { ...writer, dry_run: true, status: 'PLANNED', prior_run_id: null, frozen_at: null,
    prior_pause_status: active.launch.continuous, trigger_type: 'CONTINUOUS' };
  const notice = workloadNotice(row, { ...reads, ledger: [preview] });
  expect(notice.records[0]).toMatchObject({ display: 'preview', run: null });
  expect(notice.pendingRestart).toBe(false);
});

it('W02: timeout after acceptance leaves the original worker in inspection, even days later', () => {
  const { status, dry_run } = fixture('W02', 'PENDING');
  for (const [state, display] of [[status, 'pause-pending'], ['RESTORE_PENDING', 'restore-pending']]) {
    const ledger = [{ ...writer, status: state, dry_run, notes: 'timeout', prior_pause_status: 'PAUSED' }];
    expect(workloadNotice(row, { ...reads, ledger }).records[0]).toMatchObject({
      display, priorPause: 'PAUSED', observedAt: row.as_of, scope: 'c.b.t',
    });
  }
});

it('W03: schema-wide maintenance is recorded for only its own schema, even after replanning', () => {
  const { ledger, missing } = fixture('W03', 'REFUSED');
  const po = { ...ledger, updated_at: row.as_of, full_name: null, plan_run_id: null, wave_id: null };
  const notice = workloadNotice(row, { ...reads, ledger: [po], actions: [
    { ...action, action_kind: 'FREEZE_COMPACTION', scope: 'SCHEMA', full_name: null,
      schema: missing[0].split('.')[1], action_key: 'FREEZE_COMPACTION|c.b|-' },
  ] });
  expect(notice.records[0]).toMatchObject({ display: 'pause-recorded', scope: 'c.a' });
  expect(notice.actions[0]).toMatchObject({ scope: 'c.b', manual: false });
});

it('W04: preserves separate obligations for a shared job, another workspace and a pipeline with the same ID', () => {
  const { waves, compaction, writers } = fixture('W04', 'SERIAL');
  const maintenance = { ...writer, ...waves[0], op_kind: 'PAUSE_JOB', target_id: compaction[0].actor_id,
    ledger_key: 'PAUSE_JOB|c.a.t|42' };
  const pipeline = { ...writer, ...waves[1], op_kind: 'STOP_PIPELINE', target_kind: 'PIPELINE',
    ledger_key: 'STOP_PIPELINE|c.b.t|42' };
  const another = { ...writer, full_name: 'c.b.other', ledger_key: 'PAUSE_WRITER_JOB|c.b.other|42',
    evidence: { workspace_id: '12' } };
  const ledger = [maintenance, { ...writer, ...waves[1], target_id: writers[0].entity_id }, pipeline, another];
  const notice = workloadNotice(row, { ...reads, ledger });
  expect(notice.records.map((r) => r.scope)).toEqual(['c.a.t', 'c.b.t', 'c.b.t', 'c.b.other']);
  expect(notice.records.every((r) => r.stale)).toBe(true);
});

it('keeps unpinned, unattributed restart work separate from pre-conversion plans', () => {
  const actions = [action, { ...action, action_kind: 'STOP_WRITER_JOB', action_key: 'STOP_WRITER_JOB|c.b.t|1',
    target_kind: 'JOB', target_id: '1', wave_id: 'w2', plan_run_id: 'new' },
  { ...action, action_kind: 'RESHARE_D2D' }];
  const notice = workloadNotice(row, { ...reads, actions, ledger: [writer] });
  expect(notice.actions.map((a) => [a.kind, a.manual])).toEqual([['RESTART_STREAM', true], ['STOP_WRITER_JOB', false]]);
  expect(notice.records[0].plan).toBe('old');
});

it('keeps contradictory obligations for inspection without trusting their action or worker identities', () => {
  const evidence = { ledger_key: writer.ledger_key, workspace_id: '11', freeze_job_run_id: '421' };
  const ledger = [{ ...writer, evidence, action_key: 'STOP_WRITER_JOB|c.b.other|42' }];
  const result = workloadNotice(row, { ...reads, ledger });
  expect(result).toMatchObject({ state: 'unavailable', records: [{ display: 'unknown', run: null }] });
  const actions = [{ ...action, action_key: 'RESTART_STREAM|c.b.other|-' }];
  expect(workloadNotice(row, { ...reads, actions })).toMatchObject({
    state: 'unavailable', actions: [{ manual: true, scope: 'c.b.t' }],
  });
});

it('retains both published warnings without a visible claim, from SQL text or AppKit-decoded cells', () => {
  for (const remaining_reasons of ['["RECOVERY","PENDING_RESTART","HELD"]', ['HELD', 'PENDING_RESTART', 'RECOVERY']]) {
    expect(workloadNotice({ ...row, remaining_reasons }, reads)).toMatchObject({
      state: 'observed', recovery: true, pendingRestart: true, asOf: row.as_of,
    });
  }
});

it('keeps partial observations visible on slow, failed, incomplete or conflicting reads', () => {
  expect(workloadNotice(row, { ...reads, loading: true })).toMatchObject({ state: 'checking' });
  for (const estate of [null, { ...row, remaining_reasons: 'bad' }, { ...row, evidence_complete: false }]) {
    expect(workloadNotice(estate, reads).state).toBe('unavailable');
  }
  expect(workloadNotice(row, { ...reads, ledger: [writer], actions: null })).toMatchObject({
    state: 'unavailable', records: [{ display: 'pause-recorded' }],
  });
  for (const ledger of [
    [{ ...writer, dry_run: true }], [{ ...writer, dry_run: null }], [{ ...writer, target_id: null }],
    [{ ...writer, status: 'UNFROZEN', restore_verified_at: row.as_of }],
    [writer, { ...writer, status: 'RESTORE_PENDING' }],
  ]) {
    const notice = workloadNotice(row, { ...reads, ledger });
    expect(notice.state).toBe('unavailable');
    expect(notice.records).toHaveLength(ledger.length);
    expect(notice.records.every((record) => record.display === 'unknown' && record.run === null)).toBe(true);
  }
});
