import { z } from 'zod';
import { validTriggerParams } from '../hooks/jobTriggerContract';
import type { TriggerParams } from '../lib/triggerParams.pure';
import { batchReadiness, type BulkGroupRow, type WaveStatusRow } from '../pages/bulk/bulkBatches.pure';
import { batchGates } from '../pages/bulk/batchGates.pure';
import { currentPlanId, guidedConvertScope, memberScopes } from '../pages/overview/guidedConvertScope.pure';
import { count } from '../pages/overview/remainingWork.pure';
import { ledgerIdentity, recordedScope } from './appliedFreeze.pure';

export type WorkloadPin = { alias: string; pause: boolean; plan: string; batch: string; wave: string };
type Wave = Parameters<typeof memberScopes>[0];
type Group = BulkGroupRow & WaveStatusRow;
const stateCounts = ['total_tables', 'dropped', 'dry_run_ok', 'converting', 'converted', 'validated', 'cleaned', 'converted_external'] as const;
type Member = NonNullable<Parameters<typeof memberScopes>[1]>[number] & {
  est_data_copy_minutes?: string | number | null;
  est_downtime_minutes?: string | number | null;
};

/** undefined: ordinary confirmation (including previews). null: invalid execution. */
export function workloadPin(alias: string, params?: TriggerParams): WorkloadPin | null | undefined {
  if (!['freeze', 'unfreeze_verify', 'bulk_freeze', 'bulk_unfreeze'].includes(alias)
    || params?.confirm_execute !== true) return undefined;
  const bulk = alias.startsWith('bulk_');
  const plan = params.plan_run_id;
  const id = bulk ? params.batch_id : params.wave_id;
  if (!validTriggerParams(alias, params) || Object.keys(params).length !== 3
    || typeof plan !== 'string' || typeof id !== 'string') return null;
  return { alias, pause: alias === 'freeze' || alias === 'bulk_freeze', plan, batch: bulk ? id : '', wave: bulk ? '' : id };
}

/** Keep the existing publication and pin checks. A count never chooses a batch or a job. */
export function reviewWaves<T extends Wave>(
  pin: WorkloadPin, current: { plan_run_id: string }[], summaries: T[], groups?: Group[],
): T[] | null {
  if (currentPlanId(current) !== pin.plan) return null;
  let ids = [pin.wave];
  if (pin.batch) {
    if (!groups?.length || groups.some((g) => g?.plan_run_id !== pin.plan)) return null;
    const batch = batchReadiness(groups, groups).find((b) => b.batch_id === pin.batch);
    if (!batch || !batch.evidence_complete || batch.disposition !== 'ACTIVE' || batch.next_step !== pin.alias
      || !batchGates(batch, true)[pin.pause ? 'freeze' : 'unfreeze'].enabled) return null;
    ids = batch.member_wave_ids;
  }
  const selected: T[] = [];
  for (const id of ids) {
    const row = summaries.find((w) => w?.wave_id === id);
    if (!row || !guidedConvertScope(row, pin.plan, summaries)) return null;
    const group = groups?.find((g) => g.wave_id === id);
    if (group && (group.bucket !== row.bucket || group.group_key !== row.group_key
      || stateCounts.some((field) => count(group[field]) !== count(row[field])))) return null;
    selected.push(row);
  }
  return selected.length ? selected : null;
}

export function reviewMembers(waves: Wave[], results: Member[][]): Member[] | null {
  if (!waves.length || waves.length !== results.length) return null;
  const schemas = new Map<string, unknown>();
  for (const [i, rows] of results.entries()) {
    if (!memberScopes(waves[i], rows)) return null;
    for (const r of rows) {
      const schema = `${r.catalog}.${r.schema}`;
      // The parallel selector must not have two workers operating in one schema.
      if (schemas.has(schema) && schemas.get(schema) !== r.wave_id) return null;
      schemas.set(schema, r.wave_id);
    }
  }
  return results.flat();
}

