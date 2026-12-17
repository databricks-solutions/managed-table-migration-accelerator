import { z } from 'zod';

const name = z.string().regex(/^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+){2}$/u);
const id = z.string().regex(/^[^,;*?{}\s\p{Cc}\p{Cs}]+$/u);
const scope = z.union([
  z.strictObject({ full_name: name }),
  z.strictObject({ plan_run_id: id, wave_id: id }),
]);
export type RollbackSelector = z.infer<typeof scope>;

/** No job ID, current-plan lookup or interrupted-operation path in the browser. */
export function rollbackSelector(value: unknown): RollbackSelector | null {
  return scope.safeParse(value).data ?? null;
}

export function rollbackTarget(selector: RollbackSelector): string {
  return 'full_name' in selector ? selector.full_name : `${selector.plan_run_id} / ${selector.wave_id}`;
}

export const dispositions = ['ELIGIBLE', 'EXPIRED', 'SUPERSEDED', 'ALREADY_ROLLED_BACK', 'UNVERIFIABLE', 'RECOVERY_PENDING'] as const;
const text = z.string().refine((s) => !!s && s.trim() === s);
const micros = z.string().regex(/^(?:0|-?[1-9]\d{0,17})$/).nullable();
const member = z.strictObject({
  full_name: name, state: text,
  state_revision: z.string().refine((s) => /^(?:0|[1-9]\d{0,18})$/.test(s) && BigInt(s) < 9223372036854775807n),
  operation_id: text.nullable(), conversion_cycle_id: text.nullable(), uc_table_id: text.nullable(),
  disposition: z.enum(dispositions), reason: text, evaluated_at: text,
  rollback_deadline: text.nullable(), cleanup_deadline: text.nullable(),
  rollback_deadline_us: micros, cleanup_deadline_us: micros,
});
const envelope = z.strictObject({
  selector: scope, complete: z.boolean(), members: z.array(member).max(10_000),
  expected_recovery_digest: z.string().regex(/^[0-9a-f]{64}$/).optional(), reason: text.optional(),
});

// The impact adapter accepts warehouse UTC strings and explicit offsets. Convert
// only whole seconds with Date: the remaining six digits belong to the review.
function instant(value: string | null) {
  const match = value && /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:?\d\d)?$/.exec(value);
  if (!match) return null;
  const [, date, time, fraction = '', offset = 'Z'] = match;
  const wall = `${date}T${time}`;
  const utc = new Date(`${wall}Z`);
  const ms = Date.parse(wall + offset);
  if (!Number.isFinite(ms) || !Number.isFinite(utc.getTime()) || utc.toISOString().slice(0, 19) !== wall ||
    /^-00:?00$/.test(offset)) return null;
  const digits = fraction.padEnd(6, '0');
  return { us: BigInt(ms) * 1000n + BigInt(digits), iso: new Date(ms).toISOString().replace('.000Z', `.${digits}Z`) };
}

// The warehouse renders TIMESTAMP to milliseconds while *_us keeps the exact microseconds the
// digest binds. Accept a display only if it equals those microseconds truncated to the digits it
// shows (never rounded; exact at six digits), then use the exact microseconds.
function exactBound(display: string | null, us: string | null): bigint | undefined {
  const shown = instant(display);
  if (!shown || us === null || !/^(?:0|[1-9]\d{0,17})$/.test(us)) return undefined;
  const digits = /\.(\d{1,6})/.exec(display ?? '')?.[1].length ?? 0;
  const exact = BigInt(us);
  return shown.us === exact - (exact % 10n ** BigInt(6 - digits)) ? exact : undefined;
}

export function utcTime(value: string | null): string | null {
  return instant(value)?.iso ?? null;
}

/** Display a warehouse instant in UTC with exactly the fractional digits it carried. The
 * warehouse renders TIMESTAMP to milliseconds; padding to six digits would claim precision
 * the value does not have. Comparisons use utcTime or the exact *_us fields, never this. */
