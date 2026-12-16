/**
 * Pure helpers for ActiveRunsProvider — no React, no fetch, so they are unit-testable in
 * the node vitest environment.
 */

import { z } from 'zod';
import { ACTION_COPY } from '../lib/sectionCopy';

/** The wire shape of GET /api/jobs/active rows (mirrors server routes/jobs-active.ts). */
export interface ActiveRun {
  alias: string;
  run_id: number;
  run_page_url: string | null;
  state: string | null;
  start_time: number | null;
  /**
   * True when a `profiler`-alias run is a code source-scan ONLY (run_profiler=false). Server-
   * derived (see server jobs/run-variant.ts). Optional so an optimistic seed can omit it (it
   * defaults false until the poll fills it in). Drives the scan-vs-profile label below.
   */
  scan_only?: boolean;
  /** True when a `profiler`-alias run only records a path-based redirect decision (server-derived). */
  redirect_optin?: boolean;
}

/** Legacy present-tense labels, only appropriate after observing RUNNING. */
export const RUNNING_LABELS: Record<string, string> = {
  profiler: 'Rescanning the estate',
  wave_planner: 'Re-planning waves',
  conductor: ACTION_COPY.refreshRecommendation.running,
  dry_run: 'Dry-running',
  compaction_scan: 'Scanning compaction',
  freeze: 'Freezing',
  convert: 'Converting',
  validate: 'Validating',
  unfreeze_verify: 'Unfreezing & verifying',
  rollback: 'Rolling back',
  cleanup: 'Cleaning up',
  reshare: 'Re-sharing',
  enable_compat: 'Enabling compatibility mode',
  campaign: 'Running campaign',
};

/**
 * The scan-only variant of the `profiler` alias. The source scan is folded into the profiler
 * job, so a code-only scan reports alias `profiler`; without this it would read "Rescanning the
 * estate" (a full re-profile) and mislead the operator. Present-tense, mirrors the path-access
 * trigger button copy ("Scan code for path usage").
 */
export const PROFILER_SCAN_LABEL = 'Scanning code for path usage';

/** The opt-in-only variant of the `profiler` alias (the gated path-based redirect decision). */
export const PROFILER_REDIRECT_OPTIN_LABEL = 'Recording the path-based redirect decision';

/**
 * The operator-facing label for a run, falling back to `Running <alias>`. `scanOnly` and
 * `redirectOptIn` disambiguate a `profiler` code-scan or redirect decision from a full
 * re-profile — the only alias where the flags matter; they are ignored for every other alias.
 */
export function runningLabel(alias: string, scanOnly = false, redirectOptIn = false): string {
  if (alias === 'profiler' && scanOnly) return PROFILER_SCAN_LABEL;
  if (alias === 'profiler' && redirectOptIn) return PROFILER_REDIRECT_OPTIN_LABEL;
  return RUNNING_LABELS[alias] ?? `Running ${alias}`;
}

/** Alias activity only. Never correlate a Jobs result with this list. */
export function completedAliases(prev: string[], curr: string[]): string[] {
  const now = new Set(curr);
  return prev.filter((a) => !now.has(a));
}

/**
 * Build an optimistic ActiveRun from a trigger result (success or 409-conflict). run_id from
 * the JSON body may arrive as a string; coerce it, and default a missing link to null. state
 * is PENDING and start_time null — the next poll overwrites both with canonical values.
 */
export function activeRunSeed(
  alias: string,
  runId?: string | number,
  runPageUrl?: string | null,
): ActiveRun {
  return {
    alias,
    run_id: runId == null || runId === '' ? 0 : Number(runId),
    run_page_url: runPageUrl ?? null,
    state: 'PENDING',
    start_time: null,
  };
}

export function runKey(run: Pick<ActiveRun, 'alias' | 'run_id'>): string {
  return `${run.alias}:${run.run_id}`;
}

/** Keep the observed lifecycle. A queued pin is a different parent, not a link update. */
export function mergeActiveRun(runs: ReadonlyArray<ActiveRun>, seed: ActiveRun): ActiveRun[] {
  const key = runKey(seed);
  if (!runs.some((r) => runKey(r) === key)) return [...runs, seed];
  return runs.map((r) => runKey(r) === key ? { ...r, run_page_url: r.run_page_url ?? seed.run_page_url } : r);
}

