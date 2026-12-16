import type { Application, Request, Response } from 'express';
import { z } from 'zod';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'node:crypto';
import { triggerAlias, TriggerError } from '../jobs/trigger-alias.js';
import { rollbackImpactArgs } from '../jobs/job-params.js';
import { getRollbackImpact } from './rollback-impact.js';
import { runControlQuery } from './read-query.js';
import { SCOPE_ARGS, toReadExtra } from './readScope.pure.js';
import { toInputSchema, withConfirmProperty, withEstateConfirmProperty } from './schema.js';
import { READ_TOOLS } from './read-tools.js';
import {
  batchLaunchableAliases, DEPRECATED_TOOL_ALIASES, exposedAliases, isMutating, MCP_HIDDEN_TOOLS, MCP_PATH_REDIRECT_SCHEMA, mcpParamsSchema,
  PATH_REDIRECT_DESCRIPTION, PATH_REDIRECT_TOOL_NAME, pathRedirectProfilerParams, TOOL_DESCRIPTION, TOOL_NAME,
  BULK_CONVERT_REVIEW, CLEANUP_CONFIRMATION, CONVERT_CONFIRMATIONS, CONVERT_REVIEW, ROLLBACK_REVIEW,
  MCP_PIN_SCHEMA, PIN_TOOL_DESCRIPTION, PIN_TOOL_NAME, pinConductorParams,
} from './job-tools.js';
import { mcpTier } from './tiers.js';
import { shapePathAccess } from './pathAccess.pure.js';
import { BULK_STATUS_ARGS, BULK_STATUS_DESCRIPTION, BULK_STATUS_TOOL_NAME, getBulkStatus, liveBulkStatusDeps } from './bulk-status.js';
import { CONVERT_PERMISSIONS_ARGS, CONVERT_PERMISSIONS_DESCRIPTION, CONVERT_PERMISSIONS_TOOL_NAME, getConvertPermissions } from './convert-permissions.js';
import { ESTATE_GATED_READS, estateConfirmMessage, isUnscopedEstateRead } from './estateGate.pure.js';
import { PREFLIGHT_ARGS, PREFLIGHT_DESCRIPTION, PREFLIGHT_TOOL_NAME, resolvePreflightTarget, runPreflight } from './preflight.js';
import { buildEstateNextStep, decisionFor, estateImpactsScope, unknownRecommendation } from './estateNextStep.pure.js';
import { reviewedAdvice, scopedNextStep } from './focusNextStep.pure.js';
import { matchesCurrentWave, pickWaveRow } from './finishSteps.pure.js';
import { OPEN_APIS_REASON } from '../../client/src/lib/compatOpenApis.pure.js';
import { getExactRunStatus, getRunStatus } from './run-status.js';
import {
  GRANT_PERMISSIONS_ARGS, GRANT_PERMISSIONS_DESCRIPTION, GRANT_PERMISSIONS_TOOL_NAME, HAND_BACK_ARGS, HAND_BACK_DESCRIPTION,
  HAND_BACK_TOOL_NAME, PERMISSIONS_ARGS, PERMISSIONS_DESCRIPTION, PERMISSIONS_TOOL_NAME, getPermissions, grantPermissionsTool,
  handBackTool, liveDepsOf,
} from './permissions-tools.js';

type ToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>, req: Request) => Promise<unknown>;
};

/**
 * Server-level guidance returned to the client at `initialize` (MCP `instructions`). It gives the
 * model a global behavior contract so it drives the gated pipeline off the engine's own
 * recommendations instead of re-deriving a generic (and often wrong) sequence.
 */
