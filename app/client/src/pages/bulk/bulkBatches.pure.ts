/**
 * Pure bulk-campaign readiness rollup + next-step recommendation (WS5.B B0).
 *
 * The backend bulk_decisions view owns every decision including the recommendation.
 * This adapter validates that the complete publication arrived and sums display
 * metrics. No fallback to a browser decision or to the separately cached ledger.
 *
 * No React/AppKit/network/clock — plain data in, plain data out.
 */

import { preconvertReaderWarning } from '../../lib/compatOpenApis.pure';
import { unverifiedLeaseText } from '../../lib/leaseNote.pure';

/** A raw cell from a SQL query row: values arrive loosely typed and must be coerced. */
type Cell = string | number | boolean | null | undefined;

/**
 * One `wave_parallel_groups` row (one wave). Numeric fields may arrive as strings from the
 * query layer, so they are typed as `Cell` and coerced with the `_i` int helper on read.
 */
export interface BulkGroupRow {
  plan_wave_count?: Cell;
  group_count?: Cell;
  batch_decision_version?: Cell;
  batch_as_of?: Cell;
  batch_disposition?: Cell;
  batch_next_step?: Cell;
  batch_rollup?: Cell;
  batch_remaining_reasons?: Cell;
  batch_plan_finished?: Cell;
  batch_evidence_complete?: Cell;
  batch_recommended?: Cell;
  batch_explicit_start?: Cell;
  batch_started?: Cell;
  batch_all_validated?: Cell;
  batch_open_freeze?: Cell;
  plan_run_id: string | null;
  wave_id: string;
  wave_order: Cell;
  bucket: string | null;
  group_key?: string | null;
  batch_id: string;
  batch_order: Cell;
  parallel_degree: Cell;
  blocked_from_parallel: Cell;
  conflict_reason?: string | null;
  table_count: Cell;
  size_bytes: Cell;
  est_copy_min: Cell;
  max_downtime_min: Cell;
}

/** One `wave_status` row, joined to a group row on `(plan_run_id, wave_id)`. */
export interface WaveStatusRow {
  plan_run_id: string | null;
  wave_id: string;
  wave_order?: Cell;
  bucket?: string | null;
  wave_state: string | null;
  /** Every active table validated / cleaned / converted_external — counts as validated for bulk. */
  fully_migrated?: Cell;
  open_pre_convert: Cell;
  /** Freeze/stop holds the freeze bracket clears. `open_pre_convert` minus auto and manual is the lease. */
  open_pre_convert_auto?: Cell;
  /** Manual holds (the count already excludes LEASE_OWNERSHIP). */
  open_pre_convert_manual?: Cell;
  /** LEASE_OWNERSHIP actions 03d applied but could not verify (IN_PROGRESS); a re-run closes them. */
  open_pre_convert_lease_unverified?: Cell;
  open_post_convert: Cell;
  open_blocking: Cell;
  open_lease: Cell;
  /** wave_status table-state counts (resume + started) and the one-wave finish columns. */
  total_tables?: Cell;
  dry_run_ok?: Cell;
  converting?: Cell;
  converted?: Cell;
  validated?: Cell;
  cleaned?: Cell;
  converted_external?: Cell;
  /** Tables rolled back through 06 (EXTERNAL again); they need a fresh 03 dry run. */
  rolled_back?: Cell;
  blocked?: Cell;
  dropped?: Cell;
  deferred_post_convert?: Cell;
  open_post_convert_holding?: Cell;
  open_reshare?: Cell;
  open_compat?: Cell;
  optimize_pending?: Cell;
  /** Tables still to convert whose external readers have no decision / need cross-engine ABAC. */
  readers_undecided?: Cell;
  readers_fgac_required?: Cell;
  /** F1 schedule-safety: the wave's rolled-up writer verdict + earliest scheduled write. */
  wave_writer_verdict?: string | null;
  wave_next_scheduled_write_at?: string | null;
}

