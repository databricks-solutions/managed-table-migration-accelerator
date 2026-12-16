import { describe, expect, it } from 'vitest';
import { STEP_COPY } from '../../lib/sectionCopy';
import { hasReadinessVerdict, readinessVerdict } from './readinessVerdict.pure';

const summary = { dry_run_ok: 15, remaining_tables: 15, blocked: 0 };

describe('review context, never approval', () => {
  it('is on for convert, freeze and authorize only', () => {
    expect(Object.keys(STEP_COPY).filter(hasReadinessVerdict).sort()).toEqual(['convert', 'freeze', 'lease']);
    for (const kind of ['resume', 'prep', 'validate', 'unfreeze', 'done', 'blocked', null]) {
      expect(readinessVerdict(kind, summary)).toBeNull();
    }
  });

  it('E01/E02: reports recorded checks neutrally, never current readiness', () => {
    for (const n of [1, 15]) {
      const result = readinessVerdict('convert', { ...summary, dry_run_ok: n, remaining_tables: n });
      expect(result?.tone).toBe('neutral');
      expect(result?.text).toContain(`${n} of ${n} ${n === 1 ? 'table' : 'tables'} left to convert`);
      expect(result?.text).toMatch(/dry run/i);
      expect(result?.text).toMatch(/current checks still apply/i);
      expect(result?.text).not.toMatch(/ready|safe|all clear/i);
    }
  });

  it('distinguishes blocked from other states without inferring failed or missing checks', () => {
    const result = readinessVerdict('lease', { dry_run_ok: '10', remaining_tables: '15', blocked: '2' });
    expect(result?.tone).toBe('warning');
    expect(result?.text).toContain('10 of 15');
    expect(result?.text).toContain('2 blocked');
    expect(result?.text).toContain('3 in other states');
    expect(readinessVerdict('freeze', { ...summary, dry_run_ok: 14 })?.text).toContain('1 in another state');
    expect(result?.text).not.toMatch(/failed|unchecked|not checked|permission granted/i);
  });

  it('does not infer a zero from a missing, malformed or contradictory count', () => {
    expect(readinessVerdict('convert', null)).toBeNull();
    for (const n of [null, undefined, '', '01', -1, 16]) {
      expect(readinessVerdict('convert', { ...summary, dry_run_ok: n })).toBeNull();
      expect(readinessVerdict('convert', { ...summary, blocked: n })).toBeNull();
    }
    expect(readinessVerdict('convert', { ...summary, blocked: 1 })).toBeNull();
    expect(readinessVerdict('convert', { ...summary, dry_run_ok: 0, remaining_tables: 0 })).toBeNull();
  });
});
