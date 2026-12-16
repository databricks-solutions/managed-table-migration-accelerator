import { expect, it } from 'vitest';
import { lookupParams, readGroups, readLookup, readMembers } from './tableLookup.pure';

const summary = {
  plan_run_id: 'p', wave_id: 'w', bucket: 'normal', group_key: 'c.s',
  total_tables: '1', dropped: 1, membership_complete: true, plan_stale: false,
};
const row = {
  plan_run_id: 'p', wave_id: 'w', bucket: 'normal', wave_member_count: '2',
  full_name: 'c.s.t', state: 'DRY_RUN_OK', eligibility: 'ELIGIBLE', operation_id: null,
};
const match = { ...row, current_plan_run_id: 'p', scope_count: '1', blockers: null, producer_evidence_ok: true };
const member = { ...row, catalog: 'c', schema: 's', table_name: 't', drift_kind: null, bucket_would_change: false };
const dropped = { ...member, full_name: 'c.s.old', table_name: 'old', state: 'DROPPED' };

it('never binds an empty or pattern lookup, and preserves exact spelling', () => {
  for (const name of [
    '', '  ', 'c.s', 'c.s.t.a', '.s.t', 'c..t', 'c.s.', 'c. .t', 'c. s.t', 'c.s .t',
    'c.s.*', 'c.%.t', 'c?.s.t', 'c.s.ab*', 'c.s.t\nx', 'c.s.t,c.s.b', 'c.s.\ud800',
  ]) {
    expect(lookupParams(name), name).toBeNull();
  }
  for (const name of ['c.s.t', 'My-Catalog.sales_2026.café', 'c.s.𐀀']) {
    expect(lookupParams(` ${name} `)).toStrictEqual({
      target_full_name: name, target_catalog: '', target_schema: '', target_wave_id: '',
    });
  }
});

it('distinguishes a successful empty read from missing, capped, ambiguous or unrelated evidence', () => {
  const lookup = (rows: unknown) => readLookup('c.s.t', rows, readGroups([summary]));
  expect(lookup([]).kind).toBe('missing');
  expect(lookup(null).kind).toBe('unavailable');
  expect(lookup([null]).kind).toBe('unavailable');
  expect(lookup([{ ...match, state: null }]).kind).toBe('unavailable');
  expect(lookup([{ ...match, state: 'READY' }]).kind).toBe('unavailable');
  expect(lookup([match, match]).kind).toBe('ambiguous');
  for (const scope_count of [null, true, '01', '1.0', '1 ', 0, '2', undefined]) {
    expect(lookup([{ ...match, scope_count }]).kind).not.toBe('found');
  }
  expect(lookup([{ ...match, full_name: 'c.s.T' }]).kind).not.toBe('found');
  expect(lookup([match])).toMatchObject({ kind: 'found', group: { wave_id: 'w', size: 2 } });
});

it('only links a unique current group with consistent membership, including dropped siblings', () => {
  const groups = readGroups([summary]);
  for (const patch of [
    { current_plan_run_id: null }, { current_plan_run_id: 'new' }, { plan_run_id: 'old' },
    { wave_id: null }, { wave_id: ' w' }, { wave_id: 'w,w' }, { bucket: 'pilot' },
    { wave_member_count: 1 }, { wave_member_count: '3' }, { wave_member_count: '' },
  ]) {
    expect(readLookup('c.s.t', [{ ...match, ...patch }], groups)).toMatchObject({
      kind: 'found', group: null, unplanned: false,
    });
  }
  const unplanned = { ...match, plan_run_id: null, wave_id: null, bucket: null, wave_member_count: null };
  expect(readLookup('c.s.t', [unplanned], groups)).toMatchObject({ group: null, unplanned: true });
  expect(readLookup('c.s.t', [{ ...unplanned, current_plan_run_id: 'new' }], groups))
    .toMatchObject({ group: null, unplanned: false });
  expect(readLookup('c.s.t', [{ ...unplanned, current_plan_run_id: null }], null))
    .toMatchObject({ group: null, unplanned: true });
  for (const rows of [[], [summary, summary], [summary, { ...summary, plan_run_id: 'new' }],
    [{ ...summary, membership_complete: false }], [{ ...summary, plan_stale: true }],
    [{ ...summary, dropped: null }], [{ ...summary, total_tables: '1.0' }]]) {
    expect(readLookup('c.s.t', [match], readGroups(rows))).toMatchObject({ group: null, unplanned: false });
  }
});

it('checks every expanded member, not just the first or the visible count', () => {
  const group = readGroups([summary])![0];
  expect(readMembers(group, [member, dropped])?.map((m) => m.full_name)).toEqual(['c.s.t', 'c.s.old']);
  for (const rows of [null, [], [member], [member, member], [member, null], [member, { ...dropped, state: 'CONVERTED' }]]) {
    expect(readMembers(group, rows)).toBeNull();
  }
  for (const patch of [
    { plan_run_id: 'old' }, { wave_id: 'other' }, { bucket: 'pilot' }, { wave_member_count: 1 },
    { full_name: 'c.s.t' }, { full_name: 'c.s.x' }, { state: null }, { drift_kind: 'STALE' }, { bucket_would_change: 'true' },
  ]) {
    expect(readMembers(group, [member, { ...dropped, ...patch }])).toBeNull();
  }
});
