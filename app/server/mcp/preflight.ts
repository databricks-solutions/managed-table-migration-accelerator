// app/server/mcp/preflight.ts
import { z } from 'zod';
import { isToConvert } from '../../client/src/lib/convertAuthority.pure.js';
import { supportsReviewedJob } from '../jobs/review-capability.js';
import { MAX_REVIEW_ROWS, MAX_ROWS, runControlQuery } from './read-query.js';
import { count, reviewId, reviewWave } from './reviewedScope.pure.js';
import {
  buildPreflightOutput,
  conversionPreflight,
  MIGRATED_STATES,
  type PreflightBlocker,
  type PreflightInput,
  type PreflightOutput,
  type PreflightVerdict,
  type PreflightWriter,
} from './conversionPreflight.pure.js';
import { buildAuthorityImpact, checkedAuthority, countUnverifiedLeases, type CoverageState } from './convertImpacts.pure.js';
import { currentWaveEvidence, matchesCurrentWave, pickWaveRow, type WaveFinishRow } from './finishSteps.pure.js';
import { focusBlock, readScopedPublication, type FocusBlock } from './focusNextStep.pure.js';

export const PREFLIGHT_TOOL_NAME = 'mtm_conversion_preflight';
export const PREFLIGHT_DESCRIPTION =
  'THE FIRST MOVE for any convert request, and the tool to call for "what next / how do I proceed" ' +
  'about a specific schema or table. Pass the scope as `target` (a catalog.schema, a ' +
  'catalog.schema.table, or a `wave:<id>` token for an exact wave); `scope`, `schema`, and `table` ' +
  'are accepted aliases. Returns the ordered, ' +
  'gated path to convert it safely — current state, wave blast radius, what is missing, a one-line ' +
  '`recommendation`, the proposed `next_step` (tool + args), the remaining `then` pipeline, and `do_not` ' +
  'caveats — or explains why the request is unsupported. Review the full members and actionable_members; ' +
  'echo the exact wave_ids, expected_plan_run_id and expected_scope_digest unchanged. ' +
  'A partial target needs a separate wave:<id> review. Conversion args omit confirm_vacuum_window: ' +
  'ask for fresh human confirmation before every submission. Relay `recommendation`, `next_step`, `then`, ' +
  'and `do_not` verbatim; never invent or reorder stages. Read-only; triggers nothing. ' +
  'The result also includes an `impacts` block: `impacts.authority` names the tables the convert ' +
  'identity is not yet authorized to convert, each grant request with its `ask_text` (who can grant ' +
  'it \u2014 relay verbatim), whether Authorize can close the gap itself, and a grant script; exactly which compaction actors, streams, ' +
  'and writer jobs a freeze will pause/stop, and the post-convert follow-ups (stream restart / D2D ' +
  're-share / Compatibility Mode). It is advisory — the coverage gates remain the authority.';
export const PREFLIGHT_ARGS = z
  .object({
    target: z.string().optional().describe('PRIMARY arg — a table full_name (catalog.schema.table), a catalog.schema, or a `wave:<id>` token (exact wave scope).'),
    scope: z.string().optional().describe('Alias for `target`.'),
    schema: z.string().optional().describe('Alias for `target` (a catalog.schema).'),
    table: z.string().optional().describe('Alias for `target` (a catalog.schema.table).'),
  })
  .strict()
  .refine((d) => Object.values(d).filter((v) => v !== undefined).length === 1 && Boolean(resolvePreflightTarget(d)), {
    message: 'Provide exactly one target (catalog.schema, catalog.schema.table or wave:<id>). Aliases: scope / schema / table.',
  });

/** The job the preview is for: the one-wave gate (`convert`, job_04) or Bulk Convert
 *  (`bulk_convert`, job_11). Both deploy with the same run_as, so both read the same stored
 *  convert_authority verdicts; the value is validated and kept for the route's contract. */
export type PreflightConvertAlias = 'convert' | 'bulk_convert';

/** The `for` query value of GET /api/convert/preflight. Absent/blank/`convert` → 'convert';
 *  `bulk_convert` → 'bulk_convert'; anything else (incl. a repeated param) → null, a 400. */
export function preflightConvertAlias(v: unknown): PreflightConvertAlias | null {
  if (v === undefined) return 'convert';
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t === '' || t === 'convert') return 'convert';
  if (t === 'bulk_convert') return 'bulk_convert';
  return null;
}

/** Pick the target from the canonical field or any accepted alias (pure). */
export function resolvePreflightTarget(d: { target?: string; scope?: string; schema?: string; table?: string }): string {
  return (d.target ?? d.scope ?? d.schema ?? d.table ?? '').trim();
}

