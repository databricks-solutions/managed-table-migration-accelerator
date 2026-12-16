// app/server/mcp/preflight.test.ts
import { describe, expect, it, vi } from 'vitest';
import { supportsReviewedJob } from '../jobs/review-capability.js';
import { activeScopeWaveId, leaseCountScope, PREFLIGHT_ARGS, preflightConvertAlias, preflightScopeSchema, resolvePreflightTarget, resolveTarget, rowsToPreflightInput, runPreflight } from './preflight.js';
import { buildPreflightOutput, conversionPreflight } from './conversionPreflight.pure.js';
import { runControlQuery } from './read-query.js';
import { liveWave, recommendation } from './recommendation.testutil.js';

vi.mock('./read-query.js', async (original) => ({ ...await original<typeof import('./read-query.js')>(), runControlQuery: vi.fn() }));
vi.mock('../jobs/review-capability.js', () => ({ supportsReviewedJob: vi.fn().mockResolvedValue(true) }));

const gate = {
  plan_run_id: 'p1', wave_id: 'wave_03', gate_kind: 'COMPACTION_COVERAGE',
  source: '04_convert', evaluation_id: 'e1', evaluated_at: '2026-12-13T01:00:00Z',
  job_run_id: '123', verdict: 'PASS', passed: 'true', item_count: '0', notes: null,
};
const gap = { ...gate, verdict: 'FAIL', passed: 'false', item_count: '1' };
const previewRows = (source: string) => ['COMPACTION_COVERAGE', 'STREAM_STOP_COVERAGE', 'WRITER_STOP_COVERAGE']
  .map((gate_kind) => ({ ...gate, gate_kind, evaluation_id: `preview-${gate_kind}`, source, job_run_id: null }));
const readyStatus = {
  ...liveWave, wave_id: 'wave_03', group_key: 'cat.sales', schema_count: '1', wave_schema: 'sales',
  total_tables: '1', dropped: '0', dry_run_ok: '1', converted: '0', validated: '0', cleaned: '0',
  converted_external: '0', blocked: '0', rolled_back: '0', remaining_tables: '1', flags_outranking: '0', open_pre_convert: '0',
};
const refusedStatus = { ...readyStatus, wave_state: 'BLOCKED', blocked: '1', dry_run_ok: '0' };

describe('preflight args + alias resolution', () => {
  it('accepts the canonical `target`', () => {
    expect(PREFLIGHT_ARGS.safeParse({ target: 'cat.sales' }).success).toBe(true);
  });
  it('accepts `scope` / `schema` / `table` as aliases (the Genie Code transcript used `scope`)', () => {
    for (const key of ['scope', 'schema', 'table']) {
      expect(PREFLIGHT_ARGS.safeParse({ [key]: 'cat.sales' }).success).toBe(true);
    }
  });
  it('rejects an empty argument set (nothing to preflight)', () => {
    expect(PREFLIGHT_ARGS.safeParse({}).success).toBe(false);
    expect(PREFLIGHT_ARGS.safeParse({ target: 'wave:w', table: 'a.b.c' }).success).toBe(false);
  });
  it('resolvePreflightTarget prefers target, then falls back through the aliases', () => {
    expect(resolvePreflightTarget({ target: 'a.b', scope: 'c.d' })).toBe('a.b');
    expect(resolvePreflightTarget({ scope: 'c.d' })).toBe('c.d');
    expect(resolvePreflightTarget({ schema: 'e.f' })).toBe('e.f');
    expect(resolvePreflightTarget({ table: 'g.h.i' })).toBe('g.h.i');
  });
});

describe('resolveTarget', () => {
  it('treats a 3-part name as a table', () => {
    expect(resolveTarget('cat.sales.orders')).toMatchObject({ resolvedAs: 'table', fullName: 'cat.sales.orders' });
  });
  it('treats a 2-part name as a schema', () => {
    expect(resolveTarget('cat.sales')).toMatchObject({ resolvedAs: 'schema', catalog: 'cat', schema: 'sales' });
  });
  it('treats a `wave:<id>` token as an exact wave scope (case-insensitive, trimmed)', () => {
    expect(resolveTarget('wave:wave_03')).toMatchObject({ resolvedAs: 'wave', waveId: 'wave_03' });
    expect(resolveTarget('WAVE: wave_03 ')).toMatchObject({ resolvedAs: 'wave', waveId: 'wave_03' });
    // A wave id (which may itself contain dots) is not split into catalog/schema.
    expect(resolveTarget('wave:cat.sales#1')).toMatchObject({ resolvedAs: 'wave', waveId: 'cat.sales#1' });
  });
  it('treats an empty `wave:` token as unsupported', () => {
    expect(resolveTarget('wave:').resolvedAs).toBe('unsupported');
    expect(resolveTarget('wave:   ').resolvedAs).toBe('unsupported');
  });
  it('treats "*"/everything as unsupported', () => {
    expect(resolveTarget('*').resolvedAs).toBe('unsupported');
    expect(resolveTarget('everything').resolvedAs).toBe('unsupported');
  });
});

