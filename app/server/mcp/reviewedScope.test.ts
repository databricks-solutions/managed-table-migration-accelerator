import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runPreflight } from './preflight.js';
import { getBulkStatus, liveBulkStatusDeps } from './bulk-status.js';
import { groupRow } from './bulkStatus.testutil.js';
import { runControlQuery } from './read-query.js';
import { reviewBatch, reviewWave } from './reviewedScope.pure.js';

const supports = vi.hoisted(() => vi.fn<(alias: string) => Promise<boolean>>());
vi.mock('../jobs/review-capability.js', () => ({ supportsReviewedJob: supports }));
vi.mock('./read-query.js', async (original) => ({ ...await original<typeof import('./read-query.js')>(), runControlQuery: vi.fn() }));
type Row = Record<string, unknown>;
const fixture = JSON.parse(readFileSync(new URL('../../../backend/src/tests/fixtures/reviewed_scope_cases.json', import.meta.url), 'utf8')) as {
  plan_run_id: string; batch_id: string; expected_batch_digest: string;
  waves: { wave_id: string; bucket: string; members: Row[]; scope_digest: string }[];
};
const { plan_run_id, batch_id, expected_batch_digest, waves } = fixture;
const [active, done] = waves;
const { wave_id, scope_digest } = active;
const target = `wave:${wave_id}`;
const read = vi.mocked(runControlQuery);
const bulk = () => getBulkStatus(liveBulkStatusDeps(), { batch_id }, new Set(['bulk_convert']));

function setup(interrupted = false) {
  const members = waves.flatMap((w) => w.members.map((m): Row => ({
    ...m, wave_id: w.wave_id, bucket: w.bucket, operation_id: null,
    state: !interrupted && m.state === 'CONVERTING' ? 'DRY_RUN_OK' : m.state,
    plan_run_id, current_plan_run_id: plan_run_id, wave_member_count: String(w.members.length),
    producer_evidence_ok: 'true', reader_readiness: m === active.members[0] ? 'UNDECIDED' : 'NONE',
    has_streaming_writer: 'false', blockers: '',
  })));
  const scope = members.slice(0, 2).map((m): Row => ({ ...m, scope_count: '2' }));
  const authority = scope.map((m): Row => ({
    full_name: m.full_name, wave_id, plan_run_id, state: m.state, state_revision: m.state_revision,
    status: 'AUTHORIZED', actor: 'sp', reads_ok: 'true', evaluated_at: '2026-12-13 11:15:55',
    basis: 'TABLE_OWNER', missing_json: '[]', grant_requests_json: '[]', grant_sql_json: '[]',
  }));
  const gates: Row[] = ['COMPACTION_COVERAGE', 'STREAM_STOP_COVERAGE', 'WRITER_STOP_COVERAGE']
    .map((gate_kind) => ({
      wave_id, plan_run_id, gate_kind, evaluation_id: `id-${gate_kind}`, evaluated_at: '2026-12-13T01:00:00Z',
      source: '03_dry_run', job_run_id: null, verdict: 'PASS', passed: 'true', item_count: '0', notes: null,
    }));
  const plans: Row[] = [{ plan_run_id }];
  const groups = waves.map((w, i) => groupRow({
    batch_disposition: interrupted ? 'REVIEW' : 'ACTIVE', batch_next_step: interrupted ? null : 'bulk_convert',
    batch_rollup: interrupted ? 'BLOCKED' : 'IN_PROGRESS', batch_started: 'true',
    batch_recommended: interrupted ? 'false' : 'true',
    batch_remaining_reasons: interrupted ? 'Inspect CONVERTING.' : '',
    wave_id: w.wave_id, batch_id, plan_run_id, wave_order: String(i + 1), group_count: '2', plan_wave_count: '2',
    table_count: String(w.members.length), total_tables: String(w.members.length),
    wave_state: i ? 'DONE' : interrupted ? 'IN_PROGRESS' : 'READY', fully_migrated: i ? 'true' : 'false', rolled_back: '0',
    dry_run_ok: i ? '0' : interrupted ? '1' : '2', converting: !i && interrupted ? '1' : '0', validated: i ? '1' : '0',
    open_pre_convert_auto: '0', open_pre_convert_manual: '0', open_pre_convert_lease_unverified: '0',
    readers_undecided: i ? '0' : '1', readers_fgac_required: '0',
  }));
  const batchMembers = members.map((r): Row => ({ ...r, batch_id, batch_member_count: '3' }));
  const queue: Row[] = [];
  const blockers: Row[] = [];
  // The independent wave_status proof for the pinned active wave. Counts match
  // the input state; a test that changes the state patches this row explicitly.
  const status: Row[] = [{
    plan_run_id, wave_id, group_key: 'c.a', bucket: active.bucket, schema_count: '1', wave_schema: 'a',
    total_tables: '2', remaining_tables: '2', dropped: '0', dry_run_ok: interrupted ? '1' : '2',
    converting: interrupted ? '1' : '0', converted: '0', converted_external: '0', validated: '0', cleaned: '0',
    blocked: '0', rolled_back: '0', rolling_back: '0', claimed: '0', flags_outranking: '0', open_pre_convert: '0',
    plan_stale: 'false', membership_complete: 'true', fully_migrated: 'false',
    wave_state: interrupted ? 'IN_PROGRESS' : 'READY',
  }];
  function query(name: string, extra?: Record<string, string>) {
    switch (name) {
      case 'wave_plan_status':
        return extra?.scope_plan_run_id === plan_run_id && extra?.scope_wave_id === wave_id ? status : [];
      case 'current_plan': return plans;
      case 'wave_parallel_groups': return groups;
      case 'preflight_scope': return extra?.scope_batch_id ? batchMembers : scope;
      case 'convert_authority_for_wave': return extra?.wave_id === wave_id ? authority : [];
      case 'wave_gate_latest': return gates;
      case 'wave_members': return members.slice(0, 2);
      case 'action_queue_open': return queue;
      case 'blocked_and_review': return blockers;
      default: return [];
    }
  }
  read.mockReset().mockImplementation((name, extra) => Promise.resolve(query(name, extra)));
  return { scope, authority, gates, groups, plans, batchMembers, queue, blockers, status };
}

