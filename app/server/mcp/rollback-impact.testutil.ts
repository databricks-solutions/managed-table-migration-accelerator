import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { RollbackScope } from '../jobs/job-params.js';
import { outcome } from '../sdk/fakeWorkspace.testutil.js';

export const wire = JSON.parse(readFileSync(new URL('../../../backend/src/tests/fixtures/rollback_impact_cases.json',
  import.meta.url), 'utf8')) as {
  base: Member; pending: Record<string, string | null>;
  cases: { id: string; selector: RollbackScope; members: Record<string, string | null>[]; digest: string }[];
};
export const table = { full_name: 'c.s.t' };
export const wave = { plan_run_id: 'plan-a', wave_id: 'w' };
export const recovery = { ...table, recover_operation_id: 'rollback:x' };
export const eligible = {
  ...table, state: 'VALIDATED', state_revision: '9007199254740993', operation_id: null,
  conversion_cycle_id: 'a', uc_table_id: 'uc:a', disposition: 'ELIGIBLE', reason: 'before_rollback_deadline',
  evaluated_at: '2026-01-03T00:00:00.123456Z',
  rollback_deadline: '2026-01-15T00:00:00.123456Z', rollback_deadline_us: '1768435200123456',
  cleanup_deadline: '2026-01-15T00:00:19.123463Z', cleanup_deadline_us: '1768435219123463',
};
export const interrupted = {
  ...eligible, state: 'ROLLING_BACK', operation_id: recovery.recover_operation_id,
  ...wire.pending, disposition: 'RECOVERY_PENDING', reason: 'inspect_operation',
  claim_revision: '9007199254740991', recovery_operation_id: recovery.recover_operation_id, recovery_kind: 'ROLLBACK_STARTED',
};

type Member = Record<keyof typeof eligible, string | null>;
export function impactRows(scope: RollbackScope, members: Member[] = [eligible]) {
  const selector = ['recovery-v1', scope.full_name ?? '', scope.plan_run_id ?? '', scope.wave_id ?? '', scope.recover_operation_id ?? ''];
  const tuples = members.map((r) => [r.full_name, r.state, r.state_revision, r.operation_id, r.conversion_cycle_id,
    r.uc_table_id, r.rollback_deadline_us, r.cleanup_deadline_us, r.disposition])
    .sort(([a], [b]) => Buffer.compare(Buffer.from(a!), Buffer.from(b!)));
  const recovery_digest = createHash('sha256').update(JSON.stringify([selector, tuples])).digest('hex');
  return members.map((m) => ({ ...m, complete: 'true', member_count: String(members.length), recovery_digest }));
}

export function impactOutcome(rows = impactRows(table)) {
  return outcome({ truncated: false, columns: Object.keys(rows[0]), rows: rows.map((r) => Object.values(r)) });
}