/** One rollup per parallel batch. Field names mirror the backend dict (snake_case). */
export interface BatchRollup {
  disposition?: 'ACTIVE' | 'REVIEW' | 'UNKNOWN' | 'FINISHED';
  evidence_complete?: boolean;
  plan_finished?: boolean;
  remaining_reasons?: string;
  as_of?: string | null;
  recommended?: boolean;
  next_step?: PublishedStep | null;
  deferred_post_convert?: number;
  /** Observed counts stay visible even when a different action is authorized. */
  observed?: { freeze: number; lease: number; permissions: number; converted: number };
  plan_run_id: string | null;
  batch_id: string;
  batch_order: number;
  parallel_degree: number;
  bucket: string | null;
  member_wave_ids: string[];
  table_count: number;
  size_bytes: number;
  est_copy_min: number;
  max_downtime_min: number;
  ready_count: number;
  total_count: number;
  open_pre_convert: number;
  /** Pre-convert holds the freeze owes (auto + manual; the raw count for a row without the split). */
  open_pre_convert_freeze?: number;
  /** Open LEASE_OWNERSHIP actions over members still to convert — closed by 03d, not the freeze. */
  open_pre_convert_lease?: number;
  /** Of those, the ones 03d applied but could not verify, over members still to convert. */
  open_pre_convert_lease_unverified?: number;
  open_post_convert: number;
  open_blocking: number;
  open_lease: number;
  /** open_lease summed over members that still have tables to convert (drives the lease step). */
  open_lease_to_convert: number;
  /** Tables currently in state CONVERTED (converted, not yet validated), summed over members. */
  converted_unvalidated: number;
  waves_need_freeze: number;
  convert_ready: boolean;
  all_validated: boolean;
  open_freeze: number;
  /** Any member has begun converting (or finished). */
  started: boolean;
  /** Only remaining DRY_RUN_OK work. Interrupted CONVERTING is never an automatic resume. */
  resume_convert: boolean;
  /** Earliest finish step any member owes (only once every member is validated). */
  finish_step: BulkStepValue | null;
  /** Members with rolled-back tables, in member order. Non-empty routes to the dry run. */
  rolled_back_wave_ids?: string[];
  rolled_back_tables?: number;
  /** One `job_03_dry_run` scope per rolled-back schema (deduped; never estate-wide). */
  dry_run_scopes?: DryRunScope[];
  /** External-reader advisory counts summed over members (never a hold). */
  readers_undecided?: number;
  readers_fgac_required?: number;
  readers_attention?: number;
  /** F1: worst (most-restrictive) member writer verdict + the batch's earliest scheduled write. */
  batch_writer_verdict: string;
  batch_next_scheduled_write_at: string | null;
  rollup: BatchRollupState;
}

export type BatchRollupState =
  | 'BLOCKED'
  | 'ROLLED_BACK'
  | 'AWAITING_ACTIONS'
  | 'DONE'
  | 'READY'
  | 'IN_PROGRESS';

/** The `job_03_dry_run` params for one rolled-back wave's schema (backend `dry_run_scopes`). */
export interface DryRunScope {
  wave_id: string;
  catalog_filter: string;
  schema_filter: string;
}

/** The ten bulk steps — string VALUES match the backend `STEP_BULK_*` constants exactly. */
export const BulkStep = {
  DRY_RUN: 'bulk_dry_run',
  FREEZE: 'bulk_freeze',
  LEASE: 'bulk_lease',
  CONVERT: 'bulk_convert',
  VALIDATE: 'bulk_validate',
  UNFREEZE: 'bulk_unfreeze',
  RESHARE: 'bulk_reshare',
  COMPAT: 'bulk_compat',
  OPTIMIZE: 'bulk_optimize',
  DONE: 'bulk_done',
} as const;

export type PublishedStep = (typeof BulkStep)[keyof typeof BulkStep];
// The existing stepper requires a string key. A review marker matches no
// step or button. The actual decision remains null in both adapters.
export type BulkStepValue = PublishedStep | `review:${string}`;

