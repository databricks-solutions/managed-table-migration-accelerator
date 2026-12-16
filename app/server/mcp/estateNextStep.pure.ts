// PURE: no I/O, no zod, no Databricks SDK. A TS mirror of the repo's *.pure.ts convention.
//
// Wraps a `migration_next_actions` row (the conductor's estate-wide recommendation) in the SAME
// structured shape the scoped preflight returns — a one-line `recommendation`, a proposed `next_step`
// (tool + args), the remaining `then` pipeline, and `do_not` caveats — so the model relays it
// verbatim instead of paraphrasing (and truncating) the raw fields. The scope label leads with the
// SCHEMA/WAVE (short) token, never the long catalog prefix, so a client display truncation can never
// hide which schema to act on.

import { readerDoNot, type ConvertImpacts } from './convertImpacts.pure.js';
import { count, reviewId } from './reviewedScope.pure.js';
import { VACUUM_WINDOW_CONFIRMATION } from '../jobs/vacuum-window.pure.js';
import { preconvertReaderWarning } from '../../client/src/lib/compatOpenApis.pure.js';
import { FINISH_ALIASES, FINISH_DO_NOT, finishArgs, finishSelector, matchesCurrentWave, remainingPipeline, type WaveFinishRow } from './finishSteps.pure.js';

type Row = Record<string, unknown>;

export interface Decision {
  disposition: 'NOT_ASSESSED' | 'EMPTY' | 'NEEDS_PLAN' | 'ACTIVE' | 'REVIEW' | 'FINISHED' | 'UNKNOWN';
  scope_key: string;
  snapshot_id: string | null;
  as_of: string | null;
  plan_run_id: string | null;
  evidence_complete: boolean;
  plan_finished: boolean;
  remaining_reasons: string[];
  next_step_kind: string;
}

export interface EstateNextStep extends Decision {
  scope: string;
  pin_applied_scope: string | null;
  focus_pins: string | null;
  /** The existing conductor kind. Only disposition identifies completion. */
  verdict: string;
  recommendation: string;
  next_step: { tool: string; args: Record<string, unknown>; mutating: boolean; reversible: boolean } | null;
  then: string[];
  do_not: string[];
  /** Actionable caveats for the recommended step, derived from the conductor row (may be []). */
  hints: string[];
  /** Enumerated convert blast-radius for the RECOMMENDED scope, reused from the scoped preflight
   *  (present only when the recommended step is gate-adjacent — convert/freeze/authorize). */
  impacts?: ConvertImpacts;
  /** The conductor's own composed directive sentence, verbatim (may be null). */
  directive: string | null;
  /** Copy-pasteable CLI command for the recommended step, verbatim (may be null). */
  exact_command: string | null;
  /** What the conductor expects after this step (verbatim hint; may be null). */
  next_preview: string | null;
  estate: Record<string, string> | null;
  blockers_summary: string | null;
  prev_summary: string | null;
}

// Mirrors backend conductor.STEP_JOB_ALIAS. Kinds absent here are navigate-only (no job to fire):
// 'actions', 'blocked', 'done'. Guarded against the MCP tool table by estateNextStep.pure.test.ts.
// Only a NOT_ASSESSED 'replan' targets FIRST_PROFILE_ALIAS.
export const KIND_TO_ALIAS: Record<string, string> = {
  replan: 'wave_planner',
  prep: 'campaign',
  convert: 'convert',
  validate: 'validate',
  freeze: 'freeze',
  unfreeze: 'unfreeze_verify',
  lease: 'lease_ownership',
  reshare: 'reshare',
  compat: 'enable_compat',
  optimize: 'enable_optimization',
};

/** Mirrors backend conductor.FIRST_PROFILE_JOB_ALIAS. */
export const FIRST_PROFILE_ALIAS = 'profiler';

