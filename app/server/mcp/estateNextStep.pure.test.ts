import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readerDoNot, type ConvertImpacts } from './convertImpacts.pure.js';
import { preconvertReaderWarning } from '../../client/src/lib/compatOpenApis.pure.js';
import {
  ALIAS_TO_TOOL,
  buildEstateHints,
  buildEstateNextStep,
  estateImpactsScope,
  FIRST_PROFILE_ALIAS,
  KIND_TO_ALIAS,
  MUTATING_ALIASES as PURE_MUTATING,
  PIPELINE,
} from './estateNextStep.pure.js';
import { TOOL_NAME, isMutating } from './job-tools.js';
import { backendStepJobAlias } from './stepJobAlias.testutil.js';
import { expectSuggestedArgs } from './suggestedArgs.testutil.js';
import { liveWave, recommendation } from './recommendation.testutil.js';

const CONVERT_ROW: Record<string, unknown> = {
  ...recommendation('convert'),
  next_group_key: 'main.e2e_real_silver',
  next_selector: 'main.e2e_real_silver',
  next_selector_kind: 'target_schema',
  next_wave_id: 'wave_02',
  mutates: 'true',
  reversible: 'true',
  max_downtime_min: '1.5',
  recommended_warehouse: 'X-Large',
  estate_remaining_tables: '119',
  estate_total_tables: '119',
  estate_pct_migrated: '0.0',
  directive: 'Convert e2e_real_silver (24 tables ready).',
  exact_command: 'databricks bundle run job_04_convert -t e2e --params target_schema=main.e2e_real_silver,confirm_compaction_paused=true',
  next_next_preview: 'Then validate wave_02.',
  blockers_summary: null,
  prev_summary: 'silver dry-run passed',
};

