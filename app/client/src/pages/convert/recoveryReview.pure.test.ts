import { expect, it } from 'vitest';
import { approval, fixture, historical, impact, past, table } from './rollback.testutil';
import { readRecoveryReview, rollbackParams, rollbackSelector, sameRecoveryReview, utcLabel, utcTime } from './recoveryReview.pure';

function review(patch: object = {}, member: object = {}) {
  return readRecoveryReview(past, { ...historical, members: [{ ...impact.base, ...member }], ...patch });
}

it('requires one exact name or both original IDs, never an interruption or a mixed selector', () => {
  for (const value of [table, past, { full_name: 'c.s.é' }, { plan_run_id: 'old+plan', wave_id: 'w&1' }]) {
    expect(rollbackSelector(value)).toStrictEqual(value);
  }
  for (const value of [{}, { ...table, ...past }, { wave_id: 'w1' }, { plan_run_id: 'past' },
    { ...past, wave_id: ' ' }, { ...past, plan_run_id: ' past' }, { ...past, wave_id: 'w,2' },
    { ...past, wave_id: '*' }, { full_name: 'c.s.*' }, { full_name: ' c.s.t' },
    { ...table, recover_operation_id: 'rollback:x' }, { ...past, recover_operation_id: 'convert:a' }]) {
    expect(rollbackSelector(value)).toBeNull();
  }
});

it('preserves the Unicode impact fixture, exact revisions, microseconds and issued digest', () => {
  const c = impact.cases.find((c) => c.id === 'unicode-wave')!;
  const members = c.members.map((m) => ({ ...impact.base, ...m }));
  const result = readRecoveryReview({ plan_run_id: 'plan-a', wave_id: 'w' },
    { complete: true, selector: c.selector, members, expected_recovery_digest: c.digest });
  expect(result?.members).toStrictEqual(members);
  expect(result?.digest).toBe(c.digest);
  expect(result?.counts.ELIGIBLE).toBe(2);
  expect(utcTime('2026-01-15T05:30:00.123456+05:30')).toBe('2026-01-15T00:00:00.123456Z');
  expect(utcTime('2026-01-15 00:00:19.123463')).toBe('2026-01-15T00:00:19.123463Z');
  expect(utcTime('2026-02-30 00:00:00')).toBeNull();
});

it.each(impact.cases.slice(1))('$id is inspection-only even with a digest', (c) => {
  expect(rollbackSelector(c.selector)).toBeNull();
  const result = readRecoveryReview(table, {
    complete: true, selector: table, expected_recovery_digest: c.digest,
    members: [{ ...impact.base, state: c.members[0].state ?? impact.base.state, operation_id: c.members[0].operation_id ?? null,
      disposition: impact.pending.disposition, reason: impact.pending.reason }],
  });
  expect(result?.counts.RECOVERY_PENDING).toBe(1);
  expect(result?.digest).toBeNull();
});

type Case = { id: string; decision: string; reason: string };
type HardeningCase = Case & (
  | { id: 'C02'; inputs: { seen: object; sibling: object } }
  | { id: 'R01' | 'R04'; inputs: { owner: string } }
  | { id: 'R02'; inputs: { now: string } }
  | { id: 'R03'; inputs: { plan_run_id: string; wave_id: string; current_cycle: string } }
);
const cases = fixture<HardeningCase[]>('hardening_cases');
it('R01/R04 owners and C02 missing or mixed revisions cannot authorize rollback', () => {
  const interrupted = cases.filter((c) => c.id === 'R01' || c.id === 'R04');
  expect(interrupted).toHaveLength(2);
  for (const c of interrupted) {
    if (!('owner' in c.inputs)) throw new Error(`Missing interrupted owner: ${c.id}`);
    expect(review({}, { operation_id: c.inputs.owner })?.digest).toBeFalsy();
  }
  const { seen, sibling } = cases.find((c) => c.id === 'C02')!.inputs;
  expect(review({ members: [{ ...impact.base, ...seen }, { ...impact.base, ...sibling }] })?.digest).toBeFalsy();
});