export const MCP_INSTRUCTIONS = [
  'This server drives a gated external\u2192managed table migration. It is a fixed pipeline:',
  'profiler \u2192 wave planner \u2192 dry run \u2192 freeze \u2192 authorize \u2192 convert \u2192 validate,',
  'then the FINISH steps a converted wave still needs: unfreeze \u2192 re-share \u2192 external readers \u2192 optimize.',
  '',
  'Routing:',
  '- "How is it going / status / progress" (no scope) \u2192 call mtm_get_estate_status and REPORT it;',
  '  do not trigger any stage.',
  '- "What next / how do I proceed / what do I do to migrate this" \u2192 call mtm_get_next_step. When',
  '  the user has a schema or table in context (named in the message OR open in the UI), pass it as',
  '  `target` so the answer is scoped to THAT object; omit `target` for the estate-wide step.',
  '- Working on ONE schema: once the user names a schema to work on, keep passing it as `target` to',
  '  mtm_get_next_step on every turn until they say otherwise (it overrides the estate-wide pick for',
  '  this conversation only). Its `focus` block says where that schema stands; relay it. To list every',
  '  schema with its own next step, call mtm_list_schema_steps.',
  '- Team priorities (pins) change the order for EVERYONE: call mtm_set_focus_pins only when the user',
  '  explicitly asks to prioritize a schema for the team, never to scope your own answer.',
  '- "Can I convert <X>" / any convert request \u2192 always call mtm_conversion_preflight FIRST',
  '  (with `target` = the scope in context).',
  '- Trust the returned `verdict`/`recommendation` for the scope: e.g. an already-assessed schema',
  '  returns NEEDS_DRY_RUN (\u2192 run a dry run), NOT NEEDS_PROFILE. Do not re-run a stage the scope has',
  '  already completed just because an earlier answer suggested it.',
  '  NEEDS_VALIDATE points to mtm_validate, NEEDS_FINISH to the finish tool in `next_step`.',
  '  A preflight ALREADY_DONE is not proof of completion. Check the scope disposition with mtm_get_next_step.',
  '- After you trigger a stage, or when asked "is it done / run status" \u2192 call mtm_get_run_status',
  '  with the returned `alias` and `run_id` and report its `summary`. Jobs success alone is not operation success.',
  '- Most read tools (estate status, blockers, open actions, runbook, readiness, waves) accept an',
  '  OPTIONAL schema/catalog to scope the result to one schema in context (e.g. schema="e2e_real_bronze"',
  '  or "catalog.schema"). Use it to answer "for THIS schema" questions; it does NOT replace',
  '  mtm_get_next_step for "what next".',
  '',
  'Relaying recommendations:',
  '- Relay disposition, remaining_reasons and scope_key. A finished PLAN does not mean a finished estate.',
  '  Only FINISHED confirms completion. EMPTY means an assessment found no active tables.',
  '  On REVIEW or UNKNOWN do not launch a stage, repeat planning, or infer completion from percentages.',
  '  Inspect interrupted operations; never resume or resubmit them. Starting streaming work requires explicit opt-in.',
  '  Validation and required restarts still apply even when new streaming work is excluded.',
  '- These tools return `recommendation`, `next_step` (the tool + proposed args),',
  '  `then` (the remaining pipeline), and `do_not` (guardrails). Relay them VERBATIM \u2014 including the',
  '  scope exactly as given (it leads with the schema/wave; never shorten or drop it).',
  '- Preserve `next_step.args` exactly except for required human confirmations. Never rename, drop or',
  '  guess scope keys. They differ by stage on purpose: profiler / dry_run / validate scope by',
  '  `catalog_filter` + `schema_filter`; campaign uses `target_schema`; freeze, authorize and',
  '  the finish steps (unfreeze / reshare / compat / optimize)',
  '  use `plan_run_id` + `wave_id` when pinned. Never replace a partial pin with a schema. If a tool rejects an',
  '  argument, do NOT retry with a',
  '  different key or drop the scope (that silently widens it to the whole estate) \u2014 use `next_step.args`.',
  '- NEVER invent, reorder, or skip stages. In particular: do not add a "re-profile" step, and do not',
  '  freeze/pause jobs before the dry run \u2014 mtm_freeze handles open FREEZE_COMPACTION actions later,',
  '  automatically. The `do_not` list names the specific wrong turns to avoid for the current state.',
  '',
  'Running stages:',
  '- A SCOPED non-mutating stage (profiler / dry_run / validate WITH catalog_filter + schema_filter,',
  '  or wave_planner) is safe to run directly. If the stage the user asked for cannot run yet because a',
  '  prerequisite is missing (e.g. dry_run needs the scope profiled first), run the prerequisite',
  '  non-mutating stage and SAY what you are running and why.',
  '- An UNSCOPED profiler / dry_run / validate (no catalog_filter/schema_filter) runs across the ENTIRE',
  '  workspace estate and can be slow and costly. It is gated: the server rejects it unless you pass',
  '  confirm_estate=true. Do NOT silently widen to the estate \u2014 prefer scoping to the schema/table in',
  '  context; only run estate-wide when the user asked for the whole estate, and present it as an',
  '  approvable step (say it may take a while) with confirm_estate=true.',
  '- Every MUTATING tool requires confirm=true; the job re-checks all gates and fails closed. Present a',
  '  mutating next_step as an approvable tool call \u2014 do not silently trigger it.',
  '- READY_TO_CONVERT is not approval. An estate or focus recommendation alone never authorizes a launch.',
  `  ${CONVERT_REVIEW}`,
  '  Only submit mtm_convert when preflight proposes that exact wave. No schema, bucket, CLI fallback or automatic retry.',
  '  Obtain all three explicit human confirmations for this exact scope before every launch or retry.',
  `  ${CONVERT_CONFIRMATIONS}`,
  `- Rollback: ${ROLLBACK_REVIEW}`,
  `- Cleanup: ${CLEANUP_CONFIRMATION}`,
  '',
  'Convert permission:',
  '- The convert identity (the convert job\u2019s run_as) needs USE CATALOG + USE SCHEMA, ownership or MANAGE',
  '  on the table, schema or catalog, and SELECT + MODIFY unless it owns the table. Ownership NEVER changes.',
  '  For "can it convert / what permission is missing / who must grant it" call mtm_get_convert_permissions',
  '  (or read the preflight `impacts.authority`). Relay each grant request\u2019s `ask_text` VERBATIM \u2014 it',
  '  names who can grant it; never invent a grantor and never suggest transferring ownership.',
  '- mtm_authorize_convert grants only what the convert identity can grant itself, verifies, and records',
  '  it so cleanup revokes only what it added. Call it only when `authorize_can_close` is true; otherwise',
  '  send the `grant_script` section addressed to each owner, then re-run Authorize to re-check.',
  '',
  'Install permissions:',
  '- "What permissions does the migration need / am I missing / who must grant it" \u2192 call',
  '  mtm_get_permissions (read as the caller). Relay `state`, `reason` and each line\u2019s grantor; when',
  '  `state` is not ready, give the user `cli_command` and `request`, never a workaround.',
  '- mtm_grant_permissions and mtm_hand_back_convert_rights run as the CALLER (never the app), need',
  '  confirm=true and the plan_id the read returned for the same arguments; a changed plan runs nothing.',
  '  Show the plan lines first. Job permissions and who runs the jobs stay CLI steps (`cli_command`).',
  '',
  'Workstreams around a conversion (papercuts):',
  '- Streaming stop/restart and compaction freeze/unfreeze are ONE bracket: mtm_freeze before convert,',
  '  mtm_unfreeze after. D2D re-share = mtm_reshare. External readers = mtm_enable_compat. Ask FIRST whether',
  '  the readers can use the UC open APIs (Unity REST for Delta clients, Iceberg REST for Iceberg clients):',
  '  they read the one managed copy, so mark them not needed with finish_action="defer",',
  `  defer_reason="${OPEN_APIS_REASON}" (exactly), confirm_execute=true. Only for a reader that cannot:`,
  '  Compatibility Mode, which needs one human-supplied EMPTY external path PER TABLE (compat_location_map;',
  '  compat_location only when one table needs Compat \u2014 a shared location is refused) \u2014 NEVER invent one;',
  '  if the user has not given the locations, say they are required. All of these are MUTATING (confirm=true)',
  '  and default to a dry-run (they plan + record the exact statements) unless confirm_execute=true.',
  '- Before converting, tell the user about external readers. Ask them to confirm. When a preflight',
  '  (`impacts.external_readers`, `do_not`) or mtm_get_next_step `hints` names tables, relay that',
  '  warning VERBATIM before you present mtm_convert, and ask the user to confirm the reader teams were',
  '  told. It is advisory: nothing holds the convert and the job has no reader gate. Readers that use a',
  '  storage path stop at convert.',
  '  For row filters or column masks, Compatibility Mode and credential vending cannot serve the readers:',
  '  after convert, they need cross-engine ABAC with catalog commits (DBR 18.0+). Never enable catalog',
  '  commits yourself \u2014 there is no tool for it.',
  '- Automatic liquid clustering for a converted wave = mtm_enable_optimization (the last finish step).',
  '  Predictive Optimization is already on after the convert. next_step sends enable_po_on_convert=true',
  '  (tables already on AUTO are skipped). Only when the user explicitly asks to skip clustering for now,',
  '  send auto_liquid_policy="recommend", enable_po_on_convert=false, confirm_execute=true (no table changes).',
  '  It never VACUUMs.',
  '- A RETIRE_MAINTENANCE_JOB action (in mtm_list_open_actions / mtm_get_runbook) is ADVISORY and never',
  '  holds a wave: its title names the redundant job and what it ran (OPTIMIZE / VACUUM). There is NO',
  '  retire tool \u2014 a human deletes, pauses, or unschedules the job, and the next executed',
  '  mtm_enable_optimization re-checks it and closes the action. Never claim a job was retired, and do',
  '  not pause or delete it yourself.',
  '- A re-share or external-readers action that cannot be finished now can be set aside when the user asks:',
  '  mtm_reshare / mtm_enable_compat with finish_action="defer", a NON-BLANK defer_reason, and',
  '  confirm_execute=true (action_keys may name specific actions and is valid only with defer|reopen);',
  '  finish_action="reopen" undoes it. Restarting streams (mtm_unfreeze) is mandatory and is never deferred.',
  '- Scheduled or event-triggered writer JOBS (the writer picture is in the preflight',
  '  `writers` block) are stopped by the SAME bracket: mtm_freeze before convert, mtm_unfreeze after.',
  '  A NEEDS_WRITER_STOP verdict routes to mtm_freeze. Do NOT pause jobs by hand and do NOT ask for a',
  '  job id \u2014 there is no stop-a-single-job tool; the freeze bracket records a reversible ledger entry.',
  '- Ad-hoc / notebook / user / external writers have NO tool and are never auto-stopped. They are',
  '  advisory (like path-based access): tell the user to pick an off-peak window \u2014 an in-window write',
  '  fails and must be retried, nothing is lost. Never claim you stopped an ad-hoc or human writer.',
  '- Only stops/streams the engine ATTRIBUTED to a job/pipeline/PO actor are auto-operated; anything',
  '  unattributed (manual/notebook/user) stays MANUAL \u2014 surface it, do not claim it was handled.',
  '- Path-based access has NO code-fix tool and is never auto-fixed. For "where / why held by path" call',
  '  mtm_get_path_access (optionally scoped by schema/catalog/table): per table it returns the located',
  '  usages, the Verify verdict, redirect eligibility with reasons, the opt-in, and `next`. Relay `next`.',
  '- Name-based access is the DEFAULT fix: a human switches the consumer code to catalog.schema.table.',
  '  Do not claim you can fix it.',
  '- To find WHICH notebook/cell/line accesses a table by path, run mtm_run_profiler with',
  '  run_source_scan=true (a plain profiler run does NOT scan source) — it populates',
  '  path_access_locations with the exact hits. Do not tell the user to just "re-run the profiler".',
  '- After the human fixes the code, the SAME scan verifies it: table_manifest.path_access_scan_status',
  '  CLEAN (the scan located the path before and no longer finds it) lifts the hold. NOT_COVERABLE',
  '  (an engine outside Databricks, or never located) clears only when 90 days pass with no path use.',
  '- Every Databricks job that uses the path holds the table too, until the code uses the name OR the',
  '  customer opts in to path-based redirect. Redirect needs every such job on DBR 18.1+ (reads) /',
  '  18.2+ (writes) or serverless, and no engine outside Databricks on the path. Use',
  '  mtm_opt_in_path_redirect ONLY when the user explicitly says the code cannot change, AFTER showing',
  '  the eligibility reasons and the costs (latency on every access, the old Delta log stays live,',
  '  existing code only, restart path-based streams after the conversion). Never offer it first, never',
  '  for an ineligible table, and never invent a reason. A new job on the path lapses the opt-in.',
].join('\n');