const NOTE_NO_MANAGED_LOCATION = 'no_managed_location';
const NOTE_MANAGED_LOCATION_UNRESOLVED = 'managed_location_unresolved';
const DONE_STATES = new Set(['VALIDATED', 'CLEANED', 'CONVERTED_EXTERNAL']);
const PENDING_STATES = new Set(['DRY_RUN_OK', 'CONVERTING']);
const HARD_ELIGIBILITY = new Set(['BLOCKED', 'NEEDS_REVIEW']);
const INCOMPLETE_WAVE = 'The current plan and wave membership could not be confirmed. Inspect the plan and refresh the full wave.';
const UNVERIFIED_JOB = 'The deployed job could not be verified for reviewed conversion. Check its version and refresh.';
type Row = Record<string, unknown>;
const str = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return ''; // null/undefined/object — control-table reads are strings, so this is the empty case
};
const truthy = (v: unknown): boolean => str(v).toLowerCase() === 'true';

/**
 * The wave a scope's pre-convert reads pin to (pure): the lowest wave_order wave with a pending
 * member (DRY_RUN_OK or interrupted CONVERTING), else the lowest with an
 * unmigrated member, else the lowest-ordered wave. A missing wave_order sorts last; ties break on
 * wave_id. A multi-wave schema therefore reads the wave still to convert, not the first by name,
 * and never a rolled-back wave that needs a dry run while a later sibling is ready.
 */
export function activeScopeWaveId(scopeRows: Row[]): string | null {
  const order = (r: Row): number => {
    const raw = str(r.wave_order);
    const n = Number(raw);
    return raw !== '' && Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
  };
  const planned = scopeRows.filter((r) => str(r.wave_id) !== '');
  if (planned.length === 0) return null;
  const runnable = planned.filter((r) => PENDING_STATES.has(str(r.state)));
  const pending = planned.filter((r) => !MIGRATED_STATES.has(str(r.state)));
  const pool = runnable.length > 0 ? runnable : pending.length > 0 ? pending : planned;
  const best = pool.reduce((a, b) =>
    order(b) < order(a) || (order(b) === order(a) && str(b.wave_id) < str(a.wave_id)) ? b : a);
  return str(best.wave_id);
}

/**
 * The tables whose unverified grants count toward the verdict (pure): the scope's members in the
 * pinned wave, the same wave the permission gap and the Authorize next_step use. Without a wave, the scope.
 */
export function leaseCountScope(scopeRows: Row[], waveId: string | null): Set<string> {
  const rows = waveId ? scopeRows.filter((r) => str(r.wave_id) === waveId) : scopeRows;
  return new Set(rows.map((r) => str(r.full_name)).filter(Boolean));
}

/**
 * Split the target into a table, schema, or wave scope (pure). A `wave:<id>` token pins the
 * preflight to EXACTLY that wave (filtered on wave_plan.wave_id) — no schema→wave first-match, so
 * a wave-scoped caller in a multi-wave schema never mis-resolves.
 */
export function resolveTarget(target: string): { resolvedAs: 'table' | 'schema' | 'wave' | 'unsupported'; fullName: string; catalog: string; schema: string; waveId: string } {
  const t = target.trim();
  if (!t || t === '*' || t.toLowerCase() === 'everything' || t.toLowerCase() === 'all') {
    return { resolvedAs: 'unsupported', fullName: '', catalog: '', schema: '', waveId: '' };
  }
  const waveMatch = /^wave:(.+)$/i.exec(t);
  if (waveMatch) {
    const waveId = waveMatch[1].trim();
    return reviewId(waveId)
      ? { resolvedAs: 'wave', fullName: '', catalog: '', schema: '', waveId }
      : { resolvedAs: 'unsupported', fullName: '', catalog: '', schema: '', waveId: '' };
  }
  const parts = t.split('.');
  if (parts.length === 3 && parts.every(Boolean)) return { resolvedAs: 'table', fullName: t, catalog: parts[0], schema: parts[1], waveId: '' };
  if (parts.length === 2 && parts.every(Boolean)) return { resolvedAs: 'schema', fullName: '', catalog: parts[0], schema: parts[1], waveId: '' };
  return { resolvedAs: 'unsupported', fullName: '', catalog: '', schema: '', waveId: '' };
}

const nonblank = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

function scopePlanRunId(scopeRows: Row[]): string | null {
  const plan = scopeRows[0]?.plan_run_id;
  return reviewId(plan) && scopeRows.every((r) => r.plan_run_id === plan
    && (!('current_plan_run_id' in r) || r.current_plan_run_id === plan)) ? plan : null;
}

/** preflight_scope counts joined members. Only wave_plan_status also checks
 * declared counts, aliases outside the pin and the plan's exact inventory.
 * The reads are independent: compare the entire roster, not just targets. */
