import { z } from 'zod';
import { TRIGGER_COPY } from '../components/triggerCopy';
import type { TriggerParams } from '../lib/triggerParams.pure';

/** Local request identity only. An ambiguous response cannot identify a Jobs run. */
export type UncertainSubmission = { alias: string; requestId: string };

/** `success` is a correlated submission receipt, never an operation outcome. */
export type TriggerPhase =
  | { status: 'idle' }
  | { status: 'submitting' }
  | { status: 'success'; runId?: string; runPageUrl?: string; alias?: string; requestId?: string }
  | { status: 'conflict'; message: string; runId?: string; runPageUrl?: string }
  | { status: 'error'; message: string; retryable: boolean; uncertain?: UncertainSubmission };

// Wire-shape checks only. A well-formed request cannot replace the caller's
// fresh review, typed approval and human attestations, or the server's gates.
export const requestIdSchema = z.guid();
const id = z.string().regex(/^[^,;\s\p{Cc}\p{Cs}]+$/u);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const table = z.string().regex(/^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+){2}$/u);
const schema = z.string().regex(/^[^.*?{},;\s]+\.[^.*?{},;\s]+$/);
// 03 and standalone 05 use LIKE. Only the adapter's literal \_ escape is allowed.
const exactFilter = id.regex(/^(?:[^.*?%_\\{}]|\\_)+$/u);
const schemaCheck = z.strictObject({ catalog_filter: exactFilter, schema_filter: exactFilter });
const recoveryId = id.refine((s) => !/[*?{}]/.test(s));
const maintenance = { confirm_compaction_paused: z.literal(true), confirm_vacuum_window: z.literal(true) };
const recovery = { reason: z.string().regex(/\S/), expected_recovery_digest: digest };
const checkedParams = new Map<string, z.ZodType>([
  ['convert', z.strictObject({
    wave_ids: id, expected_plan_run_id: id, expected_scope_digest: digest, ...maintenance,
  })],
  ['bulk_convert', z.strictObject({
    plan_run_id: id, batch_id: id, expected_batch_digest: digest, ...maintenance,
  })],
  ['rollback', z.union([
    z.strictObject({ plan_run_id: recoveryId, wave_id: recoveryId, ...recovery }),
    z.strictObject({ full_name: table, recover_operation_id: recoveryId.optional(), ...recovery }),
  ])],
  ['cleanup', z.strictObject({ full_name: table, confirm_vacuum: z.literal(true) })],
  ['dry_run', schemaCheck],
  ['validate', schemaCheck],
  ['campaign', z.strictObject({
    // Campaign passes the same name to a LIKE filter and an exact lookup.
    target_schema: schema.refine((s) => !/[%_\\]/.test(s)),
    confirm_compaction_paused: z.literal(false).optional(),
    include_streaming: z.boolean().optional(),
  })],
]);

const bulkOnly = new Set(['bulk_freeze', 'bulk_validate', 'bulk_unfreeze']);
const batchOrWave = new Set(['lease_ownership', 'reshare', 'enable_compat', 'enable_optimization']);

export function validTriggerParams(alias: string, params: TriggerParams = {}): boolean {
  if (!/^[a-z][a-z0-9_]*$/.test(alias)) return false;
  const checked = checkedParams.get(alias);
  if (checked) return checked.safeParse(params).success;
  if (bulkOnly.has(alias) || batchOrWave.has(alias) || alias === 'freeze' || alias === 'unfreeze_verify') {
    if ('confirm_execute' in params && typeof params.confirm_execute !== 'boolean') return false;
    // Dropping an empty action_keys on defer/reopen would select the entire scope.
    if (params.finish_action === 'defer' || params.finish_action === 'reopen') {
      if (typeof params.action_keys !== 'string' || !params.action_keys.trim()) return false;
    }
    if ('target_schema' in params) {
      return !bulkOnly.has(alias) && schema.safeParse(params.target_schema).success &&
        !('plan_run_id' in params || 'wave_id' in params || 'batch_id' in params);
    }
    if (!id.safeParse(params.plan_run_id).success) return false;
    if ('batch_id' in params) {
      return (bulkOnly.has(alias) || batchOrWave.has(alias)) && !('wave_id' in params) && id.safeParse(params.batch_id).success;
    }
    return !bulkOnly.has(alias) && id.safeParse(params.wave_id).success;
  }
  return true;
}

/** Only a team-pin change can queue behind an active conductor. */
export function queuedPin(alias: string, params?: TriggerParams): boolean {
  const action = params?.pin_action;
  return alias === 'conductor' && (action === 'add' || action === 'remove' || action === 'move' || action === 'clear');
}

export function lockedError(message: string): TriggerPhase {
  return { status: 'error', retryable: false, message };
}

export function uncertain(alias: string, requestId: string): TriggerPhase {
  return {
    status: 'error', retryable: false, uncertain: { alias, requestId },
    message: `${TRIGGER_COPY.uncertain} Job: ${alias}. Request: ${requestId}.`,
  };
}

const runFields = {
  run_id: z.int().positive(),
  run_page_url: z.url({ protocol: /^https$/ }).nullish(),
};
function matchingRun({ run_page_url: link, run_id }: { run_page_url?: string | null; run_id: number }) {
  if (link == null) return true;
  // Jobs can put the run path before the query or in a legacy #job/.../run/... fragment.
  if (!URL.canParse(link)) return false;
  const url = new URL(link);
  const paths = [url.pathname, url.hash].filter((path) => /\/runs?\//.test(path));
  return paths.length === 1 && /\/runs?\/([0-9]+)\/?(?:\?.*)?$/.exec(paths[0])?.[1] === String(run_id);
}
const accepted = z.strictObject({
  ok: z.literal(true), alias: z.string(), request_id: requestIdSchema, ...runFields,
}).refine(matchingRun);
const refusal = z.strictObject({
  error: z.string().regex(/\S/),
  issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});
const conflict = refusal.extend(runFields).refine(matchingRun);

export function triggerResponse(status: number, data: unknown, alias: string, requestId: string): TriggerPhase {
  if (status === 200) {
    const receipt = accepted.safeParse(data);
    if (!receipt.success || receipt.data.alias !== alias || receipt.data.request_id !== requestId) {
      return uncertain(alias, requestId);
    }
    const { run_id, run_page_url } = receipt.data;
    return { status: 'success', alias, requestId, runId: String(run_id), runPageUrl: run_page_url ?? undefined };
  }
  if (status === 409) {
    // The active run is not a receipt for this intent. Never associate our UUID with it.
    const active = conflict.safeParse(data);
    if (!active.success) return uncertain(alias, requestId);
    const { run_id, run_page_url } = active.data;
    return { status: 'conflict', message: TRIGGER_COPY.conflict, runId: String(run_id), runPageUrl: run_page_url ?? undefined };
  }

  const failure = refusal.safeParse(data);
  if (!failure.success) return uncertain(alias, requestId);
  const { error, issues } = failure.data;
  if (status === 400) {
    const detail = issues?.map((i) => i.path ? `${i.path}: ${i.message}` : i.message) ?? [];
    return lockedError([TRIGGER_COPY.invalid, error, ...detail].join(' '));
  }
  if (status === 404 || (status === 500 && error.startsWith(`No valid job id configured for ${alias} (`))) {
    return lockedError(`${TRIGGER_COPY.configuration} ${error}`);
  }
  if (status === 503) return lockedError(`${TRIGGER_COPY.unavailable} ${error}`);
  return uncertain(alias, requestId);
}