beforeEach(() => {
  supports.mockReset().mockResolvedValue(true);
});

describe('S01/S02 reviewed wave', () => {
  it('keeps the shared UTF-8 review and pending subset but requires inspection for CONVERTING', async () => {
    setup(true);
    const out = await runPreflight(target);
    const members = [...active.members].reverse();
    expect(out).toMatchObject({
      plan_run_id, wave_id, scope_digest, bucket: 'normal', members, actionable_members: members,
      verdict: 'BLOCKED', next_step: null, then: [],
    });
    expect(out.recommendation).toMatch(/inspect.*CONVERTING|CONVERTING.*inspect/i);
    expect(out.do_not.join(' ')).toMatch(/external readers/);
  });
  it('echoes exactly the reviewed input without a second membership read once all pending members are dispatchable', async () => {
    setup();
    const out = await runPreflight(target);
    expect(out.verdict).toBe('READY_TO_CONVERT');
    expect(out.scope_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(out.scope_digest).not.toBe(scope_digest);
    expect(out.next_step?.args).toEqual({
      wave_ids: wave_id, expected_plan_run_id: plan_run_id, expected_scope_digest: out.scope_digest,
      confirm_compaction_paused: true, confirm: true,
    });
    expect(out.do_not.join(' ')).toMatch(/external readers/);
    expect(out.do_not.join(' ')).toContain('confirm_vacuum_window');
    expect(read.mock.calls.filter(([name]) => name === 'preflight_scope' || name === 'wave_members')).toHaveLength(1);
    expect(supports).toHaveBeenCalledWith('convert');
  });
  it('binds same-size substitutions and revisions without JS number rounding', async () => {
    const { scope, authority } = setup();
    scope[0].state_revision = authority[0].state_revision = '9007199254740992';
    const first = await runPreflight(target);
    scope[0].full_name = authority[0].full_name = 'c.a.other';
    const second = await runPreflight(target);
    expect(new Set([scope_digest, first.scope_digest, second.scope_digest]).size).toBe(3);
    expect(second.members).toContainEqual(expect.objectContaining({ full_name: 'c.a.other' }));
  });
  it('shows the whole wave but not migrated members in the actionable subset', async () => {
    const { scope, authority, status } = setup();
    scope[1].state = 'CONVERTED';
    Object.assign(status[0], { dry_run_ok: '1', converted: '1', remaining_tables: '1', wave_state: 'IN_PROGRESS' });
    authority.pop();
    const out = await runPreflight(target);
    expect(out.members).toHaveLength(2);
    expect(out.actionable_members).toEqual([active.members[0]]);
    expect(out.scope_digest).not.toBe(scope_digest);
  });
  it('keeps all-migrated membership visible but blocks without a finish publication', async () => {
    const { scope, gates, authority, status } = setup();
    scope.forEach((r) => { r.state = 'VALIDATED'; });
    Object.assign(status[0], { dry_run_ok: '0', validated: '2', remaining_tables: '0', fully_migrated: 'true', wave_state: 'DONE' });
    gates.length = authority.length = 0;
    expect(await runPreflight(target)).toMatchObject({
      verdict: 'BLOCKED', next_step: null, then: [], actionable_members: [], members: [{ state: 'VALIDATED' }, { state: 'VALIDATED' }],
    });
  });
  it.each([
    ['missing', (s: Row[]) => { s.length = 0; }],
    ['duplicate', (s: Row[]) => { s.push({ ...s[0] }); }],
    ['miscounted', (s: Row[]) => { s[0].dry_run_ok = '1'; }],
    ['incomplete', (s: Row[]) => { s[0].membership_complete = 'false'; }],
  ])('withholds the digest and advice on a %s wave status proof', async (_kind, patch) => {
    const { status } = setup();
    patch(status);
    const out = await runPreflight(target);
    expect(out.verdict).not.toBe('READY_TO_CONVERT');
    expect(out.next_step).toBeNull();
    expect(out.scope_digest ?? null).toBeNull();
  });
  it('does not expand an unknown wave into an unscoped profiler suggestion', async () => {
    const { scope } = setup();
    scope.length = 0;
    expect(await runPreflight(target)).toMatchObject({ verdict: 'BLOCKED', next_step: null });
  });
  it('requires an explicit wave request when a whole schema happens to be streaming', async () => {
    const { scope, gates, status } = setup();
    for (const m of scope) m.bucket = 'streaming';
    status[0].bucket = 'streaming';
    expect((await runPreflight('c.a')).next_step).toBeNull();
    expect((await runPreflight(target)).next_step?.args.wave_ids).toBe(wave_id);
    Object.assign(gates[1], { verdict: 'FAIL', passed: 'false' });
    expect((await runPreflight('c.a')).next_step).toBeNull();
    expect((await runPreflight(target)).verdict).toBe('NEEDS_STREAM_STOP');
  });
  it('does not route an excluded live stream through an old normal wave or a schema freeze', async () => {
    const { scope, gates } = setup();
    scope[0].has_streaming_writer = 'true';
    expect((await runPreflight(target)).next_step).toBeNull();
    Object.assign(gates[1], { verdict: 'FAIL', passed: 'false' });
    expect((await runPreflight('c.a')).next_step).toBeNull();
  });
  it('identifies an unresolved owner even when the busy table has no actionable state', async () => {
    const { scope } = setup();
    scope.forEach((r) => { r.operation_id = 'claim'; r.state = 'ROLLING_BACK'; });
    const out = await runPreflight(target);
    expect(out.why).toMatch(/operation/i);
    expect(out.next_step).toBeNull();
  });
  it('does not ignore a blocker discovered on the later scoped read', async () => {
    const { scope, blockers } = setup();
    blockers.push({ full_name: scope[0].full_name, review_count: '1', eligibility: 'BLOCKED', blocker_code: 'path_access' });
    expect((await runPreflight(target)).next_step).toBeNull();
  });
  it('never passes an open blocking ownership action merely because it is not yet IN_PROGRESS', async () => {
    const { queue, scope } = setup();
    queue.push({ review_count: '1', action_kind: 'LEASE_OWNERSHIP', phase: 'PRE_CONVERT', blocking: true,
      full_name: scope[0].full_name, status: 'OPEN' });
    expect((await runPreflight(target)).next_step).toBeNull();
  });
  it('keeps H2 sources and reader warnings visible when review capability is absent', async () => {
    setup();
    supports.mockResolvedValue(false);
    const out = await runPreflight(target);
    expect(out.do_not.join(' ')).toMatch(/03_dry_run/);
    expect(out.do_not.join(' ')).toMatch(/external readers/);
  });
  it('does not drop a known permission gap when a sibling has no verdict', async () => {
    const { authority } = setup();
    authority[0].status = 'NEEDS_GRANT';
    authority[0].reason = 'Missing SELECT';
    authority.pop();
    const out = await runPreflight(target);
    expect(out.next_step).toBeNull();
    expect(out.impacts?.authority).toMatchObject({ not_authorized: 2, unevaluated: 1, counts: { NEEDS_GRANT: 1 } });
    expect(out.impacts?.authority.tables).toContainEqual(expect.objectContaining({ reason: 'Missing SELECT' }));
  });
  it('preserves an advisory writer and a non-blocking action in an exact review', async () => {
    const { queue, scope, status } = setup();
    queue.push({ review_count: '1', action_key: 'k', phase: 'PRE_CONVERT', action_kind: 'STOP_STREAM',
      full_name: scope[0].full_name, status: 'OPEN', blocking: 'false' });
    // wave_status counts every open PRE_CONVERT action, blocking or not.
    Object.assign(status[0], { open_pre_convert: '1', wave_state: 'AWAITING_ACTIONS' });
    const run = read.getMockImplementation()!;
    read.mockImplementation((name, extra) => name === 'writer_sources'
      ? Promise.resolve([{ review_count: '1', full_name: scope[0].full_name, writer_class: 'NOTEBOOK' }]) : run(name, extra));
    const out = await runPreflight(target);
    expect(out.verdict).toBe('READY_TO_CONVERT');
    expect(out.suggestions?.join(' ')).toMatch(/ad-hoc/);
    expect(out.impacts?.freeze.will_freeze.streams).toHaveLength(1);
  });
  it('does not clear a duplicate open action as nonblocking', async () => {
    const { queue, scope } = setup();
    queue.push(...Array<Row>(2).fill({ review_count: '2', action_key: 'k', phase: 'PRE_CONVERT',
      action_kind: 'STOP_STREAM', full_name: scope[0].full_name, status: 'OPEN', blocking: 'false' }));
    expect((await runPreflight(target)).next_step).toBeNull();
  });
  it.each([
    { plan_run_id: 'plan_B' }, { current_plan_run_id: null }, { current_plan_run_id: 'plan_B' },
    { wave_id: 'other' }, { bucket: 'unsupported' }, { bucket: 'streaming' }, { scope_count: null },
    { wave_member_count: '3' }, { wave_member_count: undefined }, { full_name: '  ' }, { full_name: 'a..b' },
    { eligibility: 'UNKNOWN' }, { state: 'NEW' }, { operation_id: 'claim' }, { operation_id: undefined },
    { state_revision: '01' }, { state_revision: '9223372036854775808' }, { state_revision: 4 },
    { state_revision: undefined }, { state_revision: '-1' }, { producer_evidence_ok: null },
  ])('never proposes a partial or malformed review %j', async (over) => {
    const { scope } = setup();
    Object.assign(scope[0], over);
    const out = await runPreflight(target);
    expect(out.verdict).not.toBe('READY_TO_CONVERT');
    expect(out.next_step).toBeNull();
    expect(out.scope_digest).toBeUndefined();
  });
  it.each(['duplicate', 'absent', 'wrong actor', 'unreadable', 'wrong plan', 'stale', 'incomplete', 'contradictory'])(
    'rejects %s authority without saying the identity is authorized', async (kind) => {
      const { authority } = setup();
      if (kind === 'duplicate') authority.push(authority[1]);
      if (kind === 'absent') authority.pop();
      if (kind === 'wrong actor') authority[1].actor = 'other';
      if (kind === 'unreadable') authority[1].reads_ok = false;
      if (kind === 'wrong plan') authority[1].plan_run_id = 'plan_B';
      if (kind === 'stale') authority[1].state_revision = '42';
      if (kind === 'incomplete') authority[1].basis = null;
      if (kind === 'contradictory') authority[1].missing_json = '["SELECT"]';
      const out = await runPreflight(target);
      expect(out.verdict).not.toBe('READY_TO_CONVERT');
      expect(out.next_step).toBeNull();
      expect(out.impacts?.lease.run_as_owns).toBe(false);
    },
  );
  it.each(['duplicate', 'capped', 'queue cap', 'open action', 'ambiguous coverage', 'CSV selector'])(
    'withholds conversion for %s', async (kind) => {
      const { scope, gates, queue } = setup();
      if (kind === 'duplicate') scope[1] = scope[0];
      if (kind === 'capped') scope.push(...Array<Row>(498).fill(scope[0]));
      if (kind === 'queue cap') queue.push(...Array<Row>(500).fill({ phase: 'POST_CONVERT' }));
      if (kind === 'open action') queue.push({ phase: 'PRE_CONVERT', full_name: scope[1].full_name, blocking: true });
      if (kind === 'ambiguous coverage') gates.push({ ...gates[0], evaluation_id: 'another', verdict: 'UNKNOWN' });
      const out = await runPreflight(kind === 'CSV selector' ? `${target},other` : target);
      expect(out.verdict).not.toBe('READY_TO_CONVERT');
      expect(out.next_step).toBeNull();
    },
  );
  it('keeps table blast radius advisory without widening a table request', async () => {
    const { scope } = setup();
    scope.pop();
    scope[0].scope_count = '1';
    const out = await runPreflight(String(scope[0].full_name));
    expect(out.blast_radius?.also_converts).toEqual([active.members[1].full_name]);
    expect(out.verdict).not.toBe('READY_TO_CONVERT');
    expect(out.next_step).toBeNull();
    expect(out.why).toContain(target);
  });
  it('a legacy per-wave bulk preview cannot propose either conversion', async () => {
    setup();
    const out = await runPreflight(target, 'bulk_convert');
    expect(out.impacts?.authority.total).toBe(2);
    expect(out.verdict).not.toBe('READY_TO_CONVERT');
    expect(out.next_step).toBeNull();
  });
  it.each(['old job', 'unreadable'])('no digest or readiness on %s capability', async (kind) => {
    setup();
    if (kind === 'old job') supports.mockResolvedValue(false);
    else supports.mockRejectedValue(new Error('unknown version'));
    const out = await runPreflight(target);
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null });
    expect(out.scope_digest).toBeUndefined();
    expect(out.why).toMatch(/job/i);
    const status = await bulk();
    expect(status.next_step).toBeNull();
    expect(status.batch_digest).toBeUndefined();
    expect(status.batches[0]?.next_step).toBeNull();
  });
});

