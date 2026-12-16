import { describe, it, expect } from 'vitest';
import { estateSubline, scopeChipLabel, situationTiles } from './estateSubline.pure';

describe('estateSubline', () => {
  it('shows the planned-of-discovered gap when discovered > planned', () => {
    expect(
      estateSubline({ planned: 129, discovered: 140, schemas: 10, migrated: 0, remaining: 129 }),
    ).toBe('0 of 129 planned tables migrated · 129 left to convert · 140 discovered · 10 schemas in plan');
  });

  it('drops the "of M discovered" clause when discovered == planned', () => {
    expect(
      estateSubline({ planned: 129, discovered: 129, schemas: 10, migrated: 5, remaining: 124 }),
    ).toBe('5 of 129 planned tables migrated · 124 left to convert · 10 schemas in plan');
  });

  it('does not show progress from missing or inconsistent counts', () => {
    const base = { planned: 129, discovered: 140, schemas: 10, migrated: 0, remaining: 129 };
    for (const patch of [{ discovered: 100 }, { planned: '' }, { migrated: -1 }, { remaining: 0 }, { schemas: 'unknown' }]) {
      expect(estateSubline({ ...base, ...patch })).toBe('Migration counts unavailable');
    }
  });

  it('pluralizes a single schema correctly', () => {
    expect(
      estateSubline({ planned: 3, discovered: 3, schemas: 1, migrated: 0, remaining: 3 }),
    ).toBe('0 of 3 planned tables migrated · 3 left to convert · 1 schema in plan');
  });

  it('does not call validation or zero left to convert completion when held work remains', () => {
    expect(
      estateSubline({
        planned: 1,
        discovered: 5,
        schemas: 1,
        migrated: 1,
        remaining: 0,
        heldBack: 4,
      }),
    ).toBe('1 of 1 planned table migrated · 4 held for review · 0 left to convert · 5 discovered · 1 schema in plan');
  });

  it('shows held-only inventory without a 0 of 0 progress claim', () => {
    expect(estateSubline({ planned: 0, discovered: 4, schemas: 0, migrated: 0, remaining: 0, heldBack: 4 }))
      .toBe('0 planned tables · 4 held for review · 4 discovered');
  });

  it('drops the held-back clause when it is zero, null, or absent', () => {
    const base = { planned: 129, discovered: 140, schemas: 10, migrated: 0, remaining: 129 };
    const expected = '0 of 129 planned tables migrated · 129 left to convert · 140 discovered · 10 schemas in plan';
    expect(estateSubline({ ...base, heldBack: 0 })).toBe(expected);
    expect(estateSubline({ ...base, heldBack: null })).toBe(expected);
    expect(estateSubline(base)).toBe(expected);
  });

  // AppKit's JSON transport sends every scalar as a string (see lib/focus.pure.ts `num`).
  it('keeps the inherited 132/121/2/11 estate distinct from a one-table review', () => {
    expect(
      estateSubline({
        planned: '121',
        discovered: '132',
        schemas: '10',
        migrated: '2',
        remaining: '119',
        heldBack: '11',
      }),
    ).toBe('2 of 121 planned tables migrated · 11 held for review · 119 left to convert · 132 discovered · 10 schemas in plan');
  });

  it('compares string counts as numbers, not text ("99" is fewer than "121")', () => {
    expect(
      estateSubline({ planned: '99', discovered: '121', schemas: '1', migrated: '0', remaining: '99' }),
    ).toBe('0 of 99 planned tables migrated · 99 left to convert · 121 discovered · 1 schema in plan');
  });
});

describe('scopeChipLabel', () => {
  it('does not claim a schema check affects just one group', () => {
    expect(scopeChipLabel('target_schema')).toBe('Whole schema');
  });

  it('maps wave_id and bucket', () => {
    expect(scopeChipLabel('wave_id')).toBe('One group');
    expect(scopeChipLabel('bucket')).toBe('This bucket');
  });

  it('returns null for navigate-only / absent selectors', () => {
    expect(scopeChipLabel(null)).toBeNull();
    expect(scopeChipLabel(undefined)).toBeNull();
    expect(scopeChipLabel('')).toBeNull();
    expect(scopeChipLabel('something_else')).toBeNull();
  });
});

describe('situationTiles', () => {
  const row = {
    estate_pct_migrated: '0.0',
    estate_pct_validated: '0.0',
    estate_migrated_tables: '0',
    estate_validated_tables: '0',
    estate_remaining_tables: '121',
    estate_total_tables: '121',
    schemas_blocked: '0',
    estate_total_schemas: '10',
  };

  // backend/.e2e/e2e_app_ui.py C1.1 reads these words; a label must keep its word.
  it('keeps the words the browser checks read in every label', () => {
    const labels = situationTiles(row).map((t) => t.label);
    for (const word of ['Migrated', 'Validated', 'Remaining', 'Schemas blocked']) {
      expect(labels.some((l) => l.includes(word))).toBe(true);
    }
  });

  it('says out of what for every count, from the string scalars AppKit sends', () => {
    expect(situationTiles(row)).toEqual([
      { label: 'Migrated', value: '0', unit: 'of 121', caption: '0.0%' },
      { label: 'Validated', value: '0', unit: 'of 121', caption: '0.0%' },
      { label: 'Remaining to convert', value: '121', unit: 'tables', caption: null },
      { label: 'Schemas blocked in plan', value: '0', unit: 'of 10', caption: null },
    ]);
  });

  it('uses the singular unit for one remaining table', () => {
    expect(situationTiles({ ...row, estate_remaining_tables: 1, estate_migrated_tables: 120 })[2])
      .toMatchObject({ value: '1', unit: 'table' });
  });

  it('shows published pending validation under validation, not as work left to convert', () => {
    const current = { ...row, estate_migrated_tables: '2', estate_remaining_tables: '119' };
    const [, validated, left] = situationTiles({ ...current, estate_converted: '1' });
    expect(validated.caption).toBe('1 awaiting validation');
    expect(left.caption).toBeNull();
    expect(situationTiles(current)[1].caption).toBe('0.0%');
  });

  it('never represents an unavailable count as zero or an empty denominator as 100%', () => {
    const unknown = situationTiles({ ...row, estate_migrated_tables: null, estate_validated_tables: '',
      estate_remaining_tables: 'missing', schemas_blocked: -1 });
    expect(unknown.map((tile) => tile.value)).toEqual(['Unknown', 'Unknown', 'Unknown', 'Unknown']);
    expect(unknown.every((tile) => tile.caption === null)).toBe(true);
    expect(situationTiles({ ...row, estate_total_tables: 0, estate_pct_migrated: '100' })[0].caption).toBeNull();
  });

  it('never supplies a percentage or displays rounded completion for incomplete work', () => {
    const [migrated, validated] = situationTiles({ ...row, estate_pct_migrated: null, estate_pct_validated: '100',
      estate_total_tables: 3000, estate_validated_tables: 2999 });
    expect(migrated.caption).toBeNull();
    expect(validated.caption).toBeNull();
  });
});