describe('buildEstateNextStep', () => {
  const shared = JSON.parse(readFileSync(
    new URL('../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url), 'utf8',
  )) as { id: string; reason: string; decision: string }[];
  it.each(['D01', 'D02', 'D03', 'D04'])('preserves backend review without offering a launch: %s', (id) => {
    const { decision, reason } = shared.find((row) => row.id === id)!;
    const out = buildEstateNextStep(recommendation('blocked', {
      disposition: decision, remaining_reasons: JSON.stringify([reason]), plan_finished: String(id === 'D03'),
    }));
    expect(out).toMatchObject({
      disposition: 'REVIEW', remaining_reasons: [reason], plan_finished: id === 'D03',
      next_step: null, exact_command: null, then: [],
    });
  });

  it('routes a convert recommendation to read-only review and suppresses stale launch instructions', () => {
    const out = buildEstateNextStep(CONVERT_ROW);
    expect(out.verdict).toBe('convert');
    expect(out.next_step).toEqual({
      tool: 'mtm_conversion_preflight', args: { target: 'wave:wave_02' }, mutating: false, reversible: false,
    });
    // schema leads, catalog is parenthetical — a trailing-truncation can't hide "e2e_real_silver"
    expect(out.recommendation).toMatch(/e2e_real_silver \(catalog main\)/);
    expect(out.recommendation).toContain('mtm_conversion_preflight');
    expect(out.recommendation).toContain('wave:wave_02');
    expect(out.recommendation).not.toMatch(/confirm=true|mtm_convert\b/);
    expect(out.then).toEqual([]);
    expect(out.exact_command).toBeNull();
    expect(out.directive).toBeNull();
    expect(out.next_preview).toBeNull();
    expect(out.estate?.estate_total_tables).toBe('119');
    expect(out.do_not[0]).toMatch(/do not invent, reorder, or skip/i);
    expect(out.do_not.join(' ')).toMatch(/WAVE-ATOMIC/);
  });

  it('never constructs a conversion from a stored plan, digest or readiness flag', () => {
    for (const row of [
      CONVERT_ROW,
      { ...CONVERT_ROW, scope_digest: 'a'.repeat(64), readiness_evaluated: 'true' },
    ]) {
      const out = buildEstateNextStep(row);
      expect(out.next_step?.tool).toBe('mtm_conversion_preflight');
      expect(out.next_step?.args).toEqual({ target: 'wave:wave_02' });
      expect(out.recommendation).toMatch(/review/i);
      expect(out.hints.join(' ')).not.toMatch(/resume it/i);
      expect(out.hints.join(' ')).toMatch(/no VACUUM.*120 min/i);
      expectSuggestedArgs(out.next_step!.tool, out.next_step!.args);
    }
  });

  it.each([
    { next_step_kind: 'resume' }, { resume_needed: 'true' }, { resume_needed: null }, { next_wave_id: null },
    { next_wave_id: 'w1,w2' }, { next_wave_id: 'w1;w2' }, { next_selector: 'cat.a' },
    { plan_run_id: '' }, { scope_key: 'cat.a' }, { evidence_complete: 'false' }, { evidence_complete: null },
    { snapshot_id: '' }, { as_of: null }, { as_of: 'not-a-date' }, { plan_finished: null },
    { remaining_reasons: 'oops' }, { remaining_reasons: {} }, { remaining_reasons: '["CONVERT",null]' },
    { disposition: 'UNKNOWN' }, { disposition: 'REVIEW' }, { next_job_alias: 'wave_planner' },
    { pin_applied_scope: 'other.schema' }, { next_selector: '%.%', next_group_key: '%.%' },
  ])('withholds stale or incomplete advice including legacy resume: %j', (extra) => {
    const row = { ...CONVERT_ROW, ...extra };
    const out = buildEstateNextStep(row);
    expect(out).toMatchObject({
      disposition: 'UNKNOWN', evidence_complete: false, plan_finished: false, next_step_kind: 'blocked',
      next_step: null, then: [], directive: null, exact_command: null, next_preview: null,
    });
    expect(estateImpactsScope(row)).toBeNull();
    expect(JSON.stringify(out)).not.toContain('job_04_convert');
  });

  it('relays the conductor directive verbatim for a navigate-only "blocked" kind (no next_step)', () => {
    const out = buildEstateNextStep(recommendation('blocked', {
      directive: 'Resolve 3 path-based-access blockers first.', blockers_summary: '3 path_based_access',
    }));
    expect(out.next_step).toBeNull();
    expect(out.recommendation).toBe('Resolve 3 path-based-access blockers first.');
    expect(out.blockers_summary).toBe('3 path_based_access');
  });

  it('passes independent reasons and plan completion through, ignoring rounded percentages', () => {
    for (const plan of ['p1', null]) {
      const out = buildEstateNextStep(recommendation('blocked', {
        plan_run_id: plan, plan_finished: !!plan, estate_pct_validated: 100, estate_ineligible_tables: '4',
        remaining_reasons: '["HELD","BLOCKED"]', directive: 'Review 4 held tables.',
        exact_command: 'run planner', next_next_preview: 'Then convert',
      }));
      expect(out).toMatchObject({
        disposition: 'REVIEW', remaining_reasons: ['HELD', 'BLOCKED'], plan_finished: !!plan,
        recommendation: 'Review 4 held tables.', next_step: null, exact_command: null, next_preview: null, then: [],
      });
    }
    const directive = 'No outstanding migration or restart work. 1 advisory action deferred; see the runbook.';
    expect(buildEstateNextStep(recommendation('done', { directive }))).toMatchObject({
      disposition: 'FINISHED', plan_finished: true, recommendation: directive, next_step: null,
    });
    expect(buildEstateNextStep(recommendation('done', {
      plan_finished: false, plan_run_id: null, disposition: 'EMPTY', directive: 'No active tables.',
    }))).toMatchObject({ disposition: 'EMPTY', recommendation: 'No active tables.', next_step: null });
  });

  it.each([
    undefined, { next_step_kind: 'done' }, recommendation('done', { plan_finished: false }),
    recommendation('done', { remaining_reasons: '["PENDING_RESTART"]' }),
    recommendation('done', { next_selector: 'cat.other' }),
    recommendation('done', { disposition: 'EMPTY', estate_discovered_tables: '1' }),
    recommendation('replan', { pin_applied_scope: 'cat.a' }),
    recommendation('done', { plan_run_id: null }), recommendation('replan', { remaining_reasons: '["HELD"]' }),
    recommendation('blocked', { disposition: 'UNKNOWN', evidence_complete: false }),
  ])('never infers completion or a job from an absent/contradictory decision: %j', (row) => {
    const out = buildEstateNextStep(row);
    expect(out).toMatchObject({ disposition: 'UNKNOWN', next_step: null, then: [], exact_command: null });
    expect(out.recommendation).toMatch(/refresh/i);
  });

  describe('only backend dispositions can recommend the profiler or planner', () => {
    const HERE = dirname(fileURLToPath(import.meta.url));
    const GOLDEN = JSON.parse(
      readFileSync(resolve(HERE, '../../../backend/src/tests/fixtures/needs_profile_cases.json'), 'utf8'),
    ) as { cases: { name: string; row: Record<string, unknown>; expected: boolean }[] };

    it.each(GOLDEN.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
      // The legacy client fixture has counts, not assessment evidence.
      expect(buildEstateNextStep(c.row)).toMatchObject({ disposition: 'UNKNOWN', next_step: null });
    });

    it('NOT_ASSESSED is distinct from a completed empty assessment', () => {
      const row = recommendation('replan', {
        next_job_alias: 'profiler', disposition: 'NOT_ASSESSED', remaining_reasons: '["NOT_ASSESSED"]',
      });
      const out = buildEstateNextStep(row);
      expect(out.next_step).toEqual({ tool: 'mtm_run_profiler', args: {}, mutating: false, reversible: false });
      expectSuggestedArgs('mtm_run_profiler', out.next_step!.args);
      expect(out.do_not.join(' ')).toMatch(/Do NOT plan waves yet/);
      expect(out.recommendation).toMatch(/confirm_estate/);
    });

    it('a profiled, unplanned estate still plans the waves', () => {
      const out = buildEstateNextStep(recommendation('replan', { estate_total_schemas: '0', estate_discovered_tables: '128' }));
      expect(out.next_step).toMatchObject({ tool: 'mtm_plan_waves', args: {}, mutating: false });
      expect(out.recommendation).toMatch(/Re-plan waves/);
    });
  });

  it('a freeze recommendation names writer jobs (CUJ-4)', () => {
    const out = buildEstateNextStep(recommendation('freeze'));
    expect(out.recommendation.toLowerCase()).toMatch(/writer job/);
  });

  it('freeze keeps the exact wave pin, without pre-filling human consent', () => {
    const out = buildEstateNextStep(recommendation('freeze'));
    expect(out.next_step).toMatchObject({ tool: 'mtm_freeze', mutating: true });
    expect(out.next_step?.args).toEqual({ plan_run_id: 'p1', wave_id: 'wave_02', confirm_execute: true });
  });

  it('validate scopes by catalog_filter + schema_filter (job_05), NOT target_schema', () => {
    const out = buildEstateNextStep(recommendation('validate'));
    expect(out.next_step?.tool).toBe('mtm_validate');
    expect(out.next_step?.args).toEqual({ catalog_filter: 'cat', schema_filter: 'bronze' });
    expect(out.next_step?.args).not.toHaveProperty('target_schema');
  });

  it('authorize (lease_ownership) pins plan_run_id + the singular wave_id (job_03d) and executes', () => {
    const out = buildEstateNextStep(recommendation('lease'));
    expect(out.next_step?.tool).toBe('mtm_authorize_convert');
    expect(out.next_step?.args).toEqual({ plan_run_id: 'p1', wave_id: 'wave_02', confirm_execute: true });
    expect(out.next_step?.args).not.toHaveProperty('wave_ids');
  });

  it('authorize never widens an incomplete wave pin to the schema', () => {
    const out = buildEstateNextStep(recommendation('lease', { plan_run_id: null }));
    expect(out).toMatchObject({ disposition: 'UNKNOWN', next_step: null });
  });

  it('every mapped kind fits the strict tool schema after required human confirmation', () => {
    for (const kind of Object.keys(KIND_TO_ALIAS)) {
      const out = buildEstateNextStep(recommendation(kind));
      expect(out.next_step, kind).not.toBeNull();
      expect(out.next_step?.args).not.toHaveProperty('confirm');
      if (out.next_step) expectSuggestedArgs(out.next_step.tool, out.next_step.args);
    }
  });
});