describe('S02 reviewed batch', () => {
  it('binds every member including an already migrated wave and an interrupted table without offering resume', async () => {
    setup(true);
    const out = await bulk();
    expect(out).toMatchObject({
      plan_run_id, batch_id, batch_digest: expected_batch_digest,
      waves: [
        { wave_id: done.wave_id, scope_digest: done.scope_digest, members: done.members, actionable_members: [] },
        { wave_id, scope_digest, members: [...active.members].reverse(), actionable_members: [...active.members].reverse() },
      ],
    });
    expect(out.next_step).toBeNull();
    expect(out.recommendation).toMatch(/inspect.*CONVERTING|CONVERTING.*inspect/i);
    expect(out.batches[0]).toMatchObject({ resume_convert: false, next_step: null, ready_count: null });
    expect(out.do_not.join(' ')).toMatch(/external readers/);
  });
  it('pins the ledger read and proposes only a complete batch with dispatchable pending tables', async () => {
    const { groups } = setup();
    groups.forEach((g) => Object.assign(g, { group_count: '601', plan_wave_count: '601' }));
    const out = await bulk();
    expect(read).toHaveBeenCalledWith('wave_parallel_groups', { scope_plan_run_id: plan_run_id, scope_batch_id: batch_id });
    expect(read).toHaveBeenCalledWith('freeze_ledger_open', expect.objectContaining({
      scope_plan_run_id: plan_run_id, scope_batch_id: batch_id,
    }));
    expect(out.batch_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(out.batch_digest).not.toBe(expected_batch_digest);
    expect(out.next_step?.args).toEqual({ plan_run_id, batch_id, expected_batch_digest: out.batch_digest, confirm_compaction_paused: true });
    expect(out.do_not.join(' ')).toContain('confirm_vacuum_window');
    expect(out.do_not.join(' ')).toMatch(/external readers/);
    expect(supports).toHaveBeenCalledWith('bulk_convert');
    expect(read.mock.calls.filter(([name]) => name === 'preflight_scope')).toHaveLength(1);
  });
  it('reviews the default 4 × 300 batch, including every member and scoped action', async () => {
    const { groups, batchMembers, gates, authority } = setup();
    const groupRows = Array.from({ length: 4 }, (_, i) => ({
      ...groups[0], wave_id: `w${i}`, group_key: `c.s${i}`, parallel_degree: '4', group_count: '4', plan_wave_count: '4',
      table_count: '300', total_tables: '300', dry_run_ok: '300', readers_undecided: '0',
    }));
    const members = groupRows.flatMap((g) => Array.from({ length: 300 }, (_, i) => ({
      ...batchMembers[0], wave_id: g.wave_id, full_name: `${g.group_key}.t${i}`, reader_readiness: 'NONE',
      batch_member_count: '1200', wave_member_count: '300',
    })));
    const run = read.getMockImplementation()!;
    read.mockImplementation((name, extra) => {
      if (name === 'wave_parallel_groups') return Promise.resolve(groupRows);
      if (name === 'preflight_scope') return Promise.resolve(members);
      if (name === 'wave_gate_latest') return Promise.resolve(gates.map((g) => ({ ...g, wave_id: extra?.scope_wave_id })));
      if (name === 'convert_authority_for_wave') return Promise.resolve(members.filter((m) => m.wave_id === extra?.wave_id)
        .map((m) => ({ ...authority[0], wave_id: m.wave_id, full_name: m.full_name })));
      if (name === 'action_queue_open') return Promise.resolve(Array.from({ length: 600 }, (_, i) => ({
        review_count: '600', action_key: `action${i}`, action_kind: 'RESTART_STREAM', phase: 'POST_CONVERT', status: 'OPEN',
      })));
      return run(name, extra);
    });
    const out = await bulk();
    expect(out.notes).toEqual([]);
    expect(out.waves?.flatMap((w) => w.members)).toHaveLength(1200);
    expect(out.next_step?.args.expected_batch_digest).toEqual(out.batch_digest);
    expect(out.next_step?.tool).toBe('mtm_bulk_convert');
    members.pop();
    expect((await bulk()).batch_digest).toBeUndefined();
  });
  it('accepts an explicitly selected serial streaming singleton only, never an automatic or widened selection', async () => {
    const { groups, batchMembers } = setup();
    groups.pop();
    Object.assign(groups[0], { bucket: 'streaming', parallel_degree: '1', blocked_from_parallel: 'true',
      group_count: '1', plan_wave_count: '1', batch_explicit_start: 'true', batch_recommended: 'false',
      batch_started: 'false', batch_rollup: 'READY' });
    batchMembers.pop();
    batchMembers.forEach((m) => Object.assign(m, { bucket: 'streaming', batch_member_count: '2', has_streaming_writer: 'true' }));
    const auto = await getBulkStatus(liveBulkStatusDeps(), {}, new Set());
    expect(auto.serial_waves).toHaveLength(1);
    expect(auto.next_step).toBeNull();
    expect(auto.batch_digest).toBeUndefined();
    const explicit = await bulk();
    expect(explicit.waves).toMatchObject([{ wave_id, bucket: 'streaming' }]);
    expect(explicit.next_step?.args).toEqual({
      plan_run_id, batch_id, expected_batch_digest: explicit.batch_digest, confirm_compaction_paused: true,
    });
    groups[0].blocked_from_parallel = 'false';
    expect((await bulk()).next_step).toBeNull();
  });
  it('shows inspection guidance without routing an interrupted serial wave by default', async () => {
    const { groups } = setup(true);
    groups.pop();
    Object.assign(groups[0], { bucket: 'streaming', parallel_degree: '1', blocked_from_parallel: 'true', group_count: '1', plan_wave_count: '1' });
    const auto = await getBulkStatus(liveBulkStatusDeps(), {}, new Set());
    expect(auto.recommendation).toMatch(/inspect.*CONVERTING|CONVERTING.*inspect/i);
    expect(auto.next_step).toBeNull();
    expect(auto.batches).toMatchObject([{ disposition: 'REVIEW', next_step: null, resume_convert: false }]);
    expect(read.mock.calls.some(([name]) => name === 'preflight_scope')).toBe(false);
  });
  it('mirrors Python for mixed tiers, streaming isolation and fully migrated snapshots', () => {
    const { batchMembers } = setup();
    const wave = reviewWave(plan_run_id, wave_id, batchMembers.slice(0, 2))!;
    const migrated = reviewWave(plan_run_id, done.wave_id, batchMembers.slice(2))!;
    const serial = { ...wave, bucket: 'streaming' };
    expect(reviewBatch(plan_run_id, batch_id, [serial])?.waves).toHaveLength(1);
    expect(reviewBatch(plan_run_id, batch_id, [migrated])?.waves).toHaveLength(1);
    expect(reviewBatch(plan_run_id, batch_id, [serial, { ...migrated, bucket: 'streaming' }])).toBeNull();
    expect(reviewBatch(plan_run_id, batch_id, [wave, { ...migrated, bucket: 'pilot' }])).toBeNull();
  });
  it('matches Python batch_snapshot for UTF-8 wave ordering and signed BIGINT maximum', () => {
    const snapshots = ['𐀀', '\uf900'].map((id) => reviewWave('p', id, [{
      wave_id: id, plan_run_id: 'p', current_plan_run_id: 'p', bucket: 'normal', wave_member_count: '1',
      full_name: `c.s.${id}`, operation_id: null, state: 'DRY_RUN_OK', eligibility: 'ELIGIBLE',
      state_revision: '9223372036854775807',
    }])!);
    expect(reviewBatch('p', 'b', snapshots)?.batch_digest)
      .toBe('7f9a759436e4641194aeb28c819dab0ff03a0ec6d186b8b1e117d829fc6cdd08');
  });
  it.each([
    'mixed plan', 'group cap', 'missing wave', 'missing count', 'wrong count', 'missing status', 'wrong group',
    'missing member', 'owner', 'duplicate wave', 'extra group', 'gate gap', 'authority gap', 'ledger cap',
    'missing producer', 'conflicting reader count', 'group generation drift', 'wrong status', 'unknown status',
    'invalid migrated flag', 'unverified action', 'streaming drift', 'missing ledger count',
  ])('no convert recommendation on %s', async (kind) => {
    const { plans, batchMembers, groups, gates, authority } = setup();
    if (kind === 'mixed plan') plans.push({ plan_run_id: 'other' });
    if (kind === 'group cap') groups.push(...Array<Row>(498).fill(groups[0]));
    if (kind === 'missing wave') groups.pop();
    if (kind === 'missing count') groups[0].open_lease = null;
    if (kind === 'wrong count') groups[1].total_tables = '4';
    if (kind === 'missing status') groups[0].wave_state = null;
    if (kind === 'wrong group') batchMembers[1].batch_id = 'another';
    if (kind === 'missing member') batchMembers.pop();
    if (kind === 'owner') batchMembers[2].operation_id = 'unresolved';
    if (kind === 'duplicate wave') groups[1].wave_id = wave_id;
    if (kind === 'extra group') groups.push({ ...groups[0], batch_id: 'other' });
    if (kind === 'gate gap') gates.pop();
    if (kind === 'authority gap') authority.pop();
    if (kind === 'ledger cap') {
      const run = read.getMockImplementation()!;
      read.mockImplementation((name, extra) => name === 'freeze_ledger_open' ? Promise.resolve(Array<Row>(500).fill({})) : run(name, extra));
    }
    if (kind === 'missing producer') batchMembers[0].producer_evidence_ok = null;
    if (kind === 'conflicting reader count') groups[0].readers_undecided = '0';
    if (kind === 'group generation drift') groups[1].plan_run_id = 'other';
    if (kind === 'wrong status') groups[0].wave_state = 'IN_PROGRESS';
    if (kind === 'unknown status') groups[0].wave_state = 'UNKNOWN';
    if (kind === 'invalid migrated flag') groups[0].fully_migrated = 'true';
    if (kind === 'unverified action') groups[0].open_pre_convert_lease_unverified = '1';
    if (kind === 'streaming drift') batchMembers[0].has_streaming_writer = 'true';
    if (kind === 'missing ledger count') {
      const run = read.getMockImplementation()!;
      read.mockImplementation((name, extra) => name === 'freeze_ledger_open'
        ? Promise.resolve([{ wave_id, plan_run_id, status: 'FROZEN', dry_run: 'false' }]) : run(name, extra));
    }
    const out = await bulk();
    expect(out.next_step).toBeNull();
    expect(out.batch_digest).toBeUndefined();
    expect(out.batches.some((r) => r.rollup === 'READY' || r.next_step === 'bulk_convert')).toBe(false);
  });
});
