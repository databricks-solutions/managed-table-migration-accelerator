import { describe, expect, it } from 'vitest';
import { GUIDES, GUIDE_IDS, getGuide, type GuideId } from './directGuides.pure';

const notebooksOf = (id: GuideId): string[] =>
  (getGuide(id)?.steps ?? []).map((s) => s.notebook).filter((n): n is string => Boolean(n));

const textOf = (id: GuideId): string =>
  (getGuide(id)?.steps ?? []).map((s) => `${s.title} ${s.body} ${s.code ?? ''}`).join(' ');

describe('directGuides — catalog integrity', () => {
  it('exposes exactly the three guides, ids unique and in tab order', () => {
    expect(GUIDE_IDS).toEqual(['cockpit', 'adhoc', 'notebooks']);
    expect(new Set(GUIDE_IDS).size).toBe(GUIDE_IDS.length);
    expect(GUIDES).toHaveLength(3);
  });

  it('getGuide resolves each id and rejects an unknown one', () => {
    for (const id of GUIDE_IDS) expect(getGuide(id)?.id).toBe(id);
    expect(getGuide('nope' as GuideId)).toBeUndefined();
  });

  it('every guide is fully populated with non-empty prose and >= 3 steps', () => {
    for (const g of GUIDES) {
      expect(g.label.length).toBeGreaterThan(0);
      expect(g.tagline.length).toBeGreaterThan(0);
      expect(g.intro.length).toBeGreaterThan(0);
      expect(g.note.length).toBeGreaterThan(0);
      expect(g.steps.length).toBeGreaterThanOrEqual(3);
      for (const s of g.steps) {
        expect(s.title.trim().length).toBeGreaterThan(0);
        expect(s.body.trim().length).toBeGreaterThan(0);
      }
    }
  });
});

describe('directGuides — grounded in the tooling', () => {
  it('cockpit guide teaches 09_cockpit.py and the three actions', () => {
    expect(notebooksOf('cockpit')).toContain('09_cockpit.py');
    const text = textOf('cockpit');
    expect(text).toContain('action=show');
    expect(text).toContain('action=advance');
    expect(text).toContain('action=advanced');
  });

  it('cockpit guide teaches focus (target_schema) and team priorities (pin_action)', () => {
    const text = textOf('cockpit');
    expect(text).toContain('target_schema=<catalog.schema>');
    expect(text).toContain('pin_action=add');
    expect(text).toMatch(/after work already in flight/);
  });

  it('adhoc guide covers profiler, wave planner, and the path-access scanner', () => {
    const nb = notebooksOf('adhoc');
    expect(nb).toContain('00_profiler.py');
    expect(nb).toContain('02_wave_planner.py');
    expect(nb).toContain('01_source_scan.py');
  });

  it('full-run guide covers the core stages in execution order', () => {
    const nb = notebooksOf('notebooks');
    const core = ['00_profiler.py', '02_wave_planner.py', '03_dry_run.py', '04_convert.py', '05_validate.py', '07_post_convert_cleanup.py'];
    for (const stage of core) expect(nb).toContain(stage);
    // Each core stage appears in non-decreasing position (execution order preserved).
    const positions = core.map((stage) => nb.indexOf(stage));
    const sorted = [...positions].sort((a, b) => a - b);
    expect(positions).toEqual(sorted);
  });

  it('only offers copyable briefing, assessment and preparation examples', () => {
    const examples = GUIDES.flatMap((g) => g.steps.flatMap((s) => s.code ?? []));
    expect(examples).toContain('action=show');
    for (const code of examples) {
      expect(code).toMatch(/^(action=show\b|databricks bundle run job_(00_profiler|01_source_scan|02_wave_planner|03_dry_run|03b_compaction_scan|08_conductor|10_campaign)\b)/);
      expect(code).not.toMatch(/confirm_\w+=true|action=advance|job_(04|06|07|11)_/);
    }
    expect(examples.find((code) => code.includes('job_03_dry_run'))).toMatch(/catalog_filter=.+,schema_filter=/);
    expect(examples.find((code) => code.includes('job_01_source_scan'))).toContain('scan_source=true');
  });

  it('pairs each cockpit review with its exact scope and avoids guessing an action', () => {
    const text = textOf('cockpit');
    for (const item of ['expected_plan_run_id', 'expected_scope_digest', 'expected_batch_digest',
      'confirm_vacuum_window', 'action=show', 'manual=rollback', 'manual=cleanup']) expect(text).toContain(item);
    expect(text).not.toMatch(/advance runs job_08_conductor|approve.*resume/i);
  });

  it('teaches both independent confirmations, explicit streaming and verification', () => {
    const text = textOf('notebooks');
    for (const item of ['17.3 LTS', 'compaction', 'VACUUM', 'all clients', '120 minutes',
      'isolated streaming', 'checkpoint', 'full refresh', 'schedule', 'Predictive Optimization']) {
      expect(text).toContain(item);
    }
    expect(JSON.stringify(GUIDES)).not.toMatch(/confirm_\w+=true|bucket=streaming|17\.[02]\+|resumable|already on after/i);
  });

  it('separates historical rollback, interrupted operation handoff and irreversible cleanup', () => {
    const text = textOf('notebooks');
    for (const item of ['historical', 'plan_run_id', 'wave_id', 'full_name', 'reason', 'digest',
      'recover_operation_id', 'original worker', 'before', 'after', '336 hours', 'UTC', 'irreversible']) {
      expect(text).toContain(item);
    }
  });

  it('distinguishes the historical digest from an interrupted operation and one-table cleanup', () => {
    const review = (name: string) => getGuide('notebooks')?.steps.find(s => s.review === name)?.body ?? '';
    expect(review('rollback')).toMatch(/expected_recovery_digest/);
    expect(review('rollback')).toMatch(/historical plan_run_id and wave_id/);
    expect(review('recovery')).toMatch(/Jobs.*full_name.*recover_operation_id.*no digest/);
    expect(review('recovery')).toMatch(/same table and operation/i);
    expect(review('recovery')).toMatch(/original window/);
    expect(review('cleanup')).toMatch(/no cycle digest/i);
    expect(textOf('notebooks')).toContain('cycle-v1');
  });
});
