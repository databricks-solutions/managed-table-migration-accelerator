/**
 * directPath.pure — the teaching data model + command builder behind the "Run it directly"
 * academy module. Pure and deterministic (no React, no I/O) so the CLI-string assembly and its
 * validation are unit-tested and the component just renders state.
 *
 * Only preparation and preview examples are copyable. A historical or current review
 * cannot be reconstructed here. These examples are not live next-step commands.
 */
import { HOW_HELP, HOW_HINTS, HOW_LABELS } from './howCopy';

export type Target = 'dev' | 'e2e' | 'prod';
export const TARGETS: Target[] = ['dev', 'e2e', 'prod'];

/** Lifecycle grouping for the stage picker (mirrors the jobs.md dependency DAG order). */
export type Phase = 'discover' | 'plan' | 'prepare' | 'convert' | 'verify' | 'recover' | 'post';

export const PHASE_ORDER: Phase[] = ['discover', 'plan', 'prepare', 'convert', 'verify', 'recover', 'post'];
export const PHASE_LABEL: Record<Phase, string> = {
  discover: 'Discover',
  plan: 'Plan',
  prepare: 'Prepare',
  convert: 'Convert',
  verify: 'Verify',
  recover: 'Recover',
  post: 'Post-convert',
};

/** A run-now parameter the UI renders for a stage. */
export interface StageField {
  key: string;
  label: string;
  kind: 'text' | 'bool' | 'enum';
  placeholder?: string;
  options?: string[];
  help?: string;
}

export interface Stage {
  bundleKey: string;
  label: string;
  phase: Phase;
  /** Whether the stage can change customer resources, even though examples cannot. */
  mutates: boolean;
  review?: 'convert' | 'rollback' | 'cleanup';
  purpose: string;
  runtime?: string;
  note?: string;
  fields: StageField[];
}

const PREVIEW_SCOPE: StageField[] = [
  { key: 'target_schema', label: 'Target schema', kind: 'text', placeholder: 'catalog.schema' },
  { key: 'plan_run_id', label: 'Plan run ID', kind: 'text' },
  { key: 'wave_id', label: 'Wave ID', kind: 'text', placeholder: 'wave_03' },
];

/** The defer/reopen params job_08_reshare and job_08b_enable_compat share (jobs.md §13–14). */
const FINISH_ACTION_FIELDS: StageField[] = [
  {
    key: 'finish_action',
    label: 'Finish action',
    kind: 'enum',
    options: ['', 'run', 'defer', 'reopen'],
    help: HOW_HINTS.finish,
  },
  { key: 'defer_reason', label: 'Defer reason', kind: 'text', placeholder: 'required for defer' },
  { key: 'action_keys', label: 'Action key', kind: 'text', placeholder: 'one action_key (blank = whole scope)' },
];

/**
 * Teaching subset of jobs.md. Deployment parameters, seed jobs and execution approvals
 * are deliberately absent.
 */
