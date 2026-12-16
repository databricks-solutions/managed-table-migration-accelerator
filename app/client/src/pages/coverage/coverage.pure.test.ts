import { describe, expect, it } from 'vitest';
import { stalenessLabel } from './coverage.pure';

describe('stalenessLabel', () => {
  it('leaves an unknown age unknown', () => {
    expect(stalenessLabel(null)).toBe('unknown');
  });

  it('does not equate a same-day historical cutoff with today', () => {
    expect(stalenessLabel(0)).toBe('same day');
  });

  it('labels a single day', () => {
    expect(stalenessLabel(1)).toBe('1 day');
  });

  it('labels multiple days', () => {
    expect(stalenessLabel(14)).toBe('14 days');
  });
});