/** Optional scope for mtm_get_path_access: schema/catalog plus one table. */
const PATH_ACCESS_ARGS = z
  .object({
    ...SCOPE_ARGS,
    table: z.string().optional().describe('Optional: one table as catalog.schema.table.'),
  })
  .strict();

const PATH_ACCESS_DESCRIPTION =
  'Path-based access per table: where the storage path is used (notebook/cell/line and the matched ' +
  'path, from the source scan), the engine\u2019s Verify verdict, the Databricks jobs that use the ' +
  'path with their runtimes, redirect eligibility with the reasons a table is not eligible, the ' +
  'customer\u2019s opt-in (status, who, when, why), and one `next` move. Name-based access comes ' +
  'first in every `next`. Read-only. Optionally scope with schema/catalog or table.';

/**
 * Normalize a request `Accept` header for maximum client tolerance.
 *
 * The Streamable HTTP transport's POST handler rejects (406) unless `Accept`
 * lists BOTH `application/json` and `text/event-stream`. That gate is NOT
 * governed by `enableJsonResponse` (which only changes the RESPONSE format).
 * Some MCP clients / gateway probes send `Accept: application/json` only and
 * would otherwise be rejected. Since the transport runs with
 * `enableJsonResponse: true`, replying with plain JSON is always valid, so we
 * safely widen a JSON-only (or wildcard / empty) Accept to satisfy the gate.
 * A client that already lists `text/event-stream` is left untouched.
 */
