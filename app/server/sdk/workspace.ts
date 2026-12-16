/**
 * The ONE place the server calls the AppKit workspace client (guarded by client.guard.test.ts).
 * Everything else asks for a `WorkspaceApi` (types.ts) and gets the app's own field names and
 * number ids back, so an SDK upgrade changes this file and its test only.
 *
 * Three identities, matching what the routes used before this adapter existed:
 * - `appSdk()`: the request's execution-context client (the app's identity, or the user's when
 *   AppKit runs the handler as the user).
 * - `spSdk()`: a fresh app-identity client stamped with the product User-Agent (readiness,
 *   diagnostics, the boot-time control-config read).
 * - `userSdk(token, host)`: the signed-in user's forwarded token (OBO permissions and discovery).
 */
import { getExecutionContext, getWarehouseId } from '@databricks/appkit';
import { createTaggedWorkspaceClient } from '../telemetry/client.js';
import { receiptPin } from './runIterations.js';
import type { JobParam } from '../jobs/run-variant.js';
import type { AclEntry, JobInfo, JobTaskInfo, ReceiptRun, RunInfo, StatementOutcome, StatementRequest, WorkspaceApi } from './types.js';

export type RawClient = ReturnType<typeof createTaggedWorkspaceClient>;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * An SDK int64 (bigint) as a JSON-safe number. The modular SDK returns ids and epoch-ms times as
 * bigint, which JSON.stringify cannot encode; every one the app sees today fits in 2^53, and one
 * that does not fails loud rather than being rounded to a different run or job.
 */
export function toNumber(v: bigint | number | undefined, field: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'number') return v;
  if (v > MAX_SAFE || v < -MAX_SAFE) throw new Error(`${field} ${v.toString()} is outside the safe integer range`);
  return Number(v);
}

type RawRun = {
  runId?: bigint;
  runPageUrl?: string;
  state?: { lifeCycleState?: string; resultState?: string; stateMessage?: string };
  startTime?: bigint;
  endTime?: bigint;
  jobParameters?: { name?: string; value?: string; default?: string }[];
};

/** Map one SDK run onto the app's RunInfo (field by field, so nothing passes through unseen). */
export function toRunInfo(run: RawRun): RunInfo {
  return {
    run_id: toNumber(run.runId, 'run_id'),
    run_page_url: run.runPageUrl,
    state: run.state
      ? {
          life_cycle_state: run.state.lifeCycleState,
          result_state: run.state.resultState,
          state_message: run.state.stateMessage,
        }
      : undefined,
    start_time: toNumber(run.startTime, 'start_time'),
    end_time: toNumber(run.endTime, 'end_time'),
    job_parameters: run.jobParameters?.map((p): JobParam => ({ name: p.name, value: p.value, default: p.default })),
  };
}

async function* mapRuns(runs: AsyncIterable<RawRun>): AsyncIterable<RunInfo> {
  for await (const run of runs) yield toRunInfo(run);
}

/** Dynamic task values, not the template, attempt_number, or an inferred default repair. */
function receiptRun(run: Awaited<ReturnType<RawClient['jobs']['getRun']>>): ReceiptRun {
  return {
    ...toRunInfo(run),
    job_id: toNumber(run.jobId, 'job_id'),
    job_run_id: toNumber(run.jobRunId, 'job_run_id'),
    partial: !!(run.hasMore || run.nextPageToken),
    repairs: run.repairHistory?.map((r) => ({ type: r.type, task_run_ids: r.taskRunIds?.map(String) })),
    tasks: run.tasks?.map((task) => {
      const resolved = task.resolvedValues?.resolved;
      const p = resolved?.$case === 'notebookTask' ? resolved.notebookTask.baseParameters : undefined;
      const child = task.task?.$case === 'forEachTask' ? task.task.forEachTask.task : undefined;
      return {
        task_key: task.taskKey,
        task_run_id: task.runId?.toString(),
        kind: task.task?.$case,
        worker_task: p?.worker_task,
        worker_key: child?.task?.$case === 'notebookTask' ? child.taskKey : undefined,
        depends_on: task.dependsOn?.map((d) => d.outcome === undefined ? d.taskKey : undefined),
        run_if: task.runIf,
        result_state: task.state?.resultState,
        receipt: p && receiptPin(p),
      };
    }),
  };
}