describe('finish steps in the estate answer (M4)', () => {
  const DIRECTIVE = 'NEXT: enable optimization for cat.bronze \u2014 every table is converted and validated.';
  const OPTIMIZE_ROW = recommendation('optimize', { reversible: 'true', directive: DIRECTIVE });

  it('optimize -> mtm_enable_optimization with the wave pin and the D3 args (mutating)', () => {
    const out = buildEstateNextStep(OPTIMIZE_ROW);
    expect(out.next_step).toMatchObject({ tool: 'mtm_enable_optimization', mutating: true });
    expect(out.next_step?.args).toEqual({
      plan_run_id: 'p1', wave_id: 'wave_02', enable_po_on_convert: true, auto_liquid_policy: 'enable_eligible', confirm_execute: true,
    });
    expect(out.recommendation).toMatch(/Turn on automatic liquid clustering for bronze \(catalog cat\)/);
    expect(out.recommendation).toMatch(/confirm=true/);
    expect(out.do_not.join(' ')).toMatch(/VACUUM/);
    expect(out.do_not.join(' ')).toMatch(/enable_po_on_convert=false/);
    expect(out.then).toEqual([]);
  });

  it('rejects a missing plan instead of widening to target_schema', () => {
    const out = buildEstateNextStep({ ...OPTIMIZE_ROW, plan_run_id: null });
    expect(out).toMatchObject({ disposition: 'UNKNOWN', next_step: null });
  });

  it('never relays an unscoped finish directive', () => {
    const out = buildEstateNextStep({ next_step_kind: 'reshare', next_selector: 'pilot', directive: 'NEXT: re-share pilot.' });
    expect(out.next_step).toBeNull();
    expect(out.directive).toBeNull();
    expect(out.then).toEqual([]);
  });

  it('unfreeze and reshare execute; compat is a dry run and says a human supplies the location', () => {
    const unfreeze = buildEstateNextStep(recommendation('unfreeze'));
    expect(unfreeze.next_step?.args).toEqual({ plan_run_id: 'p1', wave_id: 'wave_02', confirm_execute: true });
    expect(unfreeze.do_not.join(' ')).toMatch(/MUST be restarted/);
    const reshare = buildEstateNextStep(recommendation('reshare'));
    expect(reshare.next_step?.args).toEqual({ plan_run_id: 'p1', wave_id: 'wave_02', confirm_execute: true });
    expect(reshare.do_not.join(' ')).toMatch(/finish_action="defer"/);
    const compat = buildEstateNextStep(recommendation('compat'));
    expect(compat.next_step?.args).toEqual({ plan_run_id: 'p1', wave_id: 'wave_02' });
    expect(compat.do_not.join(' ')).toMatch(/Do NOT invent a compat_location/);
  });

  it('then lists only the finish steps the recommended wave still needs', () => {
    const wave = { ...liveWave, wave_state: 'AWAITING_ACTIONS', fully_migrated: 'true', open_reshare: '1', open_compat: '0', optimize_pending: 'true' };
    const out = buildEstateNextStep(recommendation('reshare'), { wave });
    expect(out.then).toEqual(['mtm_enable_optimization']);

    const preConvert = { ...liveWave, group_key: 'main.e2e_real_silver', open_post_convert_holding: '2', open_reshare: '0', open_compat: '0' };
    const convert = buildEstateNextStep(CONVERT_ROW, { wave: preConvert });
    expect(convert.then).toEqual([]); // only a fresh reviewed preflight can name the remaining path
  });
});