function matchesWaveStatus(rows: Row[] | null, members: Row[], unverifiedLeases: number): boolean {
  if (rows?.length !== 1 || !members.length) return false;
  const wave = rows[0];
  if (wave.plan_run_id !== members[0].plan_run_id || wave.wave_id !== members[0].wave_id
    || (wave.membership_complete !== true && wave.membership_complete !== 'true')
    || (wave.plan_stale !== false && wave.plan_stale !== 'false') || count(wave.flags_outranking) !== 0
    || count(wave.claimed) !== 0 || count(wave.rolling_back) !== 0) return false;

  const schemas = new Set<string>();
  const states = new Map<string, number>();
  // An unprojected field conveys no order. A projected SQL NULL is invalid.
  const orders = new Set<number | null>();
  if (wave.wave_order !== undefined) orders.add(count(wave.wave_order));
  for (const m of members) {
    if (m.operation_id !== null || m.state === 'ROLLING_BACK') return false;
    const [catalog, schema] = str(m.full_name).split('.');
    const key = `${catalog}.${schema}`;
    if (m.bucket !== wave.bucket || (wave.group_key !== catalog && wave.group_key !== key)) return false;
    schemas.add(schema);
    if (m.wave_order !== undefined) orders.add(count(m.wave_order));
    const state = str(m.state);
    states.set(state, (states.get(state) ?? 0) + 1);
  }
  const n = (state: string) => states.get(state) ?? 0;
  const total = members.length - n('DROPPED');
  const done = n('VALIDATED') + n('CONVERTED_EXTERNAL') + n('CLEANED');
  const remaining = total - done - n('CONVERTED');
  const finished = total > 0 && total === done;
  if (orders.has(null) || orders.size > 1 || count(wave.schema_count) !== schemas.size
    || !nonblank(wave.wave_schema) || !schemas.has(wave.wave_schema)
    || count(wave.total_tables) !== total || count(wave.remaining_tables) !== remaining
    || (wave.fully_migrated !== finished && wave.fully_migrated !== String(finished))
    || ['dropped', 'dry_run_ok', 'converting', 'converted', 'converted_external', 'validated', 'cleaned', 'blocked', 'rolled_back']
      .some((field) => count(wave[field]) !== n(field.toUpperCase()))) return false;
  // A matching interrupted roster is inspectable, never actionable. Finish
  // decisions still require the separate conductor publication below.
  if (n('CONVERTING')) return wave.wave_state === 'IN_PROGRESS';
  if (!currentWaveEvidence(wave)) return false;
  if (finished) return wave.wave_state === 'DONE' || wave.wave_state === 'AWAITING_ACTIONS';
  // Only the unverified lease count has a corresponding permission gate.
  // AWAITING_ACTIONS can also include non-blocking advisories.
  if (n('DRY_RUN_OK') && wave.open_pre_convert_lease_unverified != null
    && count(wave.open_pre_convert_lease_unverified) !== unverifiedLeases) return false;
  if (n('BLOCKED') && !n('CONVERTED') && !n('CONVERTED_EXTERNAL')) return wave.wave_state === 'BLOCKED';
  if (done + n('CONVERTED') > 0) return wave.wave_state === 'IN_PROGRESS';
  if (n('DRY_RUN_OK')) {
    const open = count(wave.open_pre_convert);
    return open !== null && wave.wave_state === (open > 0 ? 'AWAITING_ACTIONS' : 'READY');
  }
  return total > 0 && wave.wave_state === (n('ROLLED_BACK') === total ? 'ROLLED_BACK' : 'PLANNED');
}

/** Point-in-time advice, never a run receipt. wave_gate_latest.sql chooses one row per
 * check (a current-cycle execution PASS, else the newest check). If rows still coexist
 * (malformed input), stay conservative and prefer execution even when a preview is newer. Choose the observation BEFORE interpreting its verdict: UNKNOWN or
 * malformed evidence must not expose an older PASS. */
function coverageOf(gateRows: Row[], planRunId: string | null, waveId: string | null, kind: string):
  { state: CoverageState; source: string | null } {
  const unknown = { state: null, source: null };
  if (!planRunId || !waveId?.trim()) return unknown;
  const wave = gateRows.filter((r) => r.plan_run_id === planRunId && r.wave_id === waveId);
  const matches = wave.filter((r) => r.gate_kind === kind);
  const execution = matches.filter((r) => r.source === '04_convert');
  const candidates = execution.length ? execution : matches;
  let latest: Row | undefined;
  let time = -Infinity;
  for (const row of candidates) {
    const at = Date.parse(str(row.evaluated_at));
    if (!Number.isFinite(at) || !nonblank(row.evaluation_id)) return unknown;
    if (at > time || (at === time && row.evaluation_id > str(latest?.evaluation_id))) {
      latest = row;
      time = at;
    }
  }
  if (!latest) return unknown;
  const { source, verdict, passed, item_count, job_run_id, notes, evaluation_id } = latest;
  if (source !== '04_convert' && source !== '03_dry_run' && source !== '03c_freeze') return unknown;
  // A proven gap survives a partial read. Legacy failed reads could write PASS
  // with a degradation note; only an explicit, consistent clean result qualifies.
  if (verdict === 'FAIL' && (passed === false || passed === 'false')) return { state: 'UNVERIFIED', source };
  if (verdict === 'PASS' && (passed === true || passed === 'true') && (item_count === 0 || item_count === '0')
    && notes == null && (source !== '04_convert' || nonblank(job_run_id))
    && wave.filter((r) => r.evaluation_id === evaluation_id).length === 1) return { state: 'VERIFIED', source };
  return { state: null, source };
}