// Alias -> MCP tool name. Mirrors job-tools.ts TOOL_NAME (guarded by estateNextStep.pure.test.ts).
export const ALIAS_TO_TOOL: Record<string, string> = {
  profiler: 'mtm_run_profiler',
  wave_planner: 'mtm_plan_waves',
  campaign: 'mtm_run_campaign',
  convert: 'mtm_convert',
  validate: 'mtm_validate',
  freeze: 'mtm_freeze',
  unfreeze_verify: 'mtm_unfreeze',
  lease_ownership: 'mtm_authorize_convert',
  reshare: 'mtm_reshare',
  enable_compat: 'mtm_enable_compat',
  enable_optimization: 'mtm_enable_optimization',
};

// Aliases that MUTATE (require confirm=true). Mirrors tiers.ts MUTATING_ALIASES membership for the
// aliases we map here (guarded by estateNextStep.pure.test.ts). profiler/wave_planner/validate are
// read-only.
export const MUTATING_ALIASES = new Set([
  'campaign', 'convert', 'freeze', 'unfreeze_verify', 'lease_ownership', 'reshare', 'enable_compat',
  'enable_optimization',
]);

const VERB: Record<string, string> = {
  replan: 'Re-plan waves',
  prep: 'Run the readiness campaign for',
  validate: 'Validate',
  freeze: 'Freeze compaction, streams & writer jobs for',
  unfreeze: 'Unfreeze and verify',
  lease: 'Authorize the convert identity for',
  reshare: 'Re-share D2D for',
  compat: 'Decide how external readers connect (UC open APIs first, else Compatibility Mode) for',
  optimize: 'Turn on automatic liquid clustering for',
  actions: 'Resolve the open pre/post-convert actions for',
  blocked: 'Resolve the blockers before converting',
  done: 'Nothing to do',
};

const FIRST_PROFILE_VERB = 'Run the profiler first for';
const FIRST_PROFILE_DO_NOT = ['Do NOT plan waves yet — nothing is profiled, so the planner has no tables to group.'];

const DO_NOT_BASE = 'Preserve the suggested scope and stage order; do not invent, reorder, or skip stages.';
const DO_NOT: Record<string, string[]> = {
  convert: ['Conversion is WAVE-ATOMIC; do not try to convert a single table or treat readiness as human confirmation.'],
  prep: ['Do NOT convert yet — the readiness campaign records GO/NO-GO first.'],
  freeze: ['Do NOT convert until the freeze is verified; mtm_freeze records a reversible ledger entry. Ad-hoc writers have no tool — pick an off-peak window.'],
  lease: [
    'Do NOT convert yet \u2014 the convert identity is not authorized for every table (a permission is missing, not checked yet, or granted but not verified). Ownership never changes.',
    'Relay each grant request\u2019s ask_text VERBATIM (mtm_get_convert_permissions, or the preflight impacts.authority); do NOT invent a grantor. Authorize grants only what the convert identity can grant itself.',
  ],
  unfreeze: FINISH_DO_NOT.unfreeze,
  reshare: FINISH_DO_NOT.reshare,
  compat: FINISH_DO_NOT.compat,
  optimize: FINISH_DO_NOT.optimize,
  blocked: ['Do NOT attempt conversion or freeze — clear the blockers in `blockers_summary` first.'],
  done: [],
};

// The linear pipeline (for the remaining `then`): the convert spine, then the finish steps. Mirrors
// conversionPreflight.pure.ts PIPELINE (guarded by conversionPreflight.pure.test.ts).
export const PIPELINE = [
  'mtm_run_profiler', 'mtm_plan_waves', 'mtm_dry_run', 'mtm_freeze', 'mtm_authorize_convert', 'mtm_convert',
  'mtm_validate', 'mtm_unfreeze', 'mtm_reshare', 'mtm_enable_compat', 'mtm_enable_optimization',
];

const str = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return ''; // null/undefined/object — control-table reads are strings, so this is the empty case
};
const truthy = (v: unknown): boolean => str(v).toLowerCase() === 'true';

function reasonsFrom(value: unknown): string[] | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every((s: unknown): s is string =>
      typeof s === 'string' && /^[A-Z][A-Z0-9_]*$/.test(s))) return parsed;
  } catch { /* old or damaged publication */ }
  return null;
}

