import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { currentPlanId, exactSchemaScope, guidedConvertScope, matchesWaveLink, memberScopes, reviewCount } from './guidedConvertScope.pure';

type Inputs = {
  C02: { seen: { full_name: string; state: string; state_revision: null; operation_id: null } };
  S01: { replacement_plan: string; replacement_bucket: string };
  S02: { replacement: string };
  D01: { bucket: string; wave_state: string; converting: number };
};
const cases = JSON.parse(readFileSync(new URL('../../../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url), 'utf8')) as
  { id: string; inputs: unknown }[];
function fixture<T extends keyof Inputs>(id: T) {
  const row = cases.find((r) => r.id === id);
  if (!row) throw new Error(`Missing hardening case ${id}`);
  return row.inputs as Inputs[T];
}
const wave = {
  plan_run_id: 'p', wave_id: 'w', bucket: 'normal', group_key: 'c.s', schema_count: 1, wave_schema: 's',
  membership_complete: true, plan_stale: false, dry_run_ok: '1', claimed: 0, converting: 0, rolling_back: '0',
  wave_state: 'READY', total_tables: 1, dropped: 0, remaining_tables: 1,
  converted: 0, converted_external: 0, validated: 0, cleaned: 0,
};
const pilot = { ...wave, wave_id: 'pilot', bucket: 'pilot' };
const member = {
  ...fixture('C02').seen, plan_run_id: 'p', wave_id: 'w', bucket: 'normal', wave_member_count: '1',
  catalog: 'c', schema: 's', table_name: 't',
};

describe('guidedConvertScope', () => {
  it('uses URL values only to locate exact candidates, rejecting conflicting and repeated selectors', () => {
    for (const query of ['', 'wave=w', 'plan_run_id=p&wave=w', 'plan=p&wave=w']) {
      expect(matchesWaveLink(new URLSearchParams(query), wave)).toBe(true);
    }
    for (const query of ['plan=old&wave=w', 'plan=p&plan_run_id=p', 'wave=w&wave=w', 'wave=w,w', 'wave=+w', 'wave=']) {
      expect(matchesWaveLink(new URLSearchParams(query), wave)).toBe(false);
    }
  });

  it('keeps the selected normal or pilot wave alone even with siblings in the same schema', () => {
    expect(guidedConvertScope(wave, 'p', [pilot, wave])).toBe(wave);
    expect(guidedConvertScope(pilot, 'p', [wave, pilot])).toBe(pilot);
    const streaming = { ...wave, bucket: 'streaming' };
    expect(guidedConvertScope(streaming, 'p', [pilot, streaming])).toBe(streaming);
  });

  it('S01: never repins a wave ID reused by the next plan or substitutes a different bucket/group', () => {
    const f = fixture('S01');
    const next = { ...wave, plan_run_id: f.replacement_plan };
    expect(guidedConvertScope(wave, f.replacement_plan, [next])).toBeNull();
    expect(guidedConvertScope(wave, 'p', [wave, next])).toBeNull();
    expect(guidedConvertScope(wave, 'p', [{ ...wave, bucket: f.replacement_bucket }])).toBeNull();
    expect(guidedConvertScope(wave, 'p', [{ ...wave, group_key: 'c.other' }])).toBeNull();
  });

  it('does not select the first summary or first plan, even if identical', () => {
    expect(currentPlanId([wave])).toBe('p');
    for (const rows of [[], [wave, wave], undefined]) {
      expect(currentPlanId(rows)).toBeNull();
      expect(guidedConvertScope(wave, 'p', rows)).toBeNull();
    }
  });

  it.each(['', null, ' w', 'w ', 'w,pilot', 'w,w'])('preserves and rejects invalid pin %s', (wave_id) => {
    const selected = { ...wave, wave_id };
    expect(guidedConvertScope(selected, 'p', [selected])).toBeNull();
  });

  it('D01: lifecycle ownership, stale or incomplete evidence are inspection only', () => {
    for (const patch of [fixture('D01'), { claimed: 1 }, { rolling_back: 1 }, { claimed: null },
      { membership_complete: false }, { plan_stale: true }, { bucket: 'unexpected' }, { dropped: null },
      { group_key: 'c.*' }, { group_key: ' c.s' }, { group_key: 'c.s,c.a' }]) {
      const selected = { ...wave, ...patch };
      expect(guidedConvertScope(selected, 'p', [selected])).toBeNull();
    }
    expect(reviewCount(wave)).toBe(1);
    for (const patch of [{ wave_state: 'DONE' }, { wave_state: 'BLOCKED' }, { remaining_tables: 0 },
      { total_tables: 0, dropped: 1 }, { dry_run_ok: null }, { dry_run_ok: 0 }, { dry_run_ok: 2 }]) {
      expect(reviewCount({ ...wave, ...patch })).toBeNull();
    }
  });
});

describe('schema checks and member evidence', () => {
  it('requires a literal catalog.schema and keeps the two filters distinct from a campaign target', () => {
    expect(exactSchemaScope('c.s')).toEqual({
      label: 'c.s', campaign: 'c.s', params: { catalog_filter: 'c', schema_filter: 's' },
    });
    // 03 and 05 call Spark LIKE. Campaign forwards the literal unescaped to 03.
    expect(exactSchemaScope('c_1.s_2')).toEqual({
      label: 'c_1.s_2', campaign: null, params: { catalog_filter: 'c\\_1', schema_filter: 's\\_2' },
    });
    for (const selector of [null, '', 'c', 'pilot', 'c.', '.s', 'c.s.more', ' c.s', 'c. s', 'c.%', '*.s', 'c.s?', 'c.s,c.t', 'c.\\s']) {
      expect(exactSchemaScope(selector)).toBeNull();
    }
  });

  it('S02, C01 and C02: rejects a stale, capped, ambiguous or claimed roster before scoping any other job', () => {
    expect(memberScopes(wave, [member])?.map((s) => s.label)).toEqual(['c.s']);
    expect(memberScopes(wave, [])).toBeNull();
    for (const patch of [{ plan_run_id: 'x' }, { wave_id: 'other' }, { wave_member_count: 2 },
      { full_name: fixture('S02').replacement }, { state: null }, { state: '' }, { operation_id: 'owner' },
      { state: 'CONVERTING' }, { state: 'ROLLING_BACK' }, { state: 'DROPPED' }, { state: 'UNKNOWN' },
      { state: 'CONVERTED' }, { state_revision: 9007199254740992 }, { state_revision: '1.5' }]) {
      expect(memberScopes(wave, [{ ...member, ...patch }])).toBeNull();
    }
    const m = { ...member, wave_member_count: 2 };
    expect(memberScopes({ ...wave, total_tables: 2 }, [m, m])).toBeNull();
  });

  it('offers every schema separately for a catalog-grain wave and omits dropped-only siblings', () => {
    const m = { ...member, wave_member_count: 2 };
    const other = { ...m, schema: 'b', full_name: 'c.b.t' };
    const summary = { ...wave, group_key: 'c', total_tables: 2, dry_run_ok: '2', remaining_tables: 2, schema_count: 2 };
    expect(memberScopes(summary, [m, other])?.map((s) => s.label).sort()).toEqual(['c.b', 'c.s']);
    expect(memberScopes({ ...summary, total_tables: 1, dry_run_ok: '1', remaining_tables: 1, dropped: 1 }, [m, { ...other, state: 'DROPPED' }])
      ?.map((s) => s.label)).toEqual(['c.s']);
  });
});
