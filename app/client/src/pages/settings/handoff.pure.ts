import { resolveDataSurfaceState, type ReadinessState } from '../../lib/dataSurfaceState.pure';
import { count, readDecision, snapshotMatches } from '../overview/remainingWork.pure';

export type SetupState = 'checking' | 'gap' | 'incompatible' | 'unknown' | 'ready';

/** Navigation only. Even successful reads say nothing about a particular job's capabilities. */
export function handoff(reads: SetupState, hasPlan: boolean) {
  if (reads === 'checking') return 'wait';
  if (reads === 'incompatible') return 'review-version';
  if (reads === 'gap') return 'resolve-access';
  if (reads === 'unknown') return 'review-status';
  return hasPlan ? 'continue' : 'review-assessment';
}

export interface ControlReadDiag {
  ok: boolean;
  target: string;
  rows?: number;
  errorCode?: string | null;
  error?: string;
}

export interface SetupRead {
  loading: boolean;
  error: string | null;
  errorCode?: string | null;
  warehouseStatus?: unknown;
  data?: Record<string, unknown>[] | null;
}

type Namespace = { catalog: string; schema: string };

// The tier2=0 response still includes the bound jobs' run_as. The historical
// authority_summary.actor is not the identity of the deployed jobs.
interface GrantsRead {
  control: Namespace;
  sp_client_id: string | null;
  jobs_identity?: unknown;
  jobs_identity_mixed?: unknown;
  tier1: { present: string }[];
}

function name(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : null;
}

export function readIdentities(grants: GrantsRead | null) {
  return {
    app: name(grants?.sp_client_id),
    jobs: grants?.jobs_identity_mixed === false ? name(grants.jobs_identity) : null,
    mixed: grants?.jobs_identity_mixed === true,
  };
}

/** Only a valid publication can distinguish a null plan from a stale/mixed
 * generation (which the SQL intentionally suppresses). Like Overview, restore
 * AppKit's already-decoded JSON cell before validating it. */
export function setupPublication(row: Record<string, unknown> | undefined) {
  if (!row) return null;
  const publication = Array.isArray(row.remaining_reasons)
    ? { ...row, remaining_reasons: JSON.stringify(row.remaining_reasons) } : row;
  return readDecision(publication).disposition === 'UNKNOWN' ? null : publication;
}

export function checkSnapshot(publication: ReturnType<typeof setupPublication>, reads: Record<string, SetupRead>) {
  if (!publication) return 'unresolved';
  const integrity = reads.wave_plan_integrity.data;
  if (integrity?.length !== 1 || count(integrity[0]?.inconsistent_rows) !== 0
    || reads.manifest_freshness.data?.length !== 1 || reads.workstream_counts.data?.length !== 1) return 'incomplete';
  const { data: held } = reads.blocked_and_review;
  const { data: ledger } = reads.freeze_ledger_open;
  // No synthetic generation: empty arrays are valid only for an explicit null plan.
  const plans = publication.plan_run_id === null ? [] : reads.current_plan?.data;
  const waves = publication.plan_run_id === null ? [] : reads.wave_plan_status?.data;
  return plans && waves && held && ledger && snapshotMatches(publication, { plans, waves, held, ledger })
    ? null : 'unresolved';
}

/** A sanitized BAD_REQUEST isn't evidence of a missing plan or a missing grant.
 * The shared readiness probe diagnoses failed reads only; never reuse it to
 * overrule a later successful read or to clear an unrelated failure. */
export function setupIssue({ control, diag, grants, busy, error, queries, readiness }: {
  control: Namespace;
  diag: ControlReadDiag | null;
  grants: GrantsRead | null;
  busy: boolean;
  error: string | null;
  queries: SetupRead[];
  readiness: ReadinessState;
}) {
  const target = `${control.catalog}.${control.schema}.migration_control_config`;
  const plan = !busy && error === null ? grants : null;
  const ids = readIdentities(plan);
  if ((diag?.target?.includes('.') && diag.target !== target)
    || (plan?.control && (plan.control.catalog !== control.catalog || plan.control.schema !== control.schema))) {
    return 'namespace';
  }
  if (ids.mixed) return 'mixed-jobs';

  const failed = queries.filter((q) => q.error !== null);
  const probe = failed.length && readiness.status === 'done' ? readiness.result : null;
  const details = [diag?.ok === false ? diag : null, probe, ...failed]
    .map((q) => `${q?.errorCode ?? ''} ${q?.error ?? ''}`).join(' ');
  const states = queries.map((q) => resolveDataSurfaceState({ ...q, warehouseStatus: q.warehouseStatus,
    rowCount: q.data?.length ?? 0 }, readiness));
  if (/SCHEMA_NOT_FOUND|CATALOG_NOT_FOUND/i.test(details)) return 'namespace';
  if (states.includes('stale') || /UNRESOLVED_COLUMN|42703/i.test(details)) return 'column';
  if (states.includes('first-run') || /TABLE_OR_VIEW_NOT_FOUND|42P01/i.test(details)) return 'object';
  if (probe?.kind === 'PERMISSION' || /INSUFFICIENT_PERMISSIONS|PERMISSION_DENIED|42501/i.test(details)) return 'denied';
  if (diag?.errorCode === 'CONFIG' || probe?.errorCode === 'CONFIG'
    || /warehouse (?:is )?(?:unavailable|not found|likely cold)|WAREHOUSE_(?:NOT_FOUND|UNAVAILABLE)/i.test(details)) {
    return 'warehouse';
  }
  if (states.includes('warehouse')) return 'starting';
  if (busy || !diag || states.includes('loading')) return 'checking';
  if (Array.isArray(plan?.tier1) && plan.tier1.some((line) => line?.present === 'no')) return 'missing-access';
  if (diag.ok !== true || diag.target !== target || diag.rows !== 1 || !ids.app || !ids.jobs
    || !plan?.control || !Array.isArray(plan.tier1) || !plan.tier1.length
    || plan.tier1.some((line) => line?.present !== 'yes')
    || !queries.length || queries.some((q) => q.loading !== false || q.error !== null || !Array.isArray(q.data))) {
    return 'incomplete';
  }
  return null;
}