export function normalizeAcceptHeader(accept: string | undefined): string {
  const value = (accept ?? '').trim();
  const lower = value.toLowerCase();
  const hasJson = lower.includes('application/json') || lower.includes('*/*');
  const hasEventStream = lower.includes('text/event-stream');
  if (hasJson && hasEventStream) return value;
  return 'application/json, text/event-stream';
}

/**
 * Normalize a value to a browser Origin — `scheme://host[:port]`, no path/trailing slash.
 *
 * A browser matches `Access-Control-Allow-Origin` against the request `Origin` byte-for-byte,
 * INCLUDING the scheme. On Databricks Apps `DATABRICKS_HOST` is often a bare hostname
 * (`ws.cloud.databricks.com`), so emitting it verbatim yields an invalid ACAO that never matches
 * `https://ws.cloud.databricks.com` — the CORS preflight fails and clients (e.g. the Genie Code
 * "add custom MCP server" save-time validation) silently drop the server. Prepend `https://` when
 * no scheme is present and strip any path/trailing slash.
 */
export function normalizeOrigin(value: string): string {
  const raw = value.trim();
  if (!raw) return raw;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    return new URL(withScheme).origin;
  } catch {
    return withScheme.replace(/\/+$/, '');
  }
}

/** CORS origin for /mcp: the workspace host (full origin), never "*". false = no cross-origin. */
export function resolveAllowedOrigin(env: NodeJS.ProcessEnv = process.env): string | boolean {
  const explicit = env.MCP_ALLOWED_ORIGIN?.trim();
  if (explicit) return normalizeOrigin(explicit);
  const host = env.DATABRICKS_HOST?.trim();
  if (host) return normalizeOrigin(host);
  return false;
}