// Drift guards: the inlined maps must agree with the MCP tool table + mutating list (source of truth).
describe('estate mapping stays in lockstep with the MCP tool tables', () => {
  it('every mapped alias resolves to the same tool name as job-tools.TOOL_NAME', () => {
    for (const [alias, tool] of Object.entries(ALIAS_TO_TOOL)) {
      expect(tool).toBe(TOOL_NAME[alias]);
    }
  });
  it('every KIND_TO_ALIAS target has a tool mapping', () => {
    for (const alias of Object.values(KIND_TO_ALIAS)) {
      expect(ALIAS_TO_TOOL[alias]).toBeDefined();
    }
  });
  it('mutating classification matches tiers.isMutating for every mapped alias', () => {
    for (const alias of Object.keys(ALIAS_TO_TOOL)) {
      expect(PURE_MUTATING.has(alias)).toBe(isMutating(alias));
    }
  });
  it('KIND_TO_ALIAS equals backend conductor.STEP_JOB_ALIAS (including optimize)', () => {
    expect(KIND_TO_ALIAS).toEqual(backendStepJobAlias());
  });
  it('FIRST_PROFILE_ALIAS equals backend conductor.FIRST_PROFILE_JOB_ALIAS and is read-only', () => {
    const conductor = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../../backend/src/migration/conductor.py'), 'utf8');
    expect(/^FIRST_PROFILE_JOB_ALIAS = "([^"]+)"/m.exec(conductor)?.[1]).toBe(FIRST_PROFILE_ALIAS);
    expect(ALIAS_TO_TOOL[FIRST_PROFILE_ALIAS]).toBe('mtm_run_profiler');
    expect(isMutating(FIRST_PROFILE_ALIAS)).toBe(false);
  });
  it('PIPELINE ends with the four finish tools, in post_convert_step order', () => {
    expect(PIPELINE.slice(-5)).toEqual(['mtm_validate', 'mtm_unfreeze', 'mtm_reshare', 'mtm_enable_compat', 'mtm_enable_optimization']);
    for (const tool of PIPELINE) expect(Object.values(TOOL_NAME), tool).toContain(tool);
  });
});

