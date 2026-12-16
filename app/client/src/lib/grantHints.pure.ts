/**
 * Tooltip copy for the app's grant panels — one line per (tier, privilege)
 * explaining WHY the access exists and WHAT it unblocks. Grounded in
 * app/docs/app-sp-grants.md (the two grant tiers) and the convert doc; not invented.
 * Pure, no I/O — unit-tested in grantHints.pure.test.ts.
 *
 * Keyed `${tier}:${privilege}` because the same privilege means different things per tier:
 * Tier 1 SELECT reads the control tables; Tier 2 SELECT reads the tables being migrated.
 * An unknown pair returns '' so the caller renders NO hint (never a fabricated one).
 */
const _GRANT_HINTS: Record<string, string> = {
  '1:USE CATALOG':
    'Lets the app access the control catalog. Reading migration records also requires schema and table privileges.',
  '1:USE SCHEMA':
    'Lets the app access the control schema. Reading the manifest, wave plan and audit log also requires SELECT.',
  '1:SELECT':
    'Provides read access to current and future control tables and views in this schema.',
  '1:MODIFY':
    'The app uses MODIFY on migration_actions to update notes and assignees. This grant does not extend to other control tables.',
  '2:USE CATALOG':
    'Reference the target catalog. Unblocks the profiler reaching this namespace.',
  '2:USE SCHEMA': 'Reference the target schema. Unblocks profiler discovery of its tables.',
  '2:SELECT':
    'Read the tables being migrated. Unblocks dry-run gate checks and validate reads.',
  '2:MANAGE':
    'Supports managing Predictive Optimization on the schema. Ownership stays unchanged. Conversion also requires other privileges.',
};

/** The tooltip line for one grant, or '' when there is no copy for that (tier, privilege). */
export function grantHint(tier: 1 | 2, privilege: string): string {
  return _GRANT_HINTS[`${tier}:${privilege}`] ?? '';
}
