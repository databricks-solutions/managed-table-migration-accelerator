import { describe, expect, it } from 'vitest';
import {
  OPERATOR_BUNDLE_KEYS,
  PRESETS,
  STAGES,
  buildCommand,
  defaultState,
  getStage,
  type BuilderState,
} from './directPath.pure';

function state(bundleKey: string, params: Record<string, string>, extra?: Partial<BuilderState>): BuilderState {
  return { ...defaultState(bundleKey), params, ...extra };
}

const errors = (r: { issues: { level: string; message: string }[] }) => r.issues.filter((i) => i.level === 'error');
const warnings = (r: { issues: { level: string; message: string }[] }) => r.issues.filter((i) => i.level === 'warning');

describe('buildCommand — string assembly', () => {
  it('emits base command with target and no --params when nothing is set', () => {
    expect(buildCommand(defaultState('job_08_conductor')).command).toBe('databricks bundle run job_08_conductor -t dev');
  });

  it('adds --profile when supplied', () => {
    const r = buildCommand({ ...defaultState('job_00_profiler'), profile: 'e2e-x', target: 'e2e' });
    expect(r.command).toBe('databricks bundle run job_00_profiler -t e2e --profile e2e-x');
  });

  it('emits params in field order; bool only when true; text when non-empty', () => {
    const r = buildCommand(
      state('job_00_profiler', { schema_filter: 'sales', catalog_filter: 'main', force_rescan: 'false' }),
    );
    expect(r.command).toBe(
      'databricks bundle run job_00_profiler -t dev --params catalog_filter=main,schema_filter=sales',
    );
    expect(buildCommand(state('job_01_source_scan', { scan_source: 'true' })).command).toContain('scan_source=true');
  });
});

describe('review-only stages', () => {
  it.each(['job_04_convert', 'job_11_bulk_convert', 'job_06_rollback', 'job_07_post_convert_cleanup'])(
    'never generates a command for %s, even with stale parameters', (key) => {
      const staleParams: Record<string, string>[] = [
        {},
        { target_schema: 'main.sales', confirm_compaction_paused: 'true' },
        { full_name: 'c.s.t', reason: 'example', confirm_vacuum: 'true' },
      ];
      for (const params of staleParams) {
        expect(buildCommand(state(key, params)).command).toBe('');
      }
    },
  );

  it.each([
    ['job_04_convert', 'convert'],
    ['job_06_rollback', 'rollback'],
    ['job_07_post_convert_cleanup', 'cleanup'],
  ])('shows the review for %s without launch controls', (key, review) => {
    expect(getStage(key)).toMatchObject({ review, fields: [] });
  });

  it('offers no approval toggles or manual overrides in examples', () => {
    for (const stage of STAGES) {
      expect(stage.fields.map((field) => field.key).join(' ')).not.toMatch(/confirm_|allow_unreviewed|recover_operation_id/);
    }
    for (const preset of PRESETS) {
      expect(getStage(preset.state.bundleKey)?.mutates).toBe(false);
      expect(buildCommand(preset.state).command).toMatch(/^databricks bundle run job_/);
    }
  });

  it.each([
    ['job_03_dry_run', { target_schema: 'c.s' }],
    ['job_10_campaign', { target_schema: 'c.*' }],
    ['job_03c_freeze', { target_schema: 'c.s,confirm_execute=true' }],
    ['job_03c_freeze', { target_schema: 'c.s', plan_run_id: 'p', wave_id: 'w' }],
    ['job_08_conductor', { pin_action: 'clear' }],
  ] as const)('does not emit a command for invalid or unsupported %s arguments', (key, params) => {
    const r = buildCommand(state(key, params));
    expect(r.command).toBe('');
    expect(errors(r).length).toBeGreaterThan(0);
  });
});

describe('preview-only stages', () => {
  it.each([
    'job_03c_freeze', 'job_03d_lease_ownership', 'job_05b_unfreeze_verify',
    'job_08_reshare', 'job_08b_enable_compat', 'job_08c_enable_optimization',
  ])('pins %s to a preview, never an execution', (key) => {
    const pin = { plan_run_id: 'p', wave_id: 'wave_03' };
    const result = buildCommand(state(key, pin));
    expect(result.command).toContain('plan_run_id=p,wave_id=wave_03,confirm_execute=false');
    expect(errors(result)).toHaveLength(0);
    expect(buildCommand(state(key, { ...pin, confirm_execute: 'true' })).command).toBe('');
  });

  it('freeze needs a selector and warns about dry-run by default', () => {
    const missing = buildCommand(state('job_03c_freeze', {}));
    expect(errors(missing).some((e) => /plan_run_id \+ wave_id pair, or a target_schema/.test(e.message))).toBe(true);

    const dryRun = buildCommand(state('job_03c_freeze', { target_schema: 'main.sales' }));
    expect(errors(dryRun)).toHaveLength(0);
    expect(warnings(dryRun).some((w) => /preview/i.test(w.message))).toBe(true);
  });

  it('half a plan+wave pair is an error', () => {
    const r = buildCommand(state('job_08_reshare', { plan_run_id: 'abc' }));
    expect(errors(r).some((e) => /supplied together/.test(e.message))).toBe(true);
  });

  it('compat warns when previewing without a location', () => {
    const r = buildCommand(state('job_08b_enable_compat', { target_schema: 'main.sales' }));
    expect(warnings(r).some((w) => /stay manual/.test(w.message))).toBe(true);
  });

  it('compat defer needs no location', () => {
    const r = buildCommand(
      state('job_08b_enable_compat', {
        target_schema: 'main.sales',
        finish_action: 'defer',
        defer_reason: 'no empty location chosen yet',
      }),
    );
    expect(errors(r)).toHaveLength(0);
    expect(warnings(r).some((w) => /stay manual/.test(w.message))).toBe(false);
  });

  it('compat warns that a single compat_location serves one table only', () => {
    const r = buildCommand(state('job_08b_enable_compat', {
      target_schema: 'main.sales', compat_location: 'abfss://c@a.dfs.core.windows.net/p',
    }));
    expect(warnings(r).some((w) => /shared by more than one table/.test(w.message))).toBe(true);
  });
});

