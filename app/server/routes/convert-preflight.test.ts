import type { Application, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWaveReview } from '../../client/src/lib/reviewScope.pure.js';
import * as capability from '../jobs/review-capability.js';
import { groupRow } from '../mcp/bulkStatus.testutil.js';
import * as reads from '../mcp/read-query.js';
import { buildToolMap } from '../mcp/register-mcp.js';
import { reviewWave } from '../mcp/reviewedScope.pure.js';
import { call, fakeWorkspace } from '../sdk/fakeWorkspace.testutil.js';
import { setWorkspaceForTest } from '../sdk/workspace.js';
import { registerConvertPreflightRoute } from './convert-preflight.js';

type Handler = (req: Request, res: Response) => void;

function fakeApp() {
  const handlers: Record<string, Handler> = {};
  const app = {
    get: (path: string, h: Handler) => {
      handlers[path] = h;
    },
  } as unknown as Application;
  return { app, handlers };
}

interface FakeRes {
  statusCode: number;
  body: unknown;
  status(c: number): FakeRes;
  json(b: unknown): FakeRes;
}

function fakeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 200,
    body: undefined,
    status(c: number) {
      this.statusCode = c;
      return this;
    },
    json(b: unknown) {
      this.body = b;
      return this;
    },
  };
  return res;
}

