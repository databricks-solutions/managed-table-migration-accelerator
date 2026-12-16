import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reviewedJob } from '../jobs/reviewed-job.testutil.js';
import * as capability from '../jobs/review-capability.js';
import * as triggers from '../jobs/trigger-alias.js';
import { fakeWorkspace, runsByJob } from '../sdk/fakeWorkspace.testutil.js';
import { setWorkspaceForTest } from '../sdk/workspace.js';
import type { ConvertImpacts } from './convertImpacts.pure.js';
import * as preflight from './preflight.js';
import * as reads from './read-query.js';
import { liveWave, recommendation } from './recommendation.testutil.js';
import { allToolDefs, buildToolDefs, buildToolMap, listedTools, MCP_INSTRUCTIONS, normalizeAcceptHeader, normalizeOrigin, resolveAllowedOrigin } from './register-mcp.js';
import { DEPRECATED_TOOL_ALIASES, MCP_HIDDEN_ALIASES, MCP_HIDDEN_TOOLS, TOOL_NAME } from './job-tools.js';

const wave = { wave_ids: 'wave_01', expected_plan_run_id: 'p1', expected_scope_digest: 'a'.repeat(64) };
const approved = { ...wave, confirm_compaction_paused: true, confirm_vacuum_window: true, confirm: true };

describe('MCP_INSTRUCTIONS', () => {
  it('requires the exact reviewed preflight, not a recommendation, CLI fallback, schema or bucket', () => {
    expect(MCP_INSTRUCTIONS).toContain('expected_plan_run_id');
    expect(MCP_INSTRUCTIONS).toContain('expected_scope_digest');
    expect(MCP_INSTRUCTIONS).toContain('wave_ids');
    expect(MCP_INSTRUCTIONS).toMatch(/READY_TO_CONVERT.*not/i);
    expect(MCP_INSTRUCTIONS).not.toContain('convert / freeze / campaign use `target_schema`');
    expect(MCP_INSTRUCTIONS).toMatch(/never.*(fabricate|invent).*digest/i);
  });

  it('requires a separate, fresh human VACUUM confirmation before completing suggested conversion args', () => {
    expect(MCP_INSTRUCTIONS).toMatch(/confirm_vacuum_window/);
    expect(MCP_INSTRUCTIONS).toMatch(/fresh.*explicit.*human/i);
    expect(MCP_INSTRUCTIONS).toMatch(/never infer.*confirm=true/i);
    expect(MCP_INSTRUCTIONS).not.toContain('`next_step.args` EXACTLY as given');
  });

  it('routes intent to the recommendation tools and forbids inventing stages', () => {
    expect(MCP_INSTRUCTIONS).toContain('mtm_get_next_step');
    expect(MCP_INSTRUCTIONS).toContain('mtm_conversion_preflight');
    expect(MCP_INSTRUCTIONS).toContain('mtm_get_run_status');
    expect(MCP_INSTRUCTIONS).toMatch(/VERBATIM/);
    expect(MCP_INSTRUCTIONS).toMatch(/re-profile/i);
    expect(MCP_INSTRUCTIONS).toMatch(/confirm=true/);
    // #3: a SCOPED non-mutating stage is safe to run directly
    expect(MCP_INSTRUCTIONS).toMatch(/SCOPED non-mutating stage/i);
    expect(MCP_INSTRUCTIONS).toMatch(/safe to run/i);
    // estate-scope guardrail must be surfaced to the model
    expect(MCP_INSTRUCTIONS).toMatch(/confirm_estate=true/);
    expect(MCP_INSTRUCTIONS).toMatch(/ENTIRE\s+workspace estate/i);
  });

  it('describes the papercut workstreams so Genie routes them (and knows path-access has no tool)', () => {
    expect(MCP_INSTRUCTIONS).toMatch(/mtm_freeze/);
    expect(MCP_INSTRUCTIONS).toMatch(/mtm_unfreeze/);
    expect(MCP_INSTRUCTIONS).toMatch(/mtm_reshare/);
    expect(MCP_INSTRUCTIONS).toMatch(/mtm_enable_compat/);
    // compat needs a human location; the model must never invent one
    expect(MCP_INSTRUCTIONS).toMatch(/compat_location/);
    expect(MCP_INSTRUCTIONS).toMatch(/never invent/i);
    // path-based access: no code-fix tool, a human moves the code to the name (the default fix)
    expect(MCP_INSTRUCTIONS).toMatch(/[Pp]ath-based access has NO code-fix tool/);
    expect(MCP_INSTRUCTIONS).toMatch(/Name-based access is the DEFAULT fix/);
    expect(MCP_INSTRUCTIONS).toMatch(/mtm_get_path_access/);
    // redirect is an explicit customer opt-in, offered only after eligibility + costs are shown
    expect(MCP_INSTRUCTIONS).toMatch(/mtm_opt_in_path_redirect ONLY when the user explicitly says/);
    expect(MCP_INSTRUCTIONS).toMatch(/Never offer it first, never\s+for an ineligible table/);
    expect(MCP_INSTRUCTIONS).toMatch(/restart path-based streams/);
    expect(MCP_INSTRUCTIONS).not.toMatch(/upgrade the job or rewrite it/);
    // and the supported way to LOCATE consumers is the source scan, not a plain re-profile
    expect(MCP_INSTRUCTIONS).toMatch(/run_source_scan=true/);
    expect(MCP_INSTRUCTIONS).toMatch(/path_access_locations/);
    expect(MCP_INSTRUCTIONS).toMatch(/unfreeze \u2192 re-share \u2192 external readers \u2192 optimize/);
    expect(MCP_INSTRUCTIONS).toMatch(/mtm_enable_optimization/);
    expect(MCP_INSTRUCTIONS).toMatch(/enable_po_on_convert=false/);
    expect(MCP_INSTRUCTIONS).toMatch(/RETIRE_MAINTENANCE_JOB action[\s\S]*ADVISORY/);
    expect(MCP_INSTRUCTIONS).toMatch(/NO\s+retire tool/);
    expect(MCP_INSTRUCTIONS).toMatch(/Never claim a job was retired/);
    expect(MCP_INSTRUCTIONS).toMatch(/NON-BLANK defer_reason/);
    expect(MCP_INSTRUCTIONS).toMatch(/plan_run_id` \+ `wave_id/);
  });

  it('scopes to the in-context object and trusts the returned verdict over an earlier suggestion', () => {
    // Genie Code is contextual: a schema/table in context should be passed as `target`.
    expect(MCP_INSTRUCTIONS).toMatch(/in context/i);
    expect(MCP_INSTRUCTIONS).toMatch(/`target`/);
    // Must not re-loop the profiler on an assessed schema: NEEDS_DRY_RUN, not NEEDS_PROFILE.
    expect(MCP_INSTRUCTIONS).toMatch(/NEEDS_DRY_RUN/);
    expect(MCP_INSTRUCTIONS).toMatch(/NEEDS_VALIDATE/);
    expect(MCP_INSTRUCTIONS).toMatch(/NEEDS_FINISH/);
    expect(MCP_INSTRUCTIONS).toMatch(/NEEDS_PROFILE/);
  });

  it('tells the model read tools accept an optional schema/catalog scope', () => {
    expect(MCP_INSTRUCTIONS).toMatch(/optional .*schema.*catalog|schema\/catalog/i);
    // scoping a read is NOT a substitute for the what-next synthesizer
    expect(MCP_INSTRUCTIONS).toMatch(/mtm_get_next_step/);
  });

  it('instructions route writers through mtm_freeze and give ad-hoc writers no tool; mtm_stop_writer is not registered', () => {
    // Prove mtm_freeze is named FOR writer jobs specifically: a SINGLE sentence must contain BOTH
    // the writer-job phrase AND mtm_freeze (co-located), not two independent, unrelated mentions.
    const sentences = MCP_INSTRUCTIONS.replace(/\n/g, ' ').split(/(?<=\.)\s+/);
    const writerFreeze = sentences.find((s) => /writer job/i.test(s) && /mtm_freeze/i.test(s));
    expect(writerFreeze, 'expected one sentence naming mtm_freeze for writer jobs').toBeTruthy();
    // ad-hoc writers are advisory-only, like path-based access — never "handled".
    expect(MCP_INSTRUCTIONS.toLowerCase()).toMatch(/ad-hoc[\s\S]*no tool|no tool[\s\S]*ad-hoc/);
    const names = buildToolDefs({ MCP_TIER: 'v2' }).map((d) => d.name);
    expect(names).not.toContain('mtm_stop_writer');
  });
});