const activeReason: Record<string, string> = {
  unfreeze: 'PENDING_RESTART', validate: 'VALIDATION', lease: 'AUTHORIZE',
};
const booleanField = (v: unknown) => v === true || v === false || v === 'true' || v === 'false';
const timestamp = (v: unknown): v is string => typeof v === 'string'
  && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d/.test(v) && Number.isFinite(Date.parse(v));

// focus.scope_status is a cross-check, not authority to pick a different step.
function matchesScopeStatus(kind: string, status: unknown): boolean {
  if (kind === 'done') return status === 'DONE';
  if (kind === 'replan') return status === 'NEEDS_REPLAN';
  if (kind === 'blocked') return status === 'BLOCKED' || status === 'HELD_ELSEWHERE' || status === 'ROLLED_BACK';
  return status === 'ACTIVE';
}

/** Validate the publication contract, never infer a decision from counts or wave_state.
 * The raw timestamp (including micros) is the join key. */
export function decisionFor(row: Row | undefined, scope: string): Decision | null {
  if (!row || row.scope_key !== scope || !reviewId(row.snapshot_id)
    || !timestamp(row.as_of)
    || (row.evidence_complete !== true && row.evidence_complete !== 'true')
    || (row.plan_run_id !== null && !reviewId(row.plan_run_id))
    || !booleanField(row.plan_finished)
    || (row.resume_needed !== false && row.resume_needed !== 'false')
    || ('plan_stale_waves' in row && count(row.plan_stale_waves) !== 0)) return null;
  const reasons = reasonsFrom(row.remaining_reasons);
  if (!reasons || reasons.includes('INCOMPLETE_EVIDENCE') || reasons.includes('STALE_MEMBERSHIP')) return null;
  const { disposition, next_step_kind: kind, next_wave_id: wave, next_group_key: group, plan_run_id: plan } = row;
  const finished = truthy(row.plan_finished);
  if (typeof kind !== 'string' || (finished && !plan)) return null;
  if (scope !== '*' && !matchesScopeStatus(kind, row.scope_status)) return null;
  if (wave == null) {
    if (group != null || row.next_selector != null || row.next_bucket != null || row.pin_applied_scope != null) return null;
  } else if (!reviewId(wave) || !plan || !reviewId(group) || !/^[^.*?%]+(?:\.[^.*?%]+)?$/.test(group)
    || !reviewId(row.next_bucket)
    || row.next_selector !== group || (scope !== '*' && group !== scope)
    || (row.pin_applied_scope != null && row.pin_applied_scope !== group)) return null;
  if ((disposition === 'NOT_ASSESSED' || disposition === 'EMPTY') && 'estate_discovered_tables' in row
    && count(row.estate_discovered_tables) !== 0) return null;
  const alias = disposition === 'NOT_ASSESSED' ? FIRST_PROFILE_ALIAS : KIND_TO_ALIAS[kind] ?? null;
  if (row.next_job_alias !== alias) return null;
  switch (disposition) {
    case 'ACTIVE':
      if (typeof alias !== 'string' || kind === 'replan' || !wave || finished
        || !reasons.includes(activeReason[kind] ?? kind.toUpperCase())) return null;
      break;
    case 'NOT_ASSESSED':
      if (kind !== 'replan' || plan || wave || reasons.length !== 1 || reasons[0] !== 'NOT_ASSESSED') return null;
      break;
    case 'NEEDS_PLAN':
      if (kind !== 'replan' || wave || !reasons.includes('UNPLANNED')) return null;
      break;
    case 'REVIEW':
      if ((kind !== 'blocked' && kind !== 'actions') || !reasons.length) return null;
      break;
    case 'FINISHED':
    case 'EMPTY':
      if (kind !== 'done' || wave || reasons.length || (disposition === 'FINISHED' && !finished)) return null;
      if (['estate_remaining_tables', 'estate_blocked_tables', 'estate_ineligible_tables', 'estate_converted',
        'held_streaming_waves', 'rolled_back_waves', 'held_review_tables', 'held_blocked_tables', 'unplanned_tables']
        .some((field) => field in row && count(row[field]) !== 0)) return null;
      break;
    default: return null;
  }
  return {
    disposition, scope_key: scope, snapshot_id: row.snapshot_id, as_of: row.as_of, plan_run_id: plan,
    evidence_complete: true, plan_finished: finished, remaining_reasons: reasons, next_step_kind: kind,
  };
}

