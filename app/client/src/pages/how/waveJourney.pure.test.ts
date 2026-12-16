import { describe, expect, it } from 'vitest';
import { WAVE_JOURNEY, journeyLine, optionalSteps } from './waveJourney.pure';
import { RECOMMENDATION_ORDER } from './waveJourney.pure';

describe('WAVE_JOURNEY', () => {
  it('reads as the agreed one-wave journey', () => {
    expect(journeyLine()).toBe(
      'Check readiness → [Pause affected workloads] → [Grant missing permissions] → Review conversion → Verify results → [Restart and verify] → [Re-share] → [External readers] → [Review optimization] → Review remaining work',
    );
  });

  it('highlights the conversion review without promising a launch or verified restart', () => {
    expect(WAVE_JOURNEY.filter((s) => s.phase === 'convert' && s.id !== 'validate').map((s) => s.id)).toEqual(['convert']);
    expect(WAVE_JOURNEY.find((s) => s.id === 'unfreeze')?.when).toContain('checkpoint');
    expect(JSON.stringify([WAVE_JOURNEY, RECOMMENDATION_ORDER])).not.toMatch(/resume|already on after|never stay paused|only step that changes/i);
  });

  it('names a job for every step except the terminal next-wave marker', () => {
    const last = WAVE_JOURNEY[WAVE_JOURNEY.length - 1];
    expect(last.id).toBe('next_wave');
    expect(last.job).toBeUndefined();
    for (const s of WAVE_JOURNEY.slice(0, -1)) expect(s.job).toMatch(/^job_\d/);
  });

  it('keeps the optional brackets on either side of convert, in order', () => {
    expect(optionalSteps('before').map((s) => s.id)).toEqual(['freeze', 'lease']);
    expect(optionalSteps('after').map((s) => s.id)).toEqual(['unfreeze', 'reshare', 'compat', 'optimize']);
    expect(optionalSteps('convert')).toEqual([]);
  });

  it('uses unique step ids', () => {
    const ids = WAVE_JOURNEY.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('RECOMMENDATION_ORDER (mirrors focus.resolve_with_pins)', () => {
  it('puts in-flight work before team priorities, and the default pick last', () => {
    expect(RECOMMENDATION_ORDER.map((r) => r.id)).toEqual(['replan', 'started', 'finishing', 'pins', 'default']);
    for (const r of RECOMMENDATION_ORDER) expect(r.why.trim()).not.toBe('');
  });
});
