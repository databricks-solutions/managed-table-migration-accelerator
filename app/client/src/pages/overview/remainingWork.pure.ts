import { PIN_STATUSES } from '../../lib/pins.pure';

export type Decision = {
  disposition: 'NOT_ASSESSED' | 'EMPTY' | 'NEEDS_PLAN' | 'ACTIVE' | 'REVIEW' | 'UNKNOWN' | 'FINISHED';
  reasons: string[];
  planFinished: boolean;
};

type Row = Record<string, unknown>;

export function count(value: unknown): number | null {
  const n = typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

const isRow = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && v !== '' && !/[,;\s\p{Cc}\p{Cs}]/u.test(v);
const group = (v: unknown): v is string => id(v) && !/^wave:/i.test(v) && /^[^.*?%]+(?:\.[^.*?%]+)?$/.test(v);
const buckets = new Set(['pilot', 'normal', 'streaming', 'share', 'compat', 'final_large']);

function timestamp(v: unknown): boolean {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)?$/.test(v)) return false;
  const day = v.slice(0, 10);
  return Number.isFinite(Date.parse(v)) && new Date(day).toISOString().startsWith(day);
}

function json(value: unknown): unknown {
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// Validate only the alias and obligation for an already selected step. No ordering or dispatch.
const activeFields = new Map<string, [alias: string, obligation: string]>([
  ['prep', ['campaign', 'PREP']],
  ['convert', ['convert', 'CONVERT']],
  ['validate', ['validate', 'VALIDATION']],
  ['freeze', ['freeze', 'FREEZE']],
  ['lease', ['lease_ownership', 'AUTHORIZE']],
  ['unfreeze', ['unfreeze_verify', 'PENDING_RESTART']],
  ['reshare', ['reshare', 'RESHARE']],
  ['compat', ['enable_compat', 'COMPAT']],
  ['optimize', ['enable_optimization', 'OPTIMIZE']],
]);
const knownReasons = new Set([
  ...Array.from(activeFields.values(), ([, reason]) => reason),
  'NOT_ASSESSED', 'UNPLANNED', 'HELD', 'STREAMING', 'RECOVERY', 'ROLLED_BACK', 'BLOCKED', 'ACTIONS',
]);

function validTarget(row: Row): boolean {
  const { next_wave_id: wave, next_group_key: key, next_bucket: bucket, pin_applied_scope: pin } = row;
  if (wave === null) {
    return key === null && bucket === null && row.next_selector === null && row.next_selector_kind === null && pin === null;
  }
  return id(wave) && row.plan_run_id !== null && typeof bucket === 'string' && buckets.has(bucket)
    && group(key) && row.next_selector === key && row.next_selector_kind === 'target_schema'
    && (row.scope_key === '*' || row.scope_key === key) && (pin === null || pin === key);
}

/** Pins describe the publication, never a reason to replace its selection with another scope. */
function pinsMatch(estate: Row, scope?: Row): boolean {
  const raw = estate.focus_pins;
  const pins: unknown = raw === null ? [] : Array.isArray(raw) ? raw : json(raw);
  if (!Array.isArray(pins)) return false;
  const ranks = new Map<string, number>();
  let applied: string | null = null;
  for (const [i, pin] of pins.entries()) {
    if (!isRow(pin) || !group(pin.scope_key) || ranks.has(pin.scope_key) || count(pin.rank) !== i + 1
      || !PIN_STATUSES.some((s) => s === pin.status)) return false;
    ranks.set(pin.scope_key, i + 1);
    if (pin.status === 'applied') {
      if (applied !== null) return false;
      applied = pin.scope_key;
    }
    if (pin.status === 'in_flight' && (estate.pin_applied_scope !== null || pin.scope_key !== estate.next_group_key)) return false;
  }
  if (applied !== estate.pin_applied_scope) return false;
  if (!scope) return true;
  if (!group(scope.scope_key) || scope.pin_applied_scope !== null) return false;
  if (applied === scope.scope_key && (estate.next_wave_id !== scope.next_wave_id
    || estate.next_step_kind !== scope.next_step_kind)) return false;
  const rank = ranks.get(scope.scope_key);
  if (rank === undefined) return scope.pin_rank === null;
  if (count(scope.pin_rank) !== rank) return false;
  const pin = pins[rank - 1] as Row;
  switch (scope.scope_status) {
    case 'DONE': return pin.status === 'done';
    case 'BLOCKED': return pin.status === 'skipped_blocked';
    case 'ROLLED_BACK':
    case 'HELD_ELSEWHERE': return pin.status === 'skipped_held';
    case 'NEEDS_REPLAN': return pin.status === 'needs_replan';
    case 'ACTIVE': return pin.status === 'applied' || pin.status === 'waiting' || pin.status === 'in_flight';
    default: return false;
  }
}

function samePublication(estate: Row, scope: Row): boolean {
  if (scope.snapshot_id !== estate.snapshot_id || scope.as_of !== estate.as_of
    || scope.plan_run_id !== estate.plan_run_id) return false;
  // The picks may differ. They cannot disagree on the identity of the same wave
  // or publish a terminal result for a scope that still has a selected wave.
  if (estate.next_wave_id !== null && estate.next_wave_id === scope.next_wave_id
    && (estate.next_group_key !== scope.scope_key || estate.next_bucket !== scope.next_bucket)) return false;
  if (estate.next_step_kind === 'done' && scope.next_step_kind !== 'done') return false;
  return scope.next_step_kind !== 'done' || estate.next_group_key !== scope.scope_key;
}

function validScope(row: Row, reasons: string[]): boolean {
  const waves = count(row.wave_count);
  const index = count(row.wave_index);
  if (!group(row.scope_key) || count(row.plan_stale_waves) !== 0 || waves === null) return false;
  if (row.next_wave_id === null ? row.wave_index !== null : index === null || index < 1 || index > waves) return false;
  for (const [field, reason] of [
    ['held_streaming_waves', 'STREAMING'], ['rolled_back_waves', 'ROLLED_BACK'], ['held_review_tables', 'HELD'],
    ['held_blocked_tables', 'HELD'], ['unplanned_tables', 'UNPLANNED'],
  ]) {
    const n = count(row[field]);
    if (n === null || (n > 0 && !reasons.includes(reason))) return false;
  }
  const status = row.scope_status;
  switch (row.next_step_kind) {
    case 'done': return status === 'DONE' && waves > 0;
    case 'replan': return status === 'NEEDS_REPLAN';
    case 'blocked': return status === 'BLOCKED'
      || (status === 'HELD_ELSEWHERE' && reasons.includes('STREAMING'))
      || (status === 'ROLLED_BACK' && reasons.includes('ROLLED_BACK'));
    default: return status === 'ACTIVE';
  }
}

/** Counts can contradict a publication, never establish completion. CONVERTED_EXTERNAL
 * contributes to migrated but not validated, so the two totals need not be equal. */
function validCounts(row: Row, reasons: string[]): boolean {
  const total = count(row.estate_total_tables);
  const migrated = count(row.estate_migrated_tables);
  const validated = count(row.estate_validated_tables);
  const converted = count(row.estate_converted);
  const remaining = count(row.estate_remaining_tables);
  const blocked = count(row.estate_blocked_tables);
  const discovered = count(row.estate_discovered_tables);
  const held = count(row.estate_ineligible_tables);
  const open = count(row.estate_open_pre_convert);
  const schemas = count(row.estate_total_schemas);
  const done = count(row.schemas_done);
  if (total === null || migrated === null || validated === null || converted === null || remaining === null
    || blocked === null || discovered === null || held === null || open === null || schemas === null
    || done === null || done > schemas || (total > 0 && schemas === 0)) return false;
  if (total - migrated !== remaining || validated + converted > migrated || blocked > remaining
    || total > discovered || (row.plan_run_id === null && (schemas !== 0 || open !== 0))) return false;
  if ((converted && !reasons.includes('VALIDATION')) || (blocked && !reasons.includes('BLOCKED'))
    || (held && !reasons.includes('HELD'))) return false;
  if (row.plan_finished && (remaining || converted || blocked)) return false;
  if (row.disposition === 'NEEDS_PLAN' && discovered === 0) return false;
  if (row.disposition === 'NOT_ASSESSED' || row.disposition === 'EMPTY') {
    if (discovered !== 0) return false;
  } else if (row.disposition === 'FINISHED' && (total === 0 || total !== discovered)) return false;
  if (row.next_wave_id === null && (count(row.remaining_tables) !== 0 || row.needs_streaming_restart !== false
    || row.needs_reshare !== false || row.needs_compat !== false)) return false;
  if (['schemas_blocked', 'schemas_in_progress', 'remaining_tables'].some((key) => count(row[key]) === null)) return false;
  return row.next_step_kind !== 'done' || (remaining === 0 && open === 0
    && count(row.schemas_blocked) === 0 && count(row.schemas_in_progress) === 0);
}

function unknown(reasons: string[] = []): Decision {
  return { disposition: 'UNKNOWN', reasons, planFinished: false };
}

function publication(row: Row, focused: boolean): Decision {
  const reasons = json(row.remaining_reasons);
  if (!Array.isArray(reasons) || !reasons.every((s: unknown): s is string =>
    typeof s === 'string' && /^[A-Z][A-Z0-9_]*$/.test(s))) return unknown();
  const { disposition, plan_finished: planFinished, plan_run_id: plan, next_wave_id: wave,
    next_step_kind: kind, next_job_alias: alias } = row;
  if (!id(row.snapshot_id) || !timestamp(row.as_of) || row.evidence_complete !== true || row.resume_needed !== false
    || typeof planFinished !== 'boolean' || (plan !== null && !id(plan)) || (planFinished && !plan)
    || reasons.some((s) => !knownReasons.has(s)) || (disposition !== 'NOT_ASSESSED' && reasons.includes('NOT_ASSESSED'))
    || !validTarget(row) || !validCounts(row, reasons)
    || (focused ? !validScope(row, reasons) : row.scope_key !== '*')) return unknown(reasons);

  switch (disposition) {
    case 'NOT_ASSESSED':
      if (kind !== 'replan' || alias !== 'profiler' || plan || wave || reasons.length !== 1 || reasons[0] !== 'NOT_ASSESSED') return unknown(reasons);
      break;
    case 'NEEDS_PLAN':
      if (kind !== 'replan' || alias !== 'wave_planner' || wave || !reasons.includes('UNPLANNED')) return unknown(reasons);
      break;
    case 'ACTIVE': {
      const fields = typeof kind === 'string' && activeFields.get(kind);
      if (!fields || alias !== fields[0] || !reasons.includes(fields[1]) || !wave || planFinished) return unknown(reasons);
      break;
    }
    case 'REVIEW':
      if (alias !== null || reasons.length === 0 || (kind !== 'blocked' && !(kind === 'actions' && reasons.includes('ACTIONS')))) return unknown(reasons);
      break;
    case 'FINISHED':
    case 'EMPTY':
      if (kind !== 'done' || alias !== null || wave || reasons.length || (disposition === 'FINISHED' && !planFinished)) return unknown(reasons);
      break;
    default: return unknown(reasons);
  }
  return { disposition, reasons, planFinished };
}

/** The caller selects exactly one row per read and normalizes booleans with useMigrationQuery.
 * Compare raw timestamps, never Date values: two publications may differ only in microseconds. */
export function readDecision(estate: unknown, scope?: unknown, currentPlan?: string | null): Decision {
  if (!isRow(estate)) return unknown();
  const decision = publication(estate, false);
  if (decision.disposition === 'UNKNOWN') return decision;
  if (currentPlan !== undefined && currentPlan !== estate.plan_run_id) return unknown(decision.reasons);
  if (scope === undefined) return pinsMatch(estate) ? decision : unknown(decision.reasons);
  if (!isRow(scope) || !samePublication(estate, scope) || !pinsMatch(estate, scope)) return unknown();
  return publication(scope, true);
}

export function remainingView(decision: Decision): Lowercase<Decision['disposition']> {
  return decision.disposition.toLowerCase() as Lowercase<Decision['disposition']>;
}

type Snapshot = { plans: Row[]; waves: Row[]; held: Row[]; ledger: Row[] };

/** Veto contradictory observations only. SQL already checks publication freshness and
 * generation, including the no-plan case where current_plan would raise an error. */
export function snapshotMatches(row: Row, { plans, waves, held, ledger }: Snapshot): boolean {
  if (![plans, waves, held, ledger].every((rows) => Array.isArray(rows) && rows.every(isRow))) return false;
  if (row.plan_run_id === null) {
    if (plans.length || waves.length) return false;
  } else if (plans.length !== 1 || plans[0].plan_run_id !== row.plan_run_id || !waves.length) return false;
  const estate = row.scope_key === '*';
  if (!estate && !group(row.scope_key)) return false;
  const reasons = json(row.remaining_reasons);
  if (!Array.isArray(reasons)) return false;
  const seen = new Set<string>();
  const scoped = waves.filter((w) => estate || w.group_key === row.scope_key);
  const terminal = row.disposition === 'FINISHED' || row.disposition === 'EMPTY';
  let total = 0;
  let remaining = 0;
  let validated = 0;
  let converted = 0;
  let blocked = 0;
  for (const w of scoped) {
    if (!id(w.wave_id) || seen.has(w.wave_id) || w.plan_run_id !== row.plan_run_id || !group(w.group_key)
      || w.membership_complete !== true || w.plan_stale !== false || typeof w.fully_migrated !== 'boolean'
      || typeof w.optimize_pending !== 'boolean' || !buckets.has(String(w.bucket))
      || !['DONE', 'READY', 'PLANNED', 'IN_PROGRESS', 'BLOCKED', 'ROLLED_BACK', 'AWAITING_ACTIONS'].includes(String(w.wave_state))) return false;
    seen.add(w.wave_id);
    if (['total_tables', 'remaining_tables', 'validated', 'cleaned', 'converted_external', 'converted', 'blocked',
      'deferred_post_convert', 'open_post_convert_holding', 'open_compat', 'open_reshare', 'converting',
      'rolling_back', 'claimed', 'rolled_back'].some((key) => count(w[key]) === null)) return false;
    total += Number(w.total_tables);
    remaining += Number(w.remaining_tables);
    validated += Number(w.validated) + Number(w.cleaned);
    converted += Number(w.converted);
    blocked += Number(w.blocked);
    const interrupted = Number(w.claimed) + Number(w.converting) + Number(w.rolling_back) > 0;
    if (interrupted && !reasons.includes('RECOVERY')) return false;
    if (Number(w.rolled_back) > 0 && !reasons.includes('ROLLED_BACK')) return false;
    if (w.wave_id === row.next_wave_id) {
      if (w.group_key !== row.next_group_key || w.bucket !== row.next_bucket) return false;
      if (row.disposition === 'ACTIVE') {
        if (interrupted || count(w.remaining_tables) !== count(row.remaining_tables)) return false;
        // A data-complete wave can still owe restoration recorded outside wave_status.
        if (w.wave_state === 'DONE' && (row.next_step_kind !== 'unfreeze' || !ledger.some((entry) =>
          entry.status === 'FROZEN' && entry.plan_run_id === row.plan_run_id && entry.wave_id === w.wave_id))) return false;
        if (row.next_step_kind === 'optimize' && (!w.optimize_pending || !w.fully_migrated
          || w.wave_state !== 'AWAITING_ACTIONS' || Number(w.open_post_convert_holding)
          + Number(w.open_reshare) + Number(w.open_compat) !== 0)) return false;
      }
    }
    if ((terminal || row.plan_finished) && (w.wave_state !== 'DONE' || w.optimize_pending
      || (!w.fully_migrated && !(Number(w.total_tables) === 0 && Number(w.dropped) > 0))
      || Number(w.open_post_convert_holding) + Number(w.open_compat) + Number(w.open_reshare) !== 0)) return false;
  }
  if (row.next_wave_id !== null && (!id(row.next_wave_id) || !seen.has(row.next_wave_id))) return false;
  if (total !== count(row.estate_total_tables) || remaining !== count(row.estate_remaining_tables)
    || validated !== count(row.estate_validated_tables) || converted !== count(row.estate_converted)
    || blocked !== count(row.estate_blocked_tables)) return false;

  // A planned table can become blocked; blocked_and_review can also repeat one
  // table for several reasons. It cannot determine the exact unplanned subset.
  const names = new Set<string>();
  for (const h of held) {
    if (!id(h.full_name) || (h.eligibility !== 'NEEDS_REVIEW' && h.eligibility !== 'BLOCKED')) return false;
    if (h.state !== 'DROPPED' && (estate || h.full_name.startsWith(`${String(row.scope_key)}.`))) names.add(h.full_name);
  }
  // Lifecycle BLOCKED can still be eligibility ELIGIBLE, absent from this read.
  if (names.size < Number(row.estate_ineligible_tables) && !reasons.includes('BLOCKED')) return false;
  if (names.size && !reasons.includes('HELD') && !reasons.includes('BLOCKED')) return false;
  for (const entry of ledger) {
    if (entry.status === 'PLANNED' && entry.dry_run === true) continue;
    if (entry.dry_run !== false || !id(entry.ledger_key) || !id(entry.catalog) || !id(entry.schema)) return false;
    if (!estate && entry.catalog !== row.scope_key && `${entry.catalog}.${entry.schema}` !== row.scope_key) continue;
    if (terminal || (entry.status !== 'FROZEN' && row.disposition !== 'REVIEW')) return false;
  }
  return true;
}
