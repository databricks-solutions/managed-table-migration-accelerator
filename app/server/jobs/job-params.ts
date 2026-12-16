import { z } from 'zod';
import type { IJobsConfig } from '@databricks/appkit';
import { VACUUM_WINDOW_CONFIRMATION } from './vacuum-window.pure.js';

/**
 * Run-now parameter schemas for the 19 app-triggerable jobs, from the backend
 * docs/contracts/jobs.md (post-BE-02 promotions). ONLY run-now-settable params appear;
 * deploy-fixed and widget-only params are excluded — the job ignores them silently, so
 * .strict() REJECTS any that are sent (a loud 400 beats a silent no-op).
 *
 * Alias keys are the SHORT names (profiler, wave_planner, …), not the bundle resource
 * keys (job_00_profiler, …) — mirroring those would produce DATABRICKS_JOB_JOB_00_PROFILER.
 * (The former standalone `source_scan` alias was folded into `profiler` — the discovery chunk.)
 * Job IDs come from bundle resolution: each alias maps to DATABRICKS_JOB_<ALIAS_UPPER>
 * (e.g. `profiler` → DATABRICKS_JOB_PROFILER). This module supplies only the params
 * schemas; the plugin merges them with the env-resolved IDs.
 *
 * taskType is intentionally NOT set: the contract documents param names, not task types,
 * and this plugin maps params to task-specific SDK fields (notebook_params, …) with no
 * job_parameters option. Setting the wrong taskType would send params the job silently
 * ignores — the T3 failure. The send-mapping must be resolved per job's actual task type
 * before triggers fire; validation (the guard) runs before mapping and is correct now.
 */

const s = () => z.string().optional();
const b = () => z.boolean().optional();
const i = () => z.number().int().optional();

// Echo the reviewed identity exactly: never trim, split or deduplicate a request.
const reviewedId = z.string().regex(/^[^,;\s]+$/, 'Supply exactly one reviewed ID without whitespace or separators.');
export const reviewedDigest = z.string().regex(/^[0-9a-f]{64}$/, 'Supply the reviewed 64-character lowercase SHA-256 digest.');
const convertConfirmations = {
  confirm_compaction_paused: z.literal(true, { error: 'Explicitly confirm compaction is paused for the reviewed scope.' }),
  confirm_vacuum_window: z.literal(true, { error: VACUUM_WINDOW_CONFIRMATION }).describe(VACUUM_WINDOW_CONFIRMATION),
} as const;

/** A reviewed, named wave is deliberate selection even for streaming. No wider opt-in. */
export const CONVERT_SELECTOR_FIELDS = {
  wave_ids: reviewedId,
  expected_plan_run_id: reviewedId,
  expected_scope_digest: reviewedDigest,
  ...convertConfirmations,
} as const;

/** Both HTTP and MCP reject extra selectors, overrides and the CLI-only unreviewed switch. */
export function applyConvertSelectorRules<T extends z.ZodObject<typeof CONVERT_SELECTOR_FIELDS>>(schema: T) {
  return schema.strict();
}

const convertParams = applyConvertSelectorRules(z.object(CONVERT_SELECTOR_FIELDS));
// No gate overrides or tuning knobs on a reviewed batch.
const bulkConvertParams = z.object({
  plan_run_id: reviewedId,
  batch_id: reviewedId,
  expected_batch_digest: reviewedDigest,
  ...convertConfirmations,
}).strict();

// Match cleanup_guard.selector's three unquoted name parts, but never strip input.
export const recoveryTable = z.string().regex(/^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+){2}$/u,
  'Supply one exact full_name (catalog.schema.table), without spaces or wildcards.');
const recoveryId = reviewedId.refine((id) => !/[*?{}]|\p{Cc}|\p{Cs}/u.test(id), 'Supply one exact ID.');
const recoveryFields = {
  full_name: recoveryTable.optional(),
  plan_run_id: recoveryId.optional(),
  wave_id: recoveryId.optional(),
  recover_operation_id: recoveryId.optional().describe('Only for deliberate recovery of one interrupted rollback on one table.'),
};
export const rollbackImpactArgs = z.object(recoveryFields).strict().refine(
  (v) => v.full_name !== undefined
    ? v.plan_run_id === undefined && v.wave_id === undefined
    : v.plan_run_id !== undefined && v.wave_id !== undefined && v.recover_operation_id === undefined,
  { message: 'Use full_name OR an exact historical plan_run_id and wave_id. recover_operation_id requires full_name.' },
);
export type RollbackScope = z.infer<typeof rollbackImpactArgs>;
const rollbackParams = rollbackImpactArgs.safeExtend({
  reason: z.string().refine((reason) => reason.trim() !== '', 'Give a nonblank reason for rollback.'),
  expected_recovery_digest: reviewedDigest.describe('Copy from the complete rollback impact for this exact selector.'),
});
const cleanupParams = z.object({
  full_name: recoveryTable,
  max_tables: z.number().int().positive().optional(),
  // The app has no authority to enable handback (confirm_execute) or estate cleanup.
  confirm_vacuum: z.literal(true, { error: 'Explicitly approve irreversible VACUUM for this table with confirm_vacuum=true.' })
    .describe('Explicit human approval for irreversible VACUUM of this exact table, independent of permission handback.'),
}).strict();

