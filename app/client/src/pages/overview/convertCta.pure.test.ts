import { describe, expect, it } from 'vitest';
import { convertCtaMode } from './convertCta.pure';

describe('guided convert review', () => {
  const base = { kind: 'convert', bucket: 'normal', actionable: 1, remaining: 1, active: false };
  it('opens review only for an explicit conversion recommendation', () => {
    expect(convertCtaMode(base)).toBe('review');
    expect(convertCtaMode({ ...base, bucket: 'pilot' })).toBe('review');
    expect(convertCtaMode({ ...base, kind: 'resume' })).toBe('inspect');
    expect(convertCtaMode({ ...base, kind: 'actions' })).toBe('inspect');
  });
  it('keeps queued and running conversions inspection only', () => {
    expect(convertCtaMode({ ...base, active: true })).toBe('inspect');
  });
  it('requires explicit selection of a streaming wave', () => {
    expect(convertCtaMode({ ...base, bucket: 'streaming' })).toBe('select-streaming');
  });
  it('offers refresh, never convert anyway, if a recommendation is stale or incomplete', () => {
    expect(convertCtaMode({ ...base, remaining: 0, actionable: null })).toBe('stale-recompute');
    expect(convertCtaMode({ ...base, actionable: null })).toBe('stale-recompute');
    expect(convertCtaMode({ ...base, remaining: null })).toBe('stale-recompute');
  });
});
