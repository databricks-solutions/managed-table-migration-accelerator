import { readFileSync } from 'node:fs';

export function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../../../../backend/src/tests/fixtures/${name}.json`, import.meta.url), 'utf8')) as T;
}

export const impact = fixture<{
  base: Record<string, string | null>;
  pending: Record<string, string | null>;
  cases: { id: string; selector: Record<string, string>; members: Record<string, string | null>[]; digest: string }[];
}>('rollback_impact_cases');

export const table = { full_name: 'c.s.t' };
export const past = { plan_run_id: 'past', wave_id: 'w1' };
export const approval = { typed: 'past / w1', reason: 'Restore external table' };
export const historical = {
  complete: true, selector: past, expected_recovery_digest: 'b'.repeat(64),
  members: [impact.base, {
    ...impact.base, full_name: 'c.s.old', disposition: 'EXPIRED', reason: 'after_cleanup_deadline',
    rollback_deadline: '2026-01-02T00:00:00Z', rollback_deadline_us: '1767312000000000',
    cleanup_deadline: '2026-01-02T00:00:01Z', cleanup_deadline_us: '1767312001000000',
  }],
};
