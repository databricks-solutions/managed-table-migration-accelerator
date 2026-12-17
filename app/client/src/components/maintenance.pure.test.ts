import { describe, expect, it } from 'vitest';
import {
  cleanupOption,
  pickerUtc,
  rollbackOption,
  chooseTable,
  chooseWave,
  hasTable,
  hasWave,
  scopeLabel,
  EMPTY_ROLLBACK_SCOPE,
  type CleanupRow,
  type RollbackRow,
} from './maintenance.pure';

const cleanupRow = (over: Partial<CleanupRow> = {}): CleanupRow => ({
  full_name: 'main.sales.orders',
  catalog: 'main',
  schema: 'sales',
  table_name: 'orders',
  size_band: '~1TB',
  po_enabled: false,
  disposition: 'ELIGIBLE',
  deadline_at: '2026-01-15T01:00:00.654321Z',
  ...over,
});

const rollbackRow = (over: Partial<RollbackRow> = {}): RollbackRow => ({
  full_name: 'main.sales.orders',
  catalog: 'main',
  schema: 'sales',
  table_name: 'orders',
  state: 'CONVERTED',
  disposition: 'ELIGIBLE',
  deadline_at: '2026-01-15 00:00:00.123456',
  within_window: true,
  ...over,
});

describe('pickerUtc', () => {
  it('preserves SQL microseconds and normalizes offset timestamps without local time rounding', () => {
    for (const ts of ['2026-01-15 01:00:00.654321', '2026-01-14T20:00:00.654321-05:00',
      '2026-01-15T06:30:00.654321+0530']) {
      expect(pickerUtc(ts)).toBe('2026-01-15 01:00:00.654321 UTC');
    }
    expect(pickerUtc('2026-01-15T00:00:00.1Z')).toBe('2026-01-15 00:00:00.1 UTC');
    expect(pickerUtc('2026-01-15T00:00:00.569Z')).toBe('2026-01-15 00:00:00.569 UTC');
    expect(pickerUtc('2026-01-15T00:00:00Z')).toBe('2026-01-15 00:00:00 UTC');
    for (const ts of [null, undefined, 1234, '', '2026-01-15', '2026-02-30T00:00:00Z',
      '2026-01-15T24:00:00Z', '2026-01-15T00:00:00.0000001Z', '2026-01-15T01:00:00-00:00']) {
      expect(pickerUtc(ts)).toBeNull();
    }
  });
});

describe('cleanupOption', () => {
  it('offers review only, with the supplied cleanup deadline and search keywords', () => {
    const o = cleanupOption(cleanupRow());
    expect(o.full_name).toBe('main.sales.orders');
    expect(o.badge).toEqual({ label: 'Review', tone: 'waiting' });
    expect(o.keywords).toEqual(['main', 'sales', 'orders']);
    expect(o.secondary).toContain('~1TB');
    expect(o.secondary).toContain('Cleanup after 2026-01-15 01:00:00.654321 UTC');
  });

  it('keeps SKIP_PO visible without claiming an effect', () => {
    const o = cleanupOption(cleanupRow({ po_enabled: true, disposition: 'SKIP_PO' }));
    expect(o.badge).toEqual({ label: 'No VACUUM', tone: 'muted' });
    expect(o.secondary).not.toMatch(/auto-cleaned|removed|skipped/i);
  });

  it('never infers a decision from a flag or an unknown deadline', () => {
    for (const change of [{ disposition: 'UNKNOWN' }, { deadline_at: null }, { po_enabled: null }]) {
      expect(cleanupOption(cleanupRow(change)).badge?.tone).toBe('muted');
    }
  });
});

describe('rollbackOption', () => {
  it('uses the supplied earlier deadline, not rounded days or elapsed age', () => {
    const o = rollbackOption(rollbackRow());
    expect(o.badge).toEqual({ label: 'Review', tone: 'waiting' });
    expect(o.secondary).toContain('CONVERTED');
    expect(o.secondary).toContain('Rollback before 2026-01-15 00:00:00.123456 UTC');
  });

  it('distinguishes closed from unverified, neither implies cleanup', () => {
    const o = rollbackOption(rollbackRow({ within_window: false, disposition: 'EXPIRED', state: 'VALIDATED' }));
    expect(o.badge).toEqual({ label: 'Window closed', tone: 'muted' });
    for (const change of [{ disposition: 'UNKNOWN' }, { within_window: null }, { deadline_at: 'x' }]) {
      expect(rollbackOption(rollbackRow(change)).badge?.label).toBe('Check unavailable');
    }
  });
});

describe('rollback scope XOR', () => {
  it('starts empty', () => {
    expect(hasTable(EMPTY_ROLLBACK_SCOPE)).toBe(false);
    expect(hasWave(EMPTY_ROLLBACK_SCOPE)).toBe(false);
    expect(scopeLabel(EMPTY_ROLLBACK_SCOPE)).toBe('');
  });

  it('choosing a table clears any wave and labels by full_name', () => {
    const s = chooseTable('main.sales.orders');
    expect(hasTable(s)).toBe(true);
    expect(hasWave(s)).toBe(false);
    expect(s.waveId).toBe('');
    expect(s.planRunId).toBe('');
    expect(scopeLabel(s)).toBe('main.sales.orders');
  });

  it('choosing a wave clears any table and carries the correlated plan_run_id', () => {
    const s = chooseWave({ wave_id: 'wave-003', plan_run_id: 'plan-abc' });
    expect(hasWave(s)).toBe(true);
    expect(hasTable(s)).toBe(false);
    expect(s.fullName).toBe('');
    expect(s.planRunId).toBe('plan-abc');
    expect(scopeLabel(s)).toBe('wave wave-003');
  });

  it('clearing (null) returns an empty scope', () => {
    expect(chooseTable(null)).toEqual(EMPTY_ROLLBACK_SCOPE);
    expect(chooseWave(null)).toEqual(EMPTY_ROLLBACK_SCOPE);
  });
});
