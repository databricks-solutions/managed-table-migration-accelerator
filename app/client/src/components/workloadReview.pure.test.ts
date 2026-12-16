import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { member, waveFixture } from '../lib/reviewWave.testutil';
import { batchFixture } from '../pages/bulk/batchReview.testutil';
import {
  reviewWaves, reviewMembers, reviewWorkloads, workloadIntent, workloadPin,
} from './workloadReview.pure';

const cases = JSON.parse(readFileSync(
  new URL('../../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url), 'utf8',
)) as { id: string; inputs: Record<string, unknown>; forbidden_effects: string[] }[];
const scenario = (id: string) => cases.find((c) => c.id === id)!;
const wave = { plan_run_id: 'p', wave_id: 'w', confirm_execute: true };
const batch = { plan_run_id: 'p1', batch_id: 'b1', confirm_execute: true };
const pause = workloadPin('freeze', wave)!;
const restore = workloadPin('unfreeze_verify', wave)!;
const bulk = workloadPin('bulk_freeze', batch)!;
const { current, summaries, members } = waveFixture();
const writer = {
  scope_catalog: 'c', scope_schema: 's', full_name: 'c.s.t', entity_kind: 'WRITER_JOB', entity_id: '42',
  entity_name: 'Night load', op_kind: 'PAUSE_WRITER_JOB', safety_class: 'SAFE_WINDOW', has_open_freeze_action: true,
};
const target = { catalog: 'c', schema: 's', scope: 'TABLE', full_name: 'c.s.t', target_kind: 'JOB', target_id: '42' };
const action = {
  ...target, action_key: 'STOP_WRITER_JOB|c.s.t|42', action_kind: 'STOP_WRITER_JOB',
  phase: 'PRE_CONVERT', status: 'OPEN', plan_run_id: null, wave_id: null,
};
const post = {
  ...action, phase: 'POST_CONVERT', action_kind: 'RESTART_WRITER_JOB', action_key: 'RESTART_WRITER_JOB|c.s.t|42',
};
const recorded = {
  ...target, ledger_key: 'PAUSE_WRITER_JOB|c.s.t|42', action_key: action.action_key,
  op_kind: 'PAUSE_WRITER_JOB', status: 'FROZEN', dry_run: false, plan_run_id: 'old', wave_id: 'w',
  prior_pause_status: 'PAUSED', freeze_run_id: 'previous', updated_at: '2026-12-01 10:00:00',
};
const preview = { ...recorded, status: 'PLANNED', dry_run: true };
const po = {
  ...action, scope: 'SCHEMA', full_name: null, target_kind: 'NONE', target_id: null,
  action_kind: 'FREEZE_COMPACTION', action_key: 'FREEZE_COMPACTION|c.s|-',
};
const planPO = { ...writer, entity_kind: 'PO', entity_id: null, entity_name: null, op_kind: 'DISABLE_PO', safety_class: 'WONT_RUN' };
const review = () => reviewWorkloads(pause, members, [action, post], [], [[writer]]);

it('guards only confirmed executions and requires a single exact plan pin, never a schema or override', () => {
  for (const alias of ['freeze', 'unfreeze_verify', 'bulk_freeze', 'bulk_unfreeze']) {
    const params = alias.startsWith('bulk') ? batch : wave;
    expect(workloadPin(alias, { ...params, confirm_execute: false })).toBeUndefined();
    expect(workloadPin(alias, params)).toBeTruthy();
    for (const invalid of [{ ...params, plan_run_id: ' p' }, { ...params, confirm_maintenance_workspace: 'x' },
      { ...params, target_schema: 'c.s' }, { ...wave, ...batch }, { target_schema: 'c.s', confirm_execute: true }]) {
      expect(workloadPin(alias, invalid)).toBeNull();
    }
  }
  expect(workloadPin('lease_ownership', wave)).toBeUndefined();
});

it('checks the current generation, exact summaries and complete idle members before resolving any schema', () => {
  expect(reviewWaves(pause, current, summaries)).toEqual(summaries);
  expect(reviewWaves(pause, [{ plan_run_id: 'new' }], summaries)).toBeNull();
  expect(reviewWaves(pause, current, [...summaries, ...summaries])).toBeNull();
  for (const bad of [{ membership_complete: false }, { claimed: '1' }, { plan_stale: true }]) {
    expect(reviewWaves(pause, current, [{ ...summaries[0], ...bad }])).toBeNull();
  }
  expect(reviewMembers(summaries, [members])).toEqual(members);
  for (const bad of [{ wave_id: 'other' }, { plan_run_id: 'old' }, { operation_id: 'owned' }, { state: 'CONVERTING' },
    { wave_member_count: '2' }, { wave_member_count: '' }, { full_name: 'c.bad.t' }]) {
    expect(reviewMembers(summaries, [[{ ...members[0], ...bad }]])).toBeNull();
  }
  expect(reviewMembers(summaries, [[]])).toBeNull();
});

it('checks the entire bulk decision and each member, including a completed sibling', () => {
  const rows = batchFixture().rows.map((r) => ({ ...r, batch_next_step: 'bulk_freeze', batch_rollup: 'AWAITING_ACTIONS',
    open_pre_convert: 1, open_pre_convert_auto: 1 }));
  const waves = rows.map((r) => ({ ...summaries[0], ...r, remaining_tables: r.dry_run_ok }));
  const plan = [{ plan_run_id: 'p1' }];
  const reads = rows.map((r, i) => [{ ...members[0], plan_run_id: 'p1', wave_id: r.wave_id, bucket: 'normal',
    schema: `s${i + 1}`, full_name: `c.s${i + 1}.t`, state: i === 0 ? 'DRY_RUN_OK' : 'VALIDATED' }]);
  expect(reviewWaves(bulk, plan, waves, rows)).toEqual(waves);
  expect(reviewWaves(bulk, plan, waves, rows.slice(0, 1))).toBeNull();
  expect(reviewWaves(bulk, plan, waves, batchFixture().rows)).toBeNull();
  expect(reviewWaves(bulk, plan, waves.slice(0, 1), rows)).toBeNull();
  expect(reviewWaves(bulk, plan, [{ ...waves[0], validated: 1, dry_run_ok: 0 }, waves[1]], rows)).toBeNull();
  expect(reviewMembers(waves, reads)).toHaveLength(2);
  expect(reviewMembers(waves, reads.slice(0, 1))).toBeNull();
  expect(reviewMembers(waves, [reads[0], []])).toBeNull();
});

it('matches writer actions by exact table, role and namespace, ignoring nullable action pins and preview evidence', () => {
  expect(review().kind).toBe('ready');
  expect(reviewWorkloads(pause, members, [action, post], [preview], [[writer]]).kind).toBe('ready');
  for (const bad of [[], [{ ...writer, op_kind: null }], [{ ...writer, safety_class: 'UNKNOWN' }],
    [{ ...writer, entity_id: '41' }], [{ ...writer, entity_kind: 'STREAM' }], [{ ...writer, has_open_freeze_action: false }],
    [{ ...writer, scope_schema: 'other' }], [{ ...writer, full_name: 'c.s.sibling' }]]) {
    expect(reviewWorkloads(pause, members, [action, post], [], [bad]).kind).toBe('inspect');
  }
  for (const bad of [[], [action, action], [{ ...action, target_kind: 'PIPELINE' }],
    [{ ...action, phase: 'POST_CONVERT' }], [{ ...action, status: 'IN_PROGRESS' }]]) {
    expect(reviewWorkloads(pause, members, bad, [], [[writer]]).kind).toBe('inspect');
  }
});

it('cannot borrow a pipeline pause for an identically numbered job on the same table, or vice versa', () => {
  const stop = { ...action, action_kind: 'STOP_STREAM', action_key: 'STOP_STREAM|c.s.t|42' };
  const restart = { ...post, action_kind: 'RESTART_STREAM', action_key: 'RESTART_STREAM|c.s.t|42' };
  const stream = { ...writer, entity_kind: 'PIPELINE', op_kind: 'STOP_PIPELINE', safety_class: 'DOWNTIME_UNTIL_UNFREEZE' };
  const actual = { ...recorded, action_key: stop.action_key, op_kind: 'STOP_PIPELINE', target_kind: 'PIPELINE',
    ledger_key: 'STOP_PIPELINE|c.s.t|42' };
  expect(reviewWorkloads(pause, members, [stop], [], [[stream]]).kind).toBe('inspect');
  expect(reviewWorkloads(pause, members, [{ ...stop, target_kind: 'PIPELINE' }, restart], [], [[stream]]).kind).toBe('inspect');
  expect(reviewWorkloads(restore, members, [restart], [actual], []).kind).toBe('inspect');
  expect(reviewWorkloads(restore, members, [{ ...restart, target_kind: 'PIPELINE' }], [actual], []).kind).toBe('ready');
});

it('does not offer to repeat an already recorded pause or pair an open restart with another workload', () => {
  const done = { ...writer, has_open_freeze_action: false };
  expect(reviewWorkloads(pause, members, [post], [recorded], [[done]]).kind).toBe('inspect');
  const other = { ...post, action_key: 'RESTART_WRITER_JOB|c.s.t|43', target_id: '43' };
  expect(reviewWorkloads(pause, members, [action, other], [], [[writer]]).kind).toBe('inspect');
  // A prior, completed bracket can reopen. Its DONE actions aren't in the open queue.
  expect(reviewWorkloads(pause, members, [], [], [[done]]).kind).toBe('ready');
  // The job can process outstanding work alongside a fully recorded bracket.
  const next = { ...writer, entity_id: '43' };
  const pre = { ...action, action_key: 'STOP_WRITER_JOB|c.s.t|43', target_id: '43' };
  expect(reviewWorkloads(pause, members, [post, other, pre], [recorded], [[done, next]]).kind).toBe('ready');
});

it('excludes unrelated schema obligations before interpreting their status or historical pin', () => {
  const unrelated = { ...recorded, dry_run: null, status: 'FAILED', full_name: 'c.x.t', schema: 'x', target_id: '99' };
  expect(reviewWorkloads(restore, members, [post], [recorded, unrelated], []).kind).toBe('ready');
  expect(reviewWorkloads(restore, members, [post], [{ ...recorded, wave_id: null }], []).kind).toBe('inspect');
  expect(reviewWorkloads(restore, members, [post], [{ ...recorded, plan_run_id: null, wave_id: null }], []).kind).toBe('ready');
});

it('W03: schema-wide changes require a selected active source, never just a sibling or a different schema', () => {
  const sibling = { ...planPO, full_name: 'c.s.sibling' };
  const unrelated = { ...po, schema: 'x', action_key: 'FREEZE_COMPACTION|c.x|-' };
  const result = reviewWorkloads(pause, members, [po, unrelated], [], [[planPO, sibling]]);
  expect(result.kind).toBe('ready');
  expect(result.actions).toHaveLength(1);
  expect(result.plans).toHaveLength(2);
  expect(reviewWorkloads(pause, members, [po], [], [[sibling]]).kind).toBe('inspect');
  const tables = ['a', 'b'].map((schema) => ({ ...members[0], schema, full_name: `c.${schema}.t` }));
  const prior = { ...scenario('W03').inputs.ledger as Record<string, unknown>, full_name: null, action_key: 'FREEZE_COMPACTION|c.a|-' };
  const owed = { ...po, schema: 'b', phase: 'POST_CONVERT', action_kind: 'UNFREEZE_COMPACTION',
    action_key: 'UNFREEZE_COMPACTION|c.b|-' };
  expect(reviewWorkloads(restore, tables, [owed], [prior], []).kind).toBe('inspect');
  expect(reviewWorkloads(restore, tables, [], [prior], []).kind).toBe('ready');
  expect(reviewWorkloads(pause, tables, [], [], [[planPO]]).kind).toBe('inspect');
});

it('W01/W02: preview, pending, legacy, failed or ambiguous effects never permit a speculative restore or repeated pause', () => {
  expect(scenario('W01').forbidden_effects).toContain('mark_frozen');
  expect(reviewWorkloads(restore, members, [post], [preview], []).kind).toBe('inspect');
  for (const patch of [scenario('W02').inputs, { status: 'RESTORE_PENDING' }, { status: 'FAILED' },
    { status: 'LEGACY_FROZEN' }, { status: 'UNKNOWN' }, { dry_run: true }, { dry_run: null }]) {
    const prior = { ...recorded, ...patch };
    expect(reviewWorkloads(restore, members, [post], [prior], []).kind).toBe('inspect');
    expect(reviewWorkloads(pause, members, [action], [prior], [[writer]]).kind).toBe('inspect');
  }
});

it('preserves independently recorded restore obligations across replans without requiring claims or open actions', () => {
  expect(reviewWorkloads(restore, members, [], [recorded], []).kind).toBe('ready');
  expect(reviewWorkloads(restore, members, [post], [recorded], []).kind).toBe('ready');
  expect(reviewWorkloads(restore, members, [post], [], []).kind).toBe('inspect');
  expect(reviewWorkloads(restore, members, [post], [recorded, recorded], []).kind).toBe('inspect');
  const stream = { ...post, action_kind: 'RESTART_STREAM', action_key: 'RESTART_STREAM|c.s.t|42' };
  expect(reviewWorkloads(restore, members, [stream], [recorded], []).kind).toBe('inspect');
  expect(reviewWorkloads(restore, members, [{ ...stream, target_id: null, target_kind: 'NONE',
    action_key: 'RESTART_STREAM|c.s.t|-' }], [], []).kind).toBe('inspect');
  const other = { ...recorded, full_name: 'c.s.b', ledger_key: 'PAUSE_WRITER_JOB|c.s.b|42',
    action_key: 'STOP_WRITER_JOB|c.s.b|42' };
  const two = waveFixture([member, { ...member, full_name: 'c.s.b' }]).members;
  const shared = reviewWorkloads(restore, two, [post], [recorded, other], []);
  expect(shared.kind).toBe('ready');
  expect(shared.records).toHaveLength(2);
  expect(reviewWorkloads(restore, members, [post], [recorded, other], []).kind).toBe('inspect');
});

it('W04: possible cross-wave job sharing requires inspection, not a collision with the pipeline namespace', () => {
  const tables = scenario('W04').inputs.waves as typeof members;
  const row = { ...recorded, schema: 'a', full_name: 'c.a.t', op_kind: 'PAUSE_JOB',
    action_key: 'FREEZE_COMPACTION|c.a.t|42', ledger_key: 'PAUSE_JOB|c.a.t|42' };
  const other = { ...recorded, schema: 'b', full_name: 'c.b.t',
    action_key: 'STOP_WRITER_JOB|c.b.t|42', ledger_key: 'PAUSE_WRITER_JOB|c.b.t|42' };
  const restart = workloadPin('bulk_unfreeze', batch)!;
  expect(reviewWorkloads(restart, tables, [], [row, other], []).kind).toBe('inspect');
  const pipeline = { ...other, target_kind: 'PIPELINE', op_kind: 'STOP_PIPELINE',
    action_key: 'STOP_STREAM|c.b.t|42', ledger_key: 'STOP_PIPELINE|c.b.t|42' };
  expect(reviewWorkloads(restart, tables, [], [row, pipeline], []).kind).toBe('ready');
});

it('consumes consent once and rejects a changed revision, target, failed check and close during the final read', async () => {
  const submit = vi.fn();
  const first = review();
  const intent = workloadIntent();
  const reordered = reviewWorkloads(pause, members, [post, action], [], [[writer]]);
  const check = vi.fn(() => Promise.resolve(reordered));
  await Promise.all([intent.confirm(first, check, submit), intent.confirm(first, check, submit)]);
  expect(check).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
  submit.mockClear();
  for (const next of [
    reviewWorkloads(pause, [{ ...members[0], state_revision: '9007199254740993' }], [action, post], [], [[writer]]),
    reviewWorkloads(pause, members, [action, post], [], [[{ ...writer, entity_name: 'Another' }]]),
    reviewWorkloads(pause, members, [], [], [[]]),
  ]) await workloadIntent().confirm(first, () => Promise.resolve(next), submit);
  await workloadIntent().confirm(first, () => Promise.reject(Error('timeout')), submit);
  const closed = workloadIntent();
  const late = closed.confirm(first, check, submit);
  closed.cancel();
  await late;
  expect(submit).not.toHaveBeenCalled();
});

it('pins what was approved before waiting, even when a query refresh mutates a previously returned row', async () => {
  const submit = vi.fn();
  const rows = members.map((m) => ({ ...m }));
  const shown = reviewWorkloads(pause, rows, [action], [], [[writer]]);
  const reading = workloadIntent().confirm(shown, () => {
    rows[0].state_revision = '4';
    return Promise.resolve(reviewWorkloads(pause, rows, [action], [], [[writer]]));
  }, submit);
  await expect(reading).resolves.toBe(false);
  await expect(workloadIntent().confirm(shown, () => { throw Error('Unavailable'); }, submit)).resolves.toBe(false);
  expect(submit).not.toHaveBeenCalled();
});
