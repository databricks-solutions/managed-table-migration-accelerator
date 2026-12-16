import { z } from 'zod';
import { supportsReviewedJob } from '../jobs/review-capability.js';
import { buildBulkStatus, bulkReviewTarget, type BulkStatus, type BulkStatusInput } from './bulkStatus.pure.js';
import { assessWaveReview, rowsToPreflightInput } from './preflight.js';
import { conversionPreflight, MIGRATED_STATES } from './conversionPreflight.pure.js';
import { countUnverifiedLeases, externalReaders } from './convertImpacts.pure.js';
import { count, interruptedWave, reviewBatch, reviewId, type ReviewedWave } from './reviewedScope.pure.js';
import { MAX_REVIEW_ROWS, MAX_ROWS, runControlQuery } from './read-query.js';

export const BULK_STATUS_TOOL_NAME = 'mtm_get_bulk_status';

export const BULK_STATUS_ARGS = z
  .object({
    batch_id: z.string().refine(reviewId).optional().describe('Optional: one parallel batch (e.g. batch_01). Omit for the recommended batch.'),
  })
  .strict();

export const BULK_STATUS_DESCRIPTION =
  'Bulk Convert status for the current plan: one rollup per parallel-safe batch (readiness and the ' +
  'freeze / authorize / convert / validate / finish work it still owes), the recommended batch (the started ' +
  'one first, else the first READY one), and that batch\u2019s ONE proposed next step ' +
  '(`next_step.tool` + `next_step.args`). Conversion args omit confirm_vacuum_window, which needs ' +
  'fresh human confirmation. Review every returned wave and echo expected_batch_digest unchanged. ' +
  'Optional `batch_id` returns that batch\u2019s next step instead. ' +
  '`next_step.exposed_over_mcp=false` means the tool is not on this endpoint. Streaming ' +
  'waves are isolated (`serial_waves`); starting one requires explicit selection, but validation and restart remain visible. ' +
  'CONVERTING requires inspection, never a retry. Relay `recommendation`, `next_step`, and `do_not` VERBATIM. ' +
  'Read-only; triggers nothing.';

export interface BulkStatusDeps {
  query(name: string, extra?: Record<string, string>): Promise<Record<string, unknown>[]>;
  supportsReviewedJob?: typeof supportsReviewedJob;
}

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
type Row = Record<string, unknown>;

// Check transport completeness before requesting any member review.
const requiredCounts = [
  'table_count', 'total_tables', 'parallel_degree', 'dry_run_ok', 'converting', 'converted', 'validated',
  'cleaned', 'converted_external', 'rolled_back', 'open_blocking', 'open_lease', 'open_pre_convert',
  'open_pre_convert_auto', 'open_pre_convert_manual', 'open_pre_convert_lease_unverified',
  'open_post_convert', 'open_post_convert_holding', 'open_reshare', 'open_compat',
  'readers_undecided', 'readers_fgac_required',
];

const boolCell = (v: unknown) => v === true || v === 'true' || v === false || v === 'false';
const yes = (v: unknown) => v === true || v === 'true';

function completeGroups(groups: Row[], plan: string, batch?: string): boolean {
  // The SQL window counts describe the entire generation even when the outer
  // query selects one batch. Its parallel_degree independently proves its size.
  return groups.length < MAX_ROWS && new Set(groups.map((r) => r.wave_id)).size === groups.length
    && groups.every((r) => r.plan_run_id === plan && reviewId(r.batch_id) && reviewId(r.wave_id)
      && count(r.group_count) === count(r.plan_wave_count)
      && (batch ? r.batch_id === batch && (count(r.group_count) ?? 0) >= groups.length
        : count(r.group_count) === groups.length)
      && boolCell(r.blocked_from_parallel) && boolCell(r.fully_migrated)
      && yes(r.blocked_from_parallel) === (count(r.parallel_degree) === 1)
      && typeof r.wave_state === 'string' && ['PLANNED', 'READY', 'BLOCKED', 'ROLLED_BACK',
        'AWAITING_ACTIONS', 'IN_PROGRESS', 'DONE'].includes(r.wave_state)
      && requiredCounts.every((key) => count(r[key]) !== null)
      && Number(r.open_pre_convert_auto) + Number(r.open_pre_convert_manual)
        + Number(r.open_pre_convert_lease_unverified) <= Number(r.open_pre_convert)
      && count(r.parallel_degree) === groups.filter((g) => g.batch_id === r.batch_id).length);
}