/** Only omission selects the estate; a supplied scope must pass the same checks as preflight. */
const NEXT_STEP_ARGS = z.object(PREFLIGHT_ARGS.shape).strict().refine(
  (args) => Object.keys(args).length === 0 || PREFLIGHT_ARGS.safeParse(args).success,
  { message: 'Provide one nonblank target (or alias), or omit all scope fields for estate advice.' },
);

/** Browse by alias or request the receipts for one exact run. */
const RUN_STATUS_ARGS = z
  .object({
    alias: z.string().optional().describe('Optional: scope to one stage (profiler, wave_planner, dry_run, convert, validate, freeze, …). Omit for all stages.'),
    run_id: z.number().int().positive().optional().describe('Exact Jobs run ID from the trigger. Requires its alias.'),
  })
  .strict().refine(({ alias, run_id }) => run_id === undefined || !!alias?.trim(), 'A run_id requires its alias.');

const reviewGuidance: Record<string, string> = {
  convert: `${CONVERT_REVIEW} ${CONVERT_CONFIRMATIONS}`,
  bulk_convert: `${BULK_CONVERT_REVIEW} ${CONVERT_CONFIRMATIONS}`,
  rollback: ROLLBACK_REVIEW,
  cleanup: CLEANUP_CONFIRMATION,
};

/** The read layer binds both pins before its row cap. A missing/mixed result is
 * not a reason to retry with just the wave id or a wider schema. */
async function readRecommendedWave(row: Record<string, unknown>) {
  const { plan_run_id, next_wave_id } = row;
  if (typeof plan_run_id !== 'string' || typeof next_wave_id !== 'string') return null;
  const rows = await runControlQuery('wave_plan_status', {
    scope_plan_run_id: plan_run_id, scope_wave_id: next_wave_id,
  });
  return rows.length === 1 ? pickWaveRow(rows, plan_run_id, next_wave_id) : null;
}

async function estateNextStep() {
  try {
    const rows = await runControlQuery('migration_next_actions');
    const row = rows.length === 1 ? rows[0] : undefined;
    if (!row || decisionFor(row, '*')?.disposition !== 'ACTIVE') return buildEstateNextStep(row);
    const wave = await readRecommendedWave(row);
    if (!matchesCurrentWave(row, wave)) return unknownRecommendation();
    const target = estateImpactsScope(row);
    // Impact enumeration is optional, but an explicit generation mismatch is stale evidence.
    const preview = target ? await runPreflight(target).catch(() => null) : null;
    if (preview && (preview.plan_run_id !== row.plan_run_id || preview.wave_id !== row.next_wave_id
      || (preview.bucket && preview.bucket !== row.next_bucket))) return unknownRecommendation();
    return buildEstateNextStep(row, { wave, impacts: preview?.impacts });
  } catch {
    return unknownRecommendation();
  }
}