describe('rowsToPreflightInput', () => {
  const scopeRows = [{
    full_name: 'cat.sales.orders', state: 'DRY_RUN_OK', eligibility: 'ELIGIBLE', blockers: '',
    producer_evidence_ok: 'true', wave_member_count: '1', scope_count: '1', current_plan_run_id: 'p1',
    state_revision: '0', operation_id: null,
    has_streaming_writer: 'false', has_path_based_access: 'false', needs_compatibility_mode: 'false',
    is_delta_shared: 'false', convert_window_ready: 'true', wave_id: 'wave_03', plan_run_id: 'p1', bucket: 'normal',
  }];
  function mockReads({ plan = 'p1', queueError = false, members = scopeRows, holds = [], gates = previewRows('03_dry_run'),
    status = [readyStatus], writers = [], authorities, actions = [] }: {
    plan?: string | null; queueError?: boolean; members?: Record<string, unknown>[]; holds?: Record<string, unknown>[];
    gates?: Record<string, unknown>[]; status?: Record<string, unknown>[] | Error; writers?: Record<string, unknown>[];
    authorities?: Record<string, unknown>[]; actions?: Record<string, unknown>[];
  } = {}) {
    return vi.mocked(runControlQuery).mockReset().mockImplementation((name) => {
      if (name === 'preflight_scope') return Promise.resolve(members.map((m) => ({ ...m, plan_run_id: plan })));
      if (name === 'wave_plan_status') return status instanceof Error ? Promise.reject(status) : Promise.resolve(status);
      if (name === 'writer_sources') return Promise.resolve(writers);
      if (name === 'blocked_and_review') return Promise.resolve(holds.map((r) => ({ ...r, review_count: String(holds.length) })));
      if (name === 'convert_authority_for_wave') return Promise.resolve(authorities ?? members.map((m) => ({
        ...m, actor: 'sp', status: 'AUTHORIZED', basis: 'MANAGE_TABLE', reads_ok: 'true',
        missing_json: '[]', grant_requests_json: '[]', grant_sql_json: '[]', evaluated_at: gate.evaluated_at,
      })));
      if (name === 'wave_gate_latest') return Promise.resolve(gates);
      if (name === 'action_queue_open' && queueError) return Promise.reject(new Error('Queue unavailable'));
      if (name === 'action_queue_open') return Promise.resolve(actions);
      return Promise.resolve([]);
    });
  }
  it('requests only the active plan and wave before the statement row cap', async () => {
    const query = mockReads();
    const out = await runPreflight('wave:wave_03');
    expect(query).toHaveBeenCalledWith('wave_gate_latest', { scope_plan_run_id: 'p1', scope_wave_id: 'wave_03' });
    expect(query).toHaveBeenCalledWith('wave_plan_status', { scope_plan_run_id: 'p1', scope_wave_id: 'wave_03' });
    expect(out.verdict).toBe('READY_TO_CONVERT');
  });
  it('does not widen a missing plan pin to the whole estate', async () => {
    const query = mockReads({ plan: null });
    const out = await runPreflight('wave:wave_03');
    expect(query.mock.calls.some(([name]) => name === 'wave_gate_latest')).toBe(false);
    expect(out.verdict).toBe('BLOCKED');
    expect(out.next_step).toBeNull();
  });
  it.each([
    { wave_id: null }, { wave_id: 'another' }, { current_plan_run_id: undefined }, { current_plan_run_id: 'old' },
    { wave_member_count: '2' }, { scope_count: '2' }, { scope_count: '10001' },
  ])('S01: stops an unpinable or clipped explicit target before unscoped reads: %j', async (over) => {
    const query = mockReads({ members: [{ ...scopeRows[0], ...over }], gates: [gap] });
    const out = await runPreflight('wave:wave_03');
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
    expect(out).not.toHaveProperty('scope_digest');
    expect(query.mock.calls.map(([name]) => name)).toEqual(['preflight_scope']);
  });

  it.each([
    { label: 'missing', status: [] },
    { label: 'read failed', status: new Error('Unavailable') },
    { label: 'clipped', status: new Error('Incomplete or truncated wave_plan_status review') },
    { label: 'duplicate', status: [readyStatus, readyStatus] },
    { label: 'ambiguous generation', status: [readyStatus, { ...readyStatus, plan_run_id: 'old' }] },
    { label: 'wrong wave alongside match', status: [{ ...readyStatus, wave_id: 'another' }, readyStatus] },
    ...[
      { membership_complete: undefined }, { membership_complete: null }, { membership_complete: 'false' },
      { membership_complete: false }, { membership_complete: 1 }, { plan_stale: 'true' }, { plan_stale: null },
      { plan_run_id: 'old' }, { wave_id: 'another' }, { bucket: 'streaming' }, { group_key: 'cat.other' },
      { group_key: null }, { claimed: '1' }, { claimed: undefined }, { rolling_back: 1 }, { converting: '1' },
      { total_tables: null }, { total_tables: 2 }, { dropped: 1 }, { dropped: undefined }, { total_tables: 0, dropped: 1 },
      { dry_run_ok: '0', converted: '1' }, { remaining_tables: '0' }, { schema_count: '2' }, { wave_schema: 'other' },
      { fully_migrated: true }, { wave_state: 'DONE' },
    ].map((over) => ({ label: Object.keys(over).join('/') + ' ' + JSON.stringify(over), status: [{ ...readyStatus, ...over }] })),
  ])('S01/S02: $label cannot prove the selected wave, even with verified coverage', async ({ status }) => {
    const writers = [{ full_name: 'cat.sales.orders', entity_id: '1', writer_class: 'SCHEDULED_JOB', review_count: '1' }];
    for (const gates of [previewRows('03_dry_run'), [gap]]) {
      mockReads({ status, gates, writers });
      const out = await runPreflight('wave:wave_03');
      expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
      expect(out.why).toMatch(/wave/i);
      expect(out).not.toHaveProperty('scope_digest');
      expect(out).not.toHaveProperty('actionable_members');
      expect(JSON.stringify(out)).not.toMatch(/mtm_freeze|mtm_convert|target_schema/);
    }
  });
  it('does not act on a clipped detail read even with a complete roster and a coverage gap', async () => {
    mockReads({ gates: [gap], writers: [{ full_name: 'cat.sales.orders', writer_class: 'NOTEBOOK', review_count: '2' }] });
    const out = await runPreflight('wave:wave_03');
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
    expect(out).not.toHaveProperty('scope_digest');
  });
  it.each([null, 'NEEDS_GRANT'])('a matching roster with permission %j still permits a wave-scoped freeze', async (status) => {
    const authorities = [{ ...scopeRows[0], status, actor: status && 'sp', evaluated_at: status && gate.evaluated_at,
      reads_ok: status && 'true', reason: status && 'Missing SELECT' }];
    mockReads({ authorities, gates: [gap] });
    const out = await runPreflight('wave:wave_03');
    expect(out.next_step).toMatchObject({ tool: 'mtm_freeze', args: { wave_id: 'wave_03', plan_run_id: 'p1' } });
    expect(out.next_step?.args).not.toHaveProperty('target_schema');
    expect(out.impacts?.authority).toMatchObject({ not_authorized: 1, unevaluated: status ? 0 : 1 });
    mockReads({ authorities });
    expect((await runPreflight('wave:wave_03')).verdict).toBe(status ? 'NEEDS_PERMISSION' : 'BLOCKED');
  });
  const catalogMembers = ['c.a.t', 'c.b.u'].map((full_name) => ({
    ...scopeRows[0], full_name, scope_count: '2', wave_member_count: '2', wave_order: '4',
  }));
  const catalogStatus = { ...readyStatus, group_key: 'c', schema_count: '2', wave_schema: 'b', wave_order: 4,
    total_tables: '2', remaining_tables: '2', dry_run_ok: '2' };
  it.each([
    { wave_schema: 'z', wave_order: 4, second: '4' },
    { wave_schema: 'b', wave_order: 5, second: '4' },
    { wave_schema: 'b', wave_order: 4, second: '3' },
    { wave_schema: 'b', wave_order: undefined, second: '3' },
    { wave_schema: 'b', wave_order: null, second: '4' },
    { wave_schema: 'b', wave_order: 4, second: null },
  ])('rejects contradictory catalog-grain schema or order %j', async ({ wave_schema, wave_order, second }) => {
    const members = [catalogMembers[0], { ...catalogMembers[1], wave_order: second }];
    mockReads({ members, status: [{ ...catalogStatus, wave_schema, wave_order }] });
    const out = await runPreflight('wave:wave_03');
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
    expect(out).not.toHaveProperty('scope_digest');
  });
  it('compares available orders numerically, without making an absent projection order zero', async () => {
    for (const wave_order of [4, undefined]) {
      mockReads({ members: catalogMembers, status: [{ ...catalogStatus, wave_order }] });
      expect(await runPreflight('wave:wave_03')).toMatchObject({ verdict: 'READY_TO_CONVERT' });
    }
  });
  it('matches the authority roster by exact name, not row order or just count', async () => {
    const authorities = catalogMembers.map((m) => ({ ...m, status: null })).reverse();
    mockReads({ members: catalogMembers, status: [catalogStatus], authorities, gates: [gap] });
    expect((await runPreflight('wave:wave_03')).verdict).toBe('NEEDS_FREEZE');
    mockReads({ members: catalogMembers, status: [catalogStatus], authorities: [authorities[0], authorities[0]], gates: [gap] });
    expect(await runPreflight('wave:wave_03')).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
  });
  it('reconciles only unverified leases, retaining permission routing and non-blocking advisories', async () => {
    const awaiting = { ...readyStatus, open_pre_convert: '1', wave_state: 'AWAITING_ACTIONS' };
    const lease = { full_name: scopeRows[0].full_name, action_kind: 'LEASE_OWNERSHIP', phase: 'PRE_CONVERT',
      status: 'IN_PROGRESS', action_key: 'lease', review_count: '1', blocking: true };
    const clean = { ...awaiting, open_pre_convert_lease_unverified: '0' };
    mockReads({ actions: [lease], status: [{ ...awaiting, open_pre_convert_lease_unverified: '1', open_blocking: '1' }] });
    expect(await runPreflight('wave:wave_03')).toMatchObject({ verdict: 'NEEDS_PERMISSION', impacts: { authority: { unverified: 1 } } });
    mockReads({ actions: [{ ...lease, action_kind: 'STOP_STREAM', status: 'OPEN', blocking: false }], status: [clean] });
    expect((await runPreflight('wave:wave_03')).verdict).toBe('READY_TO_CONVERT');
    mockReads({ actions: [lease], status: [clean] });
    const out = await runPreflight('wave:wave_03');
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
    expect(out).not.toHaveProperty('scope_digest');
  });
  it.each(['BLOCKED', 'CONVERTING'])('retains writer evidence but no executable remediation on %s', async (state) => {
    const members = [{ ...scopeRows[0], state, blockers: state === 'BLOCKED' ? 'recent_vacuum_activity' : '' }];
    const status = state === 'BLOCKED' ? refusedStatus : { ...readyStatus, wave_state: 'IN_PROGRESS', converting: '1', dry_run_ok: '0' };
    const writers = [{ full_name: members[0].full_name, writer_class: 'SCHEDULED_JOB', entity_id: '1', review_count: '1' }];
    mockReads({ members, status: [status], writers });
    const out = await runPreflight('wave:wave_03');
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [], writers: { jobs: [{ job_id: '1' }] } });
    expect(out.why).toContain(state === 'BLOCKED' ? 'recent_vacuum_activity' : 'CONVERTING');
    expect(JSON.stringify(out)).not.toContain('mtm_freeze');
  });
  it('a legacy job cannot turn a malformed converted member into schema profiling', async () => {
    const status = [{ ...readyStatus, converted: '1', remaining_tables: '0', dry_run_ok: '0', wave_state: 'IN_PROGRESS' }];
    const members = [{ ...scopeRows[0], state: 'CONVERTED', eligibility: null }];
    vi.mocked(supportsReviewedJob).mockResolvedValueOnce(false);
    mockReads({ members, status, authorities: [] });
    const out = await runPreflight('wave:wave_03');
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
    expect(out).not.toHaveProperty('scope_digest');
  });
  it.each([{ operation_id: 'active' }, { state: 'ROLLING_BACK' }])(
    'rejects a zero-claims, zero-rollback summary contradicted by a member: %j', async (over) => {
      const a = { ...scopeRows[0], scope_count: '2', wave_member_count: '2' };
      const members = [a, { ...a, full_name: 'cat.sales.returns', ...over }];
      const status = [{ ...readyStatus, total_tables: '2', dry_run_ok: 'state' in over ? '1' : '2', remaining_tables: '2' }];
      const writers = [{ full_name: a.full_name, entity_id: '1', writer_class: 'SCHEDULED_JOB', review_count: '1' }];
      mockReads({ members, status, writers, gates: [gap] });
      const out = await runPreflight('wave:wave_03');
      expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
      expect(JSON.stringify(out)).not.toMatch(/scope_digest|mtm_freeze/);
    },
  );
  it('S02: identical counts cannot rescue duplicate names or missing review fields for freeze', async () => {
    const a = { ...scopeRows[0], scope_count: '2', wave_member_count: '2' };
    const status = [{ ...readyStatus, total_tables: '2', dry_run_ok: '2', remaining_tables: '2' }];
    for (const b of [a, { ...a, full_name: 'cat.sales.returns', state_revision: undefined }]) {
      mockReads({ members: [a, b], gates: [gap], status });
      const out = await runPreflight('wave:wave_03');
      expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
      expect(out).not.toHaveProperty('scope_digest');
    }
  });
  it('S02: rebinds a same-count substitution and preserves exact revisions in a current wave', async () => {
    const member = { ...scopeRows[0], state_revision: '9007199254740993' };
    mockReads({ members: [member] });
    const before = await runPreflight('wave:wave_03');
    mockReads({ members: [{ ...member, full_name: 'cat.sales.new orders' }] });
    const after = await runPreflight('wave:wave_03');
    for (const out of [before, after]) {
      expect(out.verdict).toBe('READY_TO_CONVERT');
      expect(out.next_step?.args.expected_scope_digest).toBe(out.scope_digest);
      expect(out.members?.[0].state_revision).toBe(member.state_revision);
    }
    expect(after.scope_digest).not.toEqual(before.scope_digest);
  });
  it('keeps a matching CONVERTING roster inspectable without suggesting a restart or conversion', async () => {
    const member = { ...scopeRows[0], state: 'CONVERTING' };
    mockReads({ members: [member], status: [{ ...readyStatus, converting: '1', dry_run_ok: '0', wave_state: 'IN_PROGRESS' }] });
    const out = await runPreflight('wave:wave_03');
    expect(out).toMatchObject({ verdict: 'BLOCKED', members: [{ state: 'CONVERTING' }], next_step: null, then: [] });
    expect(out.why).toMatch(/CONVERTING.*inspect/i);
  });
  it('keeps a complete streaming review and pins both the coverage step and writer instructions to its wave', async () => {
    const members = [{ ...scopeRows[0], bucket: 'streaming', has_streaming_writer: 'true' }];
    const status = [{ ...readyStatus, bucket: 'streaming' }];
    mockReads({ members, status });
    expect(await runPreflight('wave:wave_03')).toMatchObject({ verdict: 'READY_TO_CONVERT', bucket: 'streaming' });
    const writers = [{ full_name: members[0].full_name, entity_id: '1', writer_class: 'SCHEDULED_JOB', review_count: '1' }];
    mockReads({ members, status, writers, gates: [{ ...gap, gate_kind: 'STREAM_STOP_COVERAGE' }] });
    const out = await runPreflight('wave:wave_03');
    expect(out.verdict).toBe('NEEDS_STREAM_STOP');
    const pin = { plan_run_id: 'p1', wave_id: 'wave_03', confirm_execute: true };
    expect(out.next_step?.args).toEqual({ ...pin, confirm: true });
    expect(out.writers.jobs[0].remediation).toBe(`mtm_freeze(${JSON.stringify(pin)})`);
  });
  it('retains a current E02 reason on incomplete proof, without a launch digest or freeze', async () => {
    const members = [{ ...scopeRows[0], state: 'BLOCKED', blockers: 'recent_vacuum_activity' }];
    mockReads({ members, status: [{ ...refusedStatus, membership_complete: false }], gates: [gap] });
    const out = await runPreflight('wave:wave_03');
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [],
      blockers: [{ full_name: 'cat.sales.orders', blocker_code: 'recent_vacuum_activity' }] });
    expect(out.why).toContain('recent_vacuum_activity');
    expect(out).not.toHaveProperty('scope_digest');
  });
  it('surfaces an unreadable action queue even when producer receipts and previews are complete', async () => {
    mockReads({ queueError: true });
    await expect(runPreflight('wave:wave_03')).rejects.toThrow('Queue unavailable');
  });
  it.each([undefined, null, false, 'false', 'unknown'])('requires affirmative producer evidence (%j)', (producer_evidence_ok) => {
    const rows = [{ ...scopeRows[0], producer_evidence_ok }];
    const passes = previewRows('04_convert').map((r) => ({ ...r, job_run_id: '123' }));
    const input = rowsToPreflightInput('wave', rows, passes, [], []);
    const result = conversionPreflight(input);
    expect(result.verdict).toBe('BLOCKED');
    expect(result.why).toMatch(/access.*action/i);
    expect(result.nextStepAlias).toBeNull();
  });
  it('maps a DRY_RUN_OK planned table with no gaps to a ready-ish input', () => {
    const input = rowsToPreflightInput('table', scopeRows, [], [], []);
    expect(input).toMatchObject({ discovered: true, planned: true, waveId: 'wave_03', dryRunOk: true, hasHardBlocker: false, leaseGap: 0 });
  });
  it('flags a hard blocker from a BLOCKED eligibility', () => {
    const blocked = [{ ...scopeRows[0], eligibility: 'BLOCKED', state: 'BLOCKED' }];
    expect(rowsToPreflightInput('table', blocked, [], [], []).hasHardBlocker).toBe(true);
  });
  it('E02: retains the same refusal separately for both ELIGIBLE members without assessment rows', async () => {
    const members = ['cat.sales.orders', 'cat.sales.returns'].map((full_name) => ({
      ...scopeRows[0], full_name, wave_member_count: '2', scope_count: '2', state: 'BLOCKED',
      blockers: 'recent_vacuum_activity',
    }));
    mockReads({ members, status: [{ ...refusedStatus, total_tables: '2', remaining_tables: '2', blocked: '2' }] });
    const out = await runPreflight('wave:wave_03');
    expect(out.blockers).toEqual(members.map(({ full_name }) => ({
      full_name, blocker_code: 'recent_vacuum_activity', remediation_statement: null,
    })));
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [], actionable_members: [] });
    expect(out.members).toHaveLength(2);
  });
  it('merges distinct retained and assessment codes once per member, preserving remediation', async () => {
    const held = { full_name: scopeRows[0].full_name, eligibility: 'NEEDS_REVIEW', blocker_code: 'path_access' };
    const members = [{ ...scopeRows[0], state: 'BLOCKED', blockers: ' path_access, , vacuum_history_unavailable, path_access ' }];
    const query = mockReads({ members, status: [refusedStatus], holds: [
      { ...held, remediation_statement: null }, { ...held, remediation_statement: 'Use the table name.' },
      { ...held, blocker_code: 'other_hold' }, { ...held, blocker_code: null },
      { ...held, full_name: 'cat.sales.unrelated', blocker_code: 'foreign_workspace' },
    ] });
    const out = await runPreflight('wave:wave_03');
    expect(query).toHaveBeenCalledWith('blocked_and_review', { scope_plan_run_id: 'p1', scope_wave_id: 'wave_03' });
    expect(out.blockers).toHaveLength(3);
    expect(out.blockers).toEqual(expect.arrayContaining([
      { full_name: held.full_name, blocker_code: 'path_access', remediation_statement: 'Use the table name.' },
      { full_name: held.full_name, blocker_code: 'vacuum_history_unavailable', remediation_statement: null },
      { full_name: held.full_name, blocker_code: 'other_hold', remediation_statement: null },
    ]));
    expect(out.next_step).toBeNull();
  });
  it.each([null, ' , ', undefined, false])('does not need a reason code to refuse a BLOCKED member (%j)', async (blockers) => {
    mockReads({ members: [{ ...scopeRows[0], state: 'BLOCKED', blockers }], status: [refusedStatus] });
    const out = await runPreflight('wave:wave_03');
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [], blockers: [] });
    expect(out.why).toMatch(/reason.*(unknown|unavailable|missing|not recorded)/i);
  });
  it('a missing assessment cannot turn an explicit refusal into a proposal', async () => {
    mockReads({ members: [{ ...scopeRows[0], state: 'BLOCKED', eligibility: null, blockers: 'conversion_evidence_unavailable' }],
      status: [refusedStatus] });
    const out = await runPreflight('wave:wave_03');
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [],
      blockers: [{ full_name: scopeRows[0].full_name, blocker_code: 'conversion_evidence_unavailable' }] });
    expect(out.scope_digest).toBeUndefined();
  });
  it('does not reassert historical codes on an ELIGIBLE member restored to DRY_RUN_OK', async () => {
    mockReads({ members: [{ ...scopeRows[0], blockers: 'recent_vacuum_activity' }] });
    expect(await runPreflight('wave:wave_03')).toMatchObject({ verdict: 'READY_TO_CONVERT', blockers: [] });
  });
  it('S01: a reused wave ID cannot attribute reasons from an unconfirmed generation', async () => {
    mockReads({ plan: 'old', members: [{ ...scopeRows[0], state: 'BLOCKED', blockers: 'recent_vacuum_activity' }] });
    const out = await runPreflight('wave:wave_03');
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, blockers: [] });
    expect(out.scope_digest).toBeUndefined();
    expect(out.why).not.toContain('recent_vacuum_activity');
  });
  it('leaves the unplanned assessment path separate from in-wave refusals', async () => {
    mockReads({ plan: null, members: [{ ...scopeRows[0], wave_id: null, state: 'BLOCKED',
      eligibility: 'BLOCKED', blockers: 'non_delta_format' }] });
    expect(await runPreflight('cat.sales.orders')).toMatchObject({ verdict: 'NEEDS_PLAN', blockers: [] });
  });
  it('keeps another wave’s assessment and lifecycle refusal out of the pinned wave', async () => {
    const sibling = { ...scopeRows[0], full_name: 'cat.sales.returns', wave_id: 'wave_04',
      state: 'BLOCKED', eligibility: 'NEEDS_REVIEW', blockers: 'recent_vacuum_activity' };
    mockReads({ members: [...scopeRows, sibling], holds: [{ ...sibling, blocker_code: 'no_managed_location' }] });
    const out = await runPreflight('cat.sales');
    expect(out).toMatchObject({ wave_id: 'wave_03', verdict: 'BLOCKED', next_step: null, blockers: [] });
    expect(out.why).toMatch(/complete wave/);
  });
  it.each(['COMPACTION_COVERAGE', 'STREAM_STOP_COVERAGE', 'WRITER_STOP_COVERAGE'])(
    'a %s failure cannot widen one wave’s advice to an incomplete schema', async (gate_kind) => {
      const gates = [{ ...gap, gate_kind }];
      const ready = { ...scopeRows[0], scope_count: '2' };
      const refused = { ...ready, full_name: 'cat.sales.returns', wave_id: 'wave_04',
        state: 'BLOCKED', eligibility: 'NEEDS_REVIEW', blockers: 'recent_vacuum_activity' };
      mockReads({ members: [refused, ready], gates, holds: [{ ...refused, blocker_code: refused.blockers }] });
      const out = await runPreflight('cat.sales');
      expect(out).toMatchObject({ wave_id: 'wave_03', verdict: 'BLOCKED', next_step: null, then: [], blockers: [] });
      expect(out.why).toMatch(/complete wave/);
      expect(out).not.toHaveProperty('scope_digest');
      mockReads({ members: [ready], gates });
      expect(await runPreflight('cat.sales')).toMatchObject({ verdict: 'BLOCKED', next_step: null });
      mockReads({ gates });
      expect(await runPreflight('cat.sales')).toMatchObject({ next_step: { tool: 'mtm_freeze' } });
    },
  );
  it('reads UNVERIFIED compaction coverage from a failed gate row', () => {
    expect(rowsToPreflightInput('table', scopeRows, [gap], [], []).compactionCoverage).toBe('UNVERIFIED');
  });
  it('reads writer-stop coverage from a WRITER_STOP_COVERAGE gate row', () => {
    const passed = [{ ...gate, gate_kind: 'WRITER_STOP_COVERAGE' }];
    const failed = [{ ...gap, gate_kind: 'WRITER_STOP_COVERAGE' }];
    expect(rowsToPreflightInput('table', scopeRows, passed, [], []).writerStopCoverage).toBe('VERIFIED');
    expect(rowsToPreflightInput('table', scopeRows, failed, [], []).writerStopCoverage).toBe('UNVERIFIED');
    expect(rowsToPreflightInput('table', scopeRows, [], [], []).writerStopCoverage).toBeNull();
  });
  it.each(['03_dry_run', '03c_freeze'])('E01: a later %s preview cannot clear execution gaps', (source) => {
    const preview = { ...gate, source, evaluation_id: 'e2', evaluated_at: '2026-12-13T02:00:00Z' };
    const rows = ['COMPACTION_COVERAGE', 'STREAM_STOP_COVERAGE', 'WRITER_STOP_COVERAGE']
      .flatMap((gate_kind) => [{ ...preview, gate_kind }, { ...gap, gate_kind }]);
    for (const ordered of [rows, [...rows].reverse()]) {
      const input = rowsToPreflightInput('wave', scopeRows, ordered, [], []);
      expect(input).toMatchObject({
        compactionCoverage: 'UNVERIFIED', streamStopCoverage: 'UNVERIFIED', writerStopCoverage: 'UNVERIFIED',
      });
      expect(conversionPreflight(input).verdict).toBe('NEEDS_FREEZE');
    }
  });
  it('uses the latest execution for the exact plan and wave, not a stale gap or another generation', () => {
    const latest = { ...gate, evaluation_id: 'e2', evaluated_at: '2026-12-13T01:01:00Z', passed: true };
    const rows = [{ ...gap, plan_run_id: 'old' }, { ...gap, wave_id: 'wave_99' }, gap, latest];
    expect(rowsToPreflightInput('wave', scopeRows, rows, [], []).compactionCoverage).toBe('VERIFIED');
    expect(rowsToPreflightInput('wave', scopeRows, [{ ...gate, plan_run_id: 'old' }], [], []).compactionCoverage).toBeNull();
  });
  it('does not fall back to a previous PASS when the latest evaluation was UNKNOWN', () => {
    const unknown = { ...gate, evaluation_id: 'e2', verdict: 'UNKNOWN', passed: false, item_count: null };
    const input = rowsToPreflightInput('wave', scopeRows, [gate, unknown], [], []);
    expect(input.compactionCoverage).toBeNull();
    expect(conversionPreflight(input).nextStepAlias).toBeNull();
  });
  it.each(['03_dry_run', '03c_freeze'])('labels a %s preview without run id as advisory', async (source) => {
    const query = mockReads();
    const original = query.getMockImplementation()!;
    query.mockImplementation((name, extra) => name === 'wave_gate_latest' ? Promise.resolve(previewRows(source)) : original(name, extra));
    const out = await runPreflight('wave:wave_03');
    expect(out.verdict).toBe('READY_TO_CONVERT');
    expect(out.why).toMatch(/advisory/i);
    expect(out.do_not.join(' ')).toContain(`compaction ${source}`);
    expect(out.do_not.join(' ')).toMatch(/previews/i);
  });
  it('rejects a preview identity reused across gate kinds', () => {
    const rows = previewRows('03c_freeze').map((r) => ({ ...r, evaluation_id: 'same' }));
    expect(rowsToPreflightInput('wave', scopeRows, rows, [], []).compactionCoverage).toBeNull();
  });
  it('does not borrow a preview PASS when execution was UNKNOWN', () => {
    const rows = [...previewRows('03_dry_run'), { ...gate, verdict: 'UNKNOWN', passed: false, item_count: null }];
    const input = rowsToPreflightInput('wave', scopeRows, rows, [], []);
    expect(input.compactionCoverage).toBeNull();
    expect(input.coverageSources?.compaction).toBe('04_convert');
    expect(conversionPreflight(input).nextStepAlias).toBeNull();
  });
  it('keeps a positive gap even when the total was unavailable', () => {
    const rows = [{ ...gap, item_count: null, notes: 'partial' }];
    expect(rowsToPreflightInput('wave', scopeRows, rows, [], []).compactionCoverage).toBe('UNVERIFIED');
  });
  it.each([
    { source: null }, { source: 'legacy' }, { plan_run_id: null }, { wave_id: null },
    { evaluated_at: null }, { evaluated_at: 'invalid' }, { evaluation_id: '' },
    { job_run_id: null }, { item_count: null }, { item_count: 2 },
    { notes: 'compaction_sources/freeze_ledger unavailable' },
    { verdict: 'UNKNOWN', passed: 'false' }, { verdict: null }, { passed: null }, { passed: 'false' },
  ])('returns unknown for incomplete or inconsistent gate evidence: %j', (overrides) => {
    const input = rowsToPreflightInput('wave', scopeRows, [{ ...gate, ...overrides }], [], []);
    expect(input.compactionCoverage).toBeNull();
  });
  it('never borrows a plan pin from the first member of an incomplete or mixed snapshot', () => {
    for (const plan_run_id of [null, '  ', 'other']) {
      const rows = [...scopeRows, { ...scopeRows[0], full_name: 'cat.sales.returns', plan_run_id }];
      const input = rowsToPreflightInput('wave', rows, [gate], [], []);
      expect(input.planRunId).toBeNull();
      expect(input.compactionCoverage).toBeNull();
    }
  });
  it('counts the not-authorized tables from the stored verdicts and relays the wave sentence', () => {
    const au = [
      { wave_id: 'wave_03', full_name: 'cat.sales.orders', state: 'DRY_RUN_OK', status: 'NEEDS_GRANT', actor: 'sp', grant_requests_json: '[]' },
      { wave_id: 'wave_03', full_name: 'cat.sales.returns', state: 'DRY_RUN_OK', status: 'AUTHORIZED', actor: 'sp' },
      { wave_id: 'wave_03', full_name: 'cat.sales.old', state: 'VALIDATED', status: 'NEEDS_GRANT', actor: 'sp' },
    ];
    const input = rowsToPreflightInput('table', scopeRows, [], au, []);
    expect(input.leaseGap).toBe(1);
    expect(input.authorityText).toMatch(/^1 of 2 table\(s\) still to convert are not yet authorized for `sp`/);
  });
  it('a member with no stored verdict counts as not authorized (fail-closed)', () => {
    const au = [{ wave_id: 'wave_03', full_name: 'cat.sales.orders', state: 'DRY_RUN_OK', status: null }];
    expect(rowsToPreflightInput('table', scopeRows, [], au, []).leaseGap).toBe(1);
  });
  it('derives MANAGED_LOCATION_MISSING from a no_managed_location blocker', () => {
    const blockers = [{ full_name: 'cat.sales.orders', blocker_code: 'no_managed_location', remediation_statement: null }];
    expect(rowsToPreflightInput('table', scopeRows, [], [], blockers).managedLocation).toBe('MISSING');
  });
  it('counts unassessed rows by MISSING eligibility, not by state (profiler leaves state=DISCOVERED)', () => {
    // Assessed schema: state=DISCOVERED but eligibility set -> 0 unassessed -> not NEEDS_PROFILE.
    const assessed = [{ ...scopeRows[0], state: 'DISCOVERED', eligibility: 'ELIGIBLE' }];
    expect(rowsToPreflightInput('schema', assessed, [], [], []).unassessedCount).toBe(0);
    // Stub row: discovered, no eligibility yet -> 1 unassessed -> NEEDS_PROFILE upstream.
    const stub = [{ ...scopeRows[0], state: 'DISCOVERED', eligibility: '' }];
    expect(rowsToPreflightInput('schema', stub, [], [], []).unassessedCount).toBe(1);
  });
});