const READY = 'READY';

/** The one-wave finish order, applied to the whole batch (backend `BULK_FINISH_ORDER`). */
export const BULK_FINISH_ORDER: readonly BulkStepValue[] = [
  BulkStep.UNFREEZE,
  BulkStep.RESHARE,
  BulkStep.COMPAT,
  BulkStep.OPTIMIZE,
];

const VERDICT_UNKNOWN = 'UNKNOWN';

/**
 * Writer schedule-safety verdict rank — a byte-for-byte mirror of the backend
 * `job_schedule._VERDICT_RANK` for the displayed worst member. Only the published
 * decision selects a winner. Missing verdicts display as UNKNOWN.
 */
const VERDICT_RANK: Record<string, number> = {
  MUST_STOP: 0,
  WARN_WINDOW: 1,
  UNKNOWN: 2,
  SAFE_NOW: 3,
};

/** Roll member verdicts to the worst (MIN-rank) and the earliest scheduled fire (MIN). */
function waveScheduleSafety(
  members: Array<{ verdict: string | null | undefined; nextAt: string | null | undefined }>,
): { verdict: string; nextAt: string | null } {
  let worstRank: number | null = null;
  let worstVerdict = VERDICT_UNKNOWN;
  let earliest: string | null = null;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const m of members) {
    const raw = String(m.verdict ?? VERDICT_UNKNOWN).trim().toUpperCase();
    const v = typeof VERDICT_RANK[raw] === 'number' ? raw : VERDICT_UNKNOWN;
    const rank = VERDICT_RANK[v] ?? VERDICT_RANK[VERDICT_UNKNOWN];
    if (worstRank === null || rank < worstRank) {
      worstRank = rank;
      worstVerdict = v;
    }
    if (m.nextAt != null) {
      const ms = Date.parse(m.nextAt);
      if (!Number.isNaN(ms) && ms < earliestMs) {
        earliestMs = ms;
        earliest = m.nextAt;
      }
    }
  }
  return { verdict: worstVerdict, nextAt: earliest };
}

/**
 * Coerce a query cell to an int, mirroring the backend `_i` (Python `int()`): null/empty →
 * 0, numeric integer-strings → their int, real numbers → truncated toward zero. A float-
 * string ("3.7") or non-numeric value coerces to 0, matching Python's ValueError → 0 path.
 */
function _i(v: Cell): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : 0;
  const t = String(v).trim();
  return /^[+-]?\d+$/.test(t) ? parseInt(t, 10) : 0;
}

/** A view boolean that may arrive as a real boolean or as a 'true'/'false' string (backend `_truthy`). */
function _b(v: Cell): boolean {
  if (typeof v === 'string') return ['true', '1'].includes(v.trim().toLowerCase());
  return Boolean(v);
}

/**
 * Coerce a query cell to a float, mirroring the backend `float(v or 0.0)` (falsy → 0).
 * Intentionally lenient: malformed input coerces to 0 rather than throwing. Python's
 * `float()` would raise, but the UI must degrade — one bad row must never crash the page.
 */
