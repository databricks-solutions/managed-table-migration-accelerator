import { describe, expect, it } from 'vitest';
import { CARD_HINTS, FIELD_HINTS } from './fieldHints';

/**
 * Onboarding M3 wires the Waves + Workstreams dense-table column headers to FIELD_HINTS.<key>.
 * Lock the new keys' presence + non-emptiness so a rename/drop fails a test instead of silently
 * rendering an empty tooltip next to a column header.
 */
describe('FIELD_HINTS dense-table coverage (onboarding M3)', () => {
  const REQUIRED_KEYS = [
    'sizeBand',
    'waveFlags',
    'eligibility',
    'tableState',
    'flaggedEvidence',
    'pathVerify',
  ] as const;

  it.each(REQUIRED_KEYS)('has non-empty copy for "%s"', (key) => {
    const text = (FIELD_HINTS as Record<string, string>)[key];
    expect(typeof text).toBe('string');
    expect(text.trim().length).toBeGreaterThan(0);
  });
});

describe('field and card guidance', () => {
  it('distinguishes schema checks from the exact reviewed conversion', () => {
    const expert = Object.values(CARD_HINTS.convertExpert).join(' ');
    const review = Object.values(CARD_HINTS.convertByScope).join(' ');
    expect(expert).toMatch(/one (current )?wave/i);
    expect(review).toMatch(/compaction/i);
    expect(review).toMatch(/VACUUM/);
    expect(review).toMatch(/all clients/);
    expect(CARD_HINTS.campaign.keepInMind).toMatch(/never approves|does not approve/);
    expect(FIELD_HINTS.willChange).not.toMatch(/will SET MANAGED|same count the job acts on/);
    expect(JSON.stringify(CARD_HINTS)).not.toMatch(/wave_ids|include_streaming|bucket=|target_schema/);
  });

  it('does not imply a restored schedule, accepted job or validation proves a restart', () => {
    expect(FIELD_HINTS.streamingRestart).toMatch(/checkpoint/);
    expect(FIELD_HINTS.streamingRestart).toMatch(/verify/i);
    expect(FIELD_HINTS.writerJobs).toMatch(/schedule.*not.*run/i);
    expect(FIELD_HINTS.freezeBracket).toMatch(/shared/i);
    expect(FIELD_HINTS.maxDowntime).toMatch(/paused/);
    expect(JSON.stringify(FIELD_HINTS)).not.toMatch(/nothing is lost|must be retried|is restored afterward|keep working/);
  });

  it('separates the historical rollback cutoff and irreversible cleanup decision', () => {
    expect(FIELD_HINTS.reversible).toMatch(/before.*start.*336 hours/i);
    expect(FIELD_HINTS.reversible).toMatch(/after.*end.*336 hours/i);
    expect(FIELD_HINTS.reversible).toMatch(/UTC/);
    expect(FIELD_HINTS.reversible).not.toMatch(/storage is cleaned up/);
  });
});