/** 04 can refuse an ELIGIBLE member. Only a current hold makes retained CSV
 * codes active: dry run can restore DRY_RUN_OK without clearing other stages' history. */
function blockerEvidence(scopeRows: Row[], blockerRows: Row[], planRunId: string | null, waveId: string | null) {
  const members = waveId ? scopeRows.filter((r) => r.wave_id === waveId) : scopeRows;
  const names = new Set(members.map((r) => r.full_name).filter(nonblank));
  const assessments = blockerRows.filter((r) => nonblank(r.full_name) && names.has(r.full_name));
  const refused = new Set(members.filter((r) => r.state === 'BLOCKED').map((r) => r.full_name));
  const held = (r: Row) => HARD_ELIGIBILITY.has(str(r.eligibility));
  const hasHardBlocker = refused.size > 0 || members.some(held) || assessments.some(held);
  // Never attribute a stale generation's reasons to a reused wave ID.
  if (!planRunId || !waveId) return { blockers: [], hasHardBlocker, refusalReasons: waveId && refused.size ? [] : undefined };

  const byReason = new Map<string, PreflightBlocker>();
  function add(full_name: unknown, code: unknown, statement?: unknown) {
    if (!nonblank(full_name) || !nonblank(code)) return;
    const blocker_code = code.trim();
    const key = JSON.stringify([full_name, blocker_code]);
    const prior = byReason.get(key);
    if (!prior || (!prior.remediation_statement && nonblank(statement))) {
      byReason.set(key, { full_name, blocker_code, remediation_statement: nonblank(statement) ? statement : null });
    }
  }
  for (const r of members) {
    if (!nonblank(r.blockers) || (r.state !== 'BLOCKED' && !held(r))) continue;
    for (const code of r.blockers.split(',')) add(r.full_name, code);
  }
  for (const r of assessments) add(r.full_name, r.blocker_code, r.remediation_statement);
  const blockers = [...byReason.values()];
  const reasons = blockers.filter((b) => refused.has(b.full_name)).map((b) => b.blocker_code);
  return { blockers, hasHardBlocker, refusalReasons: refused.size ? [...new Set(reasons)] : undefined };
}

/** Map the five reads into the pure classifier input (pure). `authorityRows` are the pinned
 *  wave's convert_authority_for_wave rows (every member still to convert, verdict or none). */
export function rowsToPreflightInput(
  resolvedAs: 'table' | 'schema' | 'wave' | 'unsupported',
  scopeRows: Row[],
  gateRows: Row[],
  authorityRows: Row[],
  blockerRows: Row[],
): PreflightInput & { blockers: PreflightBlocker[] } {
  const discovered = scopeRows.length > 0;
  // DROPPED members stay in the reviewed membership and digest (callers keep scopeRows),
  // but, as in wave_status totals, they are not remaining work: progress reads active rows.
  const active = scopeRows.filter((r) => r.state !== 'DROPPED');
  const states = [...new Set(active.map((r) => str(r.state)).filter(Boolean))];
  const eligibilities = [...new Set(scopeRows.map((r) => str(r.eligibility)).filter(Boolean))];
  // A row is "assessed" once the profiler stamped an eligibility verdict; state stays DISCOVERED.
  // Only active rows can need the profiler or the planner; a dropped row may never be re-stamped.
  const unassessedCount = active.filter((r) => !str(r.eligibility)).length;
  const planned = discovered && active.every((r) => str(r.wave_id) !== '');
  const waveId = activeScopeWaveId(scopeRows);
  const planRunId = scopePlanRunId(scopeRows);
  const compaction = coverageOf(gateRows, planRunId, waveId, 'COMPACTION_COVERAGE');
  const stream = coverageOf(gateRows, planRunId, waveId, 'STREAM_STOP_COVERAGE');
  const writer = coverageOf(gateRows, planRunId, waveId, 'WRITER_STOP_COVERAGE');

  const authority = authorityRows.length ? buildAuthorityImpact(authorityRows, 0) : null;

  const evidence = blockerEvidence(scopeRows, blockerRows, planRunId, waveId);
  const codes = new Set(evidence.blockers.map((b) => b.blocker_code));
  const managedLocation: PreflightInput['managedLocation'] = codes.has(NOTE_NO_MANAGED_LOCATION)
    ? 'MISSING'
    : codes.has(NOTE_MANAGED_LOCATION_UNRESOLVED)
      ? 'UNRESOLVED'
      : null;

  return {
    resolvedAs,
    discovered,
    states,
    eligibilities,
    planned,
    waveId,
    managedLocation,
    compactionCoverage: compaction.state,
    streamStopCoverage: stream.state,
    writerStopCoverage: writer.state,
    coverageSources: { compaction: compaction.source, stream: stream.source, writer: writer.source },
    producerEvidenceOk: !!planRunId && !!waveId &&
      scopeRows.every((r) => r.wave_id !== waveId || truthy(r.producer_evidence_ok)),
    leaseGap: authority?.not_authorized ?? 0,
    operationPending: scopeRows.some((r) => r.operation_id != null),
    ...(authority ? { authorityText: authority.text } : {}),
    ...evidence,
    dryRunOk: scopeRows.some((r) => r.eligibility === 'ELIGIBLE' && r.state === 'DRY_RUN_OK'),
    streamingExcluded: scopeRows.some((r) => PENDING_STATES.has(str(r.state))
      && (r.bucket === 'streaming' ? resolvedAs !== 'wave' : truthy(r.has_streaming_writer))),
    allDone: active.length > 0 && active.every((r) => DONE_STATES.has(str(r.state))),
    unassessedCount,
    planRunId,
  };
}