type RawStatement = Awaited<ReturnType<RawClient['statementExecution']['executeStatement']>>;

/** Both the result and the manifest chunk can carry independent continuation markers. */
function singleChunk(chunk: NonNullable<RawStatement['result']>, rows: bigint): boolean {
  return !!chunk && typeof chunk === 'object' && !Array.isArray(chunk)
    && chunk.nextChunkIndex === undefined && chunk.nextChunkInternalLink === undefined
    && (chunk.chunkIndex === undefined || chunk.chunkIndex === 0)
    && (chunk.rowOffset === undefined || chunk.rowOffset === 0n)
    && (chunk.rowCount === undefined || chunk.rowCount === rows);
}

/** We consume only the inline JSON array, never a follow-up chunk or external link. */
function completeInline({ manifest, result }: RawStatement, rows: number): boolean {
  const count = BigInt(rows);
  if (manifest?.truncated !== false || manifest.totalRowCount !== count) return false;
  if (manifest.format !== undefined && manifest.format !== 'JSON_ARRAY') return false;
  const { totalChunkCount, chunks } = manifest;
  if (totalChunkCount !== 1 && !(totalChunkCount === 0 && rows === 0)) return false;
  if (chunks !== undefined && (!Array.isArray(chunks) || chunks.length !== totalChunkCount
    || (totalChunkCount === 1 && !singleChunk(chunks[0], count)))) return false;
  if (result === undefined) return totalChunkCount === 0;
  return singleChunk(result, count) && result.attachment === undefined
    && (result.externalLinks === undefined || (Array.isArray(result.externalLinks) && result.externalLinks.length === 0));
}

/** A JSON_ARRAY cell as the string (or null) the API sends; anything else is stringified. */
function cellOf(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return JSON.stringify(v);
}

/** Column names in position order (a column with no name keeps its slot as ''). */
export function toStatementOutcome(resp: RawStatement): StatementOutcome {
  const schema = resp.manifest?.schema;
  const cols = Array.isArray(schema?.columns) ? schema.columns : [];
  const data = resp.result?.dataArray;
  const columns: string[] = [];
  let malformed = schema?.columnCount !== undefined && schema.columnCount !== cols.length;
  cols.forEach((c, i) => {
    const position = c?.position ?? i;
    if (!c || !Number.isInteger(position) || position < 0 || position >= cols.length || position in columns) {
      malformed = true;
      return;
    }
    columns[position] = c.name ?? '';
  });
  const rows = Array.isArray(data) ? data.map((row) => {
    if (!Array.isArray(row) || row.length !== cols.length || !cols.length) malformed = true;
    return Array.isArray(row) ? row.map(cellOf) : [];
  }) : [];
  if (data !== undefined && !Array.isArray(data)) malformed = true;
  const state = resp.status?.state ?? null;
  return {
    state,
    errorCode: resp.status?.error?.errorCode ?? null,
    errorMessage: resp.status?.error?.message ?? null,
    columns: Array.from(columns, (c) => c ?? ''),
    rows,
    ...(state === 'SUCCEEDED' && { truncated: malformed || !completeInline(resp, rows.length) }),
  };
}

type RawJob = Awaited<ReturnType<RawClient['jobs']['getJob']>>;
type RawSettings = NonNullable<RawJob['settings']>;
type RawTask = NonNullable<RawSettings['tasks']>[number];
type RawRunAsIdentity = NonNullable<RawSettings['runAs']>['identity'];

/** The job's run_as identity in the REST field names the app reads (identityFromRunAs). */
function runAsOf(identity: RawRunAsIdentity): Record<string, unknown> | undefined {
  switch (identity?.$case) {
    case 'userName':
      return { user_name: identity.userName };
    case 'servicePrincipalName':
      return { service_principal_name: identity.servicePrincipalName };
    case 'groupName':
      return { group_name: identity.groupName };
    default:
      return undefined;
  }
}

