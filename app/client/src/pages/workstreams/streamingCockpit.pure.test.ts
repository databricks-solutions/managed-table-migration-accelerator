import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { streamingWorkloads } from './streamingCockpit.pure';

const cases = JSON.parse(readFileSync(
  new URL('../../../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url), 'utf8',
)) as { id: string; decision: string; inputs: {
  status: string; dry_run: boolean; schemas: string[];
  ledger: { catalog: string; schema: string; scope: string; status: string; dry_run: boolean; ledger_key: string };
  writers: { entity_id: string }[];
} }[];
const fixture = (id: string) => cases.find((row) => row.id === id)!;
const member = { catalog: 'c', schema: 'a', full_name: 'c.a.t' };
const table = { ...member, scope: 'TABLE', target_kind: 'JOB', target_id: '42' };
const open = { ...table, plan_run_id: null, wave_id: null, phase: 'PRE_CONVERT', action_kind: 'RESTART_STREAM' };
const stop = { ...table, plan_run_id: null, wave_id: null, op_kind: 'STOP_STREAM_JOB', ledger_key: 'STOP_STREAM_JOB|c.a.t|42' };

it('joins by current full name even with null or previous pins, never ordinal or phase', () => {
  const old = { ...open, plan_run_id: 'old', wave_id: 'before', action_kind: 'STOP_STREAM' };
  const unrelated = { ...open, full_name: 'c.a.other', plan_run_id: 'old', wave_id: 'w1' };
  const actions = [open, old, unrelated, { ...open, action_kind: 'ENABLE_COMPAT' }];
  expect(streamingWorkloads([member], [], actions, [])?.actions).toEqual([open, old]);
  expect(streamingWorkloads([], [], actions, [])).toBeNull();
  expect(streamingWorkloads([member], [], [{ ...open, schema: 'wrong' }], [])).toBeNull();
});

it('W02 keeps uncertain effects visible, including pending restore, failures and legacy records', () => {
  const { decision, inputs } = fixture('W02');
  expect(decision).toBe('PENDING');
  const rows = [inputs.status, 'RESTORE_PENDING', 'FAILED', 'LEGACY_FROZEN', 'UNFROZEN', 'FROZEN']
    .map((status) => ({ ...stop, dry_run: inputs.dry_run, status }));
  const samples = [...rows, { ...stop, status: 'FROZEN', dry_run: true },
    { ...stop, status: 'PLANNED', dry_run: true }, { ...stop, status: 'FROZEN', dry_run: null }];
  expect(samples.map((row) => streamingWorkloads([member], [], [], [row])?.ledger[0].display)).toEqual([
    'pause-pending', 'restore-pending', 'inspect-failure', 'inspect-legacy', 'unknown',
    'pause-recorded', 'unknown', 'preview', 'unknown',
  ]);
});

it('does not present contradictory identities or duplicate keys as recorded pauses', () => {
  const record = { ...stop, status: 'FROZEN', dry_run: false };
  const result = streamingWorkloads([member], [], [], [record, record]);
  expect(result?.ledger.map((r) => r.display)).toEqual(['unknown', 'unknown']);
  expect(streamingWorkloads([member], [], [], [{ ...record, ledger_key: 'wrong' }])?.ledger[0].display).toBe('unknown');
});

it('W03 intersects schema actions and PO records with each member schema, never the whole catalog', () => {
  const { decision, inputs } = fixture('W03');
  expect(decision).toBe('REFUSED');
  const members = inputs.schemas.map((schema) => ({ ...member, schema, full_name: `c.${schema}.t` }));
  const po = { ...inputs.ledger, full_name: null, plan_run_id: null, wave_id: null };
  const ledger = [po, { ...po, schema: 'other' }, { ...po, catalog: 'other' }];
  const actions = [...ledger, { ...po, schema: 'b' }].map((row) => ({ ...row, action_kind: 'UNFREEZE_COMPACTION' }));
  const result = streamingWorkloads(members, [], actions, ledger);
  expect(result?.actions.map((row) => row.schema)).toEqual(['a', 'b']);
  expect(result?.ledger.map((row) => row.schema)).toEqual(['a']);
});

it('W04 preserves separate writer, maintenance, stream and pipeline obligations with a shared ID', () => {
  const { decision, inputs } = fixture('W04');
  expect(decision).toBe('SERIAL');
  const id = inputs.writers[0].entity_id;
  const actions = ['FREEZE_COMPACTION', 'STOP_WRITER_JOB', 'RESTART_WRITER_JOB', 'RESTART_STREAM']
    .map((action_kind) => ({ ...open, action_kind, target_id: id }));
  const ledger = ['PAUSE_JOB', 'PAUSE_WRITER_JOB', 'STOP_STREAM_JOB', 'STOP_PIPELINE']
    .map((op_kind) => ({ ...stop, target_id: id, target_kind: op_kind === 'STOP_PIPELINE' ? 'PIPELINE' : 'JOB',
      op_kind, ledger_key: `${op_kind}|c.a.t|${id}`, status: 'FROZEN', dry_run: false, prior_pause_status: 'PAUSED' }));
  const result = streamingWorkloads([member], [], actions, ledger);
  expect(result?.actions).toEqual(actions);
  expect(result?.ledger).toEqual(ledger.map((row) => ({ ...row, display: 'pause-recorded' })));
});

it('keeps unidentified readers and writers separate from identified records on current tables', () => {
  const stream = { full_name: member.full_name, type: 'DLT', role: 'READ', job_or_pipeline_id: 'p' };
  const rows = [stream, { ...stream, job_or_pipeline_id: null }, { ...stream, role: 'WRITE', type: 'UNKNOWN' },
    { ...stream, job_or_pipeline_id: '  ' }, { ...stream, full_name: 'c.a.unrelated' }];
  const result = streamingWorkloads([member], rows, [], []);
  expect(result?.streams.map((row) => [row.role, row.manual])).toEqual([
    ['READ', false], ['READ', true], ['WRITE', true], ['READ', true],
  ]);
});