function matchesSummary(group: Row, members: Row[]): boolean {
  const readers = externalReaders(members);
  const active = members.filter((m) => m.state !== 'DROPPED');
  const finished = active.every((m) => m.state === 'VALIDATED' || m.state === 'CLEANED' || m.state === 'CONVERTED_EXTERNAL');
  const started = active.some((m) => m.state === 'CONVERTING' || MIGRATED_STATES.has(String(m.state)));
  // Only a conversion candidate comes through here. Its active waves must be
  // READY or in progress; fully migrated siblings remain part of the digest.
  const statusMatches = finished
    ? group.wave_state === 'DONE' || group.wave_state === 'AWAITING_ACTIONS'
    : group.wave_state === (started ? 'IN_PROGRESS' : 'READY');
  return count(group.table_count) === members.length && count(group.total_tables) === active.length
    && statusMatches && yes(group.fully_migrated) === (active.length > 0 && finished)
    && members.every((m) => m.bucket === group.bucket)
    && (group.bucket === 'streaming' ? yes(group.blocked_from_parallel) : !yes(group.blocked_from_parallel))
    && count(group.readers_undecided) === readers.undecided.length
    && count(group.readers_fgac_required) === readers.fgac_required.length
    && ['dry_run_ok', 'converting', 'converted', 'validated', 'cleaned', 'converted_external', 'rolled_back']
      .every((key) => count(group[key]) === members.filter((m) => m.state === key.toUpperCase()).length);
}

async function readBatchReview(deps: BulkStatusDeps, plan: string, batch: string, groups: Row[]) {
  if (await deps.supportsReviewedJob?.('bulk_convert') !== true) {
    throw new Error('The deployed bulk conversion job could not be verified.');
  }
  const rows = await deps.query('preflight_scope', {
    target_full_name: '', target_catalog: '', target_schema: '', target_wave_id: '',
    scope_plan_run_id: plan, scope_batch_id: batch,
  });
  if (!rows.length || rows.length > MAX_REVIEW_ROWS || rows.some((r) => r.batch_id !== batch || r.plan_run_id !== plan
    || count(r.batch_member_count) !== rows.length || !groups.some((g) => g.wave_id === r.wave_id))) {
    throw new Error('Batch membership is missing, changed or capped.');
  }
  const waves: ReviewedWave[] = [];
  const actors = new Set<unknown>();
  for (const group of groups) {
    const wave = group.wave_id;
    const scope = rows.filter((r) => r.wave_id === wave);
    if (!reviewId(wave) || !scope.length || !matchesSummary(group, scope)) {
      throw new Error('The wave summary no longer matches the batch members.');
    }
    const migrated = scope.every((m) => typeof m.state === 'string' && (MIGRATED_STATES.has(m.state) || m.state === 'DROPPED'));
    const pin = { scope_plan_run_id: plan, scope_wave_id: wave };
    const [gates, authority, actions] = migrated ? [[], [], []] : await Promise.all([
      deps.query('wave_gate_latest', pin), deps.query('convert_authority_for_wave', { wave_id: wave, scope_plan_run_id: plan }),
      deps.query('action_queue_open', pin),
    ]);
    const review = assessWaveReview(scope, gates, authority, actions, true);
    if (!review.reviewedWave) throw new Error(review.reviewFailure);
    if (!migrated) {
      const input = rowsToPreflightInput('wave', scope, gates, review.authorityRows, []);
      const result = conversionPreflight({
        ...input, reviewedWave: review.reviewedWave,
        leaseUnverified: countUnverifiedLeases(actions, new Set(scope.map((r) => String(r.full_name)))),
      });
      // Retain the snapshot for inspection. Interrupted members are still in
      // the digest and pending subset, but can never receive launch advice.
      if (result.verdict !== 'READY_TO_CONVERT' && !interruptedWave(review.reviewedWave)) {
        throw new Error(`${wave}: ${result.why}`);
      }
      for (const r of authority) actors.add(r.actor);
    }
    waves.push(review.reviewedWave);
  }
  const review = reviewBatch(plan, batch, waves);
  if (!review || actors.size !== 1) throw new Error('Batch members or permission identities conflict.');
  return review;
}