describe('finish actions (defer / reopen)', () => {
  it('defer requires a reason', () => {
    const r = buildCommand(state('job_08_reshare', { target_schema: 'main.sales', finish_action: 'defer' }));
    expect(errors(r).some((e) => /non-blank defer_reason/.test(e.message))).toBe(true);
  });

  it('action_keys only narrows defer or reopen', () => {
    const r = buildCommand(state('job_08_reshare', { target_schema: 'main.sales', action_keys: 'RESHARE_D2D|main.sales.t|s' }));
    expect(errors(r).some((e) => /defer or reopen only/.test(e.message))).toBe(true);
  });

  it('rejects comma-separated action_keys (CLI delimiter)', () => {
    const r = buildCommand(
      state('job_08_reshare', { target_schema: 'main.sales', finish_action: 'reopen', action_keys: 'a,b' }),
    );
    expect(errors(r).length).toBeGreaterThan(0);
    expect(r.command).toBe('');
  });

  it('keeps a reason and action key together as one shell argument for a preview', () => {
    const r = buildCommand(
      state('job_08_reshare', { target_schema: 'main.sales', finish_action: 'defer', defer_reason: 'ask owner',
        action_keys: 'RESHARE_D2D|main.sales.t|s' }),
    );
    expect(errors(r)).toHaveLength(0);
    expect(r.command).toContain("--params 'target_schema=main.sales,finish_action=defer,defer_reason=ask owner,action_keys=RESHARE_D2D|main.sales.t|s,confirm_execute=false'");
  });
});

describe('enable optimization (08c)', () => {
  it('needs a selector', () => {
    const r = buildCommand(state('job_08c_enable_optimization', {}));
    expect(errors(r).some((e) => /plan_run_id \+ wave_id pair, or a target_schema/.test(e.message))).toBe(true);
  });

  it('previews the proposed clustering policy without applying it', () => {
    const r = buildCommand(
      state('job_08c_enable_optimization', {
        plan_run_id: 'abc',
        wave_id: 'wave_03',
        enable_po_on_convert: 'true',
        auto_liquid_policy: 'enable_eligible',
      }),
    );
    expect(errors(r)).toHaveLength(0);
    expect(r.command).toBe(
      'databricks bundle run job_08c_enable_optimization -t dev --params plan_run_id=abc,wave_id=wave_03,enable_po_on_convert=true,auto_liquid_policy=enable_eligible,confirm_execute=false',
    );
  });

  it('explains skipping clustering without assuming Predictive Optimization is on', () => {
    const note = getStage('job_08c_enable_optimization')?.note;
    expect(note).toMatch(/skip clustering/i);
    expect(note).toMatch(/runbook/i);
    expect(note).not.toMatch(/already on/i);
  });
});

describe('campaign', () => {
  it('campaign requires a target_schema', () => {
    expect(errors(buildCommand(state('job_10_campaign', {}))).some((e) => /requires a target_schema/.test(e.message))).toBe(true);
    expect(errors(buildCommand(state('job_10_campaign', { target_schema: 'main.sales' })))).toHaveLength(0);
  });
});

describe('catalog integrity', () => {
  it('covers the 17 operator jobs and excludes install/seed jobs', () => {
    expect(STAGES).toHaveLength(17);
    expect(OPERATOR_BUNDLE_KEYS).not.toContain('job_99_setup');
    expect(OPERATOR_BUNDLE_KEYS).not.toContain('job_e2e_seed_stream');
    expect(OPERATOR_BUNDLE_KEYS).not.toContain('job_e2e_seed_fixture_estate');
    // Keep all of the original teaching tabs, including the review-only stages.
    for (const key of [
      'job_00_profiler', 'job_01_source_scan', 'job_02_wave_planner', 'job_03_dry_run',
      'job_03b_compaction_scan', 'job_03c_freeze', 'job_03d_lease_ownership', 'job_04_convert',
      'job_05_validate', 'job_05b_unfreeze_verify', 'job_06_rollback', 'job_07_post_convert_cleanup',
      'job_08_conductor', 'job_08_reshare', 'job_08b_enable_compat', 'job_08c_enable_optimization',
      'job_10_campaign',
    ]) {
      expect(OPERATOR_BUNDLE_KEYS).toContain(key);
    }
  });

  it('every preset points at a real stage and builds without error', () => {
    for (const p of PRESETS) {
      expect(getStage(p.state.bundleKey)).toBeDefined();
      expect(errors(buildCommand(p.state))).toHaveLength(0);
    }
  });
});
