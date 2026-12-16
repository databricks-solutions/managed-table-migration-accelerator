import { describe, expect, it } from 'vitest';
import {
  activeRunForJobToken,
  activeRunSeed,
  completedAliases,
  hasNewerCompletion,
  isFailedResultState,
  isPartialFailureResultState,
  isSuccessResultState,
  latestCompletionWatermark,
  mergeActiveRun,
  newFailures,
  newSuccesses,
  parseActiveRuns,
  parseRecentRuns,
  reconcileRuns,
  recordRun,
  runHistory,
  startTracking,
  runningLabel,
  type ActiveRun,
  type RecentRun,
} from './activeRuns.pure';

/**
 * completedAliases drives the auto-refresh: when a tracked run disappears between polls,
 * the provider re-reads every screen. Pin the "was active, now gone" semantics so a run
 * that finishes always triggers a refresh, and a run still going never does.
 */
describe('completedAliases', () => {
  it('returns aliases that were active and no longer are', () => {
    expect(completedAliases(['profiler', 'convert'], ['convert'])).toEqual(['profiler']);
  });

  it('is empty when nothing finished', () => {
    expect(completedAliases(['profiler'], ['profiler'])).toEqual([]);
    expect(completedAliases([], ['profiler'])).toEqual([]);
    expect(completedAliases([], [])).toEqual([]);
  });

  it('reports every alias that vanished, not just the first', () => {
    expect(completedAliases(['profiler', 'conductor', 'convert'], ['convert'])).toEqual([
      'profiler',
      'conductor',
    ]);
  });
});

/**
 * activeRunForJobToken attaches a card's run strip to the run of the job it recommends. The
 * card names its job by resource token (job_04_convert); active runs carry short aliases
 * (convert). Pin the suffix-match so it never fires the strip for a substring collision.
 */
describe('activeRunForJobToken', () => {
  const run = (alias: string): ActiveRun => ({
    alias,
    run_id: 1,
    run_page_url: `https://x/${alias}`,
    state: 'RUNNING',
    start_time: null,
  });

  it('matches the run whose alias is the resource suffix', () => {
    expect(activeRunForJobToken([run('convert')], 'job_04_convert')?.alias).toBe('convert');
    expect(activeRunForJobToken([run('profiler')], 'job_00_profiler')?.alias).toBe('profiler');
    expect(activeRunForJobToken([run('wave_planner')], 'job_02_wave_planner')?.alias).toBe(
      'wave_planner',
    );
  });

  it('does not false-match a substring alias', () => {
    // cleanup's resource contains "convert" — the strip must not treat convert as running.
    expect(
      activeRunForJobToken([run('convert')], 'job_07_post_convert_cleanup'),
    ).toBeNull();
    expect(
      activeRunForJobToken([run('cleanup')], 'job_07_post_convert_cleanup')?.alias,
    ).toBe('cleanup');
    // unfreeze_verify's resource contains "freeze" — freeze must not match.
    expect(activeRunForJobToken([run('freeze')], 'job_05b_unfreeze_verify')).toBeNull();
    expect(
      activeRunForJobToken([run('unfreeze_verify')], 'job_05b_unfreeze_verify')?.alias,
    ).toBe('unfreeze_verify');
  });

  it('returns null for a missing token or no active run', () => {
    expect(activeRunForJobToken([run('convert')], null)).toBeNull();
    expect(activeRunForJobToken([run('convert')], undefined)).toBeNull();
    expect(activeRunForJobToken([], 'job_04_convert')).toBeNull();
  });
});

/**
 * activeRunSeed builds the optimistic row from a trigger result — coercing a string run_id,
 * null-defaulting a missing link, and stamping PENDING so the poll can overwrite it.
 */
describe('activeRunSeed', () => {
  it('coerces a string run_id and carries the link', () => {
    expect(activeRunSeed('campaign', '42', 'https://x/42')).toEqual({
      alias: 'campaign',
      run_id: 42,
      run_page_url: 'https://x/42',
      state: 'PENDING',
      start_time: null,
    });
  });

  it('accepts a numeric run_id', () => {
    expect(activeRunSeed('convert', 7).run_id).toBe(7);
  });

  it('defaults a missing run_id to 0 and a missing link to null', () => {
    expect(activeRunSeed('freeze')).toEqual({
      alias: 'freeze',
      run_id: 0,
      run_page_url: null,
      state: 'PENDING',
      start_time: null,
    });
    expect(activeRunSeed('freeze', '')).toMatchObject({ run_id: 0 });
  });
});