describe('normalizeOrigin', () => {
  it('prepends https:// to a bare hostname (the Databricks Apps DATABRICKS_HOST shape)', () => {
    expect(normalizeOrigin('ws.cloud.databricks.com')).toBe('https://ws.cloud.databricks.com');
  });
  it('preserves an existing scheme and strips any path/trailing slash', () => {
    expect(normalizeOrigin('https://ws.cloud.databricks.com/')).toBe('https://ws.cloud.databricks.com');
    expect(normalizeOrigin('https://ws.cloud.databricks.com/mcp')).toBe('https://ws.cloud.databricks.com');
  });
});

describe('resolveAllowedOrigin', () => {
  it('prefers an explicit MCP_ALLOWED_ORIGIN', () => {
    expect(resolveAllowedOrigin({ MCP_ALLOWED_ORIGIN: 'https://ws.databricks.com' })).toBe('https://ws.databricks.com');
  });
  it('falls back to DATABRICKS_HOST', () => {
    expect(resolveAllowedOrigin({ DATABRICKS_HOST: 'https://ws.cloud.databricks.com' })).toBe('https://ws.cloud.databricks.com');
  });
  it('normalizes a bare-hostname DATABRICKS_HOST to a full origin (scheme required for CORS match)', () => {
    expect(resolveAllowedOrigin({ DATABRICKS_HOST: 'ws.cloud.databricks.com' })).toBe('https://ws.cloud.databricks.com');
  });
  it('never returns "*" (returns false when nothing is configured)', () => {
    expect(resolveAllowedOrigin({})).toBe(false);
  });
});

describe('normalizeAcceptHeader', () => {
  it('widens a JSON-only Accept so it clears the transport 406 gate', () => {
    expect(normalizeAcceptHeader('application/json')).toBe('application/json, text/event-stream');
  });
  it('widens a wildcard Accept', () => {
    expect(normalizeAcceptHeader('*/*')).toBe('application/json, text/event-stream');
  });
  it('widens a missing/empty Accept', () => {
    expect(normalizeAcceptHeader(undefined)).toBe('application/json, text/event-stream');
    expect(normalizeAcceptHeader('')).toBe('application/json, text/event-stream');
  });
  it('leaves an already-compliant Accept untouched', () => {
    const ok = 'application/json, text/event-stream';
    expect(normalizeAcceptHeader(ok)).toBe(ok);
  });
});