describe('rowsToPreflightInput (M4)', () => {
  it('carries the scope\u2019s plan_run_id for the finish-step wave pin', () => {
    const input = rowsToPreflightInput('schema', [{ full_name: 'c.s.t', state: 'VALIDATED', eligibility: 'ELIGIBLE', wave_id: 'w1', plan_run_id: 'p1' }], [], [], []);
    expect(input.planRunId).toBe('p1');
  });
  it('counts CONVERTED_EXTERNAL as done (conductor.is_fully_migrated)', () => {
    const rows = [
      { full_name: 'c.s.a', state: 'VALIDATED', eligibility: 'ELIGIBLE', wave_id: 'w1', plan_run_id: 'p1' },
      { full_name: 'c.s.b', state: 'CONVERTED_EXTERNAL', eligibility: 'ELIGIBLE', wave_id: 'w1', plan_run_id: 'p1' },
    ];
    expect(rowsToPreflightInput('schema', rows, [], [], []).allDone).toBe(true);
  });
});

describe('preflightScopeSchema (M4 fix: validate the next unvalidated schema)', () => {
  const twoSchemaWave = [
    { full_name: 'c.a.t1', state: 'VALIDATED', eligibility: 'ELIGIBLE', wave_id: 'w1', plan_run_id: 'p1' },
    { full_name: 'c.b.t2', state: 'CONVERTED', eligibility: 'ELIGIBLE', wave_id: 'w1', plan_run_id: 'p1' },
  ];
  it('a two-schema wave whose first schema is already VALIDATED validates the second schema', () => {
    const input = rowsToPreflightInput('wave', twoSchemaWave, [], [], []);
    const result = conversionPreflight(input);
    expect(result.verdict).toBe('NEEDS_VALIDATE');
    const scopeSchema = preflightScopeSchema(result.verdict, twoSchemaWave, 'c.a');
    expect(scopeSchema).toBe('c.b');
    const out = buildPreflightOutput({
      target: 'wave:w1', resolvedAs: 'wave', scopeSchema, input, result, alsoConverts: [], blockers: [],
    });
    expect(out.next_step).toMatchObject({ tool: 'mtm_validate' });
    expect(out.next_step?.args).toEqual({ catalog_filter: 'c', schema_filter: 'b' });
  });
  it('keeps the default scopeSchema for every other verdict', () => {
    expect(preflightScopeSchema('READY_TO_CONVERT', twoSchemaWave, 'c.a')).toBe('c.a');
    expect(preflightScopeSchema('NEEDS_FINISH', twoSchemaWave, 'c.a')).toBe('c.a');
  });
  it('falls back to the default when every row is done', () => {
    expect(preflightScopeSchema('NEEDS_VALIDATE', [twoSchemaWave[0]], 'c.a')).toBe('c.a');
  });
});