/** Reviewed jobs must go through the checked trigger, never AppKit's /run. */
export function triggerParams(alias: string): z.ZodType<Record<string, unknown>> | undefined {
  if (alias === 'convert') return convertParams;
  if (alias === 'bulk_convert') return bulkConvertParams;
  if (alias === 'rollback') return rollbackParams;
  if (alias === 'cleanup') return cleanupParams;
  return migrationJobs.jobs?.[alias]?.params;
}

/**
 * 08 / 08b finish-action fields (jobs.md §13/§14). `defer` sets re-share / Compat actions the tool
 * can't close aside (DEFERRED, stops holding the wave); `reopen` returns them to OPEN. `action_keys`
 * (comma-separated) narrows either to named actions — the app's per-action buttons send exactly one.
 */
export const FINISH_ACTION_FIELDS = {
  finish_action: z.enum(['run', 'defer', 'reopen']).optional(),
  defer_reason: s(),
  action_keys: s(),
} as const;

/**
 * M6.1 bulk selector: every wave in this parallel batch (requires plan_run_id). The jobs take it
 * FIRST, then the wave pin, then target_schema (they ignore the others; they do not raise if both
 * are given). Omit when blank. App-only while bulk is withheld: the MCP schemas omit it.
 */
export const BATCH_SELECTOR_FIELD = { batch_id: s() } as const;

// Authorize (03d, alias lease_ownership): self-grant the convert identity's missing privileges.
// Same run-now selector shape as freeze/unfreeze_verify. operator is NOT here — Plan 1 injects it
// server-side; .strict() would reject a client-sent one. The job's table_owner_group parameter is
// deprecated (ignored), so the app never sends it.
export const LEASE_OWNERSHIP_FIELDS = {
  plan_run_id: s(),
  wave_id: s(),
  target_schema: s(),
  confirm_execute: b(),
} as const;

export const RESHARE_FIELDS = {
  plan_run_id: s(),
  wave_id: s(),
  target_schema: s(),
  confirm_execute: b(),
  ...FINISH_ACTION_FIELDS,
} as const;

export const ENABLE_COMPAT_FIELDS = {
  plan_run_id: s(),
  wave_id: s(),
  target_schema: s(),
  confirm_execute: b(),
  compat_location: s(),
  compat_location_map: s(), // JSON-encoded string (job params must be primitives)
  ...FINISH_ACTION_FIELDS,
} as const;

// 08c POST_CONVERT maintenance: enable Predictive Optimization (opt-in) + automatic liquid
// clustering (opt-out). confirm_execute defaults to dry-run in the UI. operator is NOT here —
// job-trigger.ts injects it after the strict parse. Mirrors backend/resources/
// job_08c_enable_optimization.yml params.
export const ENABLE_OPTIMIZATION_FIELDS = {
  plan_run_id: s(),
  wave_id: s(),
  target_schema: s(),
  enable_po_on_convert: b(),
  auto_liquid_policy: z.enum(['enable_eligible', 'recommend', 'off']).optional(),
  confirm_execute: b(),
} as const;

/**
 * The profiler's read-only discovery knobs (profile + optional source scan). The MCP
 * mtm_run_profiler advertises ONLY these, so the read-only tool can never record an opt-in.
 */
export const PROFILER_DISCOVERY_FIELDS = {
  run_profiler: b(),
  run_source_scan: b(),
  force_rescan: b(),
  catalog_filter: s(), // glob
  schema_filter: s(), // glob
  scan_mode: z.enum(['targeted_jobs', 'broad']).optional(),
  workspace_paths: s(), // source scan, advanced
  exclude_paths: s(), // source scan, advanced
  max_notebooks: i(), // source scan, advanced
} as const;

/**
 * Path-based redirect opt-in (job_00_profiler's gated 01b task). `none` is the job default and
 * excludes the task. The engine re-checks eligibility in the job; these rules only reject calls
 * the job would refuse or ignore. Shared with the MCP mtm_opt_in_path_redirect schema.
 */
export const PATH_REDIRECT_ACTIONS = ['none', 'accept', 'revoke'] as const;
export const PATH_REDIRECT_FIELDS = {
  path_redirect_action: z.enum(PATH_REDIRECT_ACTIONS).optional(),
  path_redirect_tables: s(), // full names, comma-separated (mirrors path_access.parse_optin_tables)
  path_redirect_reason: s(),
  confirm_execute: b(),
} as const;

