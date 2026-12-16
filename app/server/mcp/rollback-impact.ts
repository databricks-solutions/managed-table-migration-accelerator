import { createHash } from 'node:crypto';
import { z } from 'zod';
import { recoveryTable, reviewedDigest, rollbackImpactArgs, type RollbackScope } from '../jobs/job-params.js';
import { supportsReviewedJob } from '../jobs/review-capability.js';
import { MAX_REVIEW_ROWS, runControlQuery } from './read-query.js';
import { count } from './reviewedScope.pure.js';

const text = z.string().refine((s) => s.length > 0 && s.trim() === s);
const micros = z.string().regex(/^(?:0|-?[1-9]\d{0,17})$/).nullable();
const revision = z.string().refine((s) => /^(?:0|[1-9]\d{0,18})$/.test(s) && BigInt(s) < 9223372036854775807n);
// Check the displayed timestamps against the digest's decimal microseconds. Parse
// whole seconds separately so Date never rounds away a fractional digit.
function timestampMicros(value: string): string | null {
  const match = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:?\d\d)?$/.exec(value);
  if (!match) return null;
  const [, date, clock, fraction = '', offset = 'Z'] = match;
  const wall = new Date(`${date}T${clock}Z`);
  if (!Number.isFinite(wall.getTime()) || wall.toISOString().slice(0, 19) !== `${date}T${clock}`
    || /^-00:?00$/.test(offset)) return null;
  const ms = Date.parse(`${date}T${clock}${offset}`);
  return Number.isFinite(ms) ? String(BigInt(ms) * 1000n + BigInt(fraction.padEnd(6, '0'))) : null;
}

// The warehouse JSON result renders TIMESTAMP to milliseconds while *_us keeps the exact
// microseconds the digest binds. A display must equal those microseconds truncated to the
// fractional digits it carries: never rounded, and exact when it shows all six.
function displayMatches(display: string | null, us: string | null): boolean {
  if (display === null || us === null) return false;
  const shown = timestampMicros(display);
  const digits = /\.(\d{1,6})/.exec(display)?.[1].length ?? 0;
  if (shown === null || !/^(?:0|[1-9]\d{0,17})$/.test(us)) return false;
  const unit = 10n ** BigInt(6 - digits);
  return BigInt(shown) === BigInt(us) - (BigInt(us) % unit);
}

// Project only the evidence for display. Never leak a row's digest as a proposal.
const memberSchema = z.object({
  full_name: recoveryTable, state: text,
  state_revision: revision,
  operation_id: text.nullable(), conversion_cycle_id: text.nullable(), uc_table_id: text.nullable(),
  disposition: z.enum(['ELIGIBLE', 'EXPIRED', 'SUPERSEDED', 'ALREADY_ROLLED_BACK', 'UNVERIFIABLE', 'RECOVERY_PENDING']),
  reason: text, evaluated_at: text,
  rollback_deadline: text.nullable(), cleanup_deadline: text.nullable(),
  rollback_deadline_us: micros, cleanup_deadline_us: micros,
});
type Member = z.infer<typeof memberSchema>;
type Impact = {
  complete: boolean;
  selector: RollbackScope;
  members: Member[];
  expected_recovery_digest?: string;
  reason?: string;
};

function incomplete(selector: RollbackScope): Impact {
  return { complete: false, selector, members: [],
    reason: 'Incomplete or inconsistent historical rollback impact. Stop and review the exact selector again.' };
}

/** Mirror rollback_impact._digest. No JS Date or Number rounding; the evaluation clock is not pinned. */
function digest(selector: RollbackScope, members: Member[]): string {
  const scope = ['recovery-v1', selector.full_name ?? '', selector.plan_run_id ?? '', selector.wave_id ?? '', selector.recover_operation_id ?? ''];
  const tuples = members.map((m) => [m.full_name, m.state, m.state_revision, m.operation_id, m.conversion_cycle_id,
    m.uc_table_id, m.rollback_deadline_us, m.cleanup_deadline_us, m.disposition]);
  return createHash('sha256').update(JSON.stringify([scope, tuples]), 'utf8').digest('hex');
}

// Internal SQL evidence, never promoted into a retry permit or echoed in the display row.
const pendingEvidence = z.object({
  last_operation_id: text.nullable(), blockers: z.string().nullable(), convert_operation_id: text,
  recovery_operation_id: text, recovery_cycle_id: text, recovery_uc_table_id: text,
  claim_revision: revision, recovery_kind: text, intent_state: text,
});

function matchesInterruption(m: Member, row: Record<string, unknown>, op: string): boolean {
  const parsed = pendingEvidence.safeParse(row);
  if (!parsed.success) return false;
  const e = parsed.data;
  const active = m.operation_id === op;
  if (!e.convert_operation_id.startsWith('convert:') || e.recovery_operation_id !== op || e.recovery_cycle_id !== m.conversion_cycle_id
    || e.recovery_uc_table_id !== m.uc_table_id
    || (!active && !(m.state === 'BLOCKED' && m.operation_id === null && e.last_operation_id === op))) return false;
  const delta = BigInt(m.state_revision) - BigInt(e.claim_revision);
  if (op === e.convert_operation_id) {
    return e.intent_state === 'DRY_RUN_OK' && e.recovery_kind === 'CONVERT_SUCCESS'
      && ((m.state === 'CONVERTING' && delta === 2n)
        || (m.state === 'BLOCKED' && delta === 3n && e.blockers === 'VERIFICATION_FAILED'));
  }
  if (!op.startsWith('rollback:') || !['CONVERTED', 'VALIDATED'].includes(e.intent_state)) return false;
  if (m.state === 'BLOCKED') {
    return delta === 3n && e.blockers === 'rollback_failed' && e.recovery_kind === 'ROLLBACK_BLOCKED';
  }
  if (m.state === 'ROLLING_BACK') {
    return delta === 2n && ['ROLLBACK_STARTED', 'ROLLBACK_FAILED', 'ROLLBACK_BLOCKED', 'ROLLBACK_SUCCESS'].includes(e.recovery_kind);
  }
  return delta === 1n && m.state === e.intent_state && e.recovery_kind === 'ROLLBACK_STARTED';
}

