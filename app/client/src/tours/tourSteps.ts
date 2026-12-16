/**
 * Per-route guided-tour step DATA (onboarding Layer 4 / spec §8.2). Keyed by route pathname; each
 * step targets a stable `data-tour` anchor. Versions identify the copy, never an invitation to start.
 * Pure data + one lookup — no React, no driver.js import here (TourProvider consumes this).
 */
export interface TourStep {
  /** CSS selector for the element to highlight (a `[data-tour="…"]` anchor). Omit for a centered
   *  popover with no highlight. */
  element?: string;
  title: string;
  description: string;
}

export interface RouteTour {
  version: number;
  steps: TourStep[];
}

export const TOURS: Record<string, RouteTour> = {
  '/overview': {
    version: 5,
    steps: [
      {
        element: '[data-tour="nav"]',
        title: 'Find your way',
        description:
          'Migration shows your next review. Find a specific table in Tables, check issues in Needs attention and inspect job runs in Activity. Open Advanced for waves, workloads and recovery options.',
      },
      {
        element: '[data-tour="overview-next"]',
        title: 'Your next step',
        description:
          'Review the scope, impact and outstanding work before confirming a step. If a run was interrupted, inspect the original run first.',
      },
      {
        element: '[data-tour="focus-picker"]',
        title: 'Work on one schema',
        description:
          'Focus changes your view, not the safety checks. Team pins can influence the order of recommendations without approving a conversion.',
      },
      {
        element: '[data-tour="overview-situation"]',
        title: 'Where the migration stands',
        description:
          'Conversion moves a table to managed storage. Validation checks the result. You still need to restart and verify affected streams and review any remaining work.',
      },
      {
        element: '[data-tour="run-controls"]',
        title: 'Check status',
        description:
          'Refreshing status is read-only. Recomputing a recommendation starts a job that updates migration records. Check the original run to verify its outcome.',
      },
      {
        element: '[data-tour="tour-button"]',
        title: 'Replay anytime',
        description:
          'Choose Take a tour on any page that offers a walkthrough. You can leave at any time with Escape.',
      },
    ],
  },
  '/convert': {
    version: 2,
    steps: [
      {
        element: '[data-tour="convert-scope"]',
        title: 'Find a wave',
        description:
          'Filter by schema or bucket to find one wave. The review is read-only. Check included and excluded tables, workloads and reader warnings. Conversion requires Serverless or Databricks Runtime 17.3 LTS or later.',
      },
      {
        element: '[data-tour="convert-gate"]',
        title: 'Review conversion',
        description:
          'Check recent maintenance and confirm compaction is paused through conversion. Separately check VACUUM across all clients. None may have run during the lookback (default 120 minutes). None may be active or scheduled through conversion. Type the wave ID to confirm.',
      },
      {
        element: '[data-tour="convert-preview"]',
        title: 'Read-only readiness board',
        description:
          'Past checks are not approval. The job checks again before conversion. If evidence is missing or a conversion was interrupted, inspect the wave and its original run.',
      },
    ],
  },
  '/waves': {
    version: 2,
    steps: [
      {
        element: '[data-tour="waves-next"]',
        title: 'Available groups',
        description:
          'Use Migration for the current recommendation. A wave’s position in the plan does not tell you whether to convert it.',
      },
      {
        element: '[data-tour="waves-board"]',
        title: 'The wave board',
        description:
          'Open a wave to inspect its tables and follow-up work. Rollback requires a separate eligibility review. It must start before 14 days elapse from the proven conversion intent start.',
      },
    ],
  },
  '/workstreams': {
    version: 2,
    steps: [
      {
        element: '[data-tour="workstreams-grid"]',
        title: 'Review related work',
        description:
          'The same table can appear in several workstreams. Review the evidence for each signal, from path access to maintenance. An empty list does not rule out other dependencies.',
      },
    ],
  },
};

/** The route's tour, or null when a route has none (the header button then hides). */
export function tourForRoute(pathname: string): RouteTour | null {
  return TOURS[pathname.replace(/\/+$/, '').toLowerCase()] ?? null;
}