/** The single wave the scope rows sit in, or null when they span no wave or more than one (pure). */
export function singleScopeWaveId(scopeRows: Row[]): string | null {
  const waveIds = new Set(scopeRows.map((r) => str(r.wave_id)).filter(Boolean));
  return waveIds.size === 1 ? [...waveIds][0] : null;
}

/** wave_status can disprove a publication, but cannot see ledger-only restart obligations.
 * Only the conductor can name a finish job or attest completion for the containing scope. */
async function readFinishFocus(members: Row[], wave: WaveFinishRow): Promise<FocusBlock | undefined> {
  const scope = wave.group_key;
  if (!reviewId(scope) || !truthy(wave.fully_migrated) || !currentWaveEvidence(wave)
    || members.some((m) => m.bucket !== wave.bucket || m.current_plan_run_id !== wave.plan_run_id
      || !str(m.full_name).startsWith(`${scope}.`))) return undefined;
  const row = await readScopedPublication(scope, {
    readEstateRows: () => runControlQuery('migration_next_actions'),
    readScopedRows: () => runControlQuery('migration_next_actions_by_scope'),
  });
  if (!row || row.plan_run_id !== wave.plan_run_id) return undefined;
  const focus = focusBlock(row);
  if (focus.disposition === 'ACTIVE' && !matchesCurrentWave(row, wave)) return undefined;
  if (focus.disposition === 'FINISHED' && (wave.wave_state !== 'DONE'
    || (wave.optimize_pending !== false && wave.optimize_pending !== 'false')
    || count(wave.open_post_convert_holding) !== 0 || count(wave.open_reshare) !== 0 || count(wave.open_compat) !== 0)) return undefined;
  return focus;
}

/**
 * The catalog.schema the next_step args scope to (pure). NEEDS_VALIDATE scopes to the first row not
 * yet done, so a wave spanning schemas validates each in turn instead of re-validating the first.
 */
export function preflightScopeSchema(verdict: PreflightVerdict, scopeRows: Row[], defaultSchema: string | null): string | null {
  if (verdict !== 'NEEDS_VALIDATE') return defaultSchema;
  // A DROPPED row is not pending: scoping validate to its schema would loop.
  const pending = scopeRows.find((r) => r.state !== 'DROPPED' && !DONE_STATES.has(str(r.state)));
  const schema = pending ? str(pending.full_name).split('.').slice(0, 2).join('.') : '';
  return schema || defaultSchema;
}

/**
 * Build the schedulable writer-job list for the writers block (pure). Mirrors backend
 * executor._WRITER_STOPPABLE_CLASSES ({SCHEDULED_JOB, EVENT_JOB}). Threads the per-TABLE
 * manifest next_scheduled_write_at (one governing fire per table — W-C) onto each job so the
 * `will_be_paused` projection can name WHEN each job next fires. Advisory only — never gates.
 */
export function buildWriterJobs(
  scopeRows: Row[],
  writerRows: Row[],
  inScope: Set<string>,
  scope: string | { plan_run_id: string; wave_id: string } | null,
  unavailableReason = INCOMPLETE_WAVE,
): PreflightWriter[] {
  const WRITER_JOB_CLASSES = new Set(['SCHEDULED_JOB', 'EVENT_JOB']);
  const selector = typeof scope === 'string' ? { target_schema: scope } : scope;
  const byTable = new Map(
    scopeRows.map((r) => [
      str(r.full_name),
      {
        verdict: str(r.writer_schedule_verdict) || null,
        reason: str(r.writer_schedule_reason) || null,
        nextAt: str(r.next_scheduled_write_at) || null,
      },
    ]),
  );
  return writerRows
    .filter((r) => inScope.has(str(r.full_name)) && WRITER_JOB_CLASSES.has(str(r.writer_class)))
    .map((r) => {
      const v = byTable.get(str(r.full_name));
      return {
        full_name: str(r.full_name),
        job_id: str(r.entity_id) || null,
        writer_class: str(r.writer_class),
        writer_schedule_verdict: v?.verdict ?? null,
        reason: v?.reason ?? null,
        remediation: selector ? `mtm_freeze(${JSON.stringify({ ...selector, confirm_execute: true })})` : unavailableReason,
        next_scheduled_write_at: v?.nextAt ?? null,
      };
    });
}