/**
 * The active run (if any) whose short alias corresponds to a job resource token such as
 * `job_04_convert` — used to attach a run strip to a card that names its job by resource.
 *
 * A run alias A matches when the token ends with `_A`, so the short alias maps to the
 * resource suffix without false-matching substrings: `job_07_post_convert_cleanup` matches
 * `cleanup` (not `convert`), and `job_05b_unfreeze_verify` matches `unfreeze_verify` (not
 * `freeze`). Returns null for a missing token or no active run.
 */
export function activeRunForJobToken(
  runs: ReadonlyArray<ActiveRun>,
  jobToken: string | null | undefined,
): ActiveRun | null {
  if (!jobToken) return null;
  return runs.find((r) => jobToken.endsWith(`_${r.alias}`)) ?? null;
}

/** Wire shape of GET /api/jobs/recent rows (mirrors server routes/jobs-recent.ts). */
export interface RecentRun {
  alias: string;
  run_id: number;
  run_page_url: string | null;
  result_state: string | null;
  state_message: string | null;
  end_time: number | null;
  /** Human scope the run acted on (schema and/or wave), from its job parameters; null if none. */
  scope: string | null;
  /**
   * True when a `profiler`-alias run was a code source-scan ONLY (run_profiler=false). Server-
   * derived (see server jobs/run-variant.ts). Drives the scan-vs-profile label.
   */
  scan_only?: boolean;
  /** True when a `profiler`-alias run only recorded a path-based redirect decision. */
  redirect_optin?: boolean;
}

/**
 * Terminal RunResultState values we surface as a failure banner. Plain SUCCESS and the
 * user-initiated CANCELED are deliberately excluded (not alarming).
 *
 * `SUCCESS_WITH_FAILURES` IS surfaced: it means the run's top-level state is "success" but a task
 * (or a for-each iteration) failed — e.g. a `04_convert` wave whose `convert_waves` iteration
 * fail-loud on a gate. That is a real failure the operator must see; previously it matched
 * neither this set nor the exact-`SUCCESS` success check, so it showed NO banner at all (the
 * failed convert looked like nothing happened).
 */
export const FAILED_RESULT_STATES: ReadonlySet<string> = new Set([
  'FAILED',
  'TIMEDOUT',
  'ERROR',
  'INTERNAL_ERROR',
  'UPSTREAM_FAILED',
  'MAXIMUM_CONCURRENT_RUNS_REACHED',
  'SUCCESS_WITH_FAILURES',
]);

export function isFailedResultState(state: string | null | undefined): boolean {
  return !!state && FAILED_RESULT_STATES.has(state.toUpperCase());
}

/** A Jobs task/iteration failed. This is not a verified PARTIAL operation result. */
export function isPartialFailureResultState(state: string | null | undefined): boolean {
  return !!state && state.toUpperCase() === 'SUCCESS_WITH_FAILURES';
}

/** @deprecated Alias-only filter. For exact notices use reconcileRuns. */
export function newFailures(
  recent: RecentRun[],
  justCompleted: string[],
  seenRunIds: ReadonlySet<number>,
): RecentRun[] {
  const completed = new Set(justCompleted);
  return recent.filter(
    (x) => completed.has(x.alias) && isFailedResultState(x.result_state) && !seenRunIds.has(x.run_id),
  );
}

/** The one terminal state we surface as a success confirmation (symmetric to failures). */
export const SUCCESS_RESULT_STATE = 'SUCCESS';

export function isSuccessResultState(state: string | null | undefined): boolean {
  return !!state && state.toUpperCase() === SUCCESS_RESULT_STATE;
}

/** @deprecated Alias-only filter. For exact notices use reconcileRuns. */
export function newSuccesses(
  recent: RecentRun[],
  justCompleted: string[],
  seenRunIds: ReadonlySet<number>,
): RecentRun[] {
  const completed = new Set(justCompleted);
  return recent.filter(
    (x) => completed.has(x.alias) && isSuccessResultState(x.result_state) && !seenRunIds.has(x.run_id),
  );
}

/**
 * The newest completion time across recent runs — a monotonic watermark (epoch ms) the
 * focus/visibility refresh uses to decide whether ANY tracked job finished since a baseline.
 * This is the completion-detection that does NOT depend on having observed a run active in
 * THIS tab: it catches a run that finished while the tab was backgrounded/asleep (its poll
 * timer throttled) or that was triggered from another tab / the CLI. Jobs-API only (no
 * warehouse). `end_time` may be null on an older payload — treated as 0 (never the max).
 * Returns 0 for an empty list.
 */