export const memberSchemas = (members: Member[]) => [...new Set(members.map((m) => `${m.catalog}.${m.schema}`))].sort();

// The three projections identify logical obligations, not physical resources.
// Match all four dimensions: table/schema, operation, target namespace and ID.
const operations = [
  { op: 'PAUSE_JOB', entity: 'COMPACTION_JOB', target: 'JOB', pre: 'FREEZE_COMPACTION', post: 'UNFREEZE_COMPACTION' },
  { op: 'DISABLE_PO', entity: 'PO', target: 'NONE', pre: 'FREEZE_COMPACTION', post: 'UNFREEZE_COMPACTION' },
  { op: 'STOP_PIPELINE', entity: 'PIPELINE', target: 'PIPELINE', pre: 'STOP_STREAM', post: 'RESTART_STREAM' },
  { op: 'STOP_STREAM_JOB', entity: 'STREAM', target: 'JOB', pre: 'STOP_STREAM', post: 'RESTART_STREAM' },
  { op: 'PAUSE_WRITER_JOB', entity: 'WRITER_JOB', target: 'JOB', pre: 'STOP_WRITER_JOB', post: 'RESTART_WRITER_JOB' },
];
const kinds = new Set(operations.flatMap((o) => [o.pre, o.post]));
const text = z.string().min(1).refine((s) => s === s.trim());
const location = z.object({
  catalog: text, schema: text, scope: z.enum(['TABLE', 'SCHEMA']), full_name: text.nullable(),
});
const scoped = location.extend({
  target_kind: text, target_id: text.nullable(), action_key: text, status: text, updated_at: z.string().nullish(),
});
const targetFields = scoped.pick({ target_kind: true, target_id: true });
const actionKind = z.object({ action_kind: text });
const open = scoped.extend({ action_kind: text, phase: text, action_id: text.nullish(), title: z.string().nullish() });
const entry = scoped.extend({
  ledger_key: text, op_kind: text, dry_run: z.boolean(), prior_pause_status: text.nullish(),
  prior_po_enabled: z.boolean().nullish(), trigger_type: text.nullish(), freeze_run_id: text.nullish(),
  plan_run_id: text.nullable().default(null), wave_id: text.nullable().default(null), frozen_at: text.nullish(),
  evidence: z.unknown().optional(),
});
const plan = z.object({
  scope_catalog: text, scope_schema: text, full_name: text, entity_kind: text, entity_id: text.nullable(),
  entity_name: z.string().nullish(), op_kind: text.nullable(), safety_class: text, has_open_freeze_action: z.boolean(),
  next_scheduled_run_at: text.nullish(), operation_classes: text.nullish(),
});
type Scoped = z.infer<typeof scoped>;
export const scopeName = (r: Scoped) => r.full_name ?? `${r.catalog}.${r.schema}`;
const validId = (kind: string, id: string | null) => kind === 'NONE' ? id === null
  : !!id && (kind === 'PIPELINE' || (kind === 'JOB' && /^[1-9]\d*$/.test(id)));
const key = (kind: string, ref: string, id: string | null) => `${kind}|${ref}|${id ?? '-'}`;
const match = (target: string, action: string) => `${target}:${action}`;
const migrated = new Set(['CONVERTED', 'VALIDATED', 'CLEANED', 'CONVERTED_EXTERNAL', 'DROPPED']);
const mismatch = 'The workload list and open actions disagree. Inspect the affected tables and shared settings.';
const uncertain = 'A workload change is pending or unclear. Inspect the original worker and verify the effect before proceeding.';
const shared = 'The same workload type and ID appear in different groups. Inspect the workspace and all affected tables.';