/**
 * mergeActiveRun powers the optimistic seed: a just-triggered run must appear in the shared
 * list immediately (so every button disables and the open-run link shows) without waiting for
 * the poll, while never clobbering the poll's canonical row once it lands.
 */
describe('mergeActiveRun', () => {
  const seed: ActiveRun = {
    alias: 'campaign',
    run_id: 7,
    run_page_url: 'https://x/runs/7',
    state: 'PENDING',
    start_time: 1710000000000,
  };

  it('inserts a seed when the alias is not yet tracked', () => {
    expect(mergeActiveRun([], seed)).toEqual([seed]);
  });

  it('keeps other aliases untouched', () => {
    const other: ActiveRun = {
      alias: 'convert',
      run_id: 1,
      run_page_url: 'https://x/1',
      state: 'RUNNING',
      start_time: null,
    };
    expect(mergeActiveRun([other], seed)).toEqual([other, seed]);
  });

  it('keeps a queued pin separate and never lends its link to the active conductor', () => {
    const current = { ...activeRunSeed('conductor', 31), state: 'RUNNING' };
    const queued = activeRunSeed('conductor', 32, 'https://example.invalid/run/32');
    expect(mergeActiveRun([current], queued)).toStrictEqual([current, queued]);
  });

  it('does not duplicate an alias the poll already tracks (canonical row wins)', () => {
    const canonical: ActiveRun = {
      alias: 'campaign',
      run_id: 7,
      run_page_url: 'https://canonical/runs/7',
      state: 'RUNNING',
      start_time: 1710000000000,
    };
    const merged = mergeActiveRun([canonical], seed);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toEqual(canonical);
  });

  it('backfills a null canonical url from the seed', () => {
    const canonicalNoUrl: ActiveRun = {
      alias: 'campaign',
      run_id: 7,
      run_page_url: null,
      state: 'RUNNING',
      start_time: null,
    };
    const merged = mergeActiveRun([canonicalNoUrl], seed);
    expect(merged).toHaveLength(1);
    expect(merged[0].run_page_url).toBe('https://x/runs/7');
    expect(merged[0].state).toBe('RUNNING');
  });
});

/**
 * runningLabel is the single source of the operator-facing run label shared by the header
 * pill and the Runs active-runs panel — pin the known map and the graceful fallback.
 */
describe('runningLabel', () => {
  it('maps a known alias to its plain-language label', () => {
    expect(runningLabel('convert')).toBe('Converting');
    expect(runningLabel('profiler')).toBe('Rescanning the estate');
    expect(runningLabel('unfreeze_verify')).toBe('Unfreezing & verifying');
  });

  it('falls back to "Running <alias>" for an unknown alias', () => {
    expect(runningLabel('mystery')).toBe('Running mystery');
  });

  it('labels a scan-only profiler run as a code scan, not a re-profile', () => {
    expect(runningLabel('profiler', true)).toBe('Scanning code for path usage');
  });

  it('keeps a full profiler run (scanOnly=false/omitted) as "Rescanning the estate"', () => {
    expect(runningLabel('profiler')).toBe('Rescanning the estate');
    expect(runningLabel('profiler', false)).toBe('Rescanning the estate');
  });

  it('labels an opt-in-only profiler run as the redirect decision', () => {
    expect(runningLabel('profiler', false, true)).toBe('Recording the path-based redirect decision');
    expect(runningLabel('convert', false, true)).toBe('Converting');
  });

  it('ignores the scanOnly flag for any non-profiler alias', () => {
    expect(runningLabel('wave_planner', true)).toBe('Re-planning waves');
    expect(runningLabel('convert', true)).toBe('Converting');
    expect(runningLabel('mystery', true)).toBe('Running mystery');
  });
});

const r = (alias: string, run_id: number, result_state: string | null): RecentRun => ({
  alias, run_id, result_state, run_page_url: null, state_message: null, end_time: null, scope: null,
});