export function unknownRecommendation(scope = '*', row?: Row): EstateNextStep {
  const published = row?.disposition === 'UNKNOWN' && row.scope_key === scope && reviewId(row.snapshot_id) && timestamp(row.as_of);
  return {
    scope: scope === '*' ? 'estate' : scope, scope_key: scope, disposition: 'UNKNOWN',
    verdict: 'blocked', next_step_kind: 'blocked', evidence_complete: false, plan_finished: false,
    snapshot_id: published ? str(row.snapshot_id) : null, as_of: published ? str(row.as_of) : null,
    plan_run_id: published && reviewId(row.plan_run_id) ? row.plan_run_id : null,
    remaining_reasons: (published && reasonsFrom(row.remaining_reasons)) || ['INCOMPLETE_EVIDENCE'],
    recommendation: 'Recommendation unknown. Inspect incomplete or stale evidence and refresh with mtm_recompute_next_step.',
    next_step: null, then: [], do_not: ['Do not launch or retry a stage from this snapshot.'],
    hints: [], directive: null, exact_command: null, next_preview: null,
    estate: null, blockers_summary: null, prev_summary: null, pin_applied_scope: null, focus_pins: null,
  };
}

/** Lead with the schema (or wave) token so a truncated long catalog can never hide the target. */
function scopeLabel(selector: string, waveId: string): string {
  const parts = selector.split('.').filter(Boolean);
  if (parts.length >= 2) return `${parts.slice(1).join('.')} (catalog ${parts[0]})`;
  if (selector) return selector;
  if (waveId) return `wave ${waveId}`;
  return 'the recommended scope';
}

/** A conductor row can suggest other stages, but cannot supply reviewed conversion arguments. */
function argsFor(alias: string, selector: string, waveId: string, planRunId: string): Record<string, unknown> | null {
  if (FINISH_ALIASES.has(alias)) return finishArgs(alias, finishSelector(planRunId, waveId, selector));
  const args: Record<string, unknown> = {};
  const dot = selector.indexOf('.');
  const catalog = dot > 0 ? selector.slice(0, dot) : selector;
  const schema = dot > 0 ? selector.slice(dot + 1) : '';
  switch (alias) {
    case 'profiler': // profiles the configured scope; no selector
    case 'wave_planner':
      return args; // regenerates the whole plan; no selector
    case 'lease_ownership':
    case 'freeze':
      return { ...finishSelector(planRunId, waveId, selector), confirm_execute: true };
    case 'validate':
      // job_05 scopes by catalog_filter + schema_filter globs, NOT target_schema.
      if (catalog) args.catalog_filter = catalog;
      if (schema) args.schema_filter = schema;
      return args;
    case 'campaign':
      return schema ? { target_schema: selector } : null;
    default:
      return null;
  }
}

function collectEstate(row: Record<string, unknown>): Record<string, string> {
  const keys = [
    'estate_total_tables', 'estate_migrated_tables', 'estate_converted', 'estate_validated_tables',
    'estate_remaining_tables', 'estate_blocked_tables', 'estate_discovered_tables',
    'estate_ineligible_tables', 'estate_open_pre_convert', 'estate_total_schemas',
    'estate_pct_migrated', 'estate_pct_validated', 'schemas_done', 'schemas_in_progress', 'schemas_blocked',
  ];
  const out: Record<string, string> = {};
  for (const k of keys) if (row[k] != null) out[k] = str(row[k]);
  return out;
}

/** Conductor kinds where the convert blast-radius enumeration is meaningful (gate-adjacent). */
export const IMPACTS_KINDS = new Set(['convert', 'freeze', 'lease']);