it('R02 never carries approval past a skipped sibling’s boundary even when both reads have the same digest', () => {
  const c = cases.find((c) => c.id === 'R02')!;
  const atCutoff = (evaluated_at: string) => review({ members: [
    { ...impact.base, evaluated_at },
    { ...historical.members[1], evaluated_at, reason: c.reason,
      rollback_deadline: c.inputs.now, rollback_deadline_us: '1768435200000000',
      cleanup_deadline: '2026-01-15T00:00:03Z', cleanup_deadline_us: '1768435203000000' },
  ] })!;
  expect(c.decision).toBe('HOLD');
  const shown = atCutoff(c.inputs.now);
  expect(shown.digest).toBe(historical.expected_recovery_digest);
  // One microsecond later "at_deadline" would contradict the returned bounds.
  expect(atCutoff('2026-01-15T00:00:00.000001Z').digest).toBeNull();
  // A different clock crossing a sibling boundary invalidates even matching facts.
  const skipped = { ...historical.members[1], disposition: 'SUPERSEDED', reason: 'different_current_cycle',
    cleanup_deadline: c.inputs.now, cleanup_deadline_us: '1768435200000000' };
  const earlier = review({ members: [impact.base, skipped] })!;
  const later = review({ members: [impact.base, skipped].map((m) => ({ ...m, evaluated_at: c.inputs.now })) })!;
  expect(later.digest).toBe(earlier.digest);
  expect(sameRecoveryReview(earlier, later)).toBe(false);
});

it('retains a claim on a superseded sibling in the comparison without targeting its new cycle', () => {
  const skipped = { ...historical.members[1], disposition: 'SUPERSEDED', reason: 'different_current_cycle' };
  const read = (operation_id: string) => review({ members: [impact.base, { ...skipped, operation_id }] })!;
  expect(read('validation:1').digest).toBe(historical.expected_recovery_digest);
  expect(read('validation:1').counts.ELIGIBLE).toBe(1);
  expect(sameRecoveryReview(read('validation:1'), read('validation:2'))).toBe(false);
  expect(review({}, { operation_id: 'validation:1' })?.digest).toBeNull();
});

it('R03 keeps superseded, expired and already rolled-back members visible but not targeted', () => {
  const c = cases.find((c) => c.id === 'R03')!;
  const members = [...historical.members,
    { ...impact.base, full_name: 'c.s.new', conversion_cycle_id: c.inputs.current_cycle, disposition: c.decision, reason: c.reason },
    { ...impact.base, full_name: 'c.s.done', state: 'ROLLED_BACK', disposition: 'ALREADY_ROLLED_BACK', reason: 'already_rolled_back' }];
  const selector = { plan_run_id: c.inputs.plan_run_id, wave_id: c.inputs.wave_id };
  const result = readRecoveryReview(selector, { ...historical, selector, members });
  expect(result?.counts).toStrictEqual({ ELIGIBLE: 1, EXPIRED: 1, SUPERSEDED: 1,
    ALREADY_ROLLED_BACK: 1, UNVERIFIABLE: 0, RECOVERY_PENDING: 0 });
  expect(result?.digest).toBe(historical.expected_recovery_digest);
  expect(review({ members: members.slice(1) })?.digest).toBeFalsy();
});

const ages = fixture<{ id: string; now: string | null; start: string | null; disposition: string; rollback: boolean; reason: string }[]>('recovery_age_cases');
it.each(ages)('$id respects the server disposition at both bounds, including the gap', (age) => {
  // These are the supplied bounds for the fixture's two valid intervals, not a client age calculation.
  const bounds = age.disposition === 'UNVERIFIABLE'
    ? { rollback_deadline: null, rollback_deadline_us: null, cleanup_deadline: null, cleanup_deadline_us: null }
    : age.start === '2026-01-01T00:00:00Z'
      ? { rollback_deadline: '2026-01-15T00:00:00Z', rollback_deadline_us: '1768435200000000',
        cleanup_deadline: '2026-01-15T00:00:00Z', cleanup_deadline_us: '1768435200000000' }
      : { cleanup_deadline: '2026-01-15T01:00:00.654321Z', cleanup_deadline_us: '1768438800654321' };
  const disposition = age.disposition === 'UNVERIFIABLE' ? age.disposition : age.rollback ? 'ELIGIBLE' : 'EXPIRED';
  const member = { ...bounds, evaluated_at: age.now, reason: age.reason, disposition };
  const result = review({}, member);
  if (age.now) expect(result?.members[0].reason).toBe(age.reason);
  expect(Boolean(result?.digest)).toBe(age.rollback);
  if (!age.rollback) expect(review({}, { ...member, disposition: 'ELIGIBLE', reason: 'before_rollback_deadline' })?.digest).toBeFalsy();
});

