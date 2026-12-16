import { count } from './remainingWork.pure';

export function hasReadinessVerdict(kind: string | null | undefined): boolean {
  return kind === 'convert' || kind === 'freeze' || kind === 'lease';
}

export interface ReadinessVerdict {
  tone: 'warning' | 'neutral';
  text: string;
}

/** A recorded dry run is not evidence of current safety. Do not count CONVERTING
 * as passed or infer a reason for other outstanding members. */
export function readinessVerdict(
  kind: string | null | undefined,
  wave: { dry_run_ok: unknown; remaining_tables: unknown; blocked: unknown } | null,
): ReadinessVerdict | null {
  if (!hasReadinessVerdict(kind) || !wave) return null;
  const passed = count(wave.dry_run_ok);
  const remaining = count(wave.remaining_tables);
  const blocked = count(wave.blocked);
  if (!remaining || passed === null || blocked === null || passed + blocked > remaining) return null;
  const other = remaining - passed - blocked;
  const facts = [`Passed a dry run: ${passed} of ${remaining} ${remaining === 1 ? 'table' : 'tables'} left to convert`];
  if (blocked) facts.push(`${blocked} blocked`);
  if (other) facts.push(other === 1 ? '1 in another state' : `${other} in other states`);
  return { tone: blocked ? 'warning' : 'neutral', text: `${facts.join(' · ')}. Current checks still apply.` };
}