function toJobTaskInfo(t: RawTask): JobTaskInfo {
  const notebook = t.task?.$case === 'notebookTask' ? t.task.notebookTask : undefined;
  const loop = t.task?.$case === 'forEachTask' ? t.task.forEachTask : undefined;
  const run = t.task?.$case === 'runJobTask' ? t.task.runJobTask : undefined;
  // The SDK materializes absent parameter fields as undefined. Anything else
  // besides jobId (including legacy task-specific parameters) is not a bare run.
  const overrides = run && Object.entries(run).some(([key, value]) => key !== 'jobId' && value !== undefined);
  return {
    task_key: t.taskKey,
    depends_on: t.dependsOn?.map((d) => ({ task_key: d.taskKey, outcome: d.outcome })),
    run_if: t.runIf,
    disabled: t.disabled,
    max_retries: t.maxRetries,
    retry_on_timeout: t.retryOnTimeout,
    disable_auto_optimization: t.disableAutoOptimization,
    notebook_task: notebook && { notebook_path: notebook.notebookPath, base_parameters: notebook.baseParameters },
    for_each_task: loop && { inputs: loop.inputs, concurrency: loop.concurrency, task: loop.task && toJobTaskInfo(loop.task) },
    run_job_task: run && {
      job_id: toNumber(run.jobId, 'run_job_task.job_id'),
      ...(overrides && { has_overrides: true }),
    },
  };
}

export function toJobInfo(job: RawJob): JobInfo {
  return {
    job_id: toNumber(job.jobId, 'job_id'),
    has_more: job.hasMore,
    next_page_token: job.nextPageToken,
    run_as_user_name: job.runAsUserName,
    creator_user_name: job.creatorUserName,
    settings: job.settings
      ? {
          run_as: runAsOf(job.settings.runAs?.identity),
          tags: job.settings.tags,
          parameters: job.settings.parameters?.map((p) => ({ name: p.name, default: p.default })),
          tasks: job.settings.tasks?.map(toJobTaskInfo),
        }
      : undefined,
  };
}

type RawAcl = {
  user_name?: string;
  group_name?: string;
  service_principal_name?: string;
  all_permissions?: { permission_level?: string }[];
};

export function toAcl(entries: RawAcl[] | undefined): AclEntry[] {
  return (entries ?? []).map((a) => ({
    user_name: a.user_name,
    group_name: a.group_name,
    service_principal_name: a.service_principal_name,
    all_permissions: a.all_permissions?.map((p) => ({ permission_level: p.permission_level })),
  }));
}

/**
 * GET a workspace REST path through the client's request seam, as JSON. A non-2xx response throws
 * the seam's ApiError (`statusCode`, `errorCode`), the same error the legacy `apiClient.request`
 * threw, so callers that degrade on a refused read keep doing so.
 */
async function restJson(raw: RawClient, path: string, query: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await raw.request({ method: 'GET', path, query });
  return (await res.json()) as Record<string, unknown>;
}

/** Bind the app's WorkspaceApi over one AppKit workspace client. */
export function bindWorkspace(raw: RawClient): WorkspaceApi {
  return {
    activeRuns: (jobId) =>
      mapRuns(
        raw.jobs.listRunsIter({ jobId: BigInt(jobId), stateConstraint: { $case: 'activeOnly', activeOnly: true } })
      ),
    completedRuns: (jobId, pageSize) =>
      mapRuns(
        raw.jobs.listRunsIter({
          jobId: BigInt(jobId),
          stateConstraint: { $case: 'completedOnly', completedOnly: true },
          limit: pageSize,
        })
      ),
    runNow: async (req) => {
      const waiter = await raw.jobs.runNow({
        jobId: BigInt(req.job_id),
        idempotencyToken: req.idempotency_token,
        jobParameters: req.job_parameters,
      });
      return { run_id: toNumber(waiter.runId, 'run_id') };
    },
    getRun: async (runId, options) => {
      const run = await raw.jobs.getRun({
        runId: BigInt(runId),
        ...(options?.receipts && { includeHistory: true, includeResolvedValues: true }),
      });
      return options?.receipts ? receiptRun(run) : { run_page_url: run.runPageUrl };
    },
    getJob: async (jobId) => toJobInfo(await raw.jobs.getJob({ jobId: BigInt(jobId) })),
    // The AppKit client has no permissions service, so read the job ACL over REST (its body
    // keeps the REST snake_case names).
    jobAcl: async (jobId) =>
      toAcl(
        (await restJson(raw, `/api/2.0/permissions/jobs/${encodeURIComponent(jobId)}`, {})).access_control_list as
          RawAcl[] | undefined
      ),
    executeStatement: async (req: StatementRequest) =>
      toStatementOutcome(
        await raw.statementExecution.executeStatement({
          warehouseId: req.warehouse_id,
          statement: req.statement,
          parameters: req.parameters,
          waitTimeout: req.wait_timeout,
          onWaitTimeout: req.on_wait_timeout,
          rowLimit: req.row_limit === undefined ? undefined : BigInt(req.row_limit),
        })
      ),
    me: async () => {
      const me = await raw.currentUser.me({});
      return { userName: me.userName, groups: me.groups?.map((g) => ({ display: g.display })) };
    },
    restGet: (path, query) => restJson(raw, path, query),
  };
}

