/**
 * Tooltip copy for the next-step card fields + post-action flags. Grounded in
 * backend/docs/genie/planning_and_eligibility.md and overview_and_glossary.md. NOTE: the "Compute" field is
 * deliberately omitted — compute/warehouse guidance is handled separately.
 */
export const FIELD_HINTS = {
  job: 'The Databricks job that performs this step. You approve it; the job does the work.',
  selector: 'Check the scope of this step. A schema check can include several waves. Conversion needs one reviewed wave or a complete reviewed batch.',
  reversible:
    'Rollback requires proof. In UTC, rollback must start strictly before conversion intent start plus 336 hours. Cleanup requires separate approval strictly after success end plus 336 hours. Neither is allowed at either deadline, between them or without evidence.',
  time: 'Estimated data copy time based on table sizes. This does not predict the switch time or how long workloads stay paused.',
  maxDowntime:
    'Estimated switch time for one table, not a guaranteed limit. Workloads can stay paused longer. Uninterrupted name-based reads require DBR 16.4 LTS or later.',
  blastRadius:
    'Distinct downstream consumers from Unity Catalog lineage (sampled, ~90-day). A floor, not exact — "no evidence" is not "no consumers".',
  owners: 'Owning teams/users of the affected tables — who to coordinate with.',
  tables: 'Recorded count for this step. Check the exact members and exclusions before approving any change.',
  streamingRestart:
    'After conversion or rollback, restart every streaming reader and writer from its checkpoint. Verify each new run or update. Neither validation nor an empty queue proves a restart.',
  reshare:
    'Databricks-to-Databricks recipients do not pick up the new location automatically. Re-share affected tables with history and verify membership.',
  compat:
    'Check external readers before conversion. Prefer UC open APIs. Read-only Compatibility Mode is a fallback for managed tables. Choose a distinct empty location for each table.',
  belowFloor:
    'Check readers and writers below the recommended DBR 15.4 LTS. Missing runtime evidence does not establish compatibility. Conversion and rollback require Serverless or DBR 17.3 LTS or later.',
  readinessCheck:
    'A dry run or schema check updates migration records without converting. A past pass does not approve conversion. The job checks live conditions again.',
  freezeBracket:
    'Review shared jobs, streams and schema settings before pausing. A preview is not a pause. Restart and verify separately. Prior pauses stay in place and redundant maintenance may stay paused. Inspect uncertain changes before acting.',
  writerJobs:
    'Review scheduled and event-triggered writers found in lineage. Coordinate other writers with their owners. Restoring a schedule does not prove a run started. Inspect the original run if the outcome is uncertain.',
  writerVerdict:
    'A schedule estimate is advisory. It neither permits nor blocks conversion. Unknown does not mean idle. The job checks recorded stops and recent activity separately.',
  willChange:
    'The reviewed targets, excluding skipped tables. This is not a result. A change in membership needs a fresh review. Inspect interrupted work in Activity.',
  sizeBand:
    'The table’s size bucket from DESCRIBE DETAIL, used to estimate copy time and to cap how much a single wave carries. A band, not exact bytes.',
  waveFlags:
    'Recorded streaming, path access or external reader signals. An amber dot means a signal changed since planning. Review the evidence and the plan before converting.',
  eligibility:
    'The engine’s assessment for this table — ELIGIBLE, BLOCKED, or NEEDS_REVIEW — from the profiler and dry-run. BLOCKED means a hard prerequisite failed; NEEDS_REVIEW means a signal needs a human decision before the table can be planned.',
  tableState:
    'Where the table sits in the migration lifecycle (DISCOVERED → ASSESSED → DRY_RUN_OK → CONVERTING → CONVERTED → VALIDATED …). It reflects recorded control state, not a live read of the table.',
  flaggedEvidence:
    'Why the scanner flagged this table for the workstream — the access/runtime note or blocker it recorded. Evidence is sampled and best-effort, so its absence is never proof the table is safe.',
  pathVerify:
    'Use the table name first. The scan must recheck every previously located source without finding the path. Zero matches alone are not proof. Redirect needs explicit opt-in for eligible Databricks consumers. External tools require 90 days without path use.',
} as const;

/**
 * A structured card explainer: the What / When to use / Keep in mind shape rendered by
 * `InfoCard` (a HoverCard) as three formatted sections. This replaced the old pre-joined
 * `\n\n` strings crammed into a native-`title` tooltip, which could not render structure.
 */
export type CardHint = {
  what: string;
  when: string;
  keepInMind: string;
};

/**
 * Card-level explainers for the Convert page cards, shown via `InfoCard` next to each card title.
 * Each hint follows a What / When to use / Keep in mind shape, grounded in the card's own
 * CardDescription, backend/docs/state-machine.md, backend/docs/contracts/jobs.md, and
 * lib/convertScope.pure.ts. No fabricated, table-specific facts.
 */
export const CARD_HINTS: Record<string, CardHint> = {
  convertExpert: {
    what: 'Find one current wave for the same read-only conversion review used on Migration.',
    when: 'Use a schema or bucket to find a wave. Select an isolated streaming wave explicitly.',
    keepInMind: 'A filter is not approval. Rollback needs a separate historical review by exact table or original plan and wave IDs.',
  },

  campaign: {
    what: 'Check readiness for one schema. This updates migration records and refreshes the recommendation.',
    when: 'Review all affected tables, including other waves in the same schema.',
    keepInMind: 'Including streaming in the verdict does not approve streaming conversion. A pass is a point-in-time check.',
  },

  convertByScope: {
    what: 'Review conversion of one wave in the current plan. Check targets, exclusions, shared workloads and reader warnings.',
    when: 'Only approve after the required checks pass. Type the exact wave ID. The job rechecks live conditions.',
    keepInMind: 'Confirm paused compaction separately from the VACUUM window. Across all clients, no VACUUM may have run during the lookback (default 120 minutes). None may be active or scheduled through conversion. Quiet logs are not enough.',
  },

  scopePreview: {
    what: 'Inspect the current plan and recorded checks by wave. Opening a review starts no job.',
    when: 'Compare the plan and wave IDs, source and observation time before deciding.',
    keepInMind: 'Missing evidence is not a pass. Inspect the original run for interrupted work. Never repeat an uncertain operation.',
  },
};