/** Called only with a complete roster. Never interpret absent reads as empty results. */
export function reviewWorkloads(
  pin: WorkloadPin, members: Member[], queue: unknown[], ledger: unknown[], bySchema: unknown[][],
) {
  const schemas = memberSchemas(members);
  const tables = new Map(members.map((m) => [m.full_name, m]));
  const active = new Set(members.filter((m) => !migrated.has(String(m.state))).map((m) => m.full_name));
  const problems = new Set<string>();
  const actions: z.infer<typeof open>[] = [];
  const records: z.infer<typeof entry>[] = [];
  const plans: (z.infer<typeof plan> & { contextOnly: boolean })[] = [];
  const waveByTarget = new Map<string, unknown>();
  const openPre = new Set<string>(), openPost = new Set<string>(), actionKeys = new Set<string>();
  const planned = new Set<string>(), frozen = new Set<string>(), seen = new Set<string>();
  if (!tables.size || tables.size !== members.length || bySchema.length !== (pin.pause ? schemas.length : 0)) {
    problems.add('The workload list does not cover the full group.');
  }

  function selected(r: z.infer<typeof location>) {
    const ref = recordedScope(r);
    if (!ref) { problems.add(mismatch); return false; }
    return r.scope === 'SCHEMA' ? schemas.includes(ref) : tables.has(ref);
  }
  // A collision warrants inspection in parallel, not a physical resource count.
  function noteTarget(kind: string, id: string | null, name: string | null) {
    if (!id || !name) return;
    const ref = `${kind}:${id}`, wave = tables.get(name)?.wave_id;
    if (waveByTarget.has(ref) && waveByTarget.get(ref) !== wave) problems.add(shared);
    waveByTarget.set(ref, wave);
  }
  for (const item of queue) {
    const kind = actionKind.safeParse(item).data?.action_kind;
    if (!kind) problems.add(mismatch);
    if (!kind || !kinds.has(kind)) continue;
    const ref = location.safeParse(item).data;
    if (ref && !selected(ref)) continue; // A wave query also returns unrelated schemas.
    const r = open.safeParse(item).data;
    if (!r) { problems.add(mismatch); continue; }
    actions.push(r);
    const pre = r.phase === 'PRE_CONVERT';
    const op = operations.find((o) => o.target === r.target_kind && (pre ? o.pre : o.post) === kind);
    if (!op || !validId(r.target_kind, r.target_id) || (op.entity === 'PO') !== (r.scope === 'SCHEMA')
      || (!pre && r.phase !== 'POST_CONVERT') || r.action_key !== key(kind, scopeName(r), r.target_id)
      || actionKeys.has(r.action_key)) {
      problems.add(mismatch);
      continue;
    }
    if (r.status !== 'OPEN') problems.add(uncertain);
    actionKeys.add(r.action_key);
    // Compare both halves to their namespaced pre-action; a job number can equal a pipeline ID.
    (pre ? openPre : openPost).add(match(op.target, key(op.pre, scopeName(r), r.target_id)));
    noteTarget(r.target_kind, r.target_id, r.full_name);
  }

  for (const [i, rows] of bySchema.entries()) {
    for (const item of rows) {
      const r = plan.safeParse(item).data;
      if (!r || `${r.scope_catalog}.${r.scope_schema}` !== schemas[i] || !r.full_name.startsWith(`${schemas[i]}.`)) {
        problems.add(mismatch);
        continue;
      }
      const po = r.entity_kind === 'PO';
      const contextOnly = !active.has(r.full_name);
      // An unrelated table is context only for a shared, open schema change.
      if (contextOnly && !(po && r.has_open_freeze_action)) continue;
      plans.push({ ...r, contextOnly });
      if (r.safety_class === 'MANUAL' && !r.op_kind && !r.has_open_freeze_action
        && ['MANUAL_COMPACTION', 'ADHOC_WRITER'].includes(r.entity_kind)) continue;
      const op = operations.find((o) => o.op === r.op_kind && o.entity === r.entity_kind);
      const id = po ? null : r.entity_id;
      const safety = po ? ['WONT_RUN'] : r.entity_kind === 'COMPACTION_JOB' ? ['SAFE_WINDOW']
        : r.entity_kind === 'WRITER_JOB' ? ['SAFE_WINDOW', 'DOWNTIME_UNTIL_UNFREEZE'] : ['DOWNTIME_UNTIL_UNFREEZE'];
      if (!op || !validId(op.target, id) || !safety.includes(r.safety_class)) {
        problems.add('A workload is manual or unidentified. Inspect its owner and scope.');
        continue;
      }
      const pre = match(op.target, key(op.pre, po ? schemas[i] : r.full_name, id));
      if (openPre.has(pre) !== r.has_open_freeze_action) problems.add(mismatch);
      // A sibling shows schema-wide impact, but cannot establish selected PO attribution.
      if (!contextOnly) {
        planned.add(pre);
        noteTarget(op.target, id, r.full_name);
      }
    }
  }

  const outside: { item: unknown; target: string }[] = [];
  for (const item of ledger) {
    const ref = location.safeParse(item).data;
    if (ref && !selected(ref)) {
      const target = targetFields.safeParse(item).data;
      if (target) outside.push({ item, target: `${target.target_kind}:${target.target_id}` });
      continue;
    }
    const r = entry.safeParse(item).data;
    if (!r) { problems.add(uncertain); continue; }
    records.push(r);
    const op = operations.find((o) => o.op === r.op_kind && o.target === r.target_kind);
    if (!op || !ledgerIdentity(r) || seen.has(r.ledger_key)
      || r.action_key !== key(op.pre, scopeName(r), r.target_id)) {
      problems.add(mismatch);
      continue;
    }
    seen.add(r.ledger_key);
    if (r.status === 'PLANNED' && r.dry_run) continue;
    noteTarget(r.target_kind, r.target_id, r.full_name);
    if (r.status !== 'FROZEN' || r.dry_run || actionKeys.has(r.action_key)) problems.add(uncertain);
    else frozen.add(match(op.target, r.action_key));
  }
  for (const { item, target } of outside) {
    if (!waveByTarget.has(target)) continue;
    const r = entry.safeParse(item).data;
    if (r?.status === 'PLANNED' && r.dry_run) continue;
    if (r) records.push(r);
    problems.add(shared);
  }
  if (pin.pause) {
    if ([...openPre].some((k) => !planned.has(k))
      || [...openPost].some((k) => !planned.has(k) && !frozen.has(k))) problems.add(mismatch);
    if (![...planned].some((k) => !frozen.has(k))) problems.add('No outstanding pause could be matched to a selected table.');
  } else {
    // A real obligation can outlive an open action. The inverse is not proof of a pause.
    if ([...openPost].some((k) => !frozen.has(k))) {
      problems.add('An open restart has no matching recorded pause.');
    }
    if (!frozen.size) problems.add('No recorded pause could be confirmed for this group.');
  }
  const kind = problems.size ? 'inspect' : 'ready';
  return { kind, pin, members, actions, records, plans, problems: [...problems] } as const;
}

export type WorkloadReview = ReturnType<typeof reviewWorkloads>;
// SQL may return tied rows in either order. Preserve multiplicity and exact revisions.
export function reviewKey({ pin, members, actions, records, plans }: WorkloadReview) {
  return JSON.stringify([pin, ...[members, actions, records, plans].map((rows) => rows.map((r) => JSON.stringify(r)).sort())]);
}

/** One human confirmation, consumed before starting the independent final read. */
export function workloadIntent() {
  let consumed = false;
  const controller = new AbortController();
  async function confirm(
    shown: WorkloadReview, recheck: (signal: AbortSignal) => Promise<WorkloadReview | null>, submit: () => void,
  ) {
    if (consumed || controller.signal.aborted || shown.kind !== 'ready') return;
    consumed = true;
    const approved = reviewKey(shown);
    let fresh: WorkloadReview | null;
    try {
      fresh = await recheck(controller.signal);
    } catch {
      fresh = null;
    }
    if (controller.signal.aborted) return;
    if (fresh?.kind !== 'ready' || approved !== reviewKey(fresh)) return false;
    submit();
    return true;
  }
  return { confirm, cancel: () => controller.abort() };
}