/** Mirrors path_access.parse_optin_tables: split on commas, semicolons, or whitespace. */
export const namesOptInTable = (v: unknown): boolean =>
  typeof v === 'string' && v.split(/[,;\s]+/).some((t) => t.trim() !== '');

const isOptInAction = (a: unknown): boolean => a === 'accept' || a === 'revoke';

export function applyPathRedirectRules<T extends z.ZodObject<z.ZodRawShape>>(schema: T) {
  return schema
    // The one no-op combo: run_profiler=false with neither the scan nor an opt-in requested.
    // Defaults (all omitted) are profiler-only. Source-scan-only and opt-in-only are both valid.
    .refine(
      (v) => !(v.run_profiler === false && v.run_source_scan !== true && !isOptInAction(v.path_redirect_action)),
      { message: 'With run_profiler=false you must set run_source_scan=true or a path_redirect_action (nothing would run otherwise).' },
    )
    .refine(
      (v) => !isOptInAction(v.path_redirect_action) || namesOptInTable(v.path_redirect_tables),
      { message: 'path_redirect_action needs path_redirect_tables (there is no implicit opt-in-all).' },
    )
    .refine(
      (v) =>
        v.path_redirect_action !== 'accept' ||
        (typeof v.path_redirect_reason === 'string' && v.path_redirect_reason.trim() !== ''),
      { message: 'path_redirect_action=accept requires a non-blank path_redirect_reason.' },
    )
    .refine(
      (v) => isOptInAction(v.path_redirect_action) || (!v.path_redirect_tables && !v.path_redirect_reason && v.confirm_execute === undefined),
      { message: 'path_redirect_tables, path_redirect_reason, and confirm_execute apply only with path_redirect_action=accept|revoke.' },
    );
}

/**
 * Team pins (job_08_conductor's gated pin task, `migration.focus`). `none` is the job default and
 * excludes the task, so a plain recommendation refresh (`{}`) is unchanged. The job re-validates
 * against the current plan (scope must be in it, ≤10 pins); these rules only reject calls the job
 * would refuse or ignore. Shared with the MCP mtm_set_focus_pins schema.
 */
export const PIN_ACTIONS = ['none', 'add', 'remove', 'move', 'clear'] as const;
export const PIN_FIELDS = {
  pin_action: z.enum(PIN_ACTIONS).optional(),
  pin_scope: s(), // one group_key (a catalog.schema, or a catalog under catalog grain)
  // 1 = first. A whole number (MCP) or its string (the app's trigger params are strings).
  pin_rank: z.union([z.number().int().min(1), z.string().regex(/^[1-9][0-9]*$/)]).optional(),
  pin_reason: s(),
} as const;

const isPinChange = (a: unknown): boolean => typeof a === 'string' && a !== 'none';
const nonBlank = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

export function applyPinRules<T extends z.ZodObject<z.ZodRawShape>>(schema: T) {
  return schema
    .refine(
      (v) => !(v.pin_action === 'add' || v.pin_action === 'remove' || v.pin_action === 'move') || nonBlank(v.pin_scope),
      { message: 'pin_action=add|remove|move needs pin_scope (one schema in the current plan).' },
    )
    .refine((v) => v.pin_action !== 'add' || nonBlank(v.pin_reason), {
      message: 'pin_action=add requires a non-blank pin_reason.',
    })
    .refine((v) => v.pin_action !== 'move' || v.pin_rank !== undefined, {
      message: 'pin_action=move needs pin_rank.',
    })
    .refine(
      (v) => isPinChange(v.pin_action) || (v.pin_scope === undefined && v.pin_rank === undefined && v.pin_reason === undefined),
      { message: 'pin_scope, pin_rank, and pin_reason apply only with pin_action=add|remove|move|clear.' },
    );
}

/**
 * The 409 active-run guard is skipped for a team-pin change only: job_08_conductor queues
 * overlapping runs (every stage tails it, so a refresh is often running), and its pin task reads
 * the pin list fresh. A plain refresh keeps the guard.
 */
export function skipsActiveRunGuard(alias: string, params: Record<string, unknown>): boolean {
  return alias === 'conductor' && isPinChange(params.pin_action);
}

/** True when a comma-separated action_keys value names at least one key (mirrors actions.parse_action_keys). */
const namesActionKey = (v: unknown): boolean =>
  typeof v === 'string' && v.split(',').some((k) => k.trim() !== '');

