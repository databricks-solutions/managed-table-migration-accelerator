import { describe, expect, it } from 'vitest';
import { reviewRollbackImpact } from './rollback-impact.js';
import { eligible, impactRows, interrupted, recovery, table, wave, wire } from './rollback-impact.testutil.js';

const superseded = { ...eligible, full_name: 'c.s.s', disposition: 'SUPERSEDED', reason: 'different_current_cycle' };
const expired = { ...eligible, disposition: 'EXPIRED', reason: 'at_deadline', evaluated_at: eligible.rollback_deadline };
const unproven = {
  ...eligible, full_name: 'c.s.u', disposition: 'UNVERIFIABLE', reason: 'unproven_cycle',
  conversion_cycle_id: null, uc_table_id: null, rollback_deadline: null, rollback_deadline_us: null,
  cleanup_deadline: null, cleanup_deadline_us: null,
};
const digest = '4e7c6084e537e1c5bad6aaa3c209d8a1919f071e81e5f5bfed99f1e57970a48a';

describe('rollback impact receipt', () => {
  it.each(wire.cases)('matches actual Python + SQL receipt bytes for $id', ({ selector, members, digest }) => {
    const rows = members.map((m) => ({
      ...wire.base, ...(selector.recover_operation_id ? wire.pending : {}), ...m,
      complete: 'true', member_count: String(members.length), recovery_digest: digest,
    }));
    const result = reviewRollbackImpact(selector, rows.reverse());
    expect(result.expected_recovery_digest).toBe(digest);
    if (!selector.recover_operation_id) return;
    for (const patch of [
      { recovery_kind: null }, { recovery_operation_id: 'other' }, { claim_revision: '42' },
      { recovery_cycle_id: null }, { recovery_uc_table_id: 'other' }, { convert_operation_id: null },
      { intent_state: 'BLOCKED' }, { claim_revision: '09007199254740992' }, { convert_operation_id: 'bogus' },
      ...(rows[0].state === 'BLOCKED' ? [{ blockers: 'other' }, { blockers: null },
        ...(rows[0].operation_id === null ? [{ last_operation_id: 'other' }] : [])]
        : [{ recovery_kind: 'ROLLBACK_SUCCESS' }, { intent_state: 'CONVERTED' }]),
    ]) {
      expect(reviewRollbackImpact(selector, [{ ...rows[0], ...patch }]), JSON.stringify(patch)).toMatchObject({
        complete: false, members: [],
      });
    }
  });

  it('checks the SQL digest against the exact recovery-v1 selector and member tuple, not the moving clock', () => {
    const [row] = impactRows(table);
    expect(row.recovery_digest).toBe(digest);
    for (const complete of [true, 'true']) {
      const evaluated_at = '2026-01-04T00:00:00Z';
      const output = reviewRollbackImpact(table, [{ ...row, complete, evaluated_at }]);
      expect(output).toMatchObject({ complete: true, selector: table, members: [{ ...eligible, evaluated_at }], expected_recovery_digest: digest });
    }
    for (const changed of [
      { state_revision: '9007199254740992' }, { conversion_cycle_id: 'b' }, { uc_table_id: 'uc:b' },
      { rollback_deadline_us: '1768435200123457' }, { cleanup_deadline_us: '1768435219123464' },
      { recovery_digest: 'a'.repeat(64) },
    ]) expect(reviewRollbackImpact(table, [{ ...row, ...changed }]).complete).toBe(false);
    expect(reviewRollbackImpact(wave, [row]).complete).toBe(false);
    expect(reviewRollbackImpact(recovery, [row]).complete).toBe(false);
  });

  it('refuses contradictory eligibility at the exact UTC cutoff without blocking inspection of older operations', () => {
    const [row] = impactRows(table);
    const before = '2026-01-14T19:00:00.123455-05:00';
    expect(reviewRollbackImpact(table, [{ ...row, evaluated_at: before }]).expected_recovery_digest).toBe(digest);
    for (const evaluated_at of [eligible.rollback_deadline, eligible.cleanup_deadline, '2026-02-01T00:00:00Z']) {
      expect(reviewRollbackImpact(table, [{ ...row, evaluated_at }])).not.toHaveProperty('expected_recovery_digest');
      const pending = impactRows(recovery, [{ ...interrupted, evaluated_at }]);
      expect(reviewRollbackImpact(recovery, pending).expected_recovery_digest).toBe(pending[0].recovery_digest);
    }
    for (const evaluated_at of ['2026-01-01T00:00:19.123462Z', '2026-01-02T24:00:00Z',
      '2026-01-03T00:00:00-00:00', '2026-02-30T00:00:00Z']) {
      expect(reviewRollbackImpact(recovery, impactRows(recovery, [{ ...interrupted, evaluated_at }])).complete).toBe(false);
    }
  });

  it('accepts a complete 10,000-member historical wave, not just the 500-row browsing limit', () => {
    const members = Array.from({ length: 10_000 }, (_, i) => ({ ...eligible, full_name: `c.s.t${i}` }));
    const rows = impactRows(wave, members);
    const output = reviewRollbackImpact(wave, rows);
    expect(output.members).toHaveLength(members.length);
    expect(output.expected_recovery_digest).toBe(rows[0].recovery_digest);
  });

  it('keeps excluded historical members visible and bound; returns no implicit confirmations', () => {
    const rows = impactRows(wave, [eligible, superseded]);
    const output = reviewRollbackImpact(wave, rows);
    expect(output).toMatchObject({
      complete: true, selector: wave, members: [superseded, eligible], expected_recovery_digest: rows[0].recovery_digest,
    });
    expect(output).not.toHaveProperty('confirm');
    expect(output).not.toHaveProperty('next_step');
    expect(reviewRollbackImpact(wave, rows.slice(1)).complete).toBe(false);
    const mixed = reviewRollbackImpact(wave, impactRows(wave, [unproven, eligible, superseded]));
    expect(mixed).toMatchObject({ complete: true, members: [superseded, eligible, unproven] });
    expect(mixed).not.toHaveProperty('expected_recovery_digest');
  });

  it('accepts the warehouse rendering timestamps at millisecond precision, checked at that precision', () => {
    // Live fevm finding: the Statement API renders TIMESTAMP as ...39.338Z while *_us keeps ...39.338314.
    // The digest binds the exact microseconds; the display only has to agree to the digits it carries.
    const ms = { ...eligible, evaluated_at: '2026-01-03T00:00:00.123Z',
      rollback_deadline: '2026-01-15T00:00:00.123Z', cleanup_deadline: '2026-01-15T00:00:19.123Z' };
    const ok = reviewRollbackImpact(table, impactRows(table, [ms]));
    expect(ok).toMatchObject({ complete: true, members: [{ rollback_deadline_us: '1768435200123456' }] });
    expect(ok.expected_recovery_digest).toMatch(/^[0-9a-f]{64}$/);
    for (const bad of [
      { rollback_deadline: '2026-01-15T00:00:00.124Z' },          // rounded up, not truncated
      { rollback_deadline: '2026-01-15T00:00:00.122Z' },
      { cleanup_deadline: '2026-01-15T00:00:20.123Z' },
      { rollback_deadline: '2026-01-15T00:00:00.123457Z' },       // full precision must still be exact
    ]) {
      expect(reviewRollbackImpact(table, impactRows(table, [{ ...ms, ...bad }])), JSON.stringify(bad))
        .toMatchObject({ complete: false, members: [] });
    }
  });
  it('never proposes a digest for a partial, ambiguous or malformed receipt, even on a later member', () => {
    const [first, last] = impactRows(wave, [eligible, superseded]);
    for (const bad of [
      { complete: false }, { complete: null }, { complete: 'false' }, { complete: 1 }, { complete: 'TRUE' },
      { member_count: '3' }, { member_count: null }, { recovery_digest: null }, { recovery_digest: 'a'.repeat(64) },
      { recovery_digest: first.recovery_digest.toUpperCase() }, { full_name: 'c.s.T' }, { full_name: ' ' },
      { evaluated_at: null }, { evaluated_at: '2026-01-03T00:00:00Z' }, { reason: '' }, { state_revision: '-1' },
      { state_revision: 'bogus' }, { state_revision: '9223372036854775807' }, { reason: 'before_rollback_deadline' },
      { rollback_deadline: 'malformed' }, { cleanup_deadline: '2026-01-15T00:00:19.123464Z' },
      { disposition: 'UNKNOWN' }, { state: null }, { cleanup_deadline: undefined }, { rollback_deadline: null },
    ]) {
      const output = reviewRollbackImpact(wave, [first, { ...last, ...bad }]);
      expect(output, JSON.stringify(bad)).toMatchObject({ complete: false, members: [] });
      expect(output).not.toHaveProperty('expected_recovery_digest');
      expect(JSON.stringify(output)).not.toContain(first.recovery_digest);
    }
    expect(reviewRollbackImpact(table, []).complete).toBe(false);
    expect(reviewRollbackImpact(wave, Array<typeof first>(10_001).fill(first)).complete).toBe(false);
    expect(reviewRollbackImpact(table, impactRows(table, [eligible, unproven])).complete).toBe(false);
    expect(reviewRollbackImpact(table, impactRows(table, [superseded])).complete).toBe(false);
    expect(reviewRollbackImpact(wave, impactRows(wave, [eligible, { ...eligible, full_name: 'C.s.t' }])).complete).toBe(false);
  });

  it('only proposes exact pending recovery for one operation, never a fresh rollback of that table', () => {
    for (const member of [interrupted, { ...interrupted, recovery_kind: 'ROLLBACK_BLOCKED' },
      { ...interrupted, state: 'BLOCKED', operation_id: null,
      blockers: 'rollback_failed', last_operation_id: 'rollback:x', recovery_kind: 'ROLLBACK_BLOCKED',
      claim_revision: '9007199254740990' }, { ...interrupted, state: 'CONVERTED', intent_state: 'CONVERTED',
      claim_revision: '9007199254740992' }]) {
      const rows = impactRows(recovery, [member]);
      expect(reviewRollbackImpact(recovery, rows)).toMatchObject({
        complete: true, selector: recovery, expected_recovery_digest: rows[0].recovery_digest,
      });
    }
    for (const [scope, member] of [
      [table, interrupted], [wave, interrupted], [recovery, eligible], [recovery, { ...interrupted, operation_id: 'wrong' }],
      [table, { ...eligible, operation_id: 'busy' }], [table, { ...eligible, state: 'BLOCKED' }],
      [table, { ...eligible, conversion_cycle_id: null }], [table, { ...eligible, reason: 'at_deadline' }],
    ] as const) {
      expect(reviewRollbackImpact(scope, impactRows(scope, [member]))).not.toHaveProperty('expected_recovery_digest');
    }
  });

  it('reports complete but non-actionable evidence without a proposal', () => {
    for (const member of [expired, unproven, superseded,
      { ...eligible, state: 'ROLLED_BACK', disposition: 'ALREADY_ROLLED_BACK', reason: 'already_rolled_back' }]) {
      const output = reviewRollbackImpact(wave, impactRows(wave, [member]));
      expect(output).toMatchObject({ complete: true, members: [member] });
      expect(output.reason).toBeTypeOf('string');
      expect(output).not.toHaveProperty('expected_recovery_digest');
      expect(JSON.stringify(output)).not.toContain('recovery_digest');
    }
  });
});