describe('P6c inactive members', () => {
  const row = (full_name: string, state: string) => ({
    full_name, state, eligibility: 'ELIGIBLE', plan_run_id: 'p1', current_plan_run_id: 'p1', wave_id: 'wave_02',
    bucket: 'normal', operation_id: null, state_revision: '1',
  });
  it.each([
    ['VALIDATED', { allDone: true, states: ['VALIDATED'] }],
    ['CLEANED', { allDone: true, states: ['CLEANED'] }],
    ['CONVERTED', { allDone: false, states: ['CONVERTED'] }],
    ['DRY_RUN_OK', { allDone: false, states: ['DRY_RUN_OK'], dryRunOk: true }],
  ])('a dropped sibling of a %s member is not remaining work', (state, expected) => {
    const input = rowsToPreflightInput('wave', [row('c.s.a', state), row('c.s.U', 'DROPPED')], [], [], []);
    expect(input).toMatchObject({ discovered: true, planned: true, ...expected });
  });
  it('validates the converted schema, not a dropped member\'s schema, in a catalog-grain wave', () => {
    // Reviewer finding: [c.s1.u DROPPED, c.s2.t CONVERTED] must scope validate to c.s2, else it loops on c.s1.
    const rows = [row('c.s1.u', 'DROPPED'), row('c.s2.t', 'CONVERTED')];
    const result = conversionPreflight(rowsToPreflightInput('wave', rows, [], [], []));
    expect(result.verdict).toBe('NEEDS_VALIDATE');
    expect(preflightScopeSchema(result.verdict, rows, 'c.s1')).toBe('c.s2');
  });
  it('a dropped row without an eligibility or plan assignment does not send the scope back to profile or plan', () => {
    const rows = [row('c.s.a', 'CONVERTED'), { ...row('c.s.U', 'DROPPED'), eligibility: null, wave_id: null }];
    const input = rowsToPreflightInput('schema', rows, [], [], []);
    expect(input).toMatchObject({ unassessedCount: 0, planned: true, states: ['CONVERTED'] });
    expect(conversionPreflight(input).verdict).toBe('NEEDS_VALIDATE');
    // An active unassessed or unplanned row still asks for the profiler or the planner.
    expect(rowsToPreflightInput('schema', [...rows, { ...row('c.s.b', 'DISCOVERED'), eligibility: null }], [], [], []))
      .toMatchObject({ unassessedCount: 1 });
    expect(rowsToPreflightInput('schema', [...rows, { ...row('c.s.b', 'DRY_RUN_OK'), wave_id: '' }], [], [], []))
      .toMatchObject({ planned: false });
  });
  it('an all-dropped scope is discovered but neither done nor actionable', () => {
    const input = rowsToPreflightInput('wave', [row('c.s.a', 'DROPPED'), row('c.s.U', 'DROPPED')], [], [], []);
    expect(input).toMatchObject({ discovered: true, allDone: false, states: [], dryRunOk: false });
  });
});