describe('exact parent run tracking', () => {
  const url = 'https://example.invalid/jobs/21/runs/31';
  const seed = activeRunSeed('convert', 31, url);
  const running = { ...seed, state: 'RUNNING', run_page_url: null };
  const terminal = r('convert', 31, 'SUCCESS');

  it('retains the trigger URL through active, recent and history reads, even if the poll won the race', () => {
    const first = reconcileRuns(startTracking(), [running], []);
    const tracked = recordRun(first, seed);
    const active = reconcileRuns(tracked, [{ ...running, run_page_url: 'https://other.invalid/run/31' }], []);
    expect(active.runs).toEqual([{ ...running, run_page_url: url }]);
    const done = reconcileRuns(active, [], [terminal]);
    expect(done.runs).toEqual([]);
    expect(done.notices).toEqual([{ ...terminal, run_page_url: url }]);
    expect(runHistory(done.tracked, done.runs, [terminal])).toEqual(done.notices);
    expect(runHistory(done.tracked, done.runs, [])).toEqual(done.notices);
    expect(reconcileRuns({ ...done, notices: [] }, [], [terminal]).notices).toEqual([]);
  });

  it('keeps a delayed submission locked through an empty first poll without using an older success', () => {
    const waiting = reconcileRuns(recordRun(startTracking(), seed), [], [r('convert', 12, 'SUCCESS')]);
    expect(waiting.runs).toEqual([seed]);
    expect(waiting.notices).toEqual([]);
    const observed = reconcileRuns(waiting, [running], []);
    expect(observed.runs).toEqual([{ ...running, run_page_url: url }]);
    expect(observed.tracked).toEqual([]);
  });

  it('keeps a late trigger response from rearming a completed or dismissed job', () => {
    const observed = reconcileRuns(startTracking(), [running], []);
    const done = reconcileRuns(observed, [], [terminal]);
    const late = recordRun(done, seed);
    expect(late.runs).toEqual([]);
    expect(late.notices).toStrictEqual([{ ...terminal, run_page_url: url }]);
    expect(late.tracked).toEqual(late.notices);
    const dismissed = recordRun({ ...late, notices: [] }, seed);
    expect(reconcileRuns(dismissed, [], [terminal]).notices).toEqual([]);
  });

  it('retains a submitted pin even if it first appears after several polls of a sibling', () => {
    const pin = activeRunSeed('conductor', 31, url);
    const sibling = { ...activeRunSeed('conductor', 41), state: 'RUNNING' };
    const previous = reconcileRuns(startTracking(), [sibling], []);
    let gap = recordRun(previous, pin);
    for (let i = 0; i < 3; i++) gap = reconcileRuns(gap, [sibling], [r('conductor', 30, 'SUCCESS')]);
    expect(runHistory(gap.tracked, gap.runs, [])).toMatchObject([{ run_id: 31, run_page_url: url, result_state: null }]);
    expect(gap.notices).toEqual([]);
    const visible = reconcileRuns(gap, [{ ...pin, state: 'QUEUED', run_page_url: null }], [r('conductor', 41, 'SUCCESS')]);
    expect(visible.notices).toEqual([]);
    expect(visible.runs).toMatchObject([{ run_id: 31, run_page_url: url, state: 'QUEUED' }]);
    const done = reconcileRuns(visible, [], [r('conductor', 31, 'SUCCESS')]);
    expect(done.notices).toEqual([{ ...r('conductor', 31, 'SUCCESS'), run_page_url: url }]);
  });

  it('never swaps in the latest by alias or a different alias with the same ID', () => {
    const first = reconcileRuns(recordRun(startTracking(), seed), [running], []);
    const replacement = { ...running, run_id: 32 };
    const other = [r('convert', 35, 'SUCCESS'), r('validate', 31, 'SUCCESS')];
    const gap = reconcileRuns(first, [replacement], other);
    expect(gap.runs).toEqual([replacement]);
    expect(gap.notices).toEqual([]);
    expect(gap.tracked).toMatchObject([{ alias: 'convert', run_id: 31, run_page_url: url, result_state: null }]);
    const history = runHistory(gap.tracked, gap.runs, [...other, terminal, r('convert', 32, 'SUCCESS')]);
    expect(history).toHaveLength(3);
    expect(history).toContainEqual({ ...terminal, run_page_url: url });
    expect(history).toContainEqual(other[0]);
  });

  it('keeps an already tracked parent first even if the next active poll is newest-first', () => {
    const second = { ...running, run_id: 32 };
    const poll = reconcileRuns(recordRun(startTracking(), seed), [second, running], []);
    expect(poll.runs.map(run => run.run_id)).toEqual([31, 32]);
    expect(poll.runs[0].run_page_url).toBe(url);
    expect(poll.runs[1].run_page_url).toBeNull();
  });

  it('does not promote a conflicting cached history response over an observed failure', () => {
    const failure = { ...r('convert', 31, 'FAILED'), run_page_url: url, state_message: 'worker failed' };
    expect(runHistory([failure], [], [terminal])).toMatchObject([{
      alias: 'convert', run_id: 31, run_page_url: url, result_state: null, state_message: null,
    }]);
  });

  it('keeps queued and active parents independent even as one finishes, including cancellation', () => {
    const pin = activeRunSeed('conductor', 45, 'https://example.invalid/run/45');
    const current = { ...activeRunSeed('conductor', 44), state: 'RUNNING' };
    const both = recordRun(reconcileRuns(startTracking(), [current], []), pin);
    const done = reconcileRuns(both, [current], [r('conductor', 45, 'CANCELED')]);
    expect(done.notices).toEqual([{ ...r('conductor', 45, 'CANCELED'), run_page_url: pin.run_page_url }]);
    expect(done.runs).toEqual([current]);
  });

  it('suppresses automatic refresh success noise but keeps explicitly tracked pins and failures', () => {
    const conductor = activeRunSeed('conductor', 42);
    const done = r('conductor', 42, 'SUCCESS');
    const observed = reconcileRuns(startTracking(), [conductor], []);
    expect(reconcileRuns(observed, [], [done]).notices).toEqual([]);
    expect(reconcileRuns(recordRun(observed, conductor), [], [done]).notices).toEqual([done]);
    expect(reconcileRuns(observed, [], [r('conductor', 42, 'FAILED')]).notices).toHaveLength(1);
  });

  it('withdraws a stale banner and cached result during a repair and keeps only the new status', () => {
    const original = reconcileRuns(recordRun(startTracking(), seed), [], [terminal]);
    const repair = reconcileRuns(original, [running], []);
    expect(repair.notices).toEqual([]);
    expect(runHistory(repair.tracked, repair.runs, [terminal])).toEqual([]);
    const failed = reconcileRuns(repair, [], [r('convert', 31, 'FAILED')]);
    expect(failed.notices).toEqual([{ ...r('convert', 31, 'FAILED'), run_page_url: url }]);
  });

  it('does not restore the same stale completion from recent or history after a parent reappears', () => {
    const old = { ...terminal, end_time: 123 };
    const original = reconcileRuns(recordRun(startTracking(), seed), [], [old]);
    const repair = reconcileRuns(original, [running], []);
    const gap = reconcileRuns(repair, [], [old]);
    expect(gap.notices).toEqual([]);
    expect(runHistory(gap.tracked, gap.runs, [old])).toMatchObject([{ result_state: null, run_page_url: url }]);
    const refreshed = { ...old, end_time: 234 };
    expect(runHistory(gap.tracked, gap.runs, [refreshed])).toEqual([{ ...refreshed, run_page_url: url }]);
  });

  it('distinguishes empty lists from partial, malformed, conflicting and failed reads', () => {
    expect(parseActiveRuns({ runs: [running] })).toEqual([running]);
    expect(parseRecentRuns({ runs: [terminal] })).toEqual([terminal]);
    for (const parse of [parseActiveRuns, parseRecentRuns]) {
      expect(parse({ runs: [] })).toEqual([]);
      for (const bad of [null, {}, { error: 'denied' }, { error: 'missing', runs: [] }, { runs: [null] }]) {
        expect(parse(bad)).toBeNull();
      }
    }
    for (const bad of [{ run_id: 0 }, { run_id: 1e20 }, { run_id: '31' }, { alias: '' },
      { run_page_url: 'https://example.invalid/run/32' }, { run_page_url: 'http://example.invalid/run/31' }]) {
      expect(parseActiveRuns({ runs: [{ ...running, ...bad }] })).toBeNull();
      expect(parseRecentRuns({ runs: [{ ...terminal, ...bad }] })).toBeNull();
    }
    expect(parseRecentRuns({ runs: [terminal, { ...terminal, result_state: 'FAILED' }] })).toBeNull();
    expect(parseActiveRuns({ runs: [running, running] })).toBeNull();
    expect(parseActiveRuns({ runs: [{ ...running, state: 'SUCCESS' }] })).toBeNull();
    expect(parseRecentRuns({ runs: [{ ...terminal, result_state: 'RUNNING' }] })).toBeNull();
  });
});