describe('buildToolDefs', () => {
  it('v1: exposes read tools + preflight + non-mutating stages, no mutating tools', () => {
    const names = buildToolDefs({}).map((d) => d.name);
    expect(names).toContain('mtm_conversion_preflight');
    expect(names).toContain('mtm_get_next_step');
    expect(names).toContain('mtm_run_profiler');
    expect(names).not.toContain('mtm_convert');
  });
  it('tool names are unique (mtm_get_next_step is not registered twice)', () => {
    const names = buildToolDefs({ MCP_TIER: 'v2' }).map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((n) => n === 'mtm_get_next_step')).toHaveLength(1);
  });
  it('mtm_get_next_step advertises an OPTIONAL target (callable with no args for the estate-wide step)', () => {
    const nextStep = buildToolDefs({}).find((d) => d.name === 'mtm_get_next_step')!;
    const required = (nextStep.inputSchema as { required?: string[] }).required ?? [];
    expect(required).not.toContain('target');
    const props = (nextStep.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    expect(Object.keys(props)).toEqual(expect.arrayContaining(['target', 'scope', 'schema', 'table']));
  });
  it('exposes mtm_get_run_status (read tool) with an optional alias, in v1 and v2', () => {
    for (const env of [{}, { MCP_TIER: 'v2' }]) {
      const runStatus = buildToolDefs(env).find((d) => d.name === 'mtm_get_run_status');
      expect(runStatus).toBeDefined();
      const required = (runStatus!.inputSchema as { required?: string[] }).required ?? [];
      expect(required).not.toContain('alias');
    }
  });
  it('v2: adds mutating tools with a required confirm in the advertised schema', () => {
    const defs = buildToolDefs({ MCP_TIER: 'v2' });
    const convert = defs.find((d) => d.name === 'mtm_convert');
    expect(convert).toBeDefined();
    const req = (convert!.inputSchema as { required?: string[] }).required ?? [];
    expect([...req].sort()).toEqual(Object.keys(approved).sort());
    expect(Object.keys(convert!.inputSchema.properties ?? {}).sort()).toEqual(Object.keys(approved).sort());
    expect(convert!.inputSchema).toMatchObject({
      additionalProperties: false,
      properties: {
        confirm: { type: 'boolean', const: true },
        confirm_compaction_paused: { type: 'boolean', const: true },
        confirm_vacuum_window: { type: 'boolean', const: true },
        expected_scope_digest: { type: 'string' },
      },
    });
    expect(convert!.inputSchema).toHaveProperty('properties.expected_scope_digest.pattern', expect.any(String));
    expect(convert!.inputSchema).toHaveProperty('properties.confirm_vacuum_window.description', expect.stringMatching(/VACUUM.*120/i));
  });
  it('no advertised tool exposes a bare "pause a job" knob (writer-stop rides the gated freeze bracket)', () => {
    const defs = buildToolDefs({ MCP_TIER: 'v2' });
    const forbidden = /^(job_id|pause_job|stop_job|writer_job_id|pause_status)$/;
    for (const d of defs) {
      const props = Object.keys((d.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      expect(props.filter((p) => forbidden.test(p)), `${d.name} exposes a bare pause-job knob`).toEqual([]);
    }
  });
  it('a mutating tool called without confirm returns needs_confirmation and triggers nothing', async () => {
    const defs = buildToolDefs({ MCP_TIER: 'v2' });
    const convert = defs.find((d) => d.name === 'mtm_convert')!;
    const out = await convert.handler({ target_schema: 'cat.sales' }, { headers: {} } as never);
    expect(out).toMatchObject({ needs_confirmation: true, alias: 'convert' });
  });
  it('a heavy read stage advertises an OPTIONAL confirm_estate flag', () => {
    const dryRun = buildToolDefs({}).find((d) => d.name === 'mtm_dry_run')!;
    const props = (dryRun.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    expect(props).toHaveProperty('confirm_estate');
    const required = (dryRun.inputSchema as { required?: string[] }).required ?? [];
    expect(required).not.toContain('confirm_estate');
  });
  it('an UNSCOPED dry_run returns needs_confirmation (scope=estate) and triggers nothing', async () => {
    const dryRun = buildToolDefs({}).find((d) => d.name === 'mtm_dry_run')!;
    const out = await dryRun.handler({}, { headers: {} } as never);
    expect(out).toMatchObject({ needs_confirmation: true, scope: 'estate', alias: 'dry_run' });
  });
  it('mtm_convert rejects gate-downgrade knobs even with confirm=true (enforces the advertised strict schema)', async () => {
    const defs = buildToolDefs({ MCP_TIER: 'v2' });
    const convert = defs.find((d) => d.name === 'mtm_convert')!;
    // A client trying to smuggle require_compaction_frozen=false past the MCP
    // surface must be rejected before triggerAlias — the strict advertised
    // schema has no such knob, so it is an unrecognized key.
    await expect(
      convert.handler(
        { ...approved, require_compaction_frozen: false },
        { headers: {} } as never,
      ),
    ).rejects.toThrow(/Invalid arguments/);
  });
});

describe('reviewed conversion advice', () => {
  const tools = buildToolMap({ MCP_TIER: 'v2' });
  const req = { headers: {} } as never;
  const target = 'wave:wave_01';
  const member = { full_name: 'cat.a.t', eligibility: 'ELIGIBLE', state: 'DRY_RUN_OK', state_revision: '0' };
  const ready = {
    target, resolved_as: 'wave' as const, verdict: 'READY_TO_CONVERT' as const, why: 'Ready', recommendation: 'Review this wave.',
    plan_run_id: 'p1', wave_id: 'wave_01', scope_digest: wave.expected_scope_digest, bucket: 'pilot',
    members: [member], actionable_members: [member],
    next_step: { tool: 'mtm_convert', args: { ...wave, confirm: true, confirm_compaction_paused: true }, mutating: true, reversible: true },
    then: ['mtm_validate'], do_not: [], blockers: [],
    writers: { has_adhoc_writer: null, stop_coverage: null, jobs: [], will_be_paused: [] },
  };

  afterEach(() => { vi.restoreAllMocks(); });

  it.each([{ target: '   ' }, { target, scope: 'cat.a' }])('does not widen an ambiguous focus to a different review: %j', async (args) => {
    const query = vi.spyOn(reads, 'runControlQuery').mockResolvedValue([]);
    const run = vi.spyOn(preflight, 'runPreflight').mockResolvedValue(ready);
    await expect(tools.get('mtm_get_next_step')!.handler(args, req)).rejects.toMatchObject({ status: 400 });
    expect(run).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each(['mtm_conversion_preflight', 'mtm_get_next_step'])('%s exposes review pins but no prefilled human confirmations', async (name) => {
    const launch = vi.spyOn(triggers, 'triggerAlias');
    const run = vi.spyOn(preflight, 'runPreflight').mockResolvedValue(ready);
    const result = await tools.get(name)!.handler({ target }, req);
    expect(result).toHaveProperty('next_step.args', wave);
    expect(result).toHaveProperty('members', [member]);
    expect(result).toHaveProperty('do_not', expect.arrayContaining([
      expect.stringMatching(/confirm\b.*confirm_compaction_paused.*confirm_vacuum_window/),
    ]));
    expect(run).toHaveBeenCalledWith(target);
    expect(launch).not.toHaveBeenCalled();
  });

  it.each(['mtm_conversion_preflight', 'mtm_get_next_step'])('%s requires the current published restart and never pre-approves it', async (name) => {
    const args = { plan_run_id: 'p1', wave_id: 'wave_01', confirm_execute: true };
    const row = recommendation('unfreeze', { next_wave_id: 'wave_01', next_group_key: 'cat.a', next_selector: 'cat.a' });
    const scoped = { ...row, scope_key: 'cat.a', scope_status: 'ACTIVE' };
    vi.spyOn(capability, 'supportsReviewedJob').mockResolvedValue(true);
    const rows: Record<string, Record<string, unknown>[]> = {
      preflight_scope: [{ ...member, state: 'VALIDATED', operation_id: null, bucket: 'normal',
        wave_id: 'wave_01', plan_run_id: 'p1', current_plan_run_id: 'p1', scope_count: '1', wave_member_count: '1', producer_evidence_ok: true }],
      wave_plan_status: [{ ...liveWave, wave_id: 'wave_01', group_key: 'cat.a',
        schema_count: 1, wave_schema: 'a', total_tables: 1, dropped: 0, dry_run_ok: 0, converted: 0,
        converted_external: 0, validated: 1, cleaned: 0, blocked: 0, rolled_back: 0, remaining_tables: 0, flags_outranking: 0,
        wave_state: 'DONE', fully_migrated: true, optimize_pending: false, open_post_convert_holding: 0, open_reshare: 0, open_compat: 0 }],
      migration_next_actions: [row], migration_next_actions_by_scope: [scoped],
    };
    vi.spyOn(reads, 'runControlQuery').mockImplementation((query) => Promise.resolve(rows[query] ?? []));
    const result = await tools.get(name)!.handler({ target }, req);
    expect(result).toHaveProperty('next_step.args', args);
    expect(result).toHaveProperty('recommendation', expect.stringMatching(/explicit.*confirm=true/i));
    expect(JSON.stringify(result)).not.toContain('"confirm":true');
    expect(JSON.stringify(result)).not.toContain('snapshot-1');
    scoped.snapshot_id = 'older';
    expect(await tools.get(name)!.handler({ target }, req)).toMatchObject({ next_step: null, then: [], verdict: 'BLOCKED' });
  });

  it('never relays a preflight authorization with a missing plan and no remaining selector', async () => {
    vi.spyOn(preflight, 'runPreflight').mockResolvedValue({
      ...ready, verdict: 'NEEDS_PERMISSION', plan_run_id: null,
      next_step: { ...ready.next_step, tool: 'mtm_authorize_convert', args: { confirm: true, confirm_execute: true } },
    });
    expect(await tools.get('mtm_get_next_step')!.handler({ target }, req)).toMatchObject({ next_step: null, then: [] });
  });

  it('does not attach a new plan’s impacts to an estate recommendation for a reused wave ID', async () => {
    vi.spyOn(reads, 'runControlQuery').mockImplementation((name) => Promise.resolve(name === 'migration_next_actions'
      ? [recommendation('convert', { plan_run_id: 'old', next_wave_id: 'wave_01' })]
      : [{ ...liveWave, plan_run_id: 'old', wave_id: 'wave_01' }]));
    vi.spyOn(preflight, 'runPreflight').mockResolvedValue({ ...ready, impacts: {} as ConvertImpacts });
    const result = await tools.get('mtm_get_next_step')!.handler({}, req);
    expect(result).not.toHaveProperty('impacts');
    expect(result).not.toHaveProperty('next_step.args.expected_scope_digest');
    expect(result).toMatchObject({ disposition: 'UNKNOWN', next_step: null });
  });

  it.each([[], [recommendation('done'), recommendation('done')], [{ next_step_kind: 'done' }]])(
    'does not choose an absent, duplicated or legacy snapshot %#', async (...rows) => {
      vi.spyOn(reads, 'runControlQuery').mockResolvedValue(rows);
      expect(await tools.get('mtm_get_next_step')!.handler({}, req)).toMatchObject({
        disposition: 'UNKNOWN', next_step: null, exact_command: null, then: [],
      });
    },
  );

  it.each([null, { plan_stale: 'true' }, { plan_run_id: 'other' }, { bucket: 'streaming' },
    { group_key: 'cat.other' }, { claimed: '1' }, { converting: '1' }, { rolling_back: '1' }])(
    'checks the selected wave before proposing a job: %j', async (over) => {
      const query = vi.spyOn(reads, 'runControlQuery').mockImplementation((name) => Promise.resolve(name === 'migration_next_actions'
        ? [recommendation('freeze', { exact_command: 'stale command' })] : over ? [{ ...liveWave, ...over }] : []));
      const run = vi.spyOn(preflight, 'runPreflight');
      const result = await tools.get('mtm_get_next_step')!.handler({}, req);
      expect(query).toHaveBeenCalledWith('wave_plan_status', { scope_plan_run_id: 'p1', scope_wave_id: 'wave_02' });
      expect(result).toMatchObject({ disposition: 'UNKNOWN', next_step: null, exact_command: null, then: [] });
      expect(run).not.toHaveBeenCalled();
    },
  );

  it('withdraws the optimize proposal if 08c finishes between publication and wave reads', async () => {
    const row = recommendation('optimize');
    const wave = { ...liveWave, wave_state: 'AWAITING_ACTIONS', fully_migrated: true,
      optimize_pending: true, open_post_convert_holding: 0, open_reshare: 0, open_compat: 0 };
    vi.spyOn(reads, 'runControlQuery').mockImplementation((name) => {
      if (name === 'migration_next_actions') return Promise.resolve([row]);
      if (name === 'migration_next_actions_by_scope') return Promise.resolve([{ ...row, scope_key: 'cat.bronze', scope_status: 'ACTIVE' }]);
      if (name === 'wave_plan_status') return Promise.resolve([wave]);
      throw Error(name);
    });
    const next = tools.get('mtm_get_next_step')!;
    expect(await next.handler({}, req)).toHaveProperty('next_step.tool', 'mtm_enable_optimization');
    wave.optimize_pending = false;
    for (const args of [{}, { target: 'cat.bronze' }]) {
      expect(await next.handler(args, req)).toMatchObject({ disposition: 'UNKNOWN', next_step: null, then: [], exact_command: null });
    }
  });

  it('relays interrupted streaming review, never a live ready preflight or a stale command', async () => {
    const directive = 'Inspect the interrupted streaming operation. Do not relaunch the conversion.';
    vi.spyOn(reads, 'runControlQuery').mockResolvedValue([recommendation('blocked', {
      directive, remaining_reasons: '["RECOVERY","STREAMING"]', exact_command: 'stale command',
      next_wave_id: 'wave_02', next_bucket: 'streaming', next_group_key: 'cat.bronze', next_selector: 'cat.bronze',
    })]);
    const run = vi.spyOn(preflight, 'runPreflight').mockResolvedValue(ready);
    expect(await tools.get('mtm_get_next_step')!.handler({}, req)).toMatchObject({
      disposition: 'REVIEW', next_step_kind: 'blocked', recommendation: directive, exact_command: null,
      remaining_reasons: ['RECOVERY', 'STREAMING'], next_step: null, then: [],
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('uses the same snapshot for estate and focus and keeps streaming validation scoped', async () => {
    const row = recommendation('validate', { next_bucket: 'streaming', remaining_reasons: '["STREAMING","VALIDATION"]' });
    vi.spyOn(reads, 'runControlQuery').mockImplementation((name) => {
      if (name === 'migration_next_actions') return Promise.resolve([row]);
      if (name === 'migration_next_actions_by_scope') return Promise.resolve([{ ...row, scope_key: 'cat.bronze', scope_status: 'ACTIVE', pin_rank: '2' }]);
      if (name === 'wave_plan_status') return Promise.resolve([{ ...liveWave, bucket: 'streaming', wave_state: 'IN_PROGRESS', converted: '1' }]);
      throw Error(name);
    });
    const run = vi.spyOn(preflight, 'runPreflight');
    for (const args of [{}, { target: 'cat.bronze' }]) {
      const result = await tools.get('mtm_get_next_step')!.handler(args, req);
      expect(result).toMatchObject({
        disposition: 'ACTIVE', next_step_kind: 'validate', snapshot_id: row.snapshot_id,
        next_step: { tool: 'mtm_validate', args: { catalog_filter: 'cat', schema_filter: 'bronze' } },
      });
      if (args.target) expect(result).toHaveProperty('focus.pin_rank', 2);
    }
    expect(run).not.toHaveBeenCalled();
  });
});

describe('mtm_convert dispatch', () => {
  const convert = buildToolMap({ MCP_TIER: 'v2' }).get('mtm_convert')!;
  const req = { headers: {} } as never;
  const scope = { ...wave, confirm_compaction_paused: true };
  const ws = fakeWorkspace({
    ...runsByJob({}),
    getJob: (id) => Promise.resolve(reviewedJob('convert', id)),
    runNow: () => Promise.resolve({ run_id: 42 }),
    getRun: () => Promise.resolve({}),
  });

  beforeEach(() => {
    vi.stubEnv('DATABRICKS_JOB_CONVERT', '123');
    vi.stubEnv('DATABRICKS_JOB_CONDUCTOR', '1');
    vi.stubEnv('MIGRATION_CATALOG', 'control');
    vi.stubEnv('MIGRATION_SCHEMA', 'migration');
    vi.stubEnv('MTM_TELEMETRY_ENABLED', 'false');
    setWorkspaceForTest({ app: () => ws });
  });
  afterEach(() => {
    setWorkspaceForTest(null);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    ws.calls.length = 0;
  });

  it.each([
    { wave_ids: 'wave_01' }, { target_schema: 'cat.sales' }, { bucket: 'streaming' },
    { ...wave, confirm_compaction_paused: 'true' }, { ...wave, confirm_compaction_paused: false },
    { ...wave, expected_scope_digest: undefined }, { ...wave, expected_plan_run_id: undefined },
    { ...wave, confirm_estate: true }, { ...wave, wave_ids: 'wave_01,wave_02' },
    { ...wave, target_schema: '' }, { ...wave, recent_optimize_minutes: 0 },
  ])('refuses incomplete or widened requests before triggerAlias: %j', async (params) => {
    const launch = vi.spyOn(triggers, 'triggerAlias');
    await expect(convert.handler({
      confirm: true, confirm_compaction_paused: true, confirm_vacuum_window: true, ...params,
    }, req)).rejects.toMatchObject({ status: 400 });
    expect(launch).not.toHaveBeenCalled();
    expect(ws.calls).toEqual([]);
  });

  it('passes only the exact reviewed job args, and never retries a refused deployment', async () => {
    const refusal = new triggers.TriggerError(409, 'Reviewed conversion not supported');
    const launch = vi.spyOn(triggers, 'triggerAlias').mockRejectedValue(refusal);
    await expect(convert.handler(approved, req)).rejects.toBe(refusal);
    expect(launch).toHaveBeenCalledTimes(1);
    const [alias, params, opts] = launch.mock.calls[0];
    expect(alias).toBe('convert');
    expect(params).toEqual({ ...scope, confirm_vacuum_window: true });
    expect(opts).toMatchObject({ headers: {}, surface: 'mcp' });
    expect(opts.requestId).toBeTruthy();
  });

  it('generic approval and compaction never authorize an unconfirmed VACUUM window', async () => {
    await expect(convert.handler({ ...scope, confirm: true }, req)).rejects.toMatchObject({
      status: 400, issues: [{ path: ['confirm_vacuum_window'] }],
    });
    expect(ws.calls).toEqual([]);
  });

  it('VACUUM confirmation cannot replace the strict generic approval', async () => {
    const result = await convert.handler({ ...scope, confirm_vacuum_window: true, confirm: 'true' }, req);
    expect(result).toMatchObject({ needs_confirmation: true });
    expect(result).toHaveProperty('note', expect.stringMatching(/confirm_vacuum_window/));
    expect(result).toHaveProperty('note', expect.stringContaining('mtm_conversion_preflight'));
    expect(ws.calls).toEqual([]);
  });

  it('forwards the explicit job attestations but not the MCP-only approval', async () => {
    await convert.handler({ ...scope, confirm_vacuum_window: true, confirm: true }, req);
    const run = ws.calls.find((c) => c.method === 'runNow');
    expect(run?.args[0]).toHaveProperty('job_parameters', {
      ...wave, confirm_compaction_paused: 'true', confirm_vacuum_window: 'true',
    });
  });
});

describe('finish tools (M4)', () => {
  const req = { headers: {} } as never;
  const v2 = () => buildToolDefs({ MCP_TIER: 'v2' });
  const tool = (name: string) => v2().find((d) => d.name === name)!;
  const props = (name: string) =>
    Object.keys((tool(name).inputSchema as { properties?: Record<string, unknown> }).properties ?? {});

  it('mtm_enable_optimization is absent in v1 and advertises confirm + the 08c params in v2', () => {
    expect(buildToolDefs({}).map((d) => d.name)).not.toContain('mtm_enable_optimization');
    const required = (tool('mtm_enable_optimization').inputSchema as { required?: string[] }).required ?? [];
    expect(required).toContain('confirm');
    expect(props('mtm_enable_optimization')).toEqual(expect.arrayContaining([
      'plan_run_id', 'wave_id', 'target_schema', 'enable_po_on_convert', 'auto_liquid_policy', 'confirm_execute',
    ]));
  });
  it('mtm_enable_optimization without confirm returns needs_confirmation and triggers nothing', async () => {
    const out = await tool('mtm_enable_optimization').handler({ plan_run_id: 'p1', wave_id: 'w1' }, req);
    expect(out).toMatchObject({ needs_confirmation: true, alias: 'enable_optimization' });
  });
  it('mtm_reshare / mtm_enable_compat advertise the finish-action fields', () => {
    for (const name of ['mtm_reshare', 'mtm_enable_compat']) {
      expect(props(name), name).toEqual(expect.arrayContaining(['finish_action', 'defer_reason', 'action_keys']));
    }
  });
  it.each(['mtm_reshare', 'mtm_enable_compat'])('%s rejects the refine-only cases before triggering', async (name) => {
    const bad: Record<string, unknown>[] = [
      { finish_action: 'defer', confirm_execute: true },                       // defer with no reason
      { finish_action: 'defer', defer_reason: '   ', confirm_execute: true },  // blank reason
      { finish_action: 'reopen', action_keys: ' , ', confirm_execute: true },  // separator-only keys
      { action_keys: 'k1', confirm_execute: true },                            // keys without defer|reopen
    ];
    for (const args of bad) {
      await expect(
        tool(name).handler({ confirm: true, target_schema: 'cat.sales', ...args }, req),
        JSON.stringify(args),
      ).rejects.toThrow(/Invalid arguments/);
    }
  });
});

describe('path-based access tools', () => {
  const req = { headers: {} } as never;
  const find = (env: NodeJS.ProcessEnv, name: string) => buildToolDefs(env).find((d) => d.name === name);

  it('mtm_get_path_access is a read tool in v1 and v2 with optional schema/catalog/table', () => {
    for (const env of [{}, { MCP_TIER: 'v2' }]) {
      const def = find(env, 'mtm_get_path_access');
      expect(def).toBeDefined();
      expect(Object.keys(def!.inputSchema.properties ?? {}).sort()).toEqual(['catalog', 'schema', 'table']);
      expect(def!.inputSchema.required ?? []).toEqual([]);
    }
  });
  it('mtm_get_path_access rejects unknown arguments before any read', async () => {
    await expect(find({}, 'mtm_get_path_access')!.handler({ bogus: 'x' }, req)).rejects.toThrow(/Invalid arguments/);
  });
  it('mtm_opt_in_path_redirect is v2 only and advertises a required confirm', () => {
    expect(find({}, 'mtm_opt_in_path_redirect')).toBeUndefined();
    const def = find({ MCP_TIER: 'v2' }, 'mtm_opt_in_path_redirect')!;
    expect(def.inputSchema.required ?? []).toEqual(expect.arrayContaining(['confirm', 'action', 'tables']));
    expect(Object.keys(def.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(['action', 'tables', 'reason', 'confirm_execute', 'confirm']),
    );
  });
  it('mtm_opt_in_path_redirect without confirm returns needs_confirmation and triggers nothing', async () => {
    const out = await find({ MCP_TIER: 'v2' }, 'mtm_opt_in_path_redirect')!.handler(
      { action: 'accept', tables: 'c.s.t', reason: 'vendor code' },
      req,
    );
    expect(out).toMatchObject({ needs_confirmation: true, tool: 'mtm_opt_in_path_redirect' });
  });
  it('mtm_opt_in_path_redirect rejects an accept with no reason and any profiler knob, even with confirm', async () => {
    const def = find({ MCP_TIER: 'v2' }, 'mtm_opt_in_path_redirect')!;
    for (const args of [
      { action: 'accept', tables: 'c.s.t' },
      { action: 'revoke', tables: 'c.s.t', run_source_scan: true },
      { action: 'revoke', tables: 'c.s.t', path_redirect_action: 'accept' },
    ]) {
      await expect(def.handler({ confirm: true, ...args }, req), JSON.stringify(args)).rejects.toThrow(/Invalid arguments/);
    }
  });
});

describe('withheld bulk tools (design §8 Q1, decided at M6.3)', () => {
  it('mtm_get_bulk_status is built but withheld from tools/list in v1 and v2', () => {
    for (const env of [{}, { MCP_TIER: 'v2' }]) {
      expect(allToolDefs(env).map((d) => d.name)).toContain('mtm_get_bulk_status');
      expect(buildToolDefs(env).map((d) => d.name)).not.toContain('mtm_get_bulk_status');
    }
  });
  it('a withheld tool is not callable: tools/call dispatches only the listed tools', () => {
    for (const env of [{}, { MCP_TIER: 'v2' }]) {
      const map = buildToolMap(env);
      expect(map.has('mtm_get_bulk_status')).toBe(false);
      expect(map.has('mtm_bulk_convert')).toBe(false);
      for (const name of MCP_HIDDEN_TOOLS) expect(map.has(name)).toBe(false);
      const listed = buildToolDefs(env).map((d) => d.name);
      const aliases = Object.entries(DEPRECATED_TOOL_ALIASES).filter(([, cur]) => listed.includes(cur)).map(([old]) => old);
      expect([...map.keys()]).toEqual([...listed, ...aliases]);
    }
  });
  it('tools/list advertises each tool once, by its current name (aliases stay callable only)', () => {
    for (const env of [{}, { MCP_TIER: 'v2' }]) {
      const names = listedTools(buildToolMap(env)).map((d) => d.name);
      expect(new Set(names).size, names.join(',')).toBe(names.length);
      expect(names).toEqual(buildToolDefs(env).map((d) => d.name));
      for (const old of Object.keys(DEPRECATED_TOOL_ALIASES)) expect(names).not.toContain(old);
    }
  });
  it('each deprecated tool name dispatches to its listed replacement and is not in tools/list', () => {
    expect(DEPRECATED_TOOL_ALIASES).toEqual({ mtm_lease_ownership: 'mtm_authorize_convert', mtm_get_ownership_gap: 'mtm_get_convert_permissions' });
    const env = { MCP_TIER: 'v2' };
    const map = buildToolMap(env);
    const listed = buildToolDefs(env).map((d) => d.name);
    for (const [old, cur] of Object.entries(DEPRECATED_TOOL_ALIASES)) {
      expect(listed).not.toContain(old);
      expect(map.get(old), old).toBe(map.get(cur));
    }
    // v1 has no mutating tools, so the authorize alias is not callable there either
    expect(buildToolMap({}).has('mtm_lease_ownership')).toBe(false);
    expect(buildToolMap({}).has('mtm_get_ownership_gap')).toBe(true);
  });
  it('no listed tool advertises a batch_id argument (bulk stays off MCP)', () => {
    for (const env of [{}, { MCP_TIER: 'v2' }]) {
      for (const d of buildToolDefs(env)) {
        const props = (d.inputSchema.properties ?? {}) as Record<string, unknown>;
        expect(Object.keys(props), d.name).not.toContain('batch_id');
      }
    }
  });
  it('withholds every MCP_HIDDEN_TOOLS name and nothing else', () => {
    const all = allToolDefs({ MCP_TIER: 'v2' }).map((d) => d.name);
    const listed = buildToolDefs({ MCP_TIER: 'v2' }).map((d) => d.name);
    expect(all.filter((n) => !listed.includes(n))).toEqual([...MCP_HIDDEN_TOOLS]);
  });
  it('the instructions name no withheld tool', () => {
    const withheld = [...MCP_HIDDEN_TOOLS, ...MCP_HIDDEN_ALIASES.map((a) => TOOL_NAME[a])];
    for (const name of withheld) expect(MCP_INSTRUCTIONS).not.toContain(name);
  });
  it('mtm_get_bulk_status advertises only an optional batch_id', () => {
    const def = allToolDefs({}).find((d) => d.name === 'mtm_get_bulk_status');
    const props = (def?.inputSchema.properties ?? {}) as Record<string, unknown>;
    expect(Object.keys(props)).toEqual(['batch_id']);
    expect(def?.inputSchema.required ?? []).toEqual([]);
  });
});

describe('focus mode + team pins over MCP', () => {
  const req = { headers: {} } as never;
  const find = (env: NodeJS.ProcessEnv, name: string) => buildToolDefs(env).find((d) => d.name === name);

  it('mtm_list_schema_steps is a read tool in every tier', () => {
    expect(find({}, 'mtm_list_schema_steps')).toBeDefined();
    expect(find({ MCP_TIER: 'v2' }, 'mtm_list_schema_steps')!.inputSchema.required ?? []).toEqual([]);
  });

  it('mtm_recompute_next_step never advertises the pin fields', () => {
    for (const env of [{}, { MCP_TIER: 'v2' }]) {
      const def = find(env, 'mtm_recompute_next_step')!;
      expect(Object.keys(def.inputSchema.properties ?? {}).filter((k) => k.startsWith('pin_'))).toEqual([]);
    }
  });

  it('mtm_set_focus_pins is v2 only and advertises a required confirm', () => {
    expect(find({}, 'mtm_set_focus_pins')).toBeUndefined();
    const def = find({ MCP_TIER: 'v2' }, 'mtm_set_focus_pins')!;
    expect(def.inputSchema.required ?? []).toEqual(expect.arrayContaining(['confirm', 'action']));
    expect(Object.keys(def.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(['action', 'schema', 'rank', 'reason', 'confirm']),
    );
  });

  it('mtm_set_focus_pins without confirm triggers nothing', async () => {
    const out = await find({ MCP_TIER: 'v2' }, 'mtm_set_focus_pins')!.handler(
      { action: 'add', schema: 'cat.sales', reason: 'Q4' },
      req,
    );
    expect(out).toMatchObject({ needs_confirmation: true, tool: 'mtm_set_focus_pins' });
  });

  it('mtm_set_focus_pins rejects incomplete or unknown args, even with confirm', async () => {
    const def = find({ MCP_TIER: 'v2' }, 'mtm_set_focus_pins')!;
    for (const args of [
      { action: 'add', schema: 'cat.sales' },
      { action: 'add', reason: 'Q4' },
      { action: 'move', schema: 'cat.sales' },
      { action: 'remove' },
      { action: 'promote', schema: 'cat.sales' },
      { action: 'clear', pin_action: 'clear' },
    ]) {
      await expect(def.handler({ confirm: true, ...args }, req), JSON.stringify(args)).rejects.toThrow(/Invalid arguments/);
    }
  });

  it('instructs the agent to carry a named schema as target and to pin only on request', () => {
    expect(MCP_INSTRUCTIONS).toMatch(/keep passing it as `target`/);
    expect(MCP_INSTRUCTIONS).toMatch(/mtm_list_schema_steps/);
    expect(MCP_INSTRUCTIONS).toMatch(/mtm_set_focus_pins only when the user/);
  });
});