/** The scope to fetch scoped impacts for, or null when the recommendation isn't gate-adjacent. */
export function estateImpactsScope(row: Record<string, unknown> | undefined): string | null {
  const decision = decisionFor(row, '*');
  return row && decision?.disposition === 'ACTIVE' && IMPACTS_KINDS.has(decision.next_step_kind)
    ? `wave:${str(row.next_wave_id)}` : null;
}

/** Conductor kinds that still lead to a convert: the pre-convert reader warning applies. */
export const READER_WARNING_KINDS = new Set(['prep', 'freeze', 'lease', 'convert']);

/** External-reader counts for the recommended scope: the scoped impacts when fetched, else the
 *  row's wave_status counts (`readers_undecided` / `readers_fgac_required`) when present. */
export function estateReaderCounts(
  row: Record<string, unknown>,
  impacts?: ConvertImpacts,
): { undecided: number; fgacRequired: number } {
  const readers = impacts?.external_readers;
  if (readers) return { undecided: readers.undecided.length, fgacRequired: readers.fgac_required.length };
  const n = (v: unknown) => {
    const x = Number(str(v));
    return Number.isFinite(x) && x > 0 ? x : 0;
  };
  return { undecided: n(row.readers_undecided), fgacRequired: n(row.readers_fgac_required) };
}

/** Actionable next-step caveats derived purely from the conductor row (order = priority). */
export function buildEstateHints(row: Record<string, unknown>, impacts?: ConvertImpacts): string[] {
  const hints: string[] = [];
  const kind = str(row.next_step_kind);
  if (READER_WARNING_KINDS.has(kind)) {
    const r = estateReaderCounts(row, impacts);
    const warning = preconvertReaderWarning(r.undecided, r.fgacRequired);
    if (warning) hints.push(`Before converting: ${warning}`);
  }
  if (KIND_TO_ALIAS[kind] === 'convert') hints.push(VACUUM_WINDOW_CONFIRMATION);
  const openPre = Number(str(row.estate_open_pre_convert));
  if (Number.isFinite(openPre) && openPre > 0)
    hints.push(`${openPre} open pre-convert action(s) must be cleared (freeze / authorize) before converting.`);
  if (truthy(row.resume_needed))
    hints.push('A conversion is in flight — review its status with mtm_get_run_status before considering another launch.');
  const belowFloor = Number(str(row.below_floor_consumers));
  if (Number.isFinite(belowFloor) && belowFloor > 0)
    hints.push(`${belowFloor} consumer(s) are below the DBR 15.4 floor — verify reader/writer runtimes first.`);
  if (truthy(row.readiness_evaluated) && str(row.min_slack_min) !== '')
    hints.push(`Writer-schedule slack for the ready set is ~${str(row.min_slack_min)} min — convert in an off-peak window to avoid racing a scheduled write.`);
  if (truthy(row.needs_streaming_restart))
    hints.push('Post-convert: streaming jobs touching these tables must be restarted.');
  if (truthy(row.needs_reshare))
    hints.push('Post-convert: Databricks-to-Databricks shares must be re-shared (recipients are not auto-updated).');
  if (truthy(row.needs_compat))
    hints.push('Post-convert: move external readers to the UC open APIs; Compatibility Mode (a human storage decision) only for a reader that cannot.');
  return hints;
}

/** The estate and focus rows have the same decision contract. A live wave is
 * supplied by MCP for active decisions; a failed read must not widen the pin. */
