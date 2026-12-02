import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MIGRATION_MODES as PARAM_MODES } from '../../../server/jobs/job-params';
import {
  convertedModeLabel,
  inPlaceBlockers,
  inPlaceWaveRefusals,
  isInPlace,
  MIGRATION_MODES,
  migrationModeParam,
  MODE_COPY,
} from './migrationMode.pure';
import { copyViolations } from './copyRules.pure';

interface Case {
  data_source_format: string | null;
  uniform_iceberg_enabled: boolean | null;
  in_place_enabled: boolean;
  eligible: boolean;
  blockers: string[];
}

const FIXTURE = JSON.parse(
  readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../../../../backend/src/tests/fixtures/in_place_eligibility_cases.json'),
    'utf8',
  ),
) as { modes: string[]; cases: Case[] };

describe('in-place eligibility mirror (golden fixture from the engine)', () => {
  it('uses the engine mode vocabulary, shared with the job-param schema', () => {
    expect([...MIGRATION_MODES]).toEqual(FIXTURE.modes);
    expect([...PARAM_MODES]).toEqual(FIXTURE.modes);
  });

  it.each(FIXTURE.cases.map((c) => [JSON.stringify(c), c] as const))('%s', (_id, c) => {
    const got = inPlaceBlockers(
      { data_source_format: c.data_source_format, uniform_iceberg_enabled: c.uniform_iceberg_enabled },
      c.in_place_enabled,
    );
    expect(got).toEqual(c.blockers);
    expect(got.length === 0).toBe(c.eligible);
  });
});

describe('wave refusals + params', () => {
  it('names each refused table, like the job does', () => {
    const rows = [
      { full_name: 'c.s.a', data_source_format: 'delta', uniform_iceberg_enabled: false },
      { full_name: 'c.s.b', data_source_format: 'delta', uniform_iceberg_enabled: 'true' },
    ];
    expect(inPlaceWaveRefusals(rows, true)).toEqual([{ fullName: 'c.s.b', blockers: ['uniform_iceberg_blocks_in_place'] }]);
    expect(inPlaceWaveRefusals(rows, false).map((r) => r.fullName)).toEqual(['c.s.a', 'c.s.b']);
  });

  it('adds nothing for COPY so convert params stay byte-identical', () => {
    expect(migrationModeParam('COPY')).toEqual({});
    expect(migrationModeParam('IN_PLACE')).toEqual({ migration_mode: 'IN_PLACE' });
  });

  it('reads the recorded mode, NULL as copied', () => {
    expect(isInPlace('IN_PLACE')).toBe(true);
    expect(isInPlace('in-place')).toBe(true);
    expect(isInPlace(null)).toBe(false);
    expect(isInPlace('COPY')).toBe(false);
    expect(convertedModeLabel(null)).toBe('Copied');
    expect(convertedModeLabel('IN_PLACE')).toBe('In place');
  });
});

describe('mode copy follows the copy rules', () => {
  const visible = [
    MODE_COPY.legend,
    MODE_COPY.options.COPY.label,
    MODE_COPY.options.COPY.detail,
    MODE_COPY.options.IN_PLACE.label,
    MODE_COPY.options.IN_PLACE.detail,
    MODE_COPY.inPlaceNote,
    MODE_COPY.refusedLead,
    MODE_COPY.bulkNote,
  ];
  it.each(visible)('%s', (text) => {
    expect(copyViolations(text)).toEqual([]);
  });
});