/** Every tool this server can serve, withheld ones included (tests read it; tools/list never does). */
export function allToolDefs(env: NodeJS.ProcessEnv = process.env): ToolDef[] {
  const defs: ToolDef[] = [];

  // Preflight — the mandated first move for any convert request (composite handler).
  defs.push({
    name: PREFLIGHT_TOOL_NAME,
    description: PREFLIGHT_DESCRIPTION,
    inputSchema: toInputSchema(PREFLIGHT_ARGS),
    handler: async (args) => {
      const parsed = PREFLIGHT_ARGS.safeParse(args);
      if (!parsed.success) throw new TriggerError(400, 'Invalid arguments', parsed.error.issues);
      return reviewedAdvice(await runPreflight(resolvePreflightTarget(parsed.data)));
    },
  });

  defs.push({
    name: 'mtm_get_rollback_impact',
    description: 'Read-only historical rollback review. Supply one exact full_name OR both historical plan_run_id and wave_id. ' +
      'For an interrupted operation, include recover_operation_id only with full_name. Relay every member, disposition, reason and deadline. ' +
      'Stop if incomplete or expected_recovery_digest is absent. A digest is not approval.',
    inputSchema: toInputSchema(rollbackImpactArgs),
    handler: async (args) => {
      const parsed = rollbackImpactArgs.safeParse(args);
      if (!parsed.success) throw new TriggerError(400, 'Invalid historical rollback selector.', parsed.error.issues);
      return getRollbackImpact(parsed.data);
    },
  });

  // Next step — the entry point for "what next / suggest next steps / how do I proceed".
  // Estate and focus follow the conductor. Only explicit wave/table targets bypass focus.
  defs.push({
    name: 'mtm_get_next_step',
    description:
      "START HERE for any 'what next / suggest next steps / how do I proceed' question. With `target` " +
      '(a catalog.schema, catalog.schema.table or wave:<id>; use only one of target/scope/schema/table) it returns the wave-aware, ' +
      'gated plan for that scope — a `recommendation`, the proposed `next_step` (tool + args), the ' +
      'remaining `then` pipeline, and `do_not` caveats. Without `target` it returns the conductor\u2019s ' +
      'estate-wide recommended next step. Relay `recommendation`, `next_step`, and `then` VERBATIM; do ' +
      'not invent, reorder, or skip stages (e.g. do not add a re-profile step). ' +
      'Without `target`, the estate result also includes `hints` (short, actionable caveats: open ' +
      'pre-convert actions, DBR-floor consumers, writer-schedule slack, and the ' +
      'post-convert follow-ups) and, when the recommended step is gate-adjacent (convert / ' +
      'freeze / authorize), an `impacts` block ' +
      'enumerating the convert permission (`impacts.authority`) / freeze (compaction actors + streams + writer jobs) / post-convert ' +
      'blast-radius for the recommended scope. Relay `hints` and `impacts` too. For convert, ' +
      'review the exact current wave in mtm_conversion_preflight before asking for approval. ' +
      'With a schema `target` that is in the plan, the answer is pinned to the wave the plan works on ' +
      'next for THAT schema (finish a converted wave before starting the next) and carries a `focus` ' +
      'block (the schema\u2019s status, position "wave i of n", work held elsewhere, drift, team pin rank). ' +
      'Relay disposition and remaining_reasons. REVIEW or UNKNOWN never authorizes a launch. Read-only; triggers nothing.',
    inputSchema: toInputSchema(NEXT_STEP_ARGS),
    handler: async (args) => {
      const parsed = NEXT_STEP_ARGS.safeParse(args);
      if (!parsed.success) throw new TriggerError(400, 'Invalid arguments', parsed.error.issues);
      const target = resolvePreflightTarget(parsed.data);
      if (!target) return estateNextStep();
      return scopedNextStep(target, {
        readEstateRows: () => runControlQuery('migration_next_actions'),
        readScopedRows: () => runControlQuery('migration_next_actions_by_scope'),
        readWave: readRecommendedWave,
        runPreflight,
      });
    },
  });

  // Run status — exact receipts or a Jobs-only browse view. Read-only in both tiers.
  defs.push({
    name: 'mtm_get_run_status',
    description:
      'After a trigger pass its alias and run_id for exact Jobs status and operation receipts (convert, validate, ' +
      'unfreeze). Without run_id, browse active and recent Jobs states only. Jobs success is not operation proof. ' +
      'Read-only; do not retry work when evidence is unknown.',
    inputSchema: toInputSchema(RUN_STATUS_ARGS),
    handler: async (args) => {
      const parsed = RUN_STATUS_ARGS.safeParse(args);
      if (!parsed.success) throw new TriggerError(400, 'Invalid arguments', parsed.error.issues);
      const alias = parsed.data.alias?.trim();
      if (alias && parsed.data.run_id !== undefined) return getExactRunStatus(alias, parsed.data.run_id);
      return getRunStatus(alias ? [alias] : []);
    },
  });

  // Bulk status — the Bulk Convert rollup and its one recommended launch (design §4.4). Withheld
  // with the rest of the bulk family (MCP_HIDDEN_TOOLS) until it is re-listed.
  defs.push({
    name: BULK_STATUS_TOOL_NAME,
    description: BULK_STATUS_DESCRIPTION,
    inputSchema: toInputSchema(BULK_STATUS_ARGS),
    handler: async (args) => {
      const parsed = BULK_STATUS_ARGS.safeParse(args);
      if (!parsed.success) throw new TriggerError(400, 'Invalid arguments', parsed.error.issues);
      return getBulkStatus(liveBulkStatusDeps(), parsed.data, new Set(batchLaunchableAliases(env)));
    },
  });

  // Read tools (table-driven).
  for (const t of READ_TOOLS) {
    const argSchema = t.args ?? z.object({}).strict();
    defs.push({
      name: t.name,
      description: t.description,
      inputSchema: toInputSchema(argSchema),
      handler: async (args) => {
        const parsed = argSchema.safeParse(args);
        if (!parsed.success) throw new TriggerError(400, 'Invalid arguments', parsed.error.issues);
        return runControlQuery(t.query, toReadExtra(parsed.data));
      },
    });
  }

  // Convert permission — the stored convert_authority verdicts, shaped into who must grant what.
  defs.push({
    name: CONVERT_PERMISSIONS_TOOL_NAME,
    description: CONVERT_PERMISSIONS_DESCRIPTION,
    inputSchema: toInputSchema(CONVERT_PERMISSIONS_ARGS),
    handler: async (args) => {
      const parsed = CONVERT_PERMISSIONS_ARGS.safeParse(args);
      if (!parsed.success) throw new TriggerError(400, 'Invalid arguments', parsed.error.issues);
      return getConvertPermissions({ query: (name, extra) => runControlQuery(name, extra) }, parsed.data);
    },
  });

  // Install permissions — the Settings → Permissions engine, read as the caller (their forwarded token).
  defs.push({
    name: PERMISSIONS_TOOL_NAME,
    description: PERMISSIONS_DESCRIPTION,
    inputSchema: toInputSchema(PERMISSIONS_ARGS),
    handler: (args, req) => getPermissions(liveDepsOf, args, req),
  });
  if (mcpTier(env) === 'v2') {
    defs.push({
      name: GRANT_PERMISSIONS_TOOL_NAME,
      description: GRANT_PERMISSIONS_DESCRIPTION,
      inputSchema: withConfirmProperty(toInputSchema(GRANT_PERMISSIONS_ARGS)),
      handler: (args, req) => grantPermissionsTool(liveDepsOf, args, req),
    });
    defs.push({
      name: HAND_BACK_TOOL_NAME,
      description: HAND_BACK_DESCRIPTION,
      inputSchema: withConfirmProperty(toInputSchema(HAND_BACK_ARGS)),
      handler: (args, req) => handBackTool(liveDepsOf, args, req),
    });
  }

  // Path-based access — shaped per table (located usages + Verify + redirect eligibility/opt-in).
  defs.push({
    name: 'mtm_get_path_access',
    description: PATH_ACCESS_DESCRIPTION,
    inputSchema: toInputSchema(PATH_ACCESS_ARGS),
    handler: async (args) => {
      const parsed = PATH_ACCESS_ARGS.safeParse(args);
      if (!parsed.success) throw new TriggerError(400, 'Invalid arguments', parsed.error.issues);
      const { table, ...scope } = parsed.data;
      const extra = { ...toReadExtra(scope), scope_full_name: table?.trim() ?? '' };
      return shapePathAccess(await runControlQuery('path_access_status', extra));
    },
  });

  // Path-based redirect opt-in — v2 only, confirm-gated like every mutating tool. It launches the
  // profiler's opt-in task alone; the job re-checks eligibility and refuses an ineligible table.
  if (mcpTier(env) === 'v2') {
    defs.push({
      name: PATH_REDIRECT_TOOL_NAME,
      description: PATH_REDIRECT_DESCRIPTION,
      inputSchema: withConfirmProperty(toInputSchema(MCP_PATH_REDIRECT_SCHEMA)),
      handler: async (args, req) => {
        if (args.confirm !== true) {
          return {
            needs_confirmation: true,
            tool: PATH_REDIRECT_TOOL_NAME,
            note: 'Set confirm=true to trigger. This records a customer decision; the job re-checks eligibility and refuses an ineligible table.',
          };
        }
        const { confirm: _c, ...rest } = args;
        const parsed = MCP_PATH_REDIRECT_SCHEMA.safeParse(rest);
        if (!parsed.success) throw new TriggerError(400, 'Invalid arguments', parsed.error.issues);
        return triggerAlias('profiler', pathRedirectProfilerParams(parsed.data), {
          headers: req.headers,
          requestId: randomUUID(),
          surface: 'mcp',
        });
      },
    });
  }

  // Team priorities — v2 only, confirm-gated. It launches the conductor's gated pin task; the job
  // validates the change against the current plan, and pins only reorder the recommendation.
  if (mcpTier(env) === 'v2') {
    defs.push({
      name: PIN_TOOL_NAME,
      description: PIN_TOOL_DESCRIPTION,
      inputSchema: withConfirmProperty(toInputSchema(MCP_PIN_SCHEMA)),
      handler: async (args, req) => {
        if (args.confirm !== true) {
          return {
            needs_confirmation: true,
            tool: PIN_TOOL_NAME,
            note: 'Set confirm=true to trigger. This changes the order of the recommendation for the whole team; it never skips a check.',
          };
        }
        const { confirm: _c, ...rest } = args;
        const parsed = MCP_PIN_SCHEMA.safeParse(rest);
        if (!parsed.success) throw new TriggerError(400, 'Invalid arguments', parsed.error.issues);
        return triggerAlias('conductor', pinConductorParams(parsed.data), {
          headers: req.headers,
          requestId: randomUUID(),
          surface: 'mcp',
        });
      },
    });
  }

  // Job tools (tier-filtered). `convert` advertises one reviewed wave, and
  // the batch-scoped aliases advertise theirs without batch_id (mcpParamsSchema).
  for (const alias of exposedAliases(env)) {
    const base = mcpParamsSchema(alias);
    if (!base) continue;
    const mutating = isMutating(alias);
    const review = reviewGuidance[alias];
    const baseJson = toInputSchema(base);
    const estateGated = ESTATE_GATED_READS.has(alias);
    const inputSchema = mutating
      ? withConfirmProperty(baseJson)
      : estateGated
        ? withEstateConfirmProperty(baseJson)
        : baseJson;
    defs.push({
      name: TOOL_NAME[alias] ?? `mtm_run_${alias}`,
      description: TOOL_DESCRIPTION[alias] ?? `Trigger ${alias}.`,
      inputSchema,
      handler: async (args, req) => {
        if (mutating && args.confirm !== true) {
          return {
            needs_confirmation: true,
            alias,
            note: review ?? 'Set confirm=true to trigger. This is a MUTATING action; the job re-checks all gates and fails closed.',
          };
        }
        const { confirm: _c, ...params } = args;
        // Reviewed jobs reject every unadvertised field, even another tool's approval.
        if (!review) delete params.confirm_estate;
        // Estate-scope guardrail: an UNSCOPED heavy read (profiler/dry_run/validate) would sweep the
        // ENTIRE workspace — slow/costly on a real estate — so require an explicit confirm_estate=true,
        // mirroring the mutating confirm gate. A scoped call (catalog_filter/schema_filter) is frictionless.
        if (estateGated && args.confirm_estate !== true && isUnscopedEstateRead(alias, params)) {
          return { needs_confirmation: true, scope: 'estate', alias, note: estateConfirmMessage(alias) };
        }
        // Validate exactly what this tool advertises before entering the shared trigger.
        const parsed = base.safeParse(params);
        if (!parsed.success) throw new TriggerError(400, review ? `Invalid arguments. ${review}` : 'Invalid arguments', parsed.error.issues);
        return triggerAlias(alias, parsed.data, { headers: req.headers, requestId: randomUUID(), surface: 'mcp' });
      },
    });
  }

  return defs;
}