function _f(v: Cell): number {
  if (!v) return 0;
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Round to 2 decimals with bit-exact parity to Python's `round(x, 2)`.
 *
 * WHY: Python `round()` uses round-half-to-even (banker's rounding) on the value's exact
 * binary magnitude, whereas JS `Math.round`/`toFixed` round half-up/half-away. `toFixed(2)`
 * is correctly rounded on the true value for EVERY case except a value that is exactly
 * halfway at 2 decimals — which in IEEE-754 only happens for odd multiples of 1/8
 * (0.125, 0.375, …), where `toFixed` rounds up but Python rounds to even. We defer to
 * `toFixed` and override just those exact-half doubles to their even neighbor, matching
 * `parallelism.round(est_copy_min, 2)` so the app and the notebook agree to the last cent.
 */
function round2(x: number): number {
  const eighths = x * 8;
  if (Number.isInteger(eighths) && Math.abs(eighths) % 2 === 1) {
    // Exact binary half (x is an odd k/8): scaled-by-100 is an exact `.5`; pick the even side.
    const scaled = x * 100;
    const floor = Math.floor(scaled);
    return (floor % 2 === 0 ? floor : floor + 1) / 100;
  }
  return Number(x.toFixed(2));
}

/**
 * Code-point string comparison matching Python's `str` ordering (used as a sort tiebreak).
 * JS `localeCompare` is locale-sensitive and diverges from Python; plain `<`/`>` compares by
 * code unit, which equals code-point order for the ASCII identifiers used here.
 */
function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Stable join key over `(plan_run_id, wave_id)`. JSON-encodes the raw tuple so `null`/
 * `undefined` (Python `None`) stays DISTINCT from the empty string `''` — Python tuple keys
 * `(None, x)` and `('', x)` are distinct, and this must map them to different buckets too.
 */
function joinKey(planRunId: string | null | undefined, waveId: string | null | undefined): string {
  return JSON.stringify([planRunId ?? null, waveId ?? null]);
}

/** Backend `parallelism._member_to_convert`: READY, or DRY_RUN_OK/CONVERTING rows left. */
function memberToConvert(s: WaveStatusRow): boolean {
  return String(s.wave_state ?? '') === READY || _i(s.dry_run_ok) + _i(s.converting) > 0;
}

/**
 * Backend `parallelism._pre_convert_split`: `[freezeOwed, leaseActions]` for one member. A row
 * without the auto/manual split keeps the legacy reading (everything owes the freeze).
 */
function preConvertSplit(s: WaveStatusRow | undefined): [number, number] {
  const pre = _i(s?.open_pre_convert);
  const auto = s?.open_pre_convert_auto;
  const manual = s?.open_pre_convert_manual;
  if (auto == null && manual == null) return [pre, 0];
  return [_i(auto) + _i(manual), Math.max(0, pre - _i(auto) - _i(manual))];
}

const decisionFields = [
  'batch_order', 'bucket', 'batch_rollup', 'batch_next_step', 'batch_disposition',
  'batch_remaining_reasons', 'batch_evidence_complete', 'batch_plan_finished', 'batch_started',
  'batch_recommended', 'batch_explicit_start', 'batch_open_freeze', 'batch_all_validated',
] as const;

const counts = [
  'total_tables', 'dry_run_ok', 'converting', 'converted', 'validated', 'cleaned', 'converted_external',
  'rolled_back', 'blocked', 'dropped', 'deferred_post_convert', 'open_pre_convert', 'open_pre_convert_auto',
  'open_pre_convert_manual', 'open_pre_convert_lease_unverified', 'open_post_convert', 'open_post_convert_holding',
  'open_reshare', 'open_compat', 'open_blocking', 'open_lease', 'readers_undecided', 'readers_fgac_required',
] as const;
const nonnegative = (v: Cell) => (typeof v === 'number' || (typeof v === 'string' && /^(0|[1-9]\d*)$/.test(v)))
  && Number.isSafeInteger(Number(v)) && Number(v) >= 0;
const flag = (v: Cell) => typeof v === 'boolean' || v === 'true' || v === 'false';
const id = (v: Cell) => typeof v === 'string' && /^[^\s,;]+$/.test(v);
const streaming = (g: BulkGroupRow) => g.bucket === 'streaming' || String(g.conflict_reason).includes('streaming_isolated');
const stepCell = (v: Cell): v is PublishedStep => Object.values(BulkStep).some((step) => step === v);

function validPublication(rows: BulkGroupRow[], status: Map<string, WaveStatusRow>, focus?: string): boolean {
  if (!rows.length || rows.length !== status.size || new Set(rows.map((g) => g.wave_id)).size !== rows.length) return false;
  const first = rows[0];
  const selected = !!focus && rows.every((r) => r.batch_id === focus);
  const byBatch = new Map<string, BulkGroupRow>();
  const sizes = new Map<string, number>();
  for (const g of rows) {
    const s = status.get(joinKey(g.plan_run_id, g.wave_id));
    const head = byBatch.get(g.batch_id);
    const step = g.batch_next_step;
    if (!s || !id(g.plan_run_id) || !id(g.batch_id) || !id(g.wave_id)
      || typeof g.group_key !== 'string' || !dryRunFilters(g.group_key)
      || !['normal','pilot','streaming','share','compat','final_large'].includes(String(g.bucket))
      || g.plan_run_id !== first.plan_run_id || g.batch_decision_version !== 'bulk-v1'
      || typeof g.batch_as_of !== 'string' || !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:/.test(g.batch_as_of)
      || g.batch_as_of !== first.batch_as_of || Number.isNaN(Date.parse(g.batch_as_of))
      || ![g.group_count, g.plan_wave_count, g.table_count, g.parallel_degree, g.batch_order, g.wave_order, g.batch_open_freeze].every(nonnegative)
      || _i(g.group_count) !== _i(g.plan_wave_count) || _i(g.group_count) !== _i(first.group_count)
      || (selected ? _i(g.group_count) < rows.length : _i(g.group_count) !== rows.length)
      || !counts.every((k) => nonnegative(s[k])) || _i(g.table_count) !== _i(s.total_tables) + _i(s.dropped)
      || _i(g.table_count) === 0 || _i(s.open_pre_convert_auto) + _i(s.open_pre_convert_manual)
        + _i(s.open_pre_convert_lease_unverified) > _i(s.open_pre_convert)
      || _i(s.open_compat) + _i(s.open_reshare) > _i(s.open_post_convert_holding)
      || _i(s.open_post_convert_holding) > _i(s.open_post_convert)
      || ![g.blocked_from_parallel, g.batch_started, g.batch_explicit_start, g.batch_all_validated, g.batch_recommended,
        g.batch_plan_finished, g.batch_evidence_complete, s.fully_migrated, s.optimize_pending].every(flag)
      || _b(g.blocked_from_parallel) !== (_i(g.parallel_degree) === 1)
      || (streaming(g) && _i(g.parallel_degree) !== 1)
      || !['READY','DONE','BLOCKED','ROLLED_BACK','IN_PROGRESS','AWAITING_ACTIONS','PLANNED'].includes(String(s.wave_state))
      || !['READY','DONE','BLOCKED','ROLLED_BACK','IN_PROGRESS','AWAITING_ACTIONS'].includes(String(g.batch_rollup))
      || typeof g.batch_remaining_reasons !== 'string'
      || (head && decisionFields.some((key) => g[key] !== head[key]))
      || (step !== null && (!stepCell(step) || !_b(g.batch_evidence_complete) || _i(s.converting) > 0 || g.batch_rollup === 'BLOCKED'))
      || (_b(g.batch_recommended) && (g.batch_disposition !== 'ACTIVE' || _b(g.batch_explicit_start)))
      || _b(g.batch_plan_finished) !== (step === BulkStep.DONE) || (g.batch_rollup === 'DONE') !== (step === BulkStep.DONE)
      || (step === BulkStep.DONE && (!_b(g.batch_all_validated) || _i(g.batch_open_freeze) > 0
        || _i(s.total_tables) !== _i(s.validated) + _i(s.cleaned) + _i(s.converted_external)
        || _i(s.open_post_convert_holding) > 0 || _b(s.optimize_pending)))
      || (streaming(g) && (step === BulkStep.CONVERT || step === BulkStep.FREEZE || step === BulkStep.LEASE)
        && !_b(g.batch_explicit_start))
      || !(step === null ? ['REVIEW', 'UNKNOWN'].includes(String(g.batch_disposition))
        : g.batch_disposition === (step === BulkStep.DONE ? 'FINISHED' : step === BulkStep.DRY_RUN ? 'REVIEW' : 'ACTIVE'))
    ) return false;
    byBatch.set(g.batch_id, g);
    sizes.set(g.batch_id, (sizes.get(g.batch_id) ?? 0) + 1);
  }
  return rows.every((r) => sizes.get(r.batch_id) === _i(r.parallel_degree))
    && [...byBatch.values()].filter((g) => _b(g.batch_recommended)).length <= 1;
}

/**
 * Backend `parallelism.dry_run_filters`: `[catalog_filter, schema_filter]` for one wave's group
 * key — a schema for `catalog.schema`, the catalog (`*`) for a catalog-grain key, and null for a
 * blank key (never an estate-wide dry run).
 */
export function dryRunFilters(groupKey: string | null | undefined): [string, string] | null {
  const gk = String(groupKey ?? '').trim();
  if (!gk) return null;
  const dot = gk.indexOf('.');
  const cat = dot < 0 ? gk : gk.slice(0, dot);
  const sch = dot < 0 ? '' : gk.slice(dot + 1);
  return cat ? [cat, sch || '*'] : null;
}

export function batchReadiness(
  groupRows: BulkGroupRow[],
  waveStatusRows: WaveStatusRow[],
  _openFreezeByBatch?: Record<string, number>,
  focus?: string,
): BatchRollup[] {
  const statusByKey = new Map<string, WaveStatusRow>();
  for (const s of waveStatusRows) {
    statusByKey.set(joinKey(s.plan_run_id, s.wave_id), s);
  }

  const complete = groupRows.length === waveStatusRows.length && validPublication(groupRows, statusByKey, focus);
  const batches = new Map<string, BulkGroupRow[]>();
  for (const g of groupRows) {
    if (_b(g.blocked_from_parallel) && (!streaming(g) ||
      (_b(g.batch_explicit_start) && g.batch_id !== focus))) continue;
    const list = batches.get(g.batch_id);
    if (list) list.push(g);
    else batches.set(g.batch_id, [g]);
  }

  const out: BatchRollup[] = [];
  for (const [batchId, unsorted] of batches) {
    const members = [...unsorted].sort(
      (a, b) => _i(a.wave_order) - _i(b.wave_order) || cmpStr(String(a.wave_id), String(b.wave_id)),
    );
    const head = members[0];

    const memberStates: string[] = [];
    let deferred = 0;
    let openPre = 0;
    let openPost = 0;
    let openBlocking = 0;
    let openLease = 0;
    let openLeaseToConvert = 0;
    let openPreFreeze = 0;
    let openPreLease = 0;
    let openLeaseUnverified = 0;
    let convertedUnvalidated = 0;
    let readersUndecided = 0;
    let readersFgac = 0;
    const rolledBackWaveIds: string[] = [];
    let rolledBackTables = 0;
    const dryRunScopes: DryRunScope[] = [];
    let wavesNeedFreeze = 0;
    let tableCount = 0;
    let sizeBytes = 0;
    let estCopyMin = 0;
    let maxDowntimeMin = 0;
    const schedMembers: Array<{ verdict: string | null | undefined; nextAt: string | null | undefined }> = [];
    for (const g of members) {
      tableCount += _i(g.table_count);
      sizeBytes += _i(g.size_bytes);
      estCopyMin += _f(g.est_copy_min);
      maxDowntimeMin = Math.max(maxDowntimeMin, _f(g.max_downtime_min));
      const s = statusByKey.get(joinKey(g.plan_run_id, g.wave_id));
      memberStates.push(String(s?.wave_state ?? ''));
      deferred += _i(s?.deferred_post_convert);
      const pre = _i(s?.open_pre_convert);
      openPre += pre;
      openPost += _i(s?.open_post_convert);
      openBlocking += _i(s?.open_blocking);
      openLease += _i(s?.open_lease);
      // wave_status already counts only members still to convert (advisory, never a hold).
      readersUndecided += _i(s?.readers_undecided);
      readersFgac += _i(s?.readers_fgac_required);
      const [freezeOwed, leaseActions] = preConvertSplit(s);
      openPreFreeze += freezeOwed;
      if (s && memberToConvert(s)) {
        openLeaseToConvert += _i(s.open_lease);
        openPreLease += leaseActions;
        openLeaseUnverified += _i(s.open_pre_convert_lease_unverified);
      }
      // A rolled-back table is EXTERNAL again and needs a fresh dry run (03 re-selects any
      // ELIGIBLE table) before the batch can convert it.
      const rb = _i(s?.rolled_back);
      if (rb > 0) {
        rolledBackWaveIds.push(g.wave_id);
        rolledBackTables += rb;
        const f = dryRunFilters(g.group_key);
        if (f && !dryRunScopes.some((d) => d.catalog_filter === f[0] && d.schema_filter === f[1])) {
          dryRunScopes.push({ wave_id: g.wave_id, catalog_filter: f[0], schema_filter: f[1] });
        }
      }
      // wave_status.converted counts tables CURRENTLY in state CONVERTED (not yet validated).
      convertedUnvalidated += _i(s?.converted);
      if (freezeOwed > 0) wavesNeedFreeze += 1;
      // F1 schedule-safety rollup: worst member verdict governs, earliest fire is next write.
      schedMembers.push({ verdict: s?.wave_writer_verdict, nextAt: s?.wave_next_scheduled_write_at });
    }
    const sched = waveScheduleSafety(schedMembers);

    const readyCount = memberStates.filter((st) => st === READY).length;
    const totalCount = members.length;
    const step = complete && stepCell(head.batch_next_step) ? head.batch_next_step : null;
    const started = complete && _b(head.batch_started);

    out.push({
      plan_run_id: head.plan_run_id,
      next_step: step,
      disposition: complete ? head.batch_disposition as BatchRollup['disposition'] : 'UNKNOWN',
      evidence_complete: complete && _b(head.batch_evidence_complete),
      plan_finished: complete && _b(head.batch_plan_finished),
      recommended: complete && _b(head.batch_recommended),
      as_of: complete ? String(head.batch_as_of) : null,
      remaining_reasons: complete ? String(head.batch_remaining_reasons) : 'Review incomplete or stale batch evidence.',
      deferred_post_convert: deferred,
      batch_id: batchId,
      batch_order: _i(head.batch_order),
      parallel_degree: _i(head.parallel_degree),
      bucket: head.bucket,
      member_wave_ids: members.map((g) => g.wave_id),
      table_count: tableCount,
      size_bytes: sizeBytes,
      est_copy_min: round2(estCopyMin),
      max_downtime_min: maxDowntimeMin,
      ready_count: complete ? readyCount : 0,
      total_count: totalCount,
      open_pre_convert: openPre,
      observed: { freeze: openPreFreeze, lease: openPreLease, permissions: openLeaseToConvert, converted: convertedUnvalidated },
      // BatchCard's existing gates read these as actionable counts.
      open_pre_convert_freeze: step === BulkStep.FREEZE ? openPreFreeze : 0,
      open_pre_convert_lease: step === BulkStep.LEASE ? openPreLease : 0,
      open_pre_convert_lease_unverified: openLeaseUnverified,
      open_post_convert: openPost,
      open_blocking: openBlocking,
      open_lease: openLease,
      open_lease_to_convert: step === BulkStep.LEASE ? openLeaseToConvert : 0,
      converted_unvalidated: step === BulkStep.VALIDATE ? convertedUnvalidated : 0,
      waves_need_freeze: wavesNeedFreeze,
      convert_ready: step === BulkStep.CONVERT && !started,
      all_validated: step !== null && _b(head.batch_all_validated),
      open_freeze: complete ? _i(head.batch_open_freeze) : 0,
      started,
      resume_convert: step === BulkStep.CONVERT && started,
      finish_step: step && BULK_FINISH_ORDER.includes(step) ? step : null,
      rolled_back_wave_ids: rolledBackWaveIds,
      rolled_back_tables: rolledBackTables,
      dry_run_scopes: step === BulkStep.DRY_RUN ? dryRunScopes : [],
      readers_undecided: readersUndecided,
      readers_fgac_required: readersFgac,
      readers_attention: readersUndecided + readersFgac,
      batch_writer_verdict: sched.verdict,
      batch_next_scheduled_write_at: sched.nextAt,
      rollup: complete ? head.batch_rollup as BatchRollupState : 'BLOCKED',
    });
  }
  out.sort((a, b) => a.batch_order - b.batch_order || cmpStr(a.batch_id, b.batch_id));
  return out;
}

/** Display the published winner first, preserving plan order otherwise. */
export function orderBatchesForRecommendation(rollups: BatchRollup[]): BatchRollup[] {
  const winner = recommendedBatch(rollups);
  return winner ? [winner, ...rollups.filter((r) => r !== winner)] : [...rollups];
}

/** Non-launching review marker for the fixed, non-null stepper interface. */
export function nextBulkStep(batchRollup: BatchRollup): BulkStepValue {
  return batchRollup.evidence_complete && batchRollup.next_step
    ? batchRollup.next_step : `review:${batchRollup.disposition ?? 'UNKNOWN'}`;
}

/**
 * Backend `parallelism.lease_step_note`: why a batch still routes to Authorize after one ran, or
 * null. `03d` leaves a grant it applied but could not verify IN_PROGRESS; a re-run re-reads the
 * permissions and closes it. Only said while Authorize is the next step.
 */
export function leaseStepNote(batchRollup: BatchRollup): string | null {
  const n = _i(batchRollup.open_pre_convert_lease_unverified);
  if (n <= 0 || nextBulkStep(batchRollup) !== BulkStep.LEASE) return null;
  return unverifiedLeaseText(n);
}

const BULK_PRE_CONVERT_STEPS: ReadonlySet<BulkStepValue> = new Set([
  BulkStep.DRY_RUN,
  BulkStep.FREEZE,
  BulkStep.LEASE,
  BulkStep.CONVERT,
]);

/** Backend `parallelism.reader_step_note`: the external-reader warning before a convert, or null. */
export function readerStepNote(batchRollup: BatchRollup): string | null {
  if (!BULK_PRE_CONVERT_STEPS.has(nextBulkStep(batchRollup))) return null;
  return preconvertReaderWarning(_i(batchRollup.readers_undecided), _i(batchRollup.readers_fgac_required)) || null;
}

/** The existing card's note slot also carries non-launching reviews and advisory deferrals. */
export function rolledBackStepNote(batchRollup: BatchRollup): string | null {
  if (batchRollup.next_step === null) return batchRollup.remaining_reasons || 'Review the batch before advancing.';
  if (batchRollup.plan_finished && batchRollup.deferred_post_convert)
    return `Finished with ${batchRollup.deferred_post_convert} deferred advisory action(s).`;
  const ids = (batchRollup.rolled_back_wave_ids ?? []).map(String);
  if (ids.length === 0) return null;
  const one = ids.length === 1;
  return (
    `${ids.join(', ')} ${one ? 'was' : 'were'} rolled back; re-run ` +
    `${one ? 'its dry run' : 'their dry runs'} (job_03_dry_run, one per schema) before ` +
    'this batch can convert again.'
  );
}

/** Display order never selects a substitute when the winner is absent. */
export function recommendedBatch(rollups: BatchRollup[]): BatchRollup | null {
  const selected = rollups.filter((r) => r.recommended === true);
  const [r] = selected;
  return selected.length === 1 && r.disposition === 'ACTIVE' && r.evidence_complete && r.next_step ? r : null;
}
