import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { UncertainSubmission } from '../hooks/jobTriggerContract';
import { useCatalog } from './CatalogProvider';
import {
  departedRuns,
  hasNewerCompletion,
  isSuccessResultState,
  latestCompletionWatermark,
  parseActiveRuns,
  parseRecentRuns,
  reconcileRuns,
  recordRun,
  startTracking,
  type ActiveRun,
  type RecentRun,
} from './activeRuns.pure';

/**
 * ActiveRunsProvider — the single client-side source of "what jobs are running now".
 *
 * It polls GET /api/jobs/active on a slow cadence and exposes the active runs plus
 * isActive(alias). Two things read it: the header run pill (shows progress + a deep link)
 * and every trigger control (disables itself when its job is already running, so the UI
 * agrees with the server's 409 de-dup before the operator even clicks).
 *
 * Disappearance can signal a control-table change. Refresh those reads but never
 * call a job finished without a matching terminal Jobs observation.
 */

interface ActiveRunsValue {
  runs: ActiveRun[];
  pollStatus: 'loading' | 'ready' | 'unavailable';
  /** Exact parents no longer in the active list, even when history has not caught up. */
  tracked: RecentRun[];
  /** Jobs browse results cannot confirm or clear these request IDs. */
  uncertainSubmissions: UncertainSubmission[];
  markUncertain: (submission: UncertainSubmission) => void;
  dismissUncertain: (requestId: string) => void;
  /** True while a run of this alias is active — used to disable a re-trigger. */
  isActive: (alias: string) => boolean;
  /** Poll immediately (e.g. right after firing a job) so the pill appears without waiting. */
  refetch: () => void;
  /** Optimistically record a just-triggered run so isActive + the open-run link are true at
   *  once (before the next poll observes it). The poll reconciles within one interval. */
  markActive: (run: ActiveRun) => void;
  /** Terminal failures, cancellations and other non-success Jobs results, newest last. */
  failures: RecentRun[];
  dismissFailure: (runId: number, alias?: string) => void;
  /** Jobs completions only, not verified operations. */
  successes: RecentRun[];
  dismissSuccess: (runId: number, alias?: string) => void;
}

const Ctx = createContext<ActiveRunsValue | null>(null);

// 7s: within the design's 5–10s active-run cadence. Slow enough for a ~15-job fan-out,
// fast enough that the pill feels live and completion-refresh lands within a few seconds.
const POLL_MS = 7000;

// A backgrounded/asleep tab throttles the poll timer, so a run that finishes while you are
// away is never seen "active" and the completion-refresh below never fires. On focus/visibility
// regain we re-check via a CHEAP Jobs-API completion watermark and bump the (expensive) SQL
// cache only when something genuinely finished — never on a timer, never when nothing changed.
// Coalesce the paired focus+visibilitychange events, and debounce against the 7s poll's own
// completion bump so a single completion can't rotate the token twice.
const FOCUS_COALESCE_MS = 1000;
const BUMP_DEBOUNCE_MS = 3000;

export function ActiveRunsProvider({ children }: { children: ReactNode }) {
  const { workspaceHost, workspaceId, user, catalog, schema } = useCatalog();
  // Navigation and refresh retain Activity. Identity changes retire the old
  // provider, including any in-flight callbacks bound to its state.
  const scope = JSON.stringify([workspaceHost, workspaceId, user, catalog, schema]);
  return <ScopedActivity key={scope}>{children}</ScopedActivity>;
}

