import { parseTimestampMs } from '../../lib/relativeTime';

const checks = [
  ['COMPACTION_COVERAGE', 'Pausing maintenance'],
  ['STREAM_STOP_COVERAGE', 'Stopping streams'],
  ['WRITER_STOP_COVERAGE', 'Stopping writer jobs'],
  ['OWNERSHIP_COVERAGE', 'Convert permission'],
] as const;

type Row = Readonly<Record<string, unknown>>;
type Observation = {
  kind: (typeof checks)[number][0];
  label: string;
  verdict: 'PASS' | 'FAIL' | 'UNKNOWN';
  source: '04_convert' | '03_dry_run' | '03c_freeze' | null;
  observedAt: string | null;
};

const nonblank = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** AppKit returns the estate, including schema rows. These are historical observations,
 * never a run receipt, a current readiness decision or a reason to skip a check. */
export function historicalGates(rows: readonly Row[], plan: string, wave: string): Observation[] {
  const scoped = nonblank(plan) && nonblank(wave)
    ? rows.filter((row) => row?.plan_run_id === plan && row.wave_id === wave)
    : [];

  return checks.map(([kind, label]): Observation => {
    const matches = scoped.filter((row) => row.gate_kind === kind);
    // SQL already selects one coverage row (a current-cycle execution PASS, else the
    // newest check). If sources still coexist, conservatively prefer execution
    // BEFORE validating it. Don't look back through ambiguous rows for a pass.
    const execution = matches.filter((row) => row.source === '04_convert');
    // Only conversion records the live permission check.
    const candidates = execution.length || kind === 'OWNERSHIP_COVERAGE' ? execution : matches;
    const row = candidates.length === 1 ? candidates[0] : null;
    const source = row?.source === '04_convert' || row?.source === '03_dry_run' || row?.source === '03c_freeze'
      ? row.source : null;
    const at = row?.evaluated_at;
    const observedAt = nonblank(at) && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(at)
      && parseTimestampMs(at) !== null ? at : null;
    const observation: Observation = { kind, label, source, observedAt, verdict: 'UNKNOWN' };
    if (!row || !source || !observedAt || !nonblank(row.evaluation_id)) return observation;

    // The wrapper normalizes booleans, but INTs can still be strings. A recorded
    // failure survives partial reads; only a consistent, attributable pass does.
    if (row.verdict === 'FAIL' && row.passed === false) return { ...observation, verdict: 'FAIL' };
    if (row.verdict === 'PASS' && row.passed === true && (row.item_count === 0 || row.item_count === '0')
      && row.notes === null && (source !== '04_convert' || nonblank(row.job_run_id))
      && scoped.filter((other) => other.evaluation_id === row.evaluation_id).length === 1) {
      return { ...observation, verdict: 'PASS' };
    }
    return observation;
  });
}
