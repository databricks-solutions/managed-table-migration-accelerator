/**
 * workstreamActions.pure — which `migration_actions` kinds each of the eight workstream detail
 * pages OWNS, so a page's Open-Actions card shows only the actions that clear THAT track (not the
 * whole open queue). Pure and deterministic (no React, no I/O) so the mapping is unit-tested and
 * the component just renders the filtered set.
 */

import type { Workstream } from '../../hooks/useMigrationQuery';

/**
 * The fifteen `migration_actions` kinds the engine emits, mirroring backend `actions.ALL_KINDS`
 * (backend/src/migration/actions.py). This is the COMPLETE engine vocabulary — deliberately
 * distinct from the academy's `pages/how/workstreams.pure.ts:ACTION_KINDS`, which lists only the
 * eight kinds the How-it-works academy teaches (it has no ownership track, and its coverage test
 * pins it to exactly those eight). Pinned by a test so a new engine kind can't silently orphan
 * itself from the workstream pages.
 */
export const ALL_ACTION_KINDS = [
  'FREEZE_COMPACTION',
  'UNFREEZE_COMPACTION',
  'STOP_STREAM',
  'RESTART_STREAM',
  'STOP_WRITER_JOB',
  'RESTART_WRITER_JOB',
  'RESHARE_D2D',
  'ENABLE_COMPAT',
  'FIX_PATH_ACCESS',
  'UPGRADE_CONSUMER_DBR',
  'LEASE_OWNERSHIP',
  'RESTORE_OWNERSHIP',
  'RETIRE_MAINTENANCE_JOB',
  'ENABLE_PREDICTIVE_OPTIMIZATION',
  'ENABLE_AUTO_LIQUID',
] as const;

export type ActionKind = (typeof ALL_ACTION_KINDS)[number];

/**
 * The `migration_actions` kinds each of the eight workstream detail pages OWNS. An action belongs
 * to the page whose remediation it is; the generator only emits e.g. `STOP_STREAM` for streaming
 * tables, so keying on `action_kind` is both correct and precise.
 *
 * An empty set means no Open-Actions card on that page. It says nothing about eligibility:
 * an external writer can still block conversion, and writer stops live in workload inspection.
 *
 * Several kinds are deliberately UNMAPPED (see `ORPHAN_ACTION_KINDS`): compaction
 * (`FREEZE_COMPACTION`/`UNFREEZE_COMPACTION`), Delta Sharing (`RESHARE_D2D`), and the writer-job
 * freeze bracket (`STOP_WRITER_JOB`/`RESTART_WRITER_JOB`) have no live detail page — they surface
 * on `/freeze` and `/runbook`. The orphan set is pinned by a test so adopting one into a page
 * stays a deliberate, visible decision.
 */
export const WORKSTREAM_ACTION_KINDS: Record<Workstream, readonly ActionKind[]> = {
  streaming: ['STOP_STREAM', 'RESTART_STREAM'],
  path_access: ['FIX_PATH_ACCESS'],
  compat_mode: ['ENABLE_COMPAT'],
  below_floor: ['UPGRADE_CONSUMER_DBR'],
  ownership: ['LEASE_OWNERSHIP', 'RESTORE_OWNERSHIP'],
  external_writer: [],
  // Concurrent writer jobs own no NEW engine action kind here: scheduled/event writers are frozen
  // via the STOP_WRITER_JOB (PRE) / RESTART_WRITER_JOB (POST) bracket — orphan kinds surfaced on
  // /freeze + /runbook — and ad-hoc writers are advisory (no job to pause). The cockpit carries
  // the freeze action itself.
  writer_jobs: [],
  // Post-convert self-maintenance recommendations (POST_CONVERT, non-blocking). The Maintenance
  // workstream surfaces these + their exact statements and offers a gated, dry-run-first in-page
  // trigger via the enable_optimization alias (job_08c, app-bound M5 in the slot freed from
  // job_09_get_started); execution also remains CLI/job-runnable. See the post-convert
  // maintenance PRD §6.2–§6.3, §8.
  maintenance: ['RETIRE_MAINTENANCE_JOB', 'ENABLE_PREDICTIVE_OPTIMIZATION', 'ENABLE_AUTO_LIQUID'],
};

/** The kinds with no owning workstream page (compaction + reshare + writer freeze/restart). Derived, then asserted. */
export const ORPHAN_ACTION_KINDS: readonly ActionKind[] = ALL_ACTION_KINDS.filter(
  (k) => !Object.values(WORKSTREAM_ACTION_KINDS).some((kinds) => kinds.includes(k)),
);

/** Legacy name: true when the page owns no engine action kind, not a verdict on its tables. */
export function isAdvisoryWorkstream(workstream: Workstream): boolean {
  return WORKSTREAM_ACTION_KINDS[workstream].length === 0;
}

/** Keep only the action rows whose kind is owned by `workstream` (input order preserved). */
export function actionsForWorkstream<T extends { action_kind: string }>(
  rows: readonly T[],
  workstream: Workstream,
): T[] {
  const kinds = new Set<string>(WORKSTREAM_ACTION_KINDS[workstream]);
  return rows.filter((r) => kinds.has(r.action_kind));
}

const workloadKinds = new Set<string>([
  ...WORKSTREAM_ACTION_KINDS.streaming, 'STOP_WRITER_JOB', 'RESTART_WRITER_JOB',
  'FREEZE_COMPACTION', 'UNFREEZE_COMPACTION',
]);

export function isWorkloadAction(kind: string): boolean {
  return workloadKinds.has(kind);
}

/** Review destination, not a launch. Workload inspection covers earlier plans too. */
export function actionDestination(kind: string): string {
  if (isWorkloadAction(kind)) return '/freeze';
  if (kind === 'RESHARE_D2D') return '/waves';
  const owner = Object.entries(WORKSTREAM_ACTION_KINDS).find(([, kinds]) => kinds.some(k => k === kind));
  return owner ? `/workstreams/${owner[0]}` : '/runbook';
}

type NamedRow = { full_name: string | null; scope?: string | null };

/** Only count table names. Keep all schema rows, actions and evidence in the list. */
export function distinctTableCount(rows: readonly NamedRow[]): number {
  const names = new Set<string>();
  for (const r of rows) {
    if (r.scope === 'SCHEMA' || r.scope === 'CATALOG') continue;
    if (typeof r.full_name === 'string' && r.full_name.trim()) names.add(r.full_name);
  }
  return names.size;
}

/** Presentation only: bring exact matches onto page one without mutating the scope input. */
export function linkedFirst<T extends NamedRow>(rows: T[], table?: string): T[] {
  if (!table) return rows;
  return [...rows.filter(r => r.full_name === table), ...rows.filter(r => r.full_name !== table)];
}

/** Small projections (writer sources and grant asks) lack stable IDs and can repeat.
 * Keep occurrences separate; a presentation key is not a physical resource identity. */
export function evidenceKeys<T>(values: readonly T[]): { key: string; value: T }[] {
  const seen = new Map<string, number>();
  return values.map(value => {
    const text = JSON.stringify(value);
    const ordinal = (seen.get(text) ?? 0) + 1;
    seen.set(text, ordinal);
    return { key: `${text}:${ordinal}`, value };
  });
}