// --------------------------------------------------------------------------- //
// The three identities, plus a test seam
// --------------------------------------------------------------------------- //

interface Overrides {
  app?: () => WorkspaceApi;
  sp?: () => WorkspaceApi;
  user?: (token: string, host: string) => WorkspaceApi;
  warehouseId?: () => Promise<string | undefined>;
}
let overrides: Overrides | null = null;

/** Tests only: replace the identities with fakes (`null` restores the real clients). Once set,
 *  any identity the test did not stub throws rather than reaching a real client. */
export function setWorkspaceForTest(o: Overrides | null): void {
  overrides = o;
}

const testMode = () => overrides !== null;
function required<K extends keyof Overrides>(key: K): NonNullable<Overrides[K]> {
  const fn = overrides?.[key];
  if (!fn) throw new Error(`setWorkspaceForTest: ${key} was not stubbed`);
  return fn;
}

export function appSdk(): WorkspaceApi {
  if (testMode()) return required('app')();
  // appkit 0.89's context types import a namespace its workspace-client .d.ts does not export, so
  // `client` reads as `any` (skipLibCheck hides it). At runtime it is the same createWorkspaceClient
  // facade this adapter is typed against (appkit context/service-context.js), so narrow it here,
  // once: every call below is then checked against the real client type.
  return bindWorkspace(getExecutionContext().client as RawClient);
}

// The app's own identity never changes, so one client serves every SP read (and keeps its token cache).
let spClient: WorkspaceApi | null = null;
export function spSdk(): WorkspaceApi {
  if (testMode()) return required('sp')();
  spClient ??= bindWorkspace(createTaggedWorkspaceClient());
  return spClient;
}

export function userSdk(token: string, host: string): WorkspaceApi {
  if (testMode()) return required('user')(token, host);
  return bindWorkspace(createTaggedWorkspaceClient({ token, host }));
}

/** The app's bound SQL warehouse (AppKit's getWarehouseId), else DATABRICKS_WAREHOUSE_ID. */
export async function contextWarehouseId(): Promise<string | undefined> {
  if (testMode()) return required('warehouseId')();
  try {
    return await getWarehouseId();
  } catch {
    return process.env.DATABRICKS_WAREHOUSE_ID;
  }
}

/**
 * Run a statement, bounded by `timeoutMs` so a cold warehouse cannot hang a request. A late
 * rejection after the timeout wins is swallowed.
 */
export async function executeWithTimeout(
  api: WorkspaceApi,
  req: StatementRequest,
  timeoutMs: number,
  timeoutMessage: string
): Promise<StatementOutcome> {
  const exec = api.executeStatement(req);
  exec.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    exec,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Rows as objects keyed by column name (unnamed columns are dropped). */
export function rowObjects(outcome: StatementOutcome): Record<string, unknown>[] {
  return outcome.rows.map((arr) => {
    const row: Record<string, unknown> = {};
    outcome.columns.forEach((name, i) => {
      if (name) row[name] = arr[i];
    });
    return row;
  });
}

/** Throw the statement's error unless it SUCCEEDED (the message every route already used). */
export function requireSucceeded(outcome: StatementOutcome): StatementOutcome {
  if (outcome.state !== 'SUCCEEDED') {
    throw new Error(outcome.errorMessage ?? `statement ${outcome.state ?? 'unknown'}`);
  }
  return outcome;
}