function consistent(m: Member, scope: RollbackScope, row: Record<string, unknown>): boolean {
  const op = scope.recover_operation_id;
  const evaluated = timestampMicros(m.evaluated_at);
  if (evaluated === null) return false;
  if (!m.rollback_deadline || !m.cleanup_deadline || !m.rollback_deadline_us || !m.cleanup_deadline_us) {
    return m.disposition === 'UNVERIFIABLE' && [m.rollback_deadline, m.cleanup_deadline,
      m.rollback_deadline_us, m.cleanup_deadline_us].every((value) => value === null);
  }
  if (!m.conversion_cycle_id || !m.uc_table_id || BigInt(m.rollback_deadline_us) > BigInt(m.cleanup_deadline_us)
    || BigInt(m.cleanup_deadline_us) - 1_209_600_000_000n > BigInt(evaluated)
    || !displayMatches(m.rollback_deadline, m.rollback_deadline_us)
    || !displayMatches(m.cleanup_deadline, m.cleanup_deadline_us)) return false;
  if (m.disposition === 'SUPERSEDED') return !!scope.wave_id && m.reason === 'different_current_cycle';
  if (m.disposition === 'ALREADY_ROLLED_BACK') return m.state === 'ROLLED_BACK' && m.reason === 'already_rolled_back';
  if (m.disposition === 'EXPIRED' || m.disposition === 'ELIGIBLE') {
    if (op || m.operation_id || !['CONVERTED', 'VALIDATED'].includes(m.state)) return false;
    const now = BigInt(evaluated), rollback = BigInt(m.rollback_deadline_us), cleanup = BigInt(m.cleanup_deadline_us);
    if (now < rollback) return m.disposition === 'ELIGIBLE' && m.reason === 'before_rollback_deadline';
    const reason = now > cleanup ? 'after_cleanup_deadline'
      : now === rollback || now === cleanup ? 'at_deadline' : 'uncertainty_gap';
    return m.disposition === 'EXPIRED' && m.reason === reason;
  }
  if (m.disposition === 'RECOVERY_PENDING') {
    return !!op && scope.full_name === m.full_name && m.reason === 'inspect_operation'
      && matchesInterruption(m, row, op);
  }
  return true;
}

/** Validate ALL historical members, including those 06 cannot change, before proposing anything. */
export function reviewRollbackImpact(selector: RollbackScope, rows: Record<string, unknown>[]): Impact {
  const expected = rows[0]?.recovery_digest;
  if (!rollbackImpactArgs.safeParse(selector).success || !rows.length || rows.length > MAX_REVIEW_ROWS
    || (selector.full_name && rows.length !== 1) || !reviewedDigest.safeParse(expected).success) return incomplete(selector);
  const names = new Set<string>();
  const members: Member[] = [];
  for (const row of rows) {
    if ((row.complete !== true && row.complete !== 'true') || count(row.member_count) !== rows.length
      || row.recovery_digest !== expected || row.evaluated_at !== rows[0].evaluated_at) return incomplete(selector);
    const parsed = memberSchema.safeParse(row);
    if (!parsed.success) return incomplete(selector);
    const member = parsed.data;
    const name = member.full_name.toLowerCase();
    if ((selector.full_name && member.full_name !== selector.full_name) || names.has(name)
      || !consistent(member, selector, row)) return incomplete(selector);
    names.add(name);
    members.push(member);
  }
  members.sort((a, b) => Buffer.compare(Buffer.from(a.full_name), Buffer.from(b.full_name)));
  const verified = digest(selector, members);
  if (expected !== verified) return incomplete(selector);
  if (members.some((m) => m.disposition === 'UNVERIFIABLE')) {
    return { complete: true, selector, members, reason: 'Inspect unverifiable members before reviewing rollback again.' };
  }
  if (!members.some((m) => m.disposition === 'ELIGIBLE' || m.disposition === 'RECOVERY_PENDING')) {
    return { complete: true, selector, members, reason: 'No eligible rollback or matching interrupted operation. Inspect the member reasons.' };
  }
  return { complete: true, selector, members, expected_recovery_digest: verified };
}

/** Always re-read at submission. Never substitute the current plan or a limited audit feed. */
export async function readRollbackImpact(selector: RollbackScope): Promise<Impact> {
  try {
    const rows = await runControlQuery('rollback_impact', selector);
    return reviewRollbackImpact(selector, rows);
  } catch {
    return { ...incomplete(selector), reason: 'Cannot read the complete historical rollback impact. Check the deployment and repeat review.' };
  }
}

/** HTTP and MCP preview: unsupported jobs can show the evidence, but never offer a launch. */
export async function getRollbackImpact(selector: RollbackScope): Promise<Impact> {
  const impact = await readRollbackImpact(selector);
  if (!impact.expected_recovery_digest || await supportsReviewedJob('rollback')) return impact;
  return { complete: true, selector, members: impact.members,
    reason: 'Cannot verify the deployed rollback job supports cycle-v1. Update the deployment and repeat review.' };
}
