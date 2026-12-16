/**
 * directGuides.pure — the static, self-contained step-by-step content for the "Run it directly"
 * module's guides sub-tab. Three walkthroughs based on:
 *   - cockpit   → docs/10-cockpit-and-conductor.md  (read a wave or batch briefing)
 *   - adhoc     → docs/11-using-notebooks.md         (prepare or assess one scope)
 *   - notebooks → docs/13-estate-migration-playbook.md (the full estate, stage by stage)
 *
 * Pure data only — no React, no I/O. The StepGuides component renders it; the test pins its
 * integrity (ids, coverage, ordered stages) so a doc/tooling change is reflected here on purpose.
 */

import { HOW_HELP, HOW_LABELS, type HOW_REVIEWS } from './howCopy';

export type GuideId = 'cockpit' | 'adhoc' | 'notebooks';

export interface GuideStep {
  title: string;
  body: string;
  /** Reference only, not an instruction to run a worker notebook directly. */
  notebook?: string;
  review?: keyof typeof HOW_REVIEWS;
  /** A briefing or preparation example, never approval. */
  code?: string;
}

export interface Guide {
  id: GuideId;
  /** Tab label. */
  label: string;
  /** One-line summary shown under the active tab. */
  tagline: string;
  /** Lead paragraph. */
  intro: string;
  steps: GuideStep[];
  /** Closing caveat. */
  note: string;
}

const COCKPIT: Guide = {
  id: 'cockpit',
  label: HOW_LABELS.cockpit,
  tagline: 'Read the briefing before deciding on one step.',
  intro:
    'The interactive cockpit reads the recommendation. It can request a deployed job only after your approval. Verify the installation and matching job versions before use.',
  steps: [
    {
      title: HOW_LABELS.briefing,
      body: 'Use action=show for the current status and recommendation. If evidence is missing, stale or conflicting, inspect it. Recomputing the recommendation is a separate job. Do not invent a command.',
      notebook: '09_cockpit.py',
      code: 'action=show',
    },
    {
      title: HOW_LABELS.focus,
      body: 'Set target_schema for the recommendation in that scope. A missing focused step is not a request to act on the estate. Clear the field to see the team recommendation.',
      notebook: '09_cockpit.py',
      code: 'action=show  target_schema=<catalog.schema>',
    },
    {
      title: HOW_LABELS.pins,
      body: 'Team pins change recommendation order only, after work already in flight. Adding a pin (pin_action=add) needs one scope and a reason. Review or reorder pins on Migration.',
      notebook: '08_conductor.py',
    },
    {
      title: HOW_LABELS.convert,
      body: 'Check the plan, wave, bucket, members and exclusions. Match expected_plan_run_id and expected_scope_digest to that same briefing. A streaming wave needs explicit selection. The cockpit uses the recommended wave, not a schema shortcut.',
      notebook: '09_cockpit.py',
      review: 'convert',
    },
    {
      title: HOW_LABELS.bulk,
      body: 'For batch work, use the bulk cockpit briefing with an explicit batch ID. Check all waves, even finished ones. Match plan_run_id, batch_id and expected_batch_digest to one complete review. Individual wave checks cannot replace it.',
      notebook: '11_bulk_cockpit.py',
      review: 'bulk',
    },
    {
      title: HOW_LABELS.validate,
      body: `${HOW_HELP.maintenance} In either cockpit, confirm_convert and confirm_vacuum_window are independent decisions. Treat action=advance as a launch, never a status check. Clear the review and confirmations after each attempt. ${HOW_HELP.outcome}`,
      notebook: '09_cockpit.py',
      review: 'results',
    },
    {
      title: HOW_LABELS.manual,
      body: 'The interactive cockpit offers action=advanced for tasks like exporting the runbook or reading the blocker digest. Both manual=rollback and manual=cleanup print guidance only. Neither starts a preview.',
      notebook: '09_cockpit.py',
      review: 'rollback',
    },
  ],
  note: HOW_HELP.uncertain,
};

const ADHOC: Guide = {
  id: 'adhoc',
  label: HOW_LABELS.oneStage,
  tagline: 'Choose one preparation step.',
  intro:
    'These examples write migration records. Check for work in progress and review your deployed defaults first. Replace the example target and names before using a command.',
  steps: [
    {
      title: HOW_LABELS.discover,
      body: `${HOW_HELP.assessment} Check existing results first. Filters limit this scan, not all records in the plan.`,
      notebook: '00_profiler.py',
      code: 'databricks bundle run job_00_profiler -t dev --params catalog_filter=main,schema_filter=sales',
    },
    {
      title: HOW_LABELS.scan,
      body: HOW_HELP.path,
      notebook: '01_source_scan.py',
      code: 'databricks bundle run job_01_source_scan -t dev --params scan_source=true,scan_mode=targeted_jobs',
    },
    {
      title: HOW_LABELS.plan,
      body: 'Planning replaces the current plan, including other schemas. Coordinate with other operators first. A changed plan needs a new review.',
      notebook: '02_wave_planner.py',
      code: 'databricks bundle run job_02_wave_planner -t dev',
    },
    {
      title: HOW_LABELS.maintenance,
      body: 'Refresh recorded maintenance jobs and actions for one schema. This does not pause anything or establish that no other clients are active.',
      notebook: '03b_compaction_scan.py',
      code: 'databricks bundle run job_03b_compaction_scan -t dev --params target_schema=main.sales',
    },
    {
      title: HOW_LABELS.prepare,
      body: 'A dry run uses catalog and schema filters and can include several waves. Inspect the accepted checks. A pass alone does not approve conversion.',
      notebook: '03_dry_run.py',
      code: 'databricks bundle run job_03_dry_run -t dev --params catalog_filter=main,schema_filter=sales',
    },
  ],
  note: 'Recheck the published recommendation after a change. Missing evidence needs inspection, not another launch.',
};