/** The tools/list surface: every tool minus the withheld ones (MCP_HIDDEN_TOOLS). */
export function buildToolDefs(env: NodeJS.ProcessEnv = process.env): ToolDef[] {
  return allToolDefs(env).filter((d) => !MCP_HIDDEN_TOOLS.includes(d.name));
}

/**
 * The tools/call dispatch map: the tools/list surface, so a withheld tool is not callable either,
 * plus each deprecated name (DEPRECATED_TOOL_ALIASES) bound to its listed replacement.
 */
export function buildToolMap(env: NodeJS.ProcessEnv = process.env): Map<string, ToolDef> {
  const map = new Map(buildToolDefs(env).map((d) => [d.name, d] as const));
  for (const [old, current] of Object.entries(DEPRECATED_TOOL_ALIASES)) {
    const def = map.get(current);
    if (def && !map.has(old)) map.set(old, def);
  }
  return map;
}

/**
 * The tools tools/list advertises: each def once, under its current name. buildToolMap also keys
 * each deprecated name to its replacement's def (so it stays callable), and listing the map's
 * values would advertise that def twice.
 */
export function listedTools(tools: Map<string, ToolDef>): ToolDef[] {
  return [...tools].filter(([key, def]) => key === def.name).map(([, def]) => def);
}