/** The finish-action rules the jobs enforce, encoded here so a bad call is a loud 400. */
export function applyFinishActionRules<T extends z.ZodObject<z.ZodRawShape>>(schema: T) {
  return schema
    .refine(
      (v) =>
        v.finish_action !== 'defer' ||
        (typeof v.defer_reason === 'string' && v.defer_reason.trim() !== ''),
      { message: 'finish_action=defer requires a non-blank defer_reason.' },
    )
    // A set-but-empty value (',' / '  ') would narrow to nothing, which the job reads as "every
    // action in scope" — reject it outright rather than let it widen a defer/reopen.
    .refine(
      (v) => !v.action_keys || namesActionKey(v.action_keys),
      { message: 'action_keys names no action key (separators/whitespace only) — blank it or name the keys.' },
    )
    .refine(
      (v) => !namesActionKey(v.action_keys) || v.finish_action === 'defer' || v.finish_action === 'reopen',
      { message: 'action_keys narrows finish_action=defer|reopen only.' },
    );
}

export const migrationJobs: IJobsConfig = {
  jobs: {
    // The `profiler` alias is the DISCOVERY CHUNK (job_00_profiler): the profiler plus an
    // OPTIONAL, gated tier-2 source scan (job_01_source_scan, folded in — no separate binding).
    // Two toggles pick which halves run — profiler only (default), source scan only, or both.
    // The scan knobs (scan_mode/workspace_paths/exclude_paths/max_notebooks) are consumed only
    // when run_source_scan=true; scan_source is NOT settable here (the job's condition gate
    // decides, then hardcodes it). A third gate records the path-based redirect opt-in
    // (path_redirect_action=accept|revoke), the job's one mutating, audited mode — so `profiler`
    // IS in OPERATOR_ALIASES.
    profiler: {
      params: applyPathRedirectRules(z.object({
        ...PROFILER_DISCOVERY_FIELDS,
        ...PATH_REDIRECT_FIELDS,
      }).strict()),
    },
    wave_planner: {
      params: z.object({
        pilot_schema: s(),
        pilot_max_tables: i(),
        wave_max_tables: i(),
        wave_max_tb: z.number().optional(), // float
        wave_grain: z.enum(['catalog_schema', 'catalog']).optional(),
      }).strict(),
    },
    dry_run: {
      params: z.object({
        catalog_filter: s(),
        schema_filter: s(),
        size_band_filter: z.enum(['*', '<=100GB', '~1TB', '~10TB', '>10TB']).optional(),
        recent_optimize_minutes: i(),
      }).strict(),
    },
    freeze: {
      params: z.object({
        plan_run_id: s(),
        wave_id: s(),
        target_schema: s(),
        confirm_execute: b(),
      }).strict(),
    },
    lease_ownership: {
      params: z.object({ ...LEASE_OWNERSHIP_FIELDS, ...BATCH_SELECTOR_FIELD }).strict(),
    },
    // Keep explicit bindings for status/runs. Omitting aliases lets AppKit auto-discover
    // an unchecked /run endpoint that cannot forward the reviewed job_parameters.
    convert: { params: z.never() },
    validate: {
      params: z.object({
        catalog_filter: s(),
        schema_filter: s(),
      }).strict(),
    },
    unfreeze_verify: {
      params: z.object({
        plan_run_id: s(),
        wave_id: s(),
        target_schema: s(),
        confirm_execute: b(),
      }).strict(),
    },
    rollback: { params: z.never() },
    cleanup: { params: z.never() },
    // Recommendation refresh ({}) plus the gated team-pin change (pin_action != none).
    conductor: {
      params: applyPinRules(z.object({ ...PIN_FIELDS }).strict()),
    },
    reshare: {
      params: applyFinishActionRules(z.object({ ...RESHARE_FIELDS, ...BATCH_SELECTOR_FIELD }).strict()),
    },
    enable_compat: {
      params: applyFinishActionRules(z.object({ ...ENABLE_COMPAT_FIELDS, ...BATCH_SELECTOR_FIELD }).strict()),
    },
    enable_optimization: {
      params: z.object({ ...ENABLE_OPTIMIZATION_FIELDS, ...BATCH_SELECTOR_FIELD }).strict(),
    },
    campaign: {
      params: z.object({
        target_schema: s(),
        confirm_compaction_paused: b(),
        recent_optimize_minutes: i(),
        include_streaming: b(),
      }).strict(),
    },
    // ── BULK (parallel-wave) jobs — N1: the app can NEVER weaken a gate ────────────────
    bulk_freeze: {
      params: z.object({
        plan_run_id: s(),
        batch_id: s(),
        confirm_execute: b(),
      }).strict(),
    },
    bulk_convert: { params: z.never() },
    bulk_validate: {
      params: z.object({
        plan_run_id: s(),
        batch_id: s(),
      }).strict(),
    },
    bulk_unfreeze: {
      params: z.object({
        plan_run_id: s(),
        batch_id: s(),
        confirm_execute: b(),
      }).strict(),
    },
  },
};
