import { createHash } from 'node:crypto';

type Row = Record<string, unknown>;

export interface ReviewedMember {
  full_name: string;
  eligibility: string;
  state: string;
  state_revision: string | null;
}

export interface ReviewedWave {
  plan_run_id: string;
  wave_id: string;
  bucket: string;
  members: ReviewedMember[];
  actionable_members: ReviewedMember[];
  scope_digest: string;
}

export interface ReviewedBatch {
  plan_run_id: string;
  batch_id: string;
  waves: ReviewedWave[];
  batch_digest: string;
}

export const INTERRUPTED_CONVERSION =
  'A table is still CONVERTING. Inspect the original run, operation ownership, audit history and live table state before recovery. Do not resubmit this conversion.';

export const interruptedWave = (wave: ReviewedWave): boolean => wave.members.some((m) => m.state === 'CONVERTING');

const buckets = new Set(['pilot', 'normal', 'streaming', 'compat', 'share', 'final_large']);
const states = new Set([
  'DISCOVERED', 'ASSESSED', 'ELIGIBLE', 'BLOCKED', 'DRY_RUN_OK', 'CONVERTING', 'CONVERTED',
  'VALIDATED', 'ROLLING_BACK', 'ROLLED_BACK', 'CLEANED', 'CONVERTED_EXTERNAL', 'DROPPED',
]);
const eligibilities = new Set(['ELIGIBLE', 'BLOCKED', 'NEEDS_REVIEW']);
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v === v.trim()
  && !/\p{Cc}|\p{Cs}/u.test(v);
export const reviewId = (v: unknown): v is string => text(v) && !/[,;\s]/u.test(v);

/** No number coercion for BIGINT: SQL projects STRING, including a real null for a legacy row. */
function revision(v: unknown): v is string | null {
  return v === null || (typeof v === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(v)
    && BigInt(v) <= 9223372036854775807n);
}

export function count(v: unknown): number | null {
  const n = typeof v === 'string' && /^(0|[1-9][0-9]*)$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// Neither locale order nor JS UTF-16 code-unit order is Python's raw UTF-8 order.
const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const digest = (record: unknown[]) => createHash('sha256').update(JSON.stringify(record), 'utf8').digest('hex');

/** Called only after a capability check. The display and hash share one validated projection. */
export function reviewWave(plan: string, wave: string, rows: Row[]): ReviewedWave | null {
  const bucket = rows[0]?.bucket;
  if (!reviewId(plan) || !reviewId(wave) || !text(bucket) || !buckets.has(bucket)) return null;
  const names = new Set<string>();
  const members: ReviewedMember[] = [];
  for (const r of rows) {
    const { full_name, eligibility, state, state_revision } = r;
    if (r.current_plan_run_id !== plan || r.plan_run_id !== plan || r.wave_id !== wave || r.bucket !== bucket
      || count(r.wave_member_count) !== rows.length || r.operation_id !== null
      || !text(full_name) || full_name.split('.').length !== 3 || !full_name.split('.').every(text)
      || names.has(full_name) || !text(eligibility) || !eligibilities.has(eligibility)
      || !text(state) || !states.has(state) || !revision(state_revision)) return null;
    names.add(full_name);
    members.push({ full_name, eligibility, state, state_revision });
  }
  members.sort((a, b) => compare(a.full_name, b.full_name));
  const tuples = members.map((m) => [m.full_name, m.eligibility, m.state, m.state_revision ?? '0']);
  return {
    plan_run_id: plan, wave_id: wave, bucket, members,
    actionable_members: members.filter((m) => m.eligibility === 'ELIGIBLE' && ['DRY_RUN_OK', 'CONVERTING'].includes(m.state)),
    scope_digest: digest(['scope-v1', plan, wave, bucket, tuples]),
  };
}

/** Include migrated waves in the pin even though the job will not dispatch them. */
export function reviewBatch(plan: string, batch: string, input: ReviewedWave[]): ReviewedBatch | null {
  const waves = [...input].sort((a, b) => compare(a.wave_id, b.wave_id));
  if (!reviewId(plan) || !reviewId(batch) || !waves.length
    || waves.some((w) => w.plan_run_id !== plan || w.bucket !== waves[0].bucket)
    || (waves.length > 1 && waves[0].bucket === 'streaming')
    || new Set(waves.map((w) => w.wave_id)).size !== waves.length) return null;
  const names = waves.flatMap((w) => w.members.map((m) => m.full_name));
  if (new Set(names).size !== names.length) return null;
  return {
    plan_run_id: plan, batch_id: batch, waves,
    batch_digest: digest(['batch-v1', plan, batch, waves.map((w) => [w.wave_id, w.scope_digest])]),
  };
}