export const STAGES: Stage[] = [
  {
    bundleKey: 'job_00_profiler',
    label: 'Profiler',
    phase: 'discover',
    mutates: false,
    purpose: 'Discover external tables and assess eligibility. Check existing results before scanning again.',
    note: HOW_HELP.assessment,
    fields: [
      { key: 'force_rescan', label: 'Force rescan', kind: 'bool', help: HOW_HINTS.force },
      { key: 'catalog_filter', label: 'Catalog filter', kind: 'text', placeholder: '*' },
      { key: 'schema_filter', label: 'Schema filter', kind: 'text', placeholder: '*' },
    ],
  },
  {
    bundleKey: 'job_01_source_scan',
    label: 'Source scan',
    phase: 'discover',
    mutates: false,
    purpose: HOW_HELP.path,
    fields: [
      { key: 'scan_source', label: 'Scan source', kind: 'bool', help: HOW_HINTS.source },
      { key: 'scan_mode', label: 'Scan mode', kind: 'enum', options: ['', 'targeted_jobs', 'broad'] },
    ],
  },
  {
    bundleKey: 'job_02_wave_planner',
    label: 'Wave planner',
    phase: 'plan',
    mutates: false,
    purpose: 'Replace the current plan for everyone. Group eligible tables into ordered waves with a new plan ID.',
    note: HOW_HINTS.planning,
    fields: [
      { key: 'pilot_schema', label: 'Pilot schema', kind: 'text', placeholder: 'catalog.schema (blank = densest)' },
      { key: 'pilot_max_tables', label: 'Pilot cap', kind: 'text', placeholder: '15' },
      { key: 'wave_max_tables', label: 'Wave max tables', kind: 'text', placeholder: '300' },
      { key: 'wave_max_tb', label: 'Wave max TB', kind: 'text', placeholder: '25 (<=0 disables)' },
      { key: 'wave_grain', label: 'Wave grain', kind: 'enum', options: ['', 'catalog_schema', 'catalog'] },
    ],
  },
  {
    bundleKey: 'job_03_dry_run',
    label: HOW_LABELS.prepare,
    phase: 'prepare',
    mutates: false,
    purpose: 'Check tables matching the filters and update migration records. A pass does not approve conversion.',
    note: HOW_HINTS.filters,
    fields: [
      { key: 'catalog_filter', label: 'Catalog filter', kind: 'text', placeholder: '*' },
      { key: 'schema_filter', label: 'Schema filter', kind: 'text', placeholder: '*' },
      { key: 'size_band_filter', label: 'Size band', kind: 'text', placeholder: '* | <=100GB | ~1TB | ~10TB | >10TB' },
    ],
  },
  {
    bundleKey: 'job_03b_compaction_scan',
    label: 'Compaction rescan',
    phase: 'prepare',
    mutates: false,
    purpose: 'Optional: re-scan compaction actors and refresh the scoped action queue.',
    note: HOW_HINTS.maintenance,
    fields: [
      { key: 'target_schema', label: 'Target schema', kind: 'text', placeholder: 'catalog.schema' },
    ],
  },
  {
    bundleKey: 'job_03c_freeze',
    label: HOW_LABELS.freeze,
    phase: 'prepare',
    mutates: true,
    purpose: 'Preview affected maintenance, streams, writers and schema settings. A preview does not pause workloads.',
    note: HOW_HINTS.shared,
    fields: PREVIEW_SCOPE,
  },
  {
    bundleKey: 'job_03d_lease_ownership',
    label: HOW_LABELS.lease,
    phase: 'prepare',
    mutates: true,
    purpose: 'Preview what the convert identity can grant itself. Authorize grants only missing permissions and never changes ownership.',
    note: HOW_HELP.grants,
    fields: PREVIEW_SCOPE,
  },
  {
    bundleKey: 'job_04_convert',
    label: HOW_LABELS.convert,
    phase: 'convert',
    mutates: true,
    review: 'convert',
    purpose: HOW_HELP.review,
    runtime: HOW_HELP.runtime,
    note: HOW_HELP.maintenance,
    fields: [],
  },
  {
    bundleKey: 'job_05_validate',
    label: HOW_LABELS.validate,
    phase: 'verify',
    mutates: false,
    purpose: 'Compare converted tables with their original snapshots. Schema filters may include other waves. Validation does not verify restarts.',
    fields: [
      { key: 'catalog_filter', label: 'Catalog filter', kind: 'text', placeholder: '*' },
      { key: 'schema_filter', label: 'Schema filter', kind: 'text', placeholder: '*' },
    ],
  },
  {
    bundleKey: 'job_05b_unfreeze_verify',
    label: HOW_LABELS.unfreeze,
    phase: 'verify',
    mutates: true,
    purpose: HOW_HELP.forward,
    note: HOW_HELP.restart,
    fields: PREVIEW_SCOPE,
  },
  {
    bundleKey: 'job_06_rollback',
    label: HOW_LABELS.rollback,
    phase: 'recover',
    mutates: true,
    review: 'rollback',
    purpose: HOW_HELP.history,
    runtime: HOW_HELP.runtime,
    note: HOW_HELP.deadlines,
    fields: [],
  },
  {
    bundleKey: 'job_07_post_convert_cleanup',
    label: HOW_LABELS.cleanup,
    phase: 'post',
    mutates: true,
    review: 'cleanup',
    purpose: HOW_HELP.cleanup,
    runtime: HOW_HELP.runtime,
    note: HOW_HELP.deadlines,
    fields: [],
  },
  {
    bundleKey: 'job_08_conductor',
    label: HOW_LABELS.recommendation,
    phase: 'post',
    mutates: false,
    purpose: 'Write a fresh recommendation for the estate and each group. This does not execute the recommended step.',
    note: HOW_HINTS.pins,
    fields: [],
  },
  {
    bundleKey: 'job_08_reshare',
    label: HOW_LABELS.reshare,
    phase: 'post',
    mutates: true,
    purpose: 'Preview removal and re-addition of shared tables with history. Check recipients after any approved change.',
    fields: [...PREVIEW_SCOPE, ...FINISH_ACTION_FIELDS],
  },
  {
    bundleKey: 'job_08b_enable_compat',
    label: HOW_LABELS.compat,
    phase: 'post',
    mutates: true,
    purpose: 'Use UC open APIs first. Record that decision in External readers. Preview read-only Compatibility Mode only for clients that cannot use those APIs.',
    note: HOW_HINTS.locations,
    fields: [
      ...PREVIEW_SCOPE,
      { key: 'compat_location', label: 'Compat location', kind: 'text', placeholder: 'empty external path' },
      ...FINISH_ACTION_FIELDS,
    ],
  },
  {
    bundleKey: 'job_08c_enable_optimization',
    label: HOW_LABELS.optimize,
    phase: 'post',
    mutates: true,
    purpose: 'Preview clustering for converted tables. Valid ZORDER hints can supply starting keys. Partitioned tables stay manual.',
    note: HOW_HELP.optimize,
    fields: [
      ...PREVIEW_SCOPE,
      { key: 'enable_po_on_convert', label: HOW_LABELS.previewOptimization, kind: 'bool', help: HOW_HINTS.optimization },
      {
        key: 'auto_liquid_policy',
        label: 'Liquid clustering',
        kind: 'enum',
        options: ['', 'enable_eligible', 'recommend', 'off'],
        help: HOW_HINTS.clustering,
      },
    ],
  },
  {
    bundleKey: 'job_10_campaign',
    label: 'Campaign (GO / NO-GO)',
    phase: 'prepare',
    mutates: false,
    purpose: 'Check readiness for one schema. GO means review the group, not approval to convert.',
    fields: [
      { key: 'target_schema', label: 'Target schema', kind: 'text', placeholder: 'catalog.schema' },
      { key: 'include_streaming', label: 'Include streaming in verdict', kind: 'bool' },
    ],
  },
];