// Drain the handler's fire-and-forget async IIFE before asserting.
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('reviewed preflight across HTTP and MCP', () => {
  const tools = buildToolMap({ MCP_TIER: 'v2' });
  afterEach(() => {
    setWorkspaceForTest(null);
    vi.restoreAllMocks();
  });

  it('does not suggest a schema-wide freeze when the active wave has a gap and another is refused', async () => {
    const ws = fakeWorkspace();
    setWorkspaceForTest({ app: () => ws });
    const common = { plan_run_id: 'p1', current_plan_run_id: 'p1', bucket: 'normal',
      producer_evidence_ok: 'true', wave_member_count: '1', scope_count: '2', state_revision: '3', operation_id: null };
    const rows: Record<string, Record<string, unknown>[]> = {
      preflight_scope: [
        { ...common, wave_id: 'w1', full_name: 'c.s.a', eligibility: 'ELIGIBLE', state: 'DRY_RUN_OK' },
        { ...common, wave_id: 'w2', full_name: 'c.s.b', eligibility: 'NEEDS_REVIEW', state: 'BLOCKED',
          blockers: 'recent_vacuum_activity' },
      ],
      wave_plan_status: [
        { plan_run_id: 'p1', wave_id: 'w1', group_key: 'c.s', bucket: 'normal', wave_schema: 's',
          schema_count: '1', membership_complete: 'true', plan_stale: 'false', flags_outranking: '0',
          fully_migrated: 'false', claimed: '0', rolling_back: '0', converting: '0', dropped: '0', rolled_back: '0',
          total_tables: '1', dry_run_ok: '1', converted: '0', converted_external: '0', cleaned: '0', validated: '0',
          blocked: '0', remaining_tables: '1', wave_state: 'READY', open_pre_convert: '0', wave_order: 1 },
      ],
      wave_gate_latest: [{ plan_run_id: 'p1', wave_id: 'w1', gate_kind: 'COMPACTION_COVERAGE',
        evaluation_id: 'e1', evaluated_at: '2026-12-13T01:00:00Z', source: '04_convert', job_run_id: '123',
        verdict: 'FAIL', passed: 'false', item_count: '1', notes: null }],
    };
    vi.spyOn(reads, 'runControlQuery').mockImplementation((name) => Promise.resolve(rows[name] ?? []));
    const { app, handlers } = fakeApp();
    registerConvertPreflightRoute(app);
    const query = { target: 'c.s' };
    const http = await call(handlers['/api/convert/preflight'], { query });
    const mcp = await tools.get('mtm_conversion_preflight')!.handler(query, {} as Request);
    expect(http.statusCode).toBe(200);
    for (const result of [http.body, mcp]) {
      expect.soft(result).toMatchObject({ wave_id: 'w1', verdict: 'BLOCKED', next_step: null, then: [], blockers: [] });
      expect(result).not.toHaveProperty('scope_digest');
    }
    // Positive control: without the refused sibling, the same gap does propose the schema freeze.
    rows.preflight_scope = [{ ...rows.preflight_scope[0], scope_count: '1' }];
    const alone = await tools.get('mtm_conversion_preflight')!.handler(query, {} as Request);
    expect(alone).toMatchObject({ verdict: 'NEEDS_FREEZE', next_step: { tool: 'mtm_freeze', args: { target_schema: 'c.s' } } });
    expect(ws.calls).toEqual([]);
  });

  it('E02: the client can inspect a clipped refusal with unevaluated authority and no broader reads', async () => {
    const selected = { plan_run_id: 'p1', wave_id: 'w1', bucket: 'normal' };
    const member = { ...selected, current_plan_run_id: 'p1', wave_member_count: '2', scope_count: '1',
      full_name: 'c.s.t', eligibility: 'ELIGIBLE', state: 'BLOCKED', blockers: 'recent_vacuum_activity' };
    const query = vi.spyOn(reads, 'runControlQuery').mockResolvedValue([member]);
    const { app, handlers } = fakeApp();
    registerConvertPreflightRoute(app);
    const target = 'wave:w1';
    const http = await call(handlers['/api/convert/preflight'], { query: { target } });
    expect(http.statusCode).toBe(200);
    const review = readWaveReview({ selected, current: [{ plan_run_id: 'p1' }], summaries: [selected],
      members: [], scope: [member], roots: [], report: http.body });
    expect.soft(review).toHaveProperty('report.why', expect.stringContaining('recent_vacuum_activity'));
    expect.soft(review).toMatchObject({ kind: 'inspect', reason: 'verdict', report: {
      blockers: [{ full_name: 'c.s.t', blocker_code: 'recent_vacuum_activity' }],
    } });
    const results = [http.body];
    for (const name of ['mtm_conversion_preflight', 'mtm_get_next_step']) {
      results.push(await tools.get(name)!.handler({ target }, {} as Request));
    }
    expect(query.mock.calls.map(([key]) => key)).toEqual(Array(3).fill('preflight_scope'));
    for (const result of results) {
      expect.soft(result).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [], impacts: {
        authority: { actor: null, total: 1, unevaluated: 1, not_authorized: 1, authorize_can_close: false,
          tables: [{ full_name: 'c.s.t', status: null }] },
        freeze: { coverage: { compaction: null, stream: null, writer: null } },
      } });
      expect(result).not.toHaveProperty('scope_digest');
    }
  });

  // Even a published bulk_convert suggestion must survive the pinned member read.
  async function preview(sibling: 'BLOCKED' | 'VALIDATED', proof = true, statusChange: Record<string, unknown> = {},
    reason: string | null = 'recent_vacuum_activity') {
    const ws = fakeWorkspace();
    setWorkspaceForTest({ app: () => ws });
    vi.spyOn(capability, 'supportsReviewedJob').mockResolvedValue(true);
    const pin = { plan_run_id: 'p1', wave_id: 'w1' };
    const ready = {
      ...pin, current_plan_run_id: 'p1', bucket: 'normal', producer_evidence_ok: 'true',
      wave_member_count: '2', scope_count: '2', full_name: 'c.s1.a', eligibility: 'ELIGIBLE',
      state: 'DRY_RUN_OK', state_revision: '3', operation_id: null, blockers: null,
    };
    const members = [ready, { ...ready, full_name: 'c.s1.b', state: sibling,
      producer_evidence_ok: proof ? 'true' : null, blockers: reason }];
    const done = { ...ready, full_name: 'c.s2.c', wave_id: 'w2', wave_member_count: '1', state: 'VALIDATED' };
    const batch = { batch_started: 'true', batch_rollup: 'IN_PROGRESS' };
    const completed = sibling === 'VALIDATED';
    const at = '2026-12-13T01:00:00Z';
    const rows: Record<string, Record<string, unknown>[]> = {
      current_plan: [{ plan_run_id: 'p1' }],
      wave_parallel_groups: [
        groupRow({ ...batch, table_count: '2', total_tables: '2', dry_run_ok: '1',
          validated: completed ? '1' : '0', blocked: completed ? '0' : '1', wave_state: completed ? 'IN_PROGRESS' : 'READY' }),
        groupRow({ ...batch, wave_id: 'w2', group_key: 'c.s2', wave_order: '2', table_count: '1', total_tables: '1',
          dry_run_ok: '0', validated: '1', wave_state: 'DONE', fully_migrated: 'true' }),
      ],
      preflight_scope: members,
      wave_plan_status: [{
        ...pin, group_key: 'c.s1', bucket: 'normal', wave_schema: 's1', schema_count: '1',
        membership_complete: true, plan_stale: false, flags_outranking: '0', fully_migrated: false,
        claimed: '0', rolling_back: '0', converting: '0', dropped: '0', rolled_back: '0',
        total_tables: '2', dry_run_ok: '1', converted: '0', converted_external: '0', cleaned: '0',
        validated: completed ? '1' : '0', blocked: completed ? '0' : '1', remaining_tables: completed ? '1' : '2',
        wave_state: completed ? 'IN_PROGRESS' : 'BLOCKED', open_pre_convert: '0', ...statusChange,
      }],
      wave_gate_latest: ['COMPACTION_COVERAGE', 'STREAM_STOP_COVERAGE', 'WRITER_STOP_COVERAGE'].map((gate_kind) => ({
        ...pin, gate_kind, evaluation_id: gate_kind, evaluated_at: at, source: '03_dry_run',
        verdict: 'PASS', passed: 'true', item_count: '0', notes: null,
      })),
      convert_authority_for_wave: members.filter((m) => m.state !== 'VALIDATED').map((m) => ({
        ...m, actor: 'sp', status: 'AUTHORIZED', reads_ok: 'true', evaluated_at: at, basis: 'TABLE_OWNER',
        missing_json: '[]', grant_requests_json: '[]', grant_sql_json: '[]',
      })),
    };
    vi.spyOn(reads, 'runControlQuery').mockImplementation((name, extra) => Promise.resolve(
      name === 'preflight_scope' && extra?.scope_batch_id
        ? [...members, done].map((m) => ({ ...m, batch_id: 'batch_01', batch_member_count: '3' }))
        : rows[name] ?? [],
    ));
    const { app, handlers } = fakeApp();
    registerConvertPreflightRoute(app);
    const get = async (query: Record<string, string>) => {
      const res = await call(handlers['/api/convert/preflight'], { query });
      expect(res.statusCode).toBe(200);
      return res.body;
    };
    const target = 'wave:w1';
    const http = await get({ target });
    const mcp = await tools.get('mtm_conversion_preflight')!.handler({ target }, {} as Request);
    const next = await tools.get('mtm_get_next_step')!.handler({ target }, {} as Request);
    const bulk = await get({ target: 'batch:batch_01', for: 'bulk_convert' });
    expect(ws.calls).toEqual([]);
    return { http, mcp, next, bulk, wave: reviewWave('p1', 'w1', members)! };
  }

  it('E02: refuses the mixed wave and batch without dropping the ready sibling or its review pin', async () => {
    const { http, mcp, next, bulk, wave } = await preview('BLOCKED');
    for (const result of [http, mcp, next]) {
      expect.soft(result).toMatchObject({ ...wave, verdict: 'BLOCKED', next_step: null, then: [],
        blockers: [{ full_name: 'c.s1.b', blocker_code: 'recent_vacuum_activity', remediation_statement: null }] });
    }
    expect.soft(bulk).toMatchObject({ next_step: null, batches: [{ next_step: null, rollup: 'UNKNOWN' }] });
    expect(bulk).toHaveProperty('notes', [expect.stringContaining('recent_vacuum_activity')]);
  });
  it('E02: preserves a mixed refusal without inventing a missing maintenance reason', async () => {
    const { http, mcp, next } = await preview('BLOCKED', true, {}, null);
    for (const result of [http, mcp, next]) {
      expect(result).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [], blockers: [] });
      expect(result).toHaveProperty('why', expect.stringMatching(/reason is unavailable/i));
    }
  });
  it.each([{ membership_complete: false }, { plan_run_id: 'old' }, { dry_run_ok: '2', validated: '0' }])(
    'S01/S02: contradictory partial-wave proof %j suppresses the proposal and digest on all three readers', async (over) => {
      const { http, mcp, next } = await preview('VALIDATED', true, over);
      for (const result of [http, mcp, next]) {
        expect(result).toMatchObject({ verdict: 'BLOCKED', next_step: null, then: [] });
        expect(result).not.toHaveProperty('scope_digest');
      }
    },
  );
  it('E01: missing sibling proof still withholds wave and batch proposals', async () => {
    const { http, mcp, next, bulk } = await preview('VALIDATED', false);
    for (const result of [http, mcp, next, bulk]) expect(result).toHaveProperty('next_step', null);
    expect(bulk).not.toHaveProperty('batch_digest');
  });
  it('S01/S02: a completed sibling’s retained history does not exclude it or hold the remaining work', async () => {
    const { http, mcp, next, bulk, wave } = await preview('VALIDATED');
    expect(wave.members).toHaveLength(2);
    expect(wave.actionable_members).toEqual([wave.members[0]]);
    for (const result of [http, mcp, next]) {
      expect(result).toMatchObject({ ...wave, verdict: 'READY_TO_CONVERT', blockers: [],
        next_step: { tool: 'mtm_convert', args: { expected_scope_digest: wave.scope_digest,
          expected_plan_run_id: 'p1', wave_ids: 'w1' } } });
    }
    expect(bulk).toMatchObject({ next_step: { tool: 'mtm_bulk_convert' },
      waves: [wave, { wave_id: 'w2', actionable_members: [] }] });
  });
});