describe('isFailedResultState', () => {
  it('treats FAILED/TIMEDOUT/ERROR/UPSTREAM_FAILED as failures', () => {
    expect(isFailedResultState('FAILED')).toBe(true);
    expect(isFailedResultState('TIMEDOUT')).toBe(true);
    expect(isFailedResultState('failed')).toBe(true); // case-insensitive
  });
  it('treats SUCCESS_WITH_FAILURES as a failure (a failed task/iteration)', () => {
    expect(isFailedResultState('SUCCESS_WITH_FAILURES')).toBe(true);
    expect(isFailedResultState('success_with_failures')).toBe(true);
  });
  it('does not treat SUCCESS/CANCELED/null as failures', () => {
    expect(isFailedResultState('SUCCESS')).toBe(false);
    expect(isFailedResultState('CANCELED')).toBe(false);
    expect(isFailedResultState(null)).toBe(false);
  });
});

describe('isPartialFailureResultState', () => {
  it('is true only for SUCCESS_WITH_FAILURES (case-insensitive)', () => {
    expect(isPartialFailureResultState('SUCCESS_WITH_FAILURES')).toBe(true);
    expect(isPartialFailureResultState('success_with_failures')).toBe(true);
    expect(isPartialFailureResultState('SUCCESS')).toBe(false);
    expect(isPartialFailureResultState('FAILED')).toBe(false);
    expect(isPartialFailureResultState(null)).toBe(false);
  });
});