/** The authority LEFT JOIN retains every pending member even without a verdict.
 * A different roster invalidates the pin, not just the permission evidence. */
function matchesAuthorityRoster(scope: Row[], rows: Row[]): boolean {
  const pending = new Map(scope.filter((m) => isToConvert(m.state)).map((m) => [m.full_name, m]));
  if (pending.size !== rows.length) return false;
  for (const row of rows) {
    const member = pending.get(row.full_name);
    if (!member || member.plan_run_id !== row.plan_run_id || member.wave_id !== row.wave_id
      || member.state !== row.state || member.state_revision !== row.state_revision) return false;
    pending.delete(row.full_name);
  }
  return true;
}

/** The same checks apply to each active bulk wave. SQL counts come before the
 * statement cap; do not treat a missing join or a clipped prefix as a review. */
export function assessWaveReview(
  scope: Row[], gates: Row[], authorities: Row[], actions: Row[], supported: boolean,
  extraDetails: Row[][] = [], explicitWave = false,
): Pick<PreflightInput, 'reviewFailure' | 'reviewedWave' | 'scopeFailure'> & { authorityRows: Row[] } {
  const authority = checkedAuthority(scope, authorities);
  const fail = (reviewFailure: string) => ({ reviewFailure, authorityRows: authority.rows });
  const incomplete = (scopeFailure: string) => ({ ...fail(scopeFailure), scopeFailure });
  if (scope.some((m) => m.operation_id != null)) {
    return fail('An operation still owns a member. Inspect and resolve that operation before reviewing again.');
  }
  if ([scope, gates, authorities, actions, ...extraDetails].some((rows) => rows.length > MAX_REVIEW_ROWS)
    || [actions, ...extraDetails].some((rows) => rows.some((r) => count(r.review_count) !== rows.length))) {
    return incomplete('Preflight evidence is incomplete or capped. Review a complete bounded scope.');
  }
  const plan = scopePlanRunId(scope);
  const wave = singleScopeWaveId(scope);
  if (!plan || !wave) return incomplete(INCOMPLETE_WAVE);
  const unverifiedJob = () => scope.some((m) => PENDING_STATES.has(str(m.state)))
    ? incomplete(UNVERIFIED_JOB) : fail(UNVERIFIED_JOB);
  if (!supported && !explicitWave) return unverifiedJob();
  if (explicitWave && !authority.complete && !matchesAuthorityRoster(scope, authorities)) {
    return incomplete('The wave members changed between scope and permission reads. Refresh the whole wave.');
  }
  const reviewedWave = reviewWave(plan, wave, scope);
  if (!reviewedWave) return incomplete('Wave membership, revision or operation ownership is incomplete. Refresh and review the full wave.');
  // A legacy convert job cannot supply a launch pin. Only a valid roster may
  // continue to independently confirmed validation or finish work.
  if (!supported) return unverifiedJob();
  if (scope.some((r) => r.producer_evidence_ok !== true && r.producer_evidence_ok !== 'true')) {
    const why = 'The plan or whole-wave publication evidence is incomplete. Refresh discovery and the plan.';
    return reviewedWave.actionable_members.length ? incomplete(why) : fail(why);
  }
  if (!authority.complete) return fail('The stored permission evidence is missing, conflicting or incomplete. Refresh the wave’s authority checks.');
  if (scope.some((m) => m.bucket !== 'streaming' && truthy(m.has_streaming_writer))) {
    return fail('The live streaming flag conflicts with the reviewed bucket. Refresh the plan and review the streaming wave.');
  }
  const unresolvedAction = actions.some((r) => {
    if (!nonblank(r.action_key) || !nonblank(r.action_kind) || !['OPEN', 'IN_PROGRESS'].includes(str(r.status))) return true;
    if (r.phase !== 'PRE_CONVERT') return r.phase !== 'POST_CONVERT' && r.phase !== 'POST_ROLLBACK';
    if (r.blocking === false || r.blocking === 'false') return false;
    // The permission ladder below handles applied-but-unverified grants.
    return r.action_kind !== 'LEASE_OWNERSHIP' || r.status !== 'IN_PROGRESS' || !scope.some((m) => m.full_name === r.full_name);
  });
  if (unresolvedAction || new Set(actions.map((r) => r.action_key)).size !== actions.length) {
    return fail('Open or unverifiable pre-convert actions remain. Inspect the wave’s action queue.');
  }
  // The pinned query already selected a single observation per gate kind.
  if (gates.some((r) => r.plan_run_id !== plan || r.wave_id !== wave)
    || ['COMPACTION_COVERAGE', 'STREAM_STOP_COVERAGE', 'WRITER_STOP_COVERAGE']
      .some((kind) => gates.filter((r) => r.gate_kind === kind).length > 1)) {
    return fail('Coverage evidence conflicts for this plan and wave. Refresh the gate checks.');
  }
  return { reviewedWave, authorityRows: authority.rows };
}