describe('estate hints + impacts (MS2)', () => {
  const IMPACTS_FIXTURE: ConvertImpacts = {
    authority: {
      actor: null, total: 0, not_authorized: 0, unevaluated: 0, self_grantable: 0, unverified: 0, authorize_can_close: false,
      counts: { AUTHORIZED: 0, SELF_AUTHORIZABLE: 0, NEEDS_GRANT: 0, UNKNOWN: 0 }, text: '', tables: [], grant_script: '',
    },
    lease: { gap: 0, total: 0, run_as_owns: true, tables: [], unknown: 0, unverified: 0, verified: 'stored', run_as: null },
    freeze: {
      coverage: { compaction: null, stream: null, writer: null },
      will_freeze: { compaction_actors: [], streams: [], writer_jobs: [] },
    },
    post_convert: { needs_streaming_restart: false, needs_reshare: false, needs_compat: false },
    external_readers: { undecided: [], fgac_required: [], open_apis: 0, compat_on: 0 },
  };

  const FULL_ROW = {
    ...recommendation('convert'),
    next_group_key: 'cat.silver',
    next_selector: 'cat.silver',
    estate_open_pre_convert: '2',
    below_floor_consumers: '1',
    readiness_evaluated: 'true',
    min_slack_min: '12',
    needs_streaming_restart: 'true',
    needs_reshare: 'true',
    needs_compat: 'true',
  };

  it('buildEstateHints emits every fired signal in priority order', () => {
    expect(buildEstateHints(FULL_ROW)).toEqual([
      expect.stringMatching(/confirm_vacuum_window/),
      '2 open pre-convert action(s) must be cleared (freeze / authorize) before converting.',
      '1 consumer(s) are below the DBR 15.4 floor — verify reader/writer runtimes first.',
      'Writer-schedule slack for the ready set is ~12 min — convert in an off-peak window to avoid racing a scheduled write.',
      'Post-convert: streaming jobs touching these tables must be restarted.',
      'Post-convert: Databricks-to-Databricks shares must be re-shared (recipients are not auto-updated).',
      'Post-convert: move external readers to the UC open APIs; Compatibility Mode (a human storage decision) only for a reader that cannot.',
    ]);
  });

  it('a clean convert still needs human confirmation; other steps do not', () => {
    expect(buildEstateHints({ next_step_kind: 'convert', next_selector: 'cat.silver' })).toEqual([
      expect.stringMatching(/confirm_vacuum_window/),
    ]);
    expect(buildEstateHints({ next_step_kind: 'validate', next_selector: 'cat.silver' })).toEqual([]);
    expect(buildEstateHints({ estate_open_pre_convert: '0', resume_needed: 'false', below_floor_consumers: '0' })).toEqual([]);
  });

  it('estateImpactsScope requires the exact wave and never infers a resume', () => {
    expect(estateImpactsScope(CONVERT_ROW)).toBe('wave:wave_02');
    expect(estateImpactsScope({ ...CONVERT_ROW, next_step_kind: 'resume' })).toBeNull();
    expect(estateImpactsScope({ ...CONVERT_ROW, next_wave_id: 'w1,w2' })).toBeNull();
    expect(estateImpactsScope({ next_step_kind: 'convert', next_selector: 'cat.silver' })).toBeNull();
    expect(estateImpactsScope(recommendation('freeze'))).toBe('wave:wave_02');
    expect(estateImpactsScope(recommendation('lease'))).toBe('wave:wave_02');
    expect(estateImpactsScope({ next_step_kind: 'resume', next_selector: 'cat.bronze' })).toBeNull();
    expect(estateImpactsScope({ next_step_kind: 'validate', next_selector: 'cat.bronze' })).toBeNull();
    expect(estateImpactsScope({ next_step_kind: 'convert', next_selector: '' })).toBeNull();
    expect(estateImpactsScope(undefined)).toBeNull();
  });

  it('buildEstateNextStep places impacts only when supplied, and always includes hints', () => {
    const withImpacts = buildEstateNextStep(FULL_ROW, { impacts: IMPACTS_FIXTURE });
    expect(withImpacts.impacts).toBe(IMPACTS_FIXTURE); // identity — same object, not a copy
    expect(withImpacts.hints).toHaveLength(7);

    const without = buildEstateNextStep(FULL_ROW);
    expect(without.impacts).toBeUndefined();
    expect(without.hints).toHaveLength(7);
  });

  it('no-row result has empty hints and no impacts', () => {
    const out = buildEstateNextStep(undefined);
    expect(out.hints).toEqual([]);
    expect(out.impacts).toBeUndefined();
  });

  it('a convert step leads with the reader warning from impacts, plus a do_not caveat', () => {
    const impacts: ConvertImpacts = {
      ...IMPACTS_FIXTURE,
      external_readers: { undecided: ['cat.silver.a'], fgac_required: ['cat.silver.f'], open_apis: 0, compat_on: 0 },
    };
    const out = buildEstateNextStep(FULL_ROW, { impacts });
    expect(out.hints[0]).toBe(`Before converting: ${preconvertReaderWarning(1, 1)}`);
    expect(out.do_not).toEqual(expect.arrayContaining(readerDoNot(1, 1)));
    const clean = buildEstateNextStep(FULL_ROW, { impacts: IMPACTS_FIXTURE });
    expect(clean.do_not.join(' ')).not.toMatch(/external readers/);
  });

  it('a finish step never carries the pre-convert reader warning', () => {
    const out = buildEstateNextStep(recommendation('compat', { readers_undecided: '3' }));
    expect(out.hints.join(' ')).not.toContain(preconvertReaderWarning(3, 0));
    expect(out.do_not.join(' ')).not.toContain(preconvertReaderWarning(3, 0));
  });
});