const NOTEBOOKS: Guide = {
  id: 'notebooks',
  label: HOW_LABELS.walkthrough,
  tagline: 'Follow one wave through the jobs.',
  intro:
    'Notebook names identify the work behind each step. Use the reviewed procedures, not the worker notebooks directly. Start with the current recommendation, not necessarily the first step.',
  steps: [
    {
      title: HOW_LABELS.setup,
      body: `Use ${HOW_HELP.runtime} for conversion, including UniForm, rollback and cleanup. ${HOW_HELP.deployment} Check the managed location and access with the owner.`,
    },
    {
      title: HOW_LABELS.discover,
      body: `Check existing discovery evidence and any gaps. ${HOW_HELP.assessment} Check consumers by name, including writers that may not appear in sampled lineage.`,
      notebook: '00_profiler.py',
    },
    {
      title: HOW_LABELS.plan,
      body: 'Review the current groups and held tables. A pilot limits initial impact. Replanning replaces the plan and invalidates earlier conversion reviews.',
      notebook: '02_wave_planner.py',
    },
    {
      title: HOW_LABELS.prepare,
      body: 'Check the schema and resolve blockers. The dry run updates migration records, not source tables. Schedule estimates are advisory.',
      notebook: '03_dry_run.py',
    },
    {
      title: HOW_LABELS.freeze,
      body: 'Preview shared maintenance, writers, streams and schema settings. Coordinate manual stops. Verify the workspace independently for ambiguous maintenance jobs. Only a human in Jobs can confirm that workspace. Check that each required pause took effect before conversion.',
      notebook: '03c_freeze.py',
      review: 'workloads',
    },
    {
      title: HOW_LABELS.lease,
      body: 'Review the convert identity, missing permissions and affected objects. Authorize grants only what that identity can grant itself. Ownership never changes. Forward the supplied request to the named grantor for anything else.',
      notebook: '03d_lease_ownership.py',
    },
    {
      title: HOW_LABELS.convert,
      body: `${HOW_HELP.review} Check reader warnings and type the exact ID in the app. ${HOW_HELP.maintenance} The job rechecks live conditions. A changed scope requires a new review.`,
      notebook: '04_convert.py',
      review: 'convert',
    },
    {
      title: HOW_LABELS.validate,
      body: `Check the schema filters before requesting validation. A failed required check leaves the table CONVERTED. ${HOW_HELP.outcome}`,
      notebook: '05_validate.py',
      review: 'results',
    },
    {
      title: HOW_LABELS.unfreeze,
      body: `${HOW_HELP.forward} Check future triggers for VACUUM conflicts before restoring. ${HOW_HELP.restart}`,
      notebook: '05b_unfreeze_verify.py',
      review: 'workloads',
    },
    {
      title: HOW_LABELS.reshare,
      body: 'Re-share Databricks-to-Databricks tables with history and verify membership. Recipients do not get the new location automatically.',
      notebook: '08_reshare.py',
    },
    {
      title: HOW_LABELS.compat,
      body: 'Prefer UC open APIs. For readers that cannot use them, review read-only Compatibility Mode with a distinct empty location per table. Defer a sharing or reader decision with a reason and reopen it later. Never defer a required restart.',
      notebook: '08b_enable_compat.py',
    },
    {
      title: HOW_LABELS.optimize,
      body: HOW_HELP.optimize,
      notebook: '08c_enable_optimization.py',
    },
    {
      title: HOW_LABELS.rollback,
      body: `Only if needed: choose full_name or the historical plan_run_id and wave_id. Check every member, exclusions, original object and conversion cycle. Stop streams and pause triggers with the owners. For approval in Jobs, use the same scope, expected_recovery_digest from the complete preview and a reason. ${HOW_HELP.deadlines} Rollback targets the exact prior configuration. Verify restoration and fresh stream runs afterward.`,
      notebook: '06_rollback.py',
      review: 'rollback',
    },
    {
      title: HOW_LABELS.recovery,
      body: `${HOW_HELP.recovery} Recovery can publish a proven conversion or finish restoration for an external table. If still managed after interrupted rollback, approval may issue a new rollback within the original window only.`,
      review: 'recovery',
    },
    {
      title: HOW_LABELS.cleanup,
      body: `${HOW_HELP.cleanup} The maintenance window confirmation never authorizes cleanup. ${HOW_HELP.grants} Inspect uncertain cleanup without repeating it.`,
      notebook: '07_post_convert_cleanup.py',
      review: 'cleanup',
    },
  ],
  note: 'Rollback and cleanup are separate decisions, not automatic next steps. A finished plan can still have held tables.',
};

export const GUIDES: Guide[] = [COCKPIT, ADHOC, NOTEBOOKS];

export const GUIDE_IDS: GuideId[] = GUIDES.map((g) => g.id);

export function getGuide(id: GuideId): Guide | undefined {
  return GUIDES.find((g) => g.id === id);
}