function buildServer(tools: Map<string, ToolDef>, req: Request): Server {
  const server = new Server(
    { name: 'managed-table-migration', version: '1.0.0' },
    { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: listedTools(tools).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (r) => {
    const def = tools.get(r.params.name);
    if (!def) return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${r.params.name}` }] };
    try {
      const result = await def.handler(r.params.arguments ?? {}, req);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      const payload = err instanceof TriggerError
        ? { status: err.status, error: err.message, issues: err.issues, ...err.extra }
        : { error: err instanceof Error ? err.message : String(err) };
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
    }
  });

  return server;
}

export function registerMcpServer(app: Application): void {
  const tools = buildToolMap();
  const origin = resolveAllowedOrigin();

  const setCors = (req: Request, res: Response) => {
    if (origin === false) return;
    res.setHeader('Access-Control-Allow-Origin', origin === true ? '*' : origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    // Reflect the browser's requested headers so a strict preflight passes. MCP clients send
    // varying custom headers (e.g. mcp-session-id, mcp-protocol-version, last-event-id); a fixed
    // short list rejects the preflight and the client (e.g. Genie Code save-time validation)
    // silently drops the server. Fall back to a comprehensive list when none were requested.
    const requested = req.headers['access-control-request-headers'];
    res.setHeader(
      'Access-Control-Allow-Headers',
      (typeof requested === 'string' && requested.trim()) ||
        'Content-Type, Authorization, Accept, mcp-protocol-version, mcp-session-id, last-event-id',
    );
    res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id, mcp-protocol-version');
  };

  app.options('/mcp', (req: Request, res: Response) => { setCors(req, res); res.status(204).end(); });

  app.post('/mcp', async (req: Request, res: Response) => {
    setCors(req, res);
    // Widen a JSON-only / wildcard Accept so JSON-only probes clear the
    // transport's 406 gate; JSON responses are valid under enableJsonResponse.
    req.headers.accept = normalizeAcceptHeader(req.headers.accept);
    const server = buildServer(tools, req);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true, // reply with plain JSON, not SSE, for max client tolerance
    });
    res.on('close', () => { void transport.close(); void server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body); // AppKit's express already json-parses
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: String(err) }, id: null });
      }
    }
  });

  const noSession = (req: Request, res: Response) => {
    setCors(req, res);
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server).' }, id: null });
  };
  app.get('/mcp', noSession);
  app.delete('/mcp', noSession);
}