describe('GET /api/convert/preflight', () => {
  it('returns runPreflight output for a target', async () => {
    const { app, handlers } = fakeApp();
    registerConvertPreflightRoute(app, {
      run: (t) => Promise.resolve({ target: t, verdict: 'READY_TO_CONVERT' }),
    });
    const res = fakeRes();
    handlers['/api/convert/preflight'](
      { query: { target: 'c.s' } } as unknown as Request,
      res as unknown as Response,
    );
    await flush();
    expect(res.body).toEqual({ target: 'c.s', verdict: 'READY_TO_CONVERT' });
  });
  it('400s on an empty target', async () => {
    const { app, handlers } = fakeApp();
    registerConvertPreflightRoute(app, { run: () => Promise.resolve({}) });
    const res = fakeRes();
    handlers['/api/convert/preflight'](
      { query: {} } as unknown as Request,
      res as unknown as Response,
    );
    await flush();
    expect(res.statusCode).toBe(400);
  });
  it('runs the preflight for the target when for is omitted', async () => {
    const { app, handlers } = fakeApp();
    const seen: unknown[] = [];
    registerConvertPreflightRoute(app, {
      run: (t) => {
        seen.push(t);
        return Promise.resolve({ target: t });
      },
    });
    const res = fakeRes();
    handlers['/api/convert/preflight'](
      { query: { target: 'wave:w1' } } as unknown as Request,
      res as unknown as Response,
    );
    await flush();
    expect(seen).toEqual(['wave:w1']);
  });
  it('for=bulk_convert keeps the legacy wave read but checks the bulk capability', async () => {
    const { app, handlers } = fakeApp();
    const seen: unknown[] = [];
    registerConvertPreflightRoute(app, {
      run: (t, alias) => {
        seen.push([t, alias]);
        return Promise.resolve({ target: t });
      },
    });
    const res = fakeRes();
    handlers['/api/convert/preflight'](
      { query: { target: 'wave:w1', for: 'bulk_convert' } } as unknown as Request,
      res as unknown as Response,
    );
    await flush();
    expect(seen).toEqual([['wave:w1', 'bulk_convert']]);
  });
  it('only an explicit batch token can request a batch review; no recommendation fallback', async () => {
    const { app, handlers } = fakeApp();
    registerConvertPreflightRoute(app, {
      run: () => Promise.reject(new Error('unexpected wave')),
      bulk: (batch_id) => Promise.resolve({ batch_id, batch_digest: 'digest' }),
    });
    const request = async (target: string, alias: string) => {
      const res = fakeRes();
      handlers['/api/convert/preflight']({ query: { target, for: alias } } as unknown as Request, res as unknown as Response);
      await flush();
      return res;
    };
    expect((await request('batch:batch_01', 'bulk_convert')).body).toEqual({ batch_id: 'batch_01', batch_digest: 'digest' });
    expect((await request('batch:', 'bulk_convert')).statusCode).toBe(400);
    expect((await request('batch:batch_01', 'convert')).statusCode).toBe(400);
  });
  it('400s on an unknown for value without running the preflight', async () => {
    const { app, handlers } = fakeApp();
    const seen: unknown[] = [];
    registerConvertPreflightRoute(app, {
      run: (t) => {
        seen.push(t);
        return Promise.resolve({ target: t });
      },
    });
    const res = fakeRes();
    handlers['/api/convert/preflight'](
      { query: { target: 'wave:w1', for: 'rollback' } } as unknown as Request,
      res as unknown as Response,
    );
    await flush();
    expect(res.statusCode).toBe(400);
    expect(seen).toEqual([]);
  });
});