export function buildEstateNextStep(
  row: Row | undefined,
  opts?: {
    impacts?: ConvertImpacts;
    wave?: WaveFinishRow | null;
    scope?: string;
  },
): EstateNextStep {
  const scope = opts?.scope ?? '*';
  const decision = decisionFor(row, scope);
  if (!row || !decision || (decision.disposition === 'ACTIVE' && opts?.wave !== undefined
    && !matchesCurrentWave(row, opts.wave))) return unknownRecommendation(scope, row);

  const kind = decision.next_step_kind;
  const selector = str(row.next_selector);
  const waveId = str(row.next_wave_id);
  const planRunId = str(row.plan_run_id);
  const directive = str(row.directive) || null;
  const exactCommand = str(row.exact_command) || null;
  const nextPreview = str(row.next_next_preview) || null;
  const reversible = truthy(row.reversible);

  const firstProfile = decision.disposition === 'NOT_ASSESSED';
  const alias = str(row.next_job_alias);
  const tool = alias ? ALIAS_TO_TOOL[alias] : undefined;
  const mutating = alias ? MUTATING_ALIASES.has(alias) : false;

  let next_step: EstateNextStep['next_step'] = null;
  let recommendation: string;
  const verb = firstProfile ? FIRST_PROFILE_VERB : (VERB[kind] ?? 'Next step for');

  const args = tool && alias ? argsFor(alias, selector, waveId, planRunId) : null;
  if (alias === 'convert') {
    const target = `wave:${waveId}`;
    next_step = { tool: 'mtm_conversion_preflight', args: { target }, mutating: false, reversible: false };
    recommendation = `Review ${scopeLabel(selector, waveId)} with mtm_conversion_preflight(${JSON.stringify({ target })}). ` +
      'Check the current plan, wave and exact tables with the operator. This recommendation is not approval to convert.';
  } else if (tool && args) {
    next_step = { tool, args, mutating, reversible };
    const label = kind === 'replan' ? 'the configured scope' : scopeLabel(selector, waveId);
    const approval = mutating ? ' after explicit approval with confirm=true' : firstProfile ? ' after explicit approval with confirm_estate=true' : '';
    const action = `call ${tool}(${JSON.stringify(args)})${approval}`;
    const kindClause = mutating ? 'MUTATING' : 'non-mutating';
    const downtime = str(row.max_downtime_min);
    const warehouse = str(row.recommended_warehouse);
    const etaClause = downtime ? ` ~${downtime} min downtime${warehouse ? ` on ${warehouse}` : ''}.` : '';
    const revClause = reversible ? ' Reversible within 14 days.' : '';
    const remaining = str(row.estate_remaining_tables) || str(row.remaining_tables);
    const remClause = remaining ? ` ${remaining} tables remaining in scope.` : '';
    recommendation = `Recommended next step: ${verb} ${label} — ${action} (${kindClause}).${etaClause}${revClause}${remClause}`;
  } else if (directive) {
    // Includes held-only review, interrupted work, verified completion and empty assessments.
    recommendation = directive;
  } else if (kind === 'done') {
    recommendation = decision.disposition === 'EMPTY' ? 'The assessment found no active tables.' : 'No outstanding migration or restart work.';
  } else {
    recommendation = `Review remaining work: ${decision.remaining_reasons.join(', ')}.`;
  }

  const then = next_step && opts?.wave && !decision.remaining_reasons.some((r) => ['BLOCKED', 'RECOVERY', 'ROLLED_BACK'].includes(r))
    ? remainingPipeline(PIPELINE, next_step.tool, opts.wave) : [];
  const readers = estateReaderCounts(row, opts?.impacts);
  const readerCaveat = READER_WARNING_KINDS.has(kind) ? readerDoNot(readers.undecided, readers.fgacRequired) : [];

  const out: EstateNextStep = {
    ...decision,
    scope: scope === '*' ? 'estate' : scope,
    pin_applied_scope: str(row.pin_applied_scope) || null,
    focus_pins: str(row.focus_pins) || null,
    verdict: kind,
    recommendation,
    next_step,
    then,
    do_not: [DO_NOT_BASE, ...(firstProfile ? FIRST_PROFILE_DO_NOT : (DO_NOT[kind] ?? [])), ...readerCaveat],
    hints: buildEstateHints(row, opts?.impacts),
    directive: alias === 'convert' ? null : directive,
    exact_command: next_step && alias !== 'convert' && !mutating ? exactCommand : null,
    next_preview: next_step && alias !== 'convert' ? nextPreview : null,
    estate: collectEstate(row),
    blockers_summary: str(row.blockers_summary) || null,
    prev_summary: str(row.prev_summary) || null,
  };
  if (opts?.impacts) out.impacts = opts.impacts;
  return out;
}