describe('H6 targeted finish advice', () => {
  const member = {
    full_name: 'cat.bronze.t', state: 'VALIDATED', eligibility: 'ELIGIBLE', state_revision: '3', operation_id: null,
    plan_run_id: 'p1', current_plan_run_id: 'p1', wave_id: 'wave_02', bucket: 'normal',
    scope_count: '1', wave_member_count: '1', producer_evidence_ok: 'true',
  };
  const awaiting = { ...readyStatus, ...liveWave, wave_schema: 'bronze', validated: '1', dry_run_ok: '0', remaining_tables: '0',
    fully_migrated: 'true', wave_state: 'AWAITING_ACTIONS',
    optimize_pending: 'true', open_post_convert_holding: '0', open_reshare: '0', open_compat: '0' };
  const done = { ...awaiting, wave_state: 'DONE', optimize_pending: 'false' };
  type Row = Record<string, unknown>;
  function reads(kind: string, wave: Row, overrides: Record<string, Row[] | Error> = {}) {
    const published = recommendation(kind, kind === 'blocked' ? {
      remaining_reasons: '["PENDING_RESTART"]', directive: 'Review pending workload restarts.',
    } : {});
    const rows: Record<string, Row[] | Error> = {
      preflight_scope: [member], wave_plan_status: [wave], migration_next_actions: [published],
      migration_next_actions_by_scope: [{ ...published, scope_key: 'cat.bronze',
        scope_status: kind === 'done' ? 'DONE' : kind === 'blocked' ? 'BLOCKED' : 'ACTIVE' }],
      ...overrides,
    };
    vi.mocked(runControlQuery).mockReset().mockImplementation((name) => {
      const result = rows[name];
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result ?? []);
    });
  }

  it.each(['wave:wave_02', 'cat.bronze', 'cat.bronze.t'])(
    'a ledger-only RESTORE_PENDING hold for %s beats optimization and apparent completion', async (target) => {
      for (const wave of [awaiting, done]) {
        // No action_queue_open row; the conductor alone has checked the physical ledger.
        reads('blocked', wave);
        const out = await runPreflight(target);
        expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
        expect(out.recommendation).toMatch(/restart/i);
        expect(out.recommendation).not.toMatch(/mtm_enable_optimization|no .*step left/i);
      }
    },
  );
  it.each(['optimize', 'done'])('rejects stale, missing or incomplete %s evidence', async (kind) => {
    const wave = kind === 'done' ? done : awaiting;
    const row = { ...recommendation(kind), scope_key: 'cat.bronze', scope_status: kind === 'done' ? 'DONE' : 'ACTIVE' };
    const changes: Record<string, Row[] | Error>[] = [
      { migration_next_actions: [] }, { migration_next_actions: [recommendation(kind), recommendation(kind)] },
      { migration_next_actions_by_scope: [] }, { migration_next_actions_by_scope: [row, row] },
      { migration_next_actions_by_scope: new Error('unavailable') },
      ...[{ as_of: '2026-12-13T12:01:02.345677Z' }, { plan_run_id: 'old' }, { snapshot_id: 'old' },
        { scope_key: 'cat.other' }, { evidence_complete: 'false' }, { plan_stale_waves: '1' }]
        .map((over) => ({ migration_next_actions_by_scope: [{ ...row, ...over }] })),
      { wave_plan_status: [{ ...wave, membership_complete: 'false' }] },
      { wave_plan_status: [{ ...wave, bucket: 'streaming' }] },
      { wave_plan_status: [{ ...wave, group_key: 'cat.other' }] },
      { wave_plan_status: [wave, wave] }, { wave_plan_status: [] },
      { preflight_scope: [{ ...member, wave_member_count: '2' }] },
    ];
    for (const change of changes) {
      reads(kind, wave, change);
      expect(await runPreflight('wave:wave_02'), JSON.stringify(change)).toMatchObject({
        verdict: 'BLOCKED', next_step: null, then: [],
      });
    }
  });
  it('never borrows a finish step from another wave, even within the same scope', async () => {
    reads('optimize', awaiting, { migration_next_actions_by_scope: [
      recommendation('optimize', { scope_key: 'cat.bronze', scope_status: 'ACTIVE', next_wave_id: 'wave_03' }),
    ] });
    expect(await runPreflight('wave:wave_02')).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
  });
  it('follows a pinned backend restart with no action row, even when wave_status reads DONE', async () => {
    reads('unfreeze', done);
    expect(await runPreflight('wave:wave_02')).toMatchObject({
      verdict: 'NEEDS_FINISH', next_step: { tool: 'mtm_unfreeze', args: { plan_run_id: 'p1', wave_id: 'wave_02' } },
    });
  });
  it('preserves a published restart for valid members without convert capability', async () => {
    vi.mocked(supportsReviewedJob).mockResolvedValueOnce(false);
    reads('unfreeze', done);
    const out = await runPreflight('wave:wave_02');
    expect(out).toMatchObject({ verdict: 'NEEDS_FINISH', next_step: { tool: 'mtm_unfreeze', args: { plan_run_id: 'p1', wave_id: 'wave_02' } } });
    expect(out).not.toHaveProperty('scope_digest');
  });
  it('requires the matching pending optimization or a confirmed FINISHED scope', async () => {
    reads('optimize', awaiting);
    expect(await runPreflight('wave:wave_02')).toHaveProperty('next_step.tool', 'mtm_enable_optimization');
    reads('optimize', done);
    expect(await runPreflight('wave:wave_02')).toMatchObject({ verdict: 'BLOCKED', next_step: null });
    reads('done', awaiting);
    expect(await runPreflight('wave:wave_02')).toMatchObject({ verdict: 'BLOCKED', next_step: null });
    reads('done', done);
    expect(await runPreflight('wave:wave_02')).toMatchObject({ verdict: 'ALREADY_DONE', next_step: null, then: [] });
  });
  it('a table whose wave is not fully migrated cannot assert completion', async () => {
    reads('done', { ...done, wave_state: 'IN_PROGRESS', fully_migrated: 'false', open_post_convert_holding: '2' });
    const out = await runPreflight('cat.bronze.t');
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
    expect(out.why).not.toMatch(/no finish step left/);
    expect(out.why).toMatch(/mtm_get_next_step without `target`/);
  });
  it.each([{ wave_plan_status: [] }, { wave_plan_status: new Error('unavailable') }])(
    'does not infer a finish step when wave status is absent or unreadable %#', async (failure) => {
      reads('reshare', awaiting, failure);
      expect(await runPreflight('wave:wave_02')).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
    },
  );
  it('a multi-wave scope cannot confirm finish even if the first wave reads DONE', async () => {
    const sibling = { ...member, wave_id: 'wave_03', full_name: 'cat.bronze.stream' };
    reads('done', done, {
      preflight_scope: [member, sibling].map((m) => ({ ...m, scope_count: '2' })),
      wave_plan_status: [done, { ...awaiting, wave_id: sibling.wave_id, open_post_convert_holding: '1' }],
    });
    const out = await runPreflight('cat.bronze');
    expect(out).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
    expect(out.why).toMatch(/could not be confirmed/);
    expect(out.why).toMatch(/more than one wave/);
    expect(out.why).not.toMatch(/no finish step left/);
    expect(out.recommendation).toMatch(/mtm_get_next_step without `target`/);
  });
  it.each([['unfreeze', 'mtm_unfreeze'], ['reshare', 'mtm_reshare'], ['compat', 'mtm_enable_compat']])(
    'preserves a published %s step for a complete two-member scope', async (kind, tool) => {
      const wave = { ...awaiting, open_post_convert_holding: '1', [`open_${kind}`]: '1' };
      reads(kind, wave, {
        preflight_scope: ['a', 'b'].map((name) => ({ ...member, full_name: `cat.bronze.${name}`, scope_count: '2', wave_member_count: '2' })),
      });
      expect(await runPreflight('cat.bronze')).toMatchObject({ verdict: 'NEEDS_FINISH', next_step: { tool } });
    },
  );
  it('an unplanned table cannot inherit another wave’s finish decision', async () => {
    reads('done', done, { preflight_scope: [{ ...member, wave_id: null }] });
    expect(await runPreflight('cat.bronze.t')).not.toMatchObject({ verdict: 'ALREADY_DONE' });
  });
});