it('rejects partial, capped, duplicate, mismatched and unsupported evidence', () => {
  const reason = 'Cannot verify the deployed rollback job supports cycle-v1.';
  const unsupported = review({ reason, expected_recovery_digest: undefined });
  expect(unsupported?.reason).toBe(reason);
  expect(unsupported?.members).toHaveLength(1);
  for (const patch of [{ complete: false }, { complete: 'true' }, { members: [] }, { truncated: true },
    { members: Array.from({ length: 10_001 }, (_, i) => ({ ...impact.base, full_name: `c.s.t${i}` })) },
    { selector: { ...past, wave_id: 'other' } }, { selector: table }, { selector: { ...past, full_name: '' } },
    { members: [impact.base, { ...impact.base, full_name: 'C.S.T' }] },
    { members: [impact.base, { ...historical.members[1], evaluated_at: '2026-01-04T00:00:00Z' }] },
    { reason }, { expected_recovery_digest: undefined }, { expected_recovery_digest: 'A'.repeat(64) }]) {
    expect(review(patch)?.digest).toBeFalsy();
  }
  for (const members of [historical.members, [{ ...impact.base, full_name: 'c.s.u' }]]) {
    expect(readRecoveryReview(table, { ...historical, selector: table, members })?.digest).toBeFalsy();
  }
});

it('refuses inconsistent cycle, object, state, precision, ownership, deadlines and evaluation evidence', () => {
  for (const member of [{ state_revision: 2 }, { state_revision: '9223372036854775807' }, { conversion_cycle_id: '' },
    { uc_table_id: null }, { state: 'CONVERTING' }, { state: 'ROLLING_BACK' }, { operation_id: undefined },
    { evaluated_at: 'invalid' }, { evaluated_at: impact.base.rollback_deadline }, { disposition: 'UNVERIFIABLE' },
    { reason: 'uncertainty_gap' }, { rollback_deadline_us: 1768435200123456 }, { rollback_deadline: null },
    { cleanup_deadline_us: '1768435219123462' }, { cleanup_deadline: '2026-01-02T00:00:00Z', cleanup_deadline_us: '1767312000000000' }]) {
    expect(review({}, member)?.digest).toBeFalsy();
  }
});

it('binds exact consent and reason to this historical pair and compares every fact except a later evaluation', () => {
  const shown = review()!;
  for (const bad of [{ typed: 'w1' }, { typed: 'past / w1 ' }, { reason: ' \t' }]) {
    expect(rollbackParams(shown, { ...approval, ...bad })).toBeNull();
  }
  expect(rollbackParams(shown, approval)).toStrictEqual({ ...past, reason: approval.reason,
    expected_recovery_digest: historical.expected_recovery_digest });
  expect(sameRecoveryReview(shown, review({}, { evaluated_at: '2026-01-03T00:00:00.123457Z' })!)).toBe(true);
  for (const changed of [review({}, { evaluated_at: '2026-01-03T00:00:00.123455Z' }), review({ expected_recovery_digest: 'c'.repeat(64) }),
    review({}, { conversion_cycle_id: 'new' }), review({}, { uc_table_id: 'other' }), review({}, { state_revision: '9007199254740992' })]) {
    expect(sameRecoveryReview(shown, changed!)).toBe(false);
  }
});

it('accepts the warehouse millisecond rendering, checked at that precision, and keeps exact microseconds', () => {
  // Live fevm finding: /api/rollback/impact relays TIMESTAMP as ...00.123Z while *_us keeps ...00.123456.
  const ms = { evaluated_at: '2026-01-03T00:00:00.123Z', rollback_deadline: '2026-01-15T00:00:00.123Z',
    cleanup_deadline: '2026-01-15T00:00:19.123Z' };
  const ok = review({}, ms);
  expect(ok?.counts.ELIGIBLE).toBe(1);
  expect(ok?.nextBoundaryUs?.toString()).toBe('1768435200123456');
  for (const bad of [{ rollback_deadline: '2026-01-15T00:00:00.124Z' }, { rollback_deadline: '2026-01-15T00:00:00.122Z' },
    { cleanup_deadline: '2026-01-15T00:00:20.123Z' }, { rollback_deadline: '2026-01-15T00:00:00.123457Z' }]) {
    expect(review({}, { ...ms, ...bad }), JSON.stringify(bad)).toBeNull();
  }
});

it('utcLabel shows exactly the digits the warehouse sent, normalised to UTC', () => {
  expect(utcLabel('2026-12-30 12:34:37.569')).toBe('2026-12-30 12:34:37.569 UTC');
  expect(utcLabel('2026-01-15T05:30:00.123456+05:30')).toBe('2026-01-15 00:00:00.123456 UTC');
  expect(utcLabel('2026-01-15T00:00:00Z')).toBe('2026-01-15 00:00:00 UTC');
  expect(utcLabel('2026-02-30 00:00:00')).toBeNull();
  expect(utcLabel(null)).toBeNull();
});
