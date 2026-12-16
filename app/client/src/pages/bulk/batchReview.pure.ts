import { z } from 'zod';
import { batchGates, remainingToConvert } from './batchGates.pure';
import { readerStepNote, type BatchRollup, type BulkGroupRow, type WaveStatusRow } from './bulkBatches.pure';

type PublishedWave = BulkGroupRow & WaveStatusRow;
export type BatchTarget = {
  plan_run_id: string;
  batch_id: string;
  rollup: BatchRollup;
  rows: readonly PublishedWave[];
  actionable: number;
};

const id = z.string().regex(/^[^\s,;\p{Cc}\p{Cs}]+$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((v) => v.length < 19 || v <= '9223372036854775807').nullable();
const member = z.strictObject({
  full_name: z.string().refine((name) => {
    const parts = name.split('.');
    return parts.length === 3 && parts.every((p) => p && p.trim() === p && !/[\p{Cc}\p{Cs}]/u.test(p));
  }),
  state_revision: revision,
  eligibility: z.enum(['ELIGIBLE', 'BLOCKED', 'NEEDS_REVIEW']),
  state: z.enum(['DRY_RUN_OK', 'CONVERTED', 'VALIDATED', 'CLEANED', 'CONVERTED_EXTERNAL', 'DROPPED']),
});
const wave = z.strictObject({
  plan_run_id: id, wave_id: id, bucket: z.enum(['pilot', 'normal', 'compat', 'share', 'final_large']),
  scope_digest: digest, members: z.array(member).nonempty(), actionable_members: z.array(member),
});

const count = z.int().nonnegative();
const empty = z.tuple([]);
const convert = z.literal('bulk_convert');
const decision = z.strictObject({
  batch_id: id, disposition: z.literal('ACTIVE'), evidence_complete: z.literal(true), plan_finished: z.literal(false),
  remaining_reasons: z.string(), deferred_post_convert: count,
  as_of: z.string().regex(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:/).refine((s) => Number.isFinite(Date.parse(s))),
  rollup: z.enum(['READY', 'IN_PROGRESS']), next_step: convert, next_step_reason: z.null(),
  recommended: z.boolean(), member_wave_ids: z.array(id), ready_count: count, total_count: count, table_count: count,
  open_pre_convert: count, open_pre_convert_freeze: count, open_pre_convert_lease: z.literal(0),
  open_pre_convert_lease_unverified: z.literal(0), open_lease_to_convert: z.literal(0),
  converted_unvalidated: count, open_freeze: count, started: z.boolean(), resume_convert: z.boolean(),
  finish_step: z.null(), rolled_back_wave_ids: empty, rolled_back_tables: z.literal(0), dry_run_scopes: empty,
  batch_writer_verdict: z.string(), readers_undecided: count, readers_fgac_required: count, readers_attention: count,
});
const envelope = z.strictObject({
  scope: z.literal('bulk'), verdict: z.literal('FOCUSED'), plan_run_id: id, batch_id: id, batch_digest: digest,
  waves: z.array(wave).min(2).max(499), batches: z.tuple([decision]), recommended_batch: id.nullable(),
  notes: empty, serial_waves: empty, do_not: z.array(z.string().min(1)).nonempty(),
  authority: z.strictObject({ source: z.literal('stored'), note: z.string().regex(/\S/) }),
  // These are MCP guidance and its deprecated authority alias, not HTTP consent.
  recommendation: z.string().optional(),
  lease: z.strictObject({ evaluated: z.literal(true), note: z.string() }).optional(),
  next_step: z.strictObject({
    step: convert, alias: convert, tool: z.literal('mtm_bulk_convert'), mutating: z.literal(true),
    exposed_over_mcp: z.boolean(), // MCP visibility is unrelated to reviewed HTTP support.
    args: z.strictObject({
      plan_run_id: id, batch_id: id, expected_batch_digest: digest, confirm_compaction_paused: z.literal(true),
    }),
  }),
});

export type BatchReview = {
  plan_run_id: string;
  batch_id: string;
  batch_digest: string;
  waves: z.infer<typeof wave>[];
  total: number;
  actionable: number;
  deferred: number;
  readerWarning: string | null;
  reasons: string;
  warnings: string[];
  authority: string;
  writerVerdict: string;
  openFreeze: number;
  asOf: string;
};

const finished = (row: PublishedWave) => Number(row.validated) + Number(row.cleaned) + Number(row.converted_external);
const migrated = (row: PublishedWave) => finished(row) + Number(row.converted);

/** Check the published wave facts for contradictions, without choosing any next step. */
function consistentWave(row: PublishedWave): boolean {
  const active = Number(row.total_tables);
  const pending = Number(row.dry_run_ok);
  if (active !== pending + migrated(row) || active + Number(row.dropped) !== Number(row.table_count)
    || Number(row.readers_undecided) + Number(row.readers_fgac_required) > pending
    || row.fully_migrated !== (active > 0 && finished(row) === active)) return false;
  if (pending > 0 && (Number(row.open_pre_convert) !== 0 || Number(row.open_lease) !== 0)) return false;
  if (active === finished(row)) return row.wave_state === 'DONE' || row.wave_state === 'AWAITING_ACTIONS';
  return row.wave_state === (migrated(row) ? 'IN_PROGRESS' : 'READY');
}

/** The shared adapter already validated the unfiltered publication. Bind its exact card, not a new recommendation. */
export function batchReviewTarget(r: BatchRollup, rows: readonly PublishedWave[], plan: string | null): BatchTarget | null {
  const left = remainingToConvert(rows);
  if (!plan || plan !== r.plan_run_id || !id.safeParse(plan).success || !id.safeParse(r.batch_id).success
    || !batchGates(r, true).convert.enabled || !left?.tables || left.tables > r.table_count || r.table_count > 10_000
    || rows.length < 2 || rows.length >= 500 || rows.length !== r.total_count || rows.length !== r.parallel_degree
    || rows.length !== new Set(rows.map((row) => row.wave_id)).size || r.bucket === 'streaming'
    || r.started !== rows.some((row) => migrated(row) > 0)
    || rows.some((row) => row.plan_run_id !== plan || row.batch_id !== r.batch_id || !id.safeParse(row.wave_id).success
      || row.batch_explicit_start !== false || row.blocked_from_parallel !== false || row.bucket !== r.bucket
      || !r.member_wave_ids.includes(row.wave_id) || Number(row.blocked) !== 0 || Number(row.rolled_back) !== 0
      || !consistentWave(row)))
    return null;
  return { plan_run_id: plan, batch_id: r.batch_id, rollup: r, rows, actionable: left.tables };
}

function matchesWave(row: PublishedWave, w: z.infer<typeof wave>): boolean {
  if (w.plan_run_id !== row.plan_run_id || w.bucket !== row.bucket || w.members.length !== Number(row.table_count)
    || w.actionable_members.length !== Number(row.dry_run_ok)) return false;
  const pending = w.members.filter((m) => m.state === 'DRY_RUN_OK');
  // The service projects the actionable subset in member order. Compare ALL
  // four decoded fields, including null vs "0" and revisions above 2^53.
  if (pending.some((m) => m.eligibility !== 'ELIGIBLE')
    || JSON.stringify(pending) !== JSON.stringify(w.actionable_members)) return false;
  if (!row.group_key || !w.members.every((m) => m.full_name.startsWith(`${row.group_key}.`))) return false;
  return (['converted', 'validated', 'cleaned', 'converted_external', 'dropped'] as const)
    .every((key) => w.members.filter((m) => m.state === key.toUpperCase()).length === Number(row[key]));
}

/** Never join per-wave previews or hash client rows. Only a complete, consistent focused review can be confirmed. */
export function readBatchReview(target: BatchTarget, data: unknown): BatchReview | null {
  const parsed = envelope.safeParse(data);
  if (!parsed.success) return null;
  const { plan_run_id, batch_id, batch_digest, waves, batches: [s], next_step: { args }, recommended_batch } = parsed.data;
  const r = target.rollup;
  if (plan_run_id !== target.plan_run_id || batch_id !== target.batch_id || batch_id !== s.batch_id
    || args.plan_run_id !== plan_run_id || args.batch_id !== batch_id || args.expected_batch_digest !== batch_digest
    // A focused read may omit the winner, but it cannot name a different one.
    || (recommended_batch !== null && (recommended_batch !== batch_id || !r.recommended))
    || s.recommended !== (recommended_batch === batch_id)
    || s.rollup !== r.rollup || s.started !== r.started || s.resume_convert !== r.resume_convert
    || s.ready_count !== r.ready_count || s.total_count !== r.total_count || s.table_count !== r.table_count
    || s.remaining_reasons !== r.remaining_reasons || s.deferred_post_convert !== r.deferred_post_convert
    || s.open_pre_convert !== r.open_pre_convert || s.open_pre_convert_freeze !== r.observed?.freeze
    || s.open_freeze !== r.open_freeze || s.converted_unvalidated !== r.observed?.converted
    || s.readers_undecided !== r.readers_undecided || s.readers_fgac_required !== r.readers_fgac_required
    || s.readers_attention !== r.readers_attention || s.batch_writer_verdict !== r.batch_writer_verdict
    || JSON.stringify(s.member_wave_ids) !== JSON.stringify(r.member_wave_ids)
    || waves.length !== s.total_count) return null;

  const byWave = new Map(waves.map((w) => [w.wave_id, w]));
  const names = new Set(waves.flatMap((w) => w.members.map((m) => m.full_name)));
  const actionable = waves.reduce((n, w) => n + w.actionable_members.length, 0);
  if (names.size !== s.table_count || actionable !== target.actionable || !target.rows.every((row) => {
    const w = byWave.get(row.wave_id);
    return w && matchesWave(row, w);
  })) return null;
  return {
    plan_run_id, batch_id, batch_digest, waves, actionable, total: names.size,
    deferred: s.deferred_post_convert, readerWarning: readerStepNote(r), reasons: s.remaining_reasons,
    warnings: parsed.data.do_not, authority: parsed.data.authority.note,
    writerVerdict: s.batch_writer_verdict, openFreeze: s.open_freeze, asOf: s.as_of,
  };
}

export function sameBatchReview(first: BatchReview, second: BatchReview): boolean {
  // The projection is in fixed field order. Only the observation clock changes on a no-op reread.
  const facts = (review: BatchReview) => JSON.stringify({ ...review, asOf: undefined });
  return facts(first) === facts(second);
}