function ScopedActivity({ children }: { children: ReactNode }) {
  const { bumpRefresh } = useCatalog();
  const [uncertainSubmissions, setUncertain] = useState<UncertainSubmission[]>([]);
  const markUncertain = useCallback(({ alias, requestId }: UncertainSubmission) => {
    setUncertain((prev) => prev.some((s) => s.requestId === requestId) ? prev : [{ alias, requestId }, ...prev]);
  }, []);
  const dismissUncertain = useCallback((requestId: string) => {
    setUncertain((prev) => prev.filter((s) => s.requestId !== requestId));
  }, []);
  const [pollStatus, setPollStatus] = useState<ActiveRunsValue['pollStatus']>('loading');
  const [watch, setWatch] = useState(startTracking);
  const current = useRef(watch);
  const publish = useCallback((next: typeof watch) => {
    current.current = next;
    setWatch(next);
  }, []);
  const { runs, tracked, notices } = watch;
  const successes = notices.filter((r) => isSuccessResultState(r.result_state));
  const failures = notices.filter((r) => !isSuccessResultState(r.result_state));
  // Bumping this state re-runs the effect, forcing an immediate poll on demand.
  const [pollNow, setPollNow] = useState(0);
  const refetch = useCallback(() => setPollNow((n) => n + 1), []);

  // Focus/visibility completion-refresh state. lastWatermarkRef seeds to mount time (in the
  // effect below, kept out of render to satisfy the purity lint) so any run that already
  // finished — and is therefore already reflected in this fresh page load — never triggers a
  // bump; only a run completing AFTER mount can. lastBumpAtRef debounces a focus bump against
  // the poll's own completion bump; lastFocusCheckRef coalesces the paired focus +
  // visibilitychange events into one check per tab return.
  const lastWatermarkRef = useRef<number>(0);
  const lastBumpAtRef = useRef<number>(0);
  const lastFocusCheckRef = useRef<number>(0);
  useEffect(() => {
    // Seed the baseline at mount. Runs before any user focus/visibility event can fire.
    lastWatermarkRef.current = Date.now();
  }, []);

  const dismiss = useCallback((runId: number, alias?: string) => {
    const prev = current.current;
    publish({ ...prev, notices: prev.notices.filter((r) => r.run_id !== runId || (alias && r.alias !== alias)) });
  }, [publish]);

  const markActive = useCallback((run: ActiveRun) => {
    publish(recordRun(current.current, run));
  }, [publish]);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;

    async function poll() {
      const previous = current.current.runs;
      try {
        const res = await fetch('/api/jobs/active', { headers: { accept: 'application/json' } });
        const next = res.ok ? parseActiveRuns(await res.json()) : null;
        if (!next) throw new Error('Active jobs unavailable');
        if (cancelled || previous !== current.current.runs) return;
        const aliases = new Set(departedRuns(previous, next).map((r) => r.alias));
        let recent: RecentRun[] = [];
        if (aliases.size) {
          try {
            const rr = await fetch(`/api/jobs/recent?aliases=${encodeURIComponent([...aliases].join(','))}`, {
              headers: { accept: 'application/json' },
            });
            if (rr.ok) recent = parseRecentRuns(await rr.json()) ?? [];
          } catch {
            // Preserve the parent for inspection with no terminal observation.
          }
        }
        // A trigger may have returned while either read was in flight. Never
        // overwrite its parent or re-show a notice dismissed during the read.
        if (cancelled || previous !== current.current.runs) return;
        const updated = reconcileRuns(current.current, next, recent);
        publish(updated);
        setPollStatus('ready');
        if (departedRuns(previous, updated.runs).length) {
          bumpRefresh();
          lastWatermarkRef.current = Date.now();
          lastBumpAtRef.current = Date.now();
        }
      } catch {
        if (!cancelled) setPollStatus('unavailable');
      } finally {
        if (!cancelled) timer = window.setTimeout(() => void poll(), POLL_MS);
      }
    }

    void poll();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [bumpRefresh, pollNow, publish]);

  // Focus/visibility completion-refresh: a backgrounded/asleep tab throttles the poll above, so
  // a run that finishes while you are away — or is triggered from another tab / the CLI — is
  // never observed active and never refreshes this tab. On return we (1) force one immediate
  // active poll to reconcile the pill, and (2) fetch the CHEAP Jobs-API /api/jobs/recent and
  // bumpRefresh ONLY when a run completed after our watermark. A focus with nothing newer does
  // zero warehouse reads and no screen blank; the expensive SQL re-read stays event-driven.
  useEffect(() => {
    function onVisible() {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastFocusCheckRef.current < FOCUS_COALESCE_MS) return; // coalesce focus + visibilitychange
      lastFocusCheckRef.current = now;
      refetch(); // cheap Jobs-API active poll — reconcile the live pill / isActive
      void (async () => {
        try {
          const res = await fetch('/api/jobs/recent', { headers: { accept: 'application/json' } });
          if (!res.ok) return;
          const recent = parseRecentRuns(await res.json());
          if (!recent) return;
          if (Date.now() - lastBumpAtRef.current < BUMP_DEBOUNCE_MS) return; // don't double-fire with the poll
          if (hasNewerCompletion(recent, lastWatermarkRef.current)) {
            bumpRefresh();
            lastWatermarkRef.current = latestCompletionWatermark(recent);
            lastBumpAtRef.current = Date.now();
          }
        } catch {
          // Best-effort: a failed recent-read never blocks the tab.
        }
      })();
    }
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [bumpRefresh, refetch]);

  const isActive = useCallback((alias: string) => runs.some((r) => r.alias === alias), [runs]);

  return (
    <Ctx.Provider
      value={{ runs, tracked, pollStatus, isActive, refetch, markActive, uncertainSubmissions, markUncertain,
        dismissUncertain, failures, dismissFailure: dismiss,
        successes, dismissSuccess: dismiss }}
    >
      {children}
    </Ctx.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useActiveRuns(): ActiveRunsValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useActiveRuns must be used within <ActiveRunsProvider>');
  return v;
}