export function latestCompletionWatermark(recent: RecentRun[]): number {
  return recent.reduce((max, r) => Math.max(max, r.end_time ?? 0), 0);
}

/**
 * True when some recent run completed strictly after `sinceWatermarkMs` — the gate that keeps
 * the expensive SQL re-read (bumpRefresh) event-driven: a focus with nothing newer returns
 * false, so no cache-bust and no screen blank. Strict `>` so re-checking against the same
 * watermark never re-fires.
 */
export function hasNewerCompletion(recent: RecentRun[], sinceWatermarkMs: number): boolean {
  return latestCompletionWatermark(recent) > sinceWatermarkMs;
}

// The HTTP adapters supply Jobs observations only. A failed read must not become `{runs: []}`.
const identity = z.object({
  alias: z.string().regex(/^[a-z][a-z0-9_]*$/),
  run_id: z.int().positive(),
  run_page_url: z.url({ protocol: /^https$/ }).nullable(),
  scan_only: z.boolean().optional(),
  redirect_optin: z.boolean().optional(),
});

function coherent(rows: z.infer<typeof identity>[]): boolean {
  if (new Set(rows.map(runKey)).size !== rows.length) return false;
  return rows.every(({ run_id, run_page_url }) => {
    if (run_page_url === null) return true;
    if (!URL.canParse(run_page_url)) return false;
    const url = new URL(run_page_url);
    const paths = [url.pathname, url.hash].filter((path) => /\/runs?\//.test(path));
    return paths.length === 1 && /\/runs?\/([0-9]+)\/?(?:\?.*)?$/.exec(paths[0])?.[1] === String(run_id);
  });
}

const activeStates = new Set(['PENDING', 'QUEUED', 'RUNNING', 'TERMINATING', 'BLOCKED', 'WAITING_FOR_RETRY']);
const activeList = z.strictObject({
  runs: z.array(identity.extend({
    state: z.string().refine((v) => activeStates.has(v)).nullable(), start_time: z.int().nonnegative().nullable(),
  })).refine(coherent),
});
const recentList = z.strictObject({
  runs: z.array(identity.extend({
    result_state: z.string().refine((v) => !activeStates.has(v.toUpperCase())).nullable(),
    state_message: z.string().nullable(),
    end_time: z.int().nonnegative().nullable(), scope: z.string().nullable(),
  })).refine(coherent),
});

export function parseActiveRuns(data: unknown): ActiveRun[] | null {
  return activeList.safeParse(data).data?.runs ?? null;
}

export function parseRecentRuns(data: unknown): RecentRun[] | null {
  return recentList.safeParse(data).data?.runs ?? null;
}

// A parent can reappear after a terminal observation. Remember the observation
// withdrawn on reactivation so a delayed browse response cannot reinstate it.
type Watched<T> = T & { superseded?: Pick<RecentRun, 'end_time' | 'result_state'> };

function superseded(run: RecentRun, previous: Watched<RecentRun>['superseded']): boolean {
  if (!previous) return false;
  return previous.end_time !== null && run.end_time !== null
    ? run.end_time <= previous.end_time
    : run.result_state === previous.result_state;
}

type Tracking = {
  runs: Watched<ActiveRun>[];
  /** Last Jobs observation for each parent no longer listed, including unknown results. */
  tracked: Watched<RecentRun>[];
  notices: RecentRun[];
  /** Explicitly tracked via a trigger response (including conflicts), not a claim of ownership. */
  seeds: Map<string, 'new' | 'polled'>;
};

export function startTracking(): Tracking {
  return { runs: [], tracked: [], notices: [], seeds: new Map() };
}

export function recordRun(prev: Tracking, seed: ActiveRun): Tracking {
  const key = runKey(seed);
  if (!Number.isSafeInteger(seed.run_id) || seed.run_id <= 0) return prev;
  const withLink = <T extends ActiveRun | RecentRun>(r: T) =>
    runKey(r) === key && seed.run_page_url ? { ...r, run_page_url: seed.run_page_url } : r;
  // A short run can finish while the trigger is still resolving its page URL.
  const prior = prev.tracked.find((r) => runKey(r) === key);
  if (prior?.result_state) {
    return { ...prev, tracked: prev.tracked.map(withLink), notices: prev.notices.map(withLink) };
  }
  const runs = mergeActiveRun(prev.runs, seed).map(withLink);
  return {
    runs,
    tracked: prev.tracked.filter((r) => runKey(r) !== key),
    notices: prev.notices.filter((r) => runKey(r) !== key && !(r.alias === seed.alias && isSuccessResultState(r.result_state))),
    seeds: new Map(prev.seeds).set(key, 'new'),
  };
}

export function departedRuns(previous: Watched<ActiveRun>[], active: ActiveRun[]) {
  const current = new Set(active.map(runKey));
  return previous.filter((r) => !current.has(runKey(r)));
}

/** `/recent` is only the latest per alias. An absent parent is neither a completion
 * nor a reason to attach a different result. Keep its link for Activity instead. */
export function reconcileRuns(prev: Tracking, active: ActiveRun[], recent: RecentRun[]): Tracking {
  const known = new Map([...prev.tracked, ...prev.runs].map((r) => [runKey(r), r]));
  const results = new Map(recent.map((r) => [runKey(r), r]));
  const runs: Watched<ActiveRun>[] = active.map((r) => {
    const prior = known.get(runKey(r));
    const row = { ...r, run_page_url: prior?.run_page_url ?? r.run_page_url };
    const old = prior && 'result_state' in prior && prior.result_state
      ? { result_state: prior.result_state, end_time: prior.end_time }
      : prior?.superseded;
    return old ? { ...row, superseded: old } : row;
  });
  const seeds = new Map(prev.seeds);
  const observed: Watched<RecentRun>[] = [];
  for (const prior of departedRuns(prev.runs, active)) {
    const key = runKey(prior);
    const match = results.get(key);
    if (!match && prev.seeds.get(key) === 'new') {
      // Allow one poll for Jobs to expose a new submission before withdrawing the active guard.
      runs.push(prior);
      continue;
    }
    const run_page_url = prior.run_page_url ?? match?.run_page_url ?? null;
    if (match && !superseded(match, prior.superseded)) {
      observed.push({ ...match, run_page_url });
      if (match.result_state) seeds.delete(key);
    } else {
      observed.push({
        alias: prior.alias, run_id: prior.run_id, result_state: null, end_time: null, state_message: null,
        scope: null, scan_only: prior.scan_only, redirect_optin: prior.redirect_optin, run_page_url,
        superseded: prior.superseded,
      });
    }
  }
  // Preserve the pill's parent across reordered active lists and queued siblings.
  const order = new Map(prev.runs.map((run, i) => [runKey(run), i]));
  runs.sort((a, b) => (order.get(runKey(a)) ?? order.size) - (order.get(runKey(b)) ?? order.size));
  const activeKeys = new Set(runs.map(runKey));
  for (const key of activeKeys) if (prev.seeds.has(key)) seeds.set(key, 'polled');
  const tracked = [...observed, ...prev.tracked.filter((r) => !activeKeys.has(runKey(r)))];
  // A repair may reuse its parent ID. Withdraw stale notices immediately. Suppress the
  // automatic recommendation refresh's extra completion banner, not an explicit pin or error.
  const notices = prev.notices.filter((r) =>
    !activeKeys.has(runKey(r)) && !(isSuccessResultState(r.result_state) && runs.some((a) => a.alias === r.alias)));
  for (const r of observed) {
    if (!r.result_state) continue;
    if (isSuccessResultState(r.result_state) && r.alias === 'conductor' && !prev.seeds.has(runKey(r))) continue;
    notices.push(r);
  }
  return { runs, tracked, notices: notices.slice(-5), seeds };
}

/** Preserve this tab's exact parents outside the bounded history window. A still
 * active parent takes precedence over an old completed attempt of the same run. */
export function runHistory(tracked: Watched<RecentRun>[], active: ActiveRun[], history: RecentRun[]): RecentRun[] {
  const rows = new Map(tracked.map((r) => [runKey(r), r]));
  for (const run of history) {
    const key = runKey(run);
    const prior = rows.get(key);
    if (superseded(run, prior?.superseded)) continue;
    const run_page_url = prior?.run_page_url ?? run.run_page_url;
    // The browse feeds don't identify repairs. A differing result can't be
    // disambiguated by response order or by comparing timestamps.
    rows.set(key, prior?.result_state && prior.result_state !== run.result_state
      ? { ...run, run_page_url, result_state: null, state_message: null, end_time: null }
      : { ...run, run_page_url });
  }
  for (const run of active) rows.delete(runKey(run));
  return [...rows.values()].sort((a, b) =>
    (b.end_time ?? Number.MAX_SAFE_INTEGER) - (a.end_time ?? Number.MAX_SAFE_INTEGER));
}