describe('newFailures', () => {
  it('returns only just-completed, failed, unseen runs', () => {
    const recent = [r('campaign', 91, 'FAILED'), r('profiler', 5, 'SUCCESS'), r('convert', 7, 'FAILED')];
    // Only campaign+profiler completed this tick; convert did not.
    const out = newFailures(recent, ['campaign', 'profiler'], new Set());
    expect(out.map((x) => x.run_id)).toEqual([91]);
  });
  it('surfaces a just-completed SUCCESS_WITH_FAILURES run (a failed convert iteration)', () => {
    const recent = [r('convert', 42, 'SUCCESS_WITH_FAILURES')];
    expect(newFailures(recent, ['convert'], new Set()).map((x) => x.run_id)).toEqual([42]);
  });
  it('skips runs already surfaced', () => {
    const recent = [r('campaign', 91, 'FAILED')];
    expect(newFailures(recent, ['campaign'], new Set([91]))).toEqual([]);
  });
});

describe('isSuccessResultState', () => {
  it('is true only for SUCCESS (case-insensitive)', () => {
    expect(isSuccessResultState('SUCCESS')).toBe(true);
    expect(isSuccessResultState('success')).toBe(true);
    expect(isSuccessResultState('FAILED')).toBe(false);
    expect(isSuccessResultState('CANCELED')).toBe(false);
    expect(isSuccessResultState(null)).toBe(false);
  });
  it('does NOT treat SUCCESS_WITH_FAILURES as a success (so it is not double-counted)', () => {
    expect(isSuccessResultState('SUCCESS_WITH_FAILURES')).toBe(false);
  });
});

describe('newSuccesses', () => {
  it('returns only just-completed, succeeded, unseen runs (any alias)', () => {
    const recent = [r('campaign', 91, 'SUCCESS'), r('convert', 7, 'FAILED'), r('conductor', 8, 'SUCCESS')];
    const out = newSuccesses(recent, ['campaign', 'conductor'], new Set());
    expect(out.map((x) => x.run_id)).toEqual([91, 8]);
  });
  it('ignores runs that did not complete this tick', () => {
    const recent = [r('profiler', 5, 'SUCCESS')];
    expect(newSuccesses(recent, ['campaign'], new Set())).toEqual([]);
  });
  it('skips runs already surfaced', () => {
    const recent = [r('campaign', 91, 'SUCCESS')];
    expect(newSuccesses(recent, ['campaign'], new Set([91]))).toEqual([]);
  });
});

/**
 * latestCompletionWatermark + hasNewerCompletion drive the focus/visibility refresh: they
 * detect a run that finished while this tab could not observe it active (backgrounded/asleep,
 * or triggered elsewhere), WITHOUT any warehouse read. Pin the monotonic-max + strict-gate
 * semantics so a focus with nothing newer never fires a cache-bust.
 */
const rt = (run_id: number, end_time: number | null): RecentRun => ({
  alias: 'convert', run_id, result_state: 'SUCCESS', run_page_url: null, state_message: null, end_time, scope: null,
});

describe('latestCompletionWatermark', () => {
  it('returns 0 for an empty list', () => {
    expect(latestCompletionWatermark([])).toBe(0);
  });
  it('returns the newest end_time across rows', () => {
    expect(latestCompletionWatermark([rt(1, 1000), rt(2, 3000), rt(3, 2000)])).toBe(3000);
  });
  it('treats a null end_time as 0 (never the max)', () => {
    expect(latestCompletionWatermark([rt(1, null), rt(2, 500)])).toBe(500);
    expect(latestCompletionWatermark([rt(1, null)])).toBe(0);
  });
});

describe('hasNewerCompletion', () => {
  it('is true when a run finished strictly after the watermark', () => {
    expect(hasNewerCompletion([rt(1, 2000)], 1000)).toBe(true);
  });
  it('is false when nothing is newer (equal or older) — no gratuitous cache-bust', () => {
    expect(hasNewerCompletion([rt(1, 2000)], 2000)).toBe(false); // strict >
    expect(hasNewerCompletion([rt(1, 1000)], 2000)).toBe(false);
    expect(hasNewerCompletion([], 2000)).toBe(false);
  });
});