/** Only one focused conversion can request a review, never an estate-wide expansion. */
export async function getBulkStatus(
  deps: BulkStatusDeps,
  args: { batch_id?: string },
  exposed: ReadonlySet<string>,
): Promise<BulkStatus> {
  const notes: string[] = [];
  let planRunId: string | null = null;
  try {
    const plans = await deps.query('current_plan');
    const v = plans.length === 1 ? plans[0].plan_run_id : null;
    planRunId = reviewId(v) ? v : null;
    if (!planRunId) notes.push('current_plan returned no plan_run_id.');
  } catch (e) {
    notes.push(`The current plan could not be read (${why(e)}).`);
  }
  if (args.batch_id !== undefined && !reviewId(args.batch_id)) notes.push('Supply exactly one nonblank batch_id.');
  const batchPin = planRunId && reviewId(args.batch_id) ? { scope_plan_run_id: planRunId, scope_batch_id: args.batch_id } : undefined;
  let groupRows: Row[] = [];
  if (!notes.length) {
    try {
      groupRows = await deps.query('wave_parallel_groups', batchPin);
    } catch (e) {
      notes.push(`Backend bulk decisions unavailable (${why(e)}). Check the control views.`);
    }
  }
  if (groupRows.length >= MAX_ROWS) {
    notes.push(`wave_parallel_groups hit the ${MAX_ROWS}-row read cap, so batches beyond it are missing here.`);
  } else if (planRunId && (!groupRows.length || !completeGroups(groupRows, planRunId, args.batch_id)
    || groupRows.some((r) => r.batch_decision_version !== 'bulk-v1' || !r.batch_disposition))) {
    notes.push('Batch groups, wave status or counts are missing or inconsistent. Refresh the plan.');
  }
  let freezeRows: Record<string, unknown>[] = [];
  try {
    if (planRunId && !notes.length && groupRows.length) {
      freezeRows = await deps.query('freeze_ledger_open', batchPin ?? { scope_plan_run_id: planRunId });
    }
    if (freezeRows.length > MAX_REVIEW_ROWS || freezeRows.some((r) => count(r.review_count) !== freezeRows.length
      || r.plan_run_id !== planRunId || !groupRows.some((g) => g.wave_id === r.wave_id))) {
      notes.push('The freeze ledger read was capped or incomplete.');
    }
  } catch (e) {
    notes.push(`The freeze ledger could not be read (${why(e)}). Review the workload obligations.`);
  }
  const input: BulkStatusInput = {
    planRunId, groupRows, freezeRows, batchId: args.batch_id ?? null, exposed, notes, incompleteRead: notes.length > 0,
  };
  const target = bulkReviewTarget(input);
  if (target && planRunId) {
    try {
      input.review = await readBatchReview(deps, planRunId, target.batch_id, groupRows.filter((r) => r.batch_id === target.batch_id));
    } catch (e) {
      notes.push(`The batch review could not be confirmed: ${why(e)}`);
    }
  }
  return buildBulkStatus(input);
}

export function liveBulkStatusDeps(): BulkStatusDeps {
  return {
    supportsReviewedJob,
    query: (name, extra) => runControlQuery(name, extra),
  };
}