describe('activeScopeWaveId (M5: a multi-wave schema pins the wave still to convert)', () => {
  const row = (full_name: string, wave_id: string, wave_order: string | null, state: string) =>
    ({ full_name, wave_id, wave_order, state, eligibility: 'ELIGIBLE', plan_run_id: 'p1' });
  it('skips a converted first-by-name wave', () => {
    expect(activeScopeWaveId([row('c.s.a', 'wave_00', '0', 'VALIDATED'), row('c.s.b', 'wave_04', '4', 'DRY_RUN_OK')])).toBe('wave_04');
  });
  it('takes the lowest wave_order among waves with unmigrated members', () => {
    expect(activeScopeWaveId([row('c.s.a', 'wave_07', '7', 'DRY_RUN_OK'), row('c.s.b', 'wave_03', '3', 'CONVERTING')])).toBe('wave_03');
  });
  it('falls back to the lowest-ordered wave when every member is migrated', () => {
    expect(activeScopeWaveId([row('c.s.a', 'wave_04', '4', 'VALIDATED'), row('c.s.b', 'wave_00', '0', 'CONVERTED_EXTERNAL')])).toBe('wave_00');
  });
  it('is null when nothing is planned', () => {
    expect(activeScopeWaveId([{ full_name: 'c.s.a', wave_id: '', state: 'DISCOVERED' }])).toBeNull();
    expect(activeScopeWaveId([])).toBeNull();
  });
  it('sorts a missing wave_order last, then by wave_id', () => {
    expect(activeScopeWaveId([row('c.s.a', 'wave_b', null, 'DRY_RUN_OK'), row('c.s.b', 'wave_a', null, 'DRY_RUN_OK')])).toBe('wave_a');
    expect(activeScopeWaveId([row('c.s.a', 'wave_a', null, 'DRY_RUN_OK'), row('c.s.b', 'wave_z', '9', 'DRY_RUN_OK')])).toBe('wave_z');
  });
  it('rowsToPreflightInput reads the active wave\u2019s gates, not the first row\u2019s', () => {
    const rows = [row('c.s.a', 'wave_00', '0', 'VALIDATED'), row('c.s.b', 'wave_04', '4', 'DRY_RUN_OK')];
    const gates = [
      { ...gate, wave_id: 'wave_00' },
      { ...gap, wave_id: 'wave_04' },
    ];
    const input = rowsToPreflightInput('schema', rows, gates, [], []);
    expect(input.waveId).toBe('wave_04');
    expect(input.compactionCoverage).toBe('UNVERIFIED');
  });
  it('prefers a ready wave over a lower-ordered rolled-back one (e2e e2e_real_gold)', () => {
    const rows = [
      row('c.s.large_000', 'wave_01', '1', 'ROLLED_BACK'),
      row('c.s.syn_1tb', 'wave_02', '2', 'DRY_RUN_OK'),
      row('c.s.syn_10tb', 'wave_13', '13', 'DRY_RUN_OK'),
    ];
    expect(activeScopeWaveId(rows)).toBe('wave_02');
  });
  it('still pins the lowest pending wave when no wave is ready (the dry run is owed there)', () => {
    expect(activeScopeWaveId([row('c.s.a', 'wave_01', '1', 'ROLLED_BACK'), row('c.s.b', 'wave_05', '5', 'VALIDATED')])).toBe('wave_01');
  });
});