export function utcLabel(value: string | null): string | null {
  const iso = utcTime(value);
  if (!iso) return null;
  const digits = /\.(\d{1,6})(?:Z|[+-]\d\d:?\d\d)?$/.exec(value ?? '')?.[1] ?? '';
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}${digits ? `.${digits}` : ''} UTC`;
}

export type RecoveryReview = {
  selector: RollbackSelector;
  complete: boolean;
  members: z.infer<typeof member>[];
  counts: Record<typeof dispositions[number], number>;
  digest: string | null;
  reason?: string;
  evaluatedUs: bigint | null;
  nextBoundaryUs: bigint | null;
};

// Reject contradictory server evidence, including skipped siblings. Nothing
// here promotes a non-eligible disposition or replaces a withheld proposal.
function consistentMember(m: z.infer<typeof member>, selector: RollbackSelector, at: bigint, rollback: bigint, cleanup: bigint) {
  if (!m.conversion_cycle_id || !m.uc_table_id) return false;
  switch (m.disposition) {
    case 'SUPERSEDED':
      // Any current operation belongs to the newer, excluded cycle.
      return 'wave_id' in selector && m.reason === 'different_current_cycle';
    case 'ALREADY_ROLLED_BACK':
      return m.state === 'ROLLED_BACK' && m.reason === 'already_rolled_back';
    case 'ELIGIBLE':
    case 'EXPIRED':
      if (m.operation_id !== null || (m.state !== 'CONVERTED' && m.state !== 'VALIDATED')) return false;
      if (m.disposition === 'ELIGIBLE') return m.reason === 'before_rollback_deadline' && at < rollback;
      return (m.reason === 'at_deadline' && (at === rollback || at === cleanup)) ||
        (m.reason === 'uncertainty_gap' && at > rollback && at < cleanup) ||
        (m.reason === 'after_cleanup_deadline' && at > cleanup);
    default:
      return false;
  }
}

/** Validate the display evidence, never compute an age, eligibility or digest.
 * Even an inspect-only answer can carry a complete set and a deployment reason. */
export function readRecoveryReview(selected: RollbackSelector, value: unknown): RecoveryReview | null {
  const response = envelope.safeParse(value).data;
  const expected = rollbackSelector(selected);
  if (!response || !expected || JSON.stringify(response.selector) !== JSON.stringify(expected)) return null;
  const { selector, complete, members, reason } = response;
  if (complete && (!members.length || ('full_name' in selector && members.length !== 1))) return null;
  const counts = { ELIGIBLE: 0, EXPIRED: 0, SUPERSEDED: 0, ALREADY_ROLLED_BACK: 0, UNVERIFIABLE: 0, RECOVERY_PENDING: 0 };
  const names = new Set<string>();
  const evaluatedUs = instant(members[0]?.evaluated_at)?.us ?? null;
  let nextBoundaryUs: bigint | null = null;
  let consistent = true;
  for (const m of members) {
    const key = m.full_name.toLowerCase();
    if (names.has(key) || ('full_name' in selector && selector.full_name !== m.full_name) ||
      evaluatedUs === null || m.evaluated_at !== members[0].evaluated_at) return null;
    names.add(key);
    counts[m.disposition]++;
    const rollback = exactBound(m.rollback_deadline, m.rollback_deadline_us);
    const cleanup = exactBound(m.cleanup_deadline, m.cleanup_deadline_us);
    if (rollback === undefined || cleanup === undefined || rollback > cleanup) {
      if (m.disposition !== 'UNVERIFIABLE' || [m.rollback_deadline, m.cleanup_deadline,
        m.rollback_deadline_us, m.cleanup_deadline_us].some((v) => v !== null)) return null;
      consistent = false;
      continue;
    }
    for (const bound of [rollback, cleanup]) {
      if (bound > evaluatedUs && (nextBoundaryUs === null || bound < nextBoundaryUs)) nextBoundaryUs = bound;
    }
    if (!consistentMember(m, selector, evaluatedUs, rollback, cleanup)) consistent = false;
  }
  const actionable = complete && !reason && consistent && counts.ELIGIBLE > 0;
  return { selector, complete, members, counts, evaluatedUs, nextBoundaryUs, reason,
    digest: actionable ? response.expected_recovery_digest ?? null : null };
}

/** The adapter orders members. Compare skipped siblings too; only the clock can advance. */
export function sameRecoveryReview(shown: RecoveryReview, fresh: RecoveryReview): boolean {
  const facts = ({ evaluated_at: _clock, ...rest }: RecoveryReview['members'][number]) => rest;
  return !!shown.digest && shown.digest === fresh.digest && shown.evaluatedUs !== null &&
    fresh.evaluatedUs !== null && fresh.evaluatedUs >= shown.evaluatedUs &&
    shown.nextBoundaryUs !== null && fresh.evaluatedUs < shown.nextBoundaryUs &&
    JSON.stringify(shown.selector) === JSON.stringify(fresh.selector) && shown.members.length === fresh.members.length &&
    shown.members.every((m, i) => JSON.stringify(facts(m)) === JSON.stringify(facts(fresh.members[i])));
}

export type Approval = { typed: string; reason: string };

export function rollbackParams(review: RecoveryReview, { typed, reason }: Approval) {
  if (!review.digest || !reason.trim() || typed !== rollbackTarget(review.selector)) return null;
  return { ...review.selector, reason, expected_recovery_digest: review.digest };
}