export const OPERATOR_BUNDLE_KEYS: string[] = STAGES.map((s) => s.bundleKey);

export interface BuilderState {
  bundleKey: string;
  target: Target;
  profile: string;
  params: Record<string, string>;
}

export interface Issue {
  level: 'error' | 'warning';
  message: string;
}

export interface BuildResult {
  command: string;
  issues: Issue[];
}

export function getStage(bundleKey: string): Stage | undefined {
  return STAGES.find((s) => s.bundleKey === bundleKey);
}

/** A clean builder state for a stage (dev target, no profile, empty params). */
export function defaultState(bundleKey: string): BuilderState {
  return { bundleKey, target: 'dev', profile: '', params: {} };
}

function val(state: BuilderState, key: string): string {
  return (state.params[key] ?? '').trim();
}

/** Quote the whole POSIX shell argument, keeping action keys and free text together. */
function argument(value: string): string {
  return /^[a-zA-Z0-9_.,=@:/-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** Never return a partial command: even an omitted filter can change what a job reads. */
export function buildCommand(state: BuilderState): BuildResult {
  const stage = getStage(state.bundleKey);
  if (!stage) {
    return { command: '', issues: [{ level: 'error', message: `Unknown stage: ${state.bundleKey}` }] };
  }
  if (stage.review) return { command: '', issues: [] };
  const issues = validate(state, stage);
  if (issues.some((issue) => issue.level === 'error')) return { command: '', issues };

  const parts: string[] = [];
  for (const f of stage.fields) {
    const v = val(state, f.key);
    if (f.kind === 'bool') {
      if (v === 'true') parts.push(`${f.key}=true`);
    } else if (v) {
      parts.push(`${f.key}=${v}`);
    }
  }

  // Set this explicitly: deployed defaults can differ from the example.
  if (stage.mutates) parts.push('confirm_execute=false');
  let command = `databricks bundle run ${stage.bundleKey} -t ${state.target}`;
  const profile = state.profile.trim();
  if (profile) command += ` --profile ${argument(profile)}`;
  if (parts.length) command += ` --params ${argument(parts.join(','))}`;

  return { command, issues };
}

/** Check the example's shape only. Live checks belong to the jobs. */
function validate(state: BuilderState, stage: Stage): Issue[] {
  const issues: Issue[] = [];
  const has = (k: string) => val(state, k).length > 0;
  if (!TARGETS.includes(state.target) || /[\r\n]/.test(state.profile)) {
    issues.push({ level: 'error', message: 'Check the target and profile.' });
  }
  for (const [key, value] of Object.entries(state.params)) {
    const field = stage.fields.find((f) => f.key === key);
    if (!field || /[,\r\n"]/.test(value) || (field.options && !field.options.includes(value))
      || (field.kind === 'bool' && value !== 'true' && value !== 'false')) {
      issues.push({ level: 'error', message: `Unsupported ${key}. Use one value without commas, double quotes or line breaks.` });
    }
  }
  const schema = val(state, 'target_schema');
  if (schema && !/^[^.*?%\\;\s]+\.[^.*?%\\;\s]+$/.test(schema)) {
    issues.push({ level: 'error', message: 'Choose one exact catalog.schema.' });
  }
  if (stage.bundleKey === 'job_10_campaign' && !schema) {
    issues.push({ level: 'error', message: 'Campaign requires a target_schema.' });
  }
  if (stage.bundleKey === 'job_10_campaign' && schema.includes('_')) {
    issues.push({ level: 'error', message: 'An underscore can match other schemas. Review the separate schema check in Advanced → Convert (expert).' });
  }
  if (stage.bundleKey === 'job_03b_compaction_scan' && !schema) {
    issues.push({ level: 'error', message: 'Choose a schema for this maintenance scan.' });
  }
  if (!stage.mutates) return issues;

  if (has('plan_run_id') !== has('wave_id')) {
    issues.push({ level: 'error', message: 'plan_run_id and wave_id must be supplied together.' });
  } else if (Boolean(schema) === has('wave_id')) {
    issues.push({ level: 'error', message: 'Choose a plan_run_id + wave_id pair, or a target_schema.' });
  }
  const finishAction = val(state, 'finish_action') || 'run';
  if (finishAction === 'defer' && !has('defer_reason')) {
    issues.push({ level: 'error', message: 'Deferral requires a non-blank defer_reason.' });
  }
  if (has('action_keys') && finishAction === 'run') {
    issues.push({ level: 'error', message: 'action_keys narrows defer or reopen only.' });
  }
  if (stage.bundleKey === 'job_08b_enable_compat' && finishAction === 'run') {
    issues.push({ level: 'warning', message: has('compat_location')
      ? 'A location shared by more than one table is refused. Choose a separate empty location per table.'
      : 'Without an empty location, affected tables stay manual.' });
  }
  issues.push({ level: 'warning', message: HOW_HELP.preview });
  return issues;
}

export interface Preset {
  id: string;
  label: string;
  description: string;
  state: BuilderState;
}

/** Illustrative preparation examples. Neither contains a review or a confirmation. */
export const PRESETS: Preset[] = [
  {
    id: 'dry_run',
    label: HOW_LABELS.prepare,
    description: HOW_HINTS.dryRun,
    state: {
      ...defaultState('job_03_dry_run'),
      params: { catalog_filter: 'main', schema_filter: 'sales' },
    },
  },
  {
    id: 'recommendation',
    label: HOW_LABELS.recommendation,
    description: HOW_HINTS.recommendation,
    state: defaultState('job_08_conductor'),
  },
];