/** Composite: run the reads (SP), classify, decorate. Read-only; triggers nothing. */
export async function runPreflight(target: string, alias: PreflightConvertAlias = 'convert'): Promise<PreflightOutput> {
  const tgt = resolveTarget(target);
  if (tgt.resolvedAs === 'unsupported') {
    const input = rowsToPreflightInput('unsupported', [], [], [], []);
    return buildPreflightOutput({ target, resolvedAs: 'unsupported', scopeSchema: null, input, result: conversionPreflight(input), alsoConverts: [], blockers: [] });
  }

  // Read 1: scope (empty-string wildcard sentinel for the two unused target params).
  const scopeRows = await runControlQuery('preflight_scope', {
    target_full_name: tgt.fullName,
    target_catalog: tgt.resolvedAs === 'schema' ? tgt.catalog : '',
    target_schema: tgt.resolvedAs === 'schema' ? tgt.schema : '',
    target_wave_id: tgt.resolvedAs === 'wave' ? tgt.waveId : '',
  });

  const waveId = activeScopeWaveId(scopeRows);
  const planRunId = scopePlanRunId(scopeRows);
  const withinBound = tgt.resolvedAs === 'wave' ? scopeRows.length <= MAX_REVIEW_ROWS : scopeRows.length < MAX_ROWS;
  const exact = planRunId && waveId && withinBound && scopeRows.every((r) =>
    r.wave_id === waveId && count(r.wave_member_count) === scopeRows.length && count(r.scope_count) === scopeRows.length
    && (tgt.resolvedAs === 'wave' ? waveId === tgt.waveId && r.current_plan_run_id === planRunId
      : tgt.resolvedAs === 'table' ? r.full_name === tgt.fullName
        : str(r.full_name).startsWith(`${tgt.catalog}.${tgt.schema}.`)));
  const pin = exact ? { scope_plan_run_id: planRunId, scope_wave_id: waveId } : undefined;
  if (tgt.resolvedAs === 'wave' && !pin) {
    // Never retry a broken explicit pin with a schema or estate-wide detail
    // read. Retain only refusals attributable to this wave and generation.
    const members = planRunId ? scopeRows.filter((r) => r.wave_id === tgt.waveId && r.current_plan_run_id === planRunId) : [];
    const input = { ...rowsToPreflightInput('wave', members, [], [], []), scopeFailure: INCOMPLETE_WAVE };
    return buildPreflightOutput({ target, resolvedAs: 'wave', scopeSchema: null, input, result: conversionPreflight(input),
      alsoConverts: [], blockers: input.blockers,
      impactsInput: members.length ? {
        scopeRows: members, inScope: new Set(members.map((r) => str(r.full_name))),
        authorityRows: checkedAuthority(members, []).rows, freezeActionRows: [],
      } : undefined });
  }
  // Unplanned and multi-wave targets retain their advisory, target-filtered reads.
  const writerRows = await runControlQuery('writer_sources', pin);
  let gateRows: Row[] = [];
  let authorityRows: Row[] = [];
  let blockerRows: Row[] = [];
  let waveRows: Row[] | null = null;
  if (waveId) {
    // Reads 3–6 only when the target is planned. Recheck the exact plan + wave against
    // the scope read, even though wave_gate_latest.sql filters for current membership.
    // An unreadable wave_plan_status withholds explicit-wave advice.
    [gateRows, authorityRows, blockerRows, waveRows] = await Promise.all([
      planRunId && waveId.trim()
        ? runControlQuery('wave_gate_latest', { scope_plan_run_id: planRunId, scope_wave_id: waveId })
        : [],
      runControlQuery('convert_authority_for_wave', { wave_id: waveId, ...(pin && { scope_plan_run_id: pin.scope_plan_run_id }) }),
      runControlQuery('blocked_and_review', pin),
      runControlQuery('wave_plan_status', pin).catch((): Row[] | null => null),
    ]);
  }

  // Never hash a later blast-radius read. A narrower target can only display it.
  let alsoConverts: string[] = [];
  if (tgt.resolvedAs === 'table' && waveId && !exact) {
    const members = await runControlQuery('wave_members', { wave_id: waveId });
    alsoConverts = members.filter((r) => r.plan_run_id === planRunId && r.wave_id === waveId)
      .map((r) => str(r.full_name)).filter((f) => f && f !== tgt.fullName);
  }

  const inScope = new Set(scopeRows.map((r) => str(r.full_name)));
  const scopeSchema = tgt.resolvedAs === 'schema' ? `${tgt.catalog}.${tgt.schema}` : (scopeRows.length ? str(scopeRows[0].full_name).split('.').slice(0, 2).join('.') : null);
  const [catalog, schema] = scopeSchema?.split('.') ?? [];
  const freezeActionRows = await runControlQuery('action_queue_open', pin ?? {
    scope_catalog: catalog ?? '', scope_schema: schema ?? '',
  });
  const leaseScope = leaseCountScope(scopeRows, waveId);
  const leaseUnverified = countUnverifiedLeases(freezeActionRows, leaseScope);
  let review: Pick<PreflightInput, 'reviewedWave' | 'reviewFailure' | 'scopeFailure'> = {};
  const supported = exact && await supportsReviewedJob(alias).catch(() => false);
  if (tgt.resolvedAs === 'wave' && !matchesWaveStatus(waveRows, scopeRows, leaseUnverified)) {
    review = { scopeFailure: supported ? INCOMPLETE_WAVE : `${INCOMPLETE_WAVE} ${UNVERIFIED_JOB}` };
    authorityRows = checkedAuthority(scopeRows, authorityRows).rows;
  } else if (exact) {
    const assessed = assessWaveReview(scopeRows, gateRows, authorityRows, freezeActionRows,
      supported === true, [writerRows, blockerRows], tgt.resolvedAs === 'wave');
    authorityRows = assessed.authorityRows;
    review = alias === 'bulk_convert' ? { reviewFailure: 'A wave preview cannot authorize a batch. Review the complete batch first.' }
      : { reviewedWave: assessed.reviewedWave, reviewFailure: assessed.reviewFailure };
    if (review.reviewedWave?.bucket === 'streaming' && tgt.resolvedAs !== 'wave') {
      review = { reviewFailure: `Streaming conversion requires a deliberate review of wave:${waveId}.` };
    }
    if (tgt.resolvedAs === 'wave' && assessed.scopeFailure) review = { scopeFailure: assessed.scopeFailure };
  } else if (waveId) {
    review = { scopeFailure: `This target does not prove one complete wave. Review wave:${waveId} explicitly before proceeding.` };
  }
  const input = rowsToPreflightInput(tgt.resolvedAs, scopeRows, gateRows, authorityRows, blockerRows);

  const waveRow = waveRows && singleScopeWaveId(scopeRows) ? pickWaveRow(waveRows, input.planRunId, waveId) : null;
  const finishFocus = input.allDone && exact && !review.scopeFailure && waveRows?.length === 1 && waveRow
    ? await readFinishFocus(scopeRows, waveRow).catch(() => undefined) : undefined;
  const classifiedInput: PreflightInput = { ...input, ...review, finishFocus, leaseUnverified };
  const result = conversionPreflight(classifiedInput);

  // Writer picture (unconditional in the output; empty when nothing is attributed in scope).
  const ADHOC = new Set(['NOTEBOOK', 'USER', 'EXTERNAL']);
  const writerRowsInScope = writerRows.filter((r) => inScope.has(str(r.full_name)));
  const writerScope = tgt.resolvedAs !== 'wave' ? scopeSchema
    : pin && result.verdict !== 'BLOCKED' ? { plan_run_id: pin.scope_plan_run_id, wave_id: pin.scope_wave_id } : null;
  const jobs = buildWriterJobs(scopeRows, writerRows, inScope, writerScope, tgt.resolvedAs === 'wave' ? result.why : undefined);
  const adhocAdvisories = writerRowsInScope
    .filter((r) => ADHOC.has(str(r.writer_class)))
    .map((r) => `${str(r.full_name)} has an ad-hoc (${str(r.writer_class)}) writer — cannot be paused; pick an off-peak window (an in-window write fails and must be retried; nothing is lost).`);
  // has_adhoc_writer is three-valued: '' (unread) -> null, 'true'/'false' -> boolean.
  const adhocCol = scopeRows.map((r) => str(r.has_adhoc_writer)).find((v) => v !== '') ?? '';
  const hasAdhoc = adhocCol === '' ? null : adhocCol.toLowerCase() === 'true';
  const writers = { has_adhoc_writer: hasAdhoc, stop_coverage: input.writerStopCoverage, jobs };

  return buildPreflightOutput({
    target,
    resolvedAs: tgt.resolvedAs,
    scopeSchema: preflightScopeSchema(result.verdict, scopeRows, scopeSchema),
    input: classifiedInput,
    result,
    alsoConverts,
    blockers: input.blockers,
    writers,
    adhocAdvisories,
    waveRow,
    impactsInput: { authorityRows, freezeActionRows, scopeRows, inScope, leaseScope },
  });
}