describe('leaseCountScope (unverified leases count in the pinned wave only)', () => {
  const row = (full_name: string, wave_id: string) => ({ full_name, wave_id });
  it('keeps the pinned wave\u2019s members so the verdict and the lease next_step name one wave', () => {
    const rows = [row('c.s.a', 'wave_01'), row('c.s.b', 'wave_02'), row('c.s.c', 'wave_02')];
    expect([...leaseCountScope(rows, 'wave_02')].sort()).toEqual(['c.s.b', 'c.s.c']);
  });
  it('is the whole scope when nothing is planned', () => {
    expect([...leaseCountScope([row('c.s.a', '')], null)]).toEqual(['c.s.a']);
  });
});

describe('preflightConvertAlias (design D5)', () => {
  it('defaults to the one-wave convert when absent or blank', () => {
    expect(preflightConvertAlias(undefined)).toBe('convert');
    expect(preflightConvertAlias('')).toBe('convert');
    expect(preflightConvertAlias(' convert ')).toBe('convert');
  });
  it('accepts bulk_convert', () => {
    expect(preflightConvertAlias('bulk_convert')).toBe('bulk_convert');
  });
  it('rejects any other value, including a repeated query param', () => {
    expect(preflightConvertAlias('rollback')).toBeNull();
    expect(preflightConvertAlias(['bulk_convert', 'convert'])).toBeNull();
  });
});
