/**
 * Convert migration mode (job_03 / job_04 / job_11 `migration_mode`): COPY (default, the data is
 * copied to the managed location) or IN_PLACE (opt-in preview, no data copy, the path stays the
 * same). Mirrors backend `eligibility.assess_in_place_eligibility` under the shared golden fixture
 * backend/src/tests/fixtures/in_place_eligibility_cases.json.
 *
 * Display + pre-check only: the convert job re-checks every table and refuses the whole wave on
 * any blocker, so this never grants anything the job would not.
 */

export const MIGRATION_MODES = ['COPY', 'IN_PLACE'] as const;
export type MigrationMode = (typeof MIGRATION_MODES)[number];
export const DEFAULT_MIGRATION_MODE: MigrationMode = 'COPY';

/** Engine blocker tokens (eligibility.BLOCKER_IN_PLACE_*), in the engine's order. */
export const BLOCKER_IN_PLACE_NON_DELTA = 'non_delta_format';
export const BLOCKER_IN_PLACE_UNIFORM = 'uniform_iceberg_blocks_in_place';
export const BLOCKER_IN_PLACE_NOT_ENABLED = 'in_place_preview_not_enabled';

export interface InPlaceRow {
  full_name?: string | null;
  data_source_format?: string | null;
  uniform_iceberg_enabled?: boolean | string | null;
}

function truthy(v: boolean | string | null | undefined): boolean {
  return v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true');
}

/** True when a recorded mode (table_manifest.migration_mode) is IN_PLACE. NULL/unknown = COPY. */
export function isInPlace(mode: string | null | undefined): boolean {
  return (mode ?? '').trim().toUpperCase().replace(/[-\s]/g, '_') === 'IN_PLACE';
}

/** In-place blockers for one table — same tokens and order as the engine. */
export function inPlaceBlockers(row: InPlaceRow, inPlaceEnabled: boolean): string[] {
  const out: string[] = [];
  const fmt = (row.data_source_format ?? '').trim().toLowerCase();
  if (fmt && fmt !== 'delta') out.push(BLOCKER_IN_PLACE_NON_DELTA);
  if (truthy(row.uniform_iceberg_enabled)) out.push(BLOCKER_IN_PLACE_UNIFORM);
  if (!inPlaceEnabled) out.push(BLOCKER_IN_PLACE_NOT_ENABLED);
  return out;
}

export interface InPlaceRefusal {
  fullName: string;
  blockers: string[];
}

/** Tables that would make the job refuse an in-place wave (mirror of convert.wave_in_place_refusals). */
export function inPlaceWaveRefusals(rows: readonly InPlaceRow[], inPlaceEnabled: boolean): InPlaceRefusal[] {
  const out: InPlaceRefusal[] = [];
  for (const r of rows) {
    const blockers = inPlaceBlockers(r, inPlaceEnabled);
    if (blockers.length) out.push({ fullName: r.full_name ?? '', blockers });
  }
  return out;
}

/** The job parameter to merge into a convert trigger: nothing for COPY (params unchanged). */
export function migrationModeParam(mode: MigrationMode): { migration_mode?: MigrationMode } {
  return mode === 'IN_PLACE' ? { migration_mode: 'IN_PLACE' } : {};
}

/** Plain-language copy for the mode choice (no engine tokens in visible text). */
export const MODE_COPY = {
  legend: 'How to convert',
  options: {
    COPY: {
      label: 'Copy the data',
      detail: 'The default. Data moves to the managed location.',
    },
    IN_PLACE: {
      label: 'Convert in place',
      detail: 'Preview. No data copy, takes seconds, the path stays the same.',
    },
  },
  inPlaceNote: 'Keep the external location and its credential. The data stays there.',
  refusedLead: 'These tables cannot convert in place. Copy the data, or fix them first.',
  bulkNote: 'Each wave checks its tables first. A wave with any blocked table stops unchanged.',
  technical: 'Sends migration_mode=IN_PLACE (ALTER TABLE … SET MANAGED IN PLACE). The job re-checks every table.',
} as const;

/** How a converted table's recorded mode reads in a table list. */
export function convertedModeLabel(mode: string | null | undefined): string {
  return isInPlace(mode) ? 'In place' : 'Copied';
}
