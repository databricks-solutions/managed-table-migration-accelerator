/**
 * The app's view of the Databricks APIs it calls, in the field names and number ids the rest of the
 * server already uses. `server/sdk/workspace.ts` is the only code that talks to the AppKit
 * workspace client and maps its shapes onto these, so an SDK upgrade changes that one file (and
 * its test), never the routes, the MCP tools or what they return.
 */
import type { JobParam } from '../jobs/run-variant.js';

/** One job run, as the jobs routes and MCP run status read it. Ids and times are numbers. */
export interface RunInfo {
  run_id?: number;
  run_page_url?: string;
  state?: { life_cycle_state?: string; result_state?: string; state_message?: string };
  start_time?: number;
  end_time?: number;
  job_parameters?: JobParam[];
}

/** Only the resolved receipt pins, never arbitrary task parameters. Keep int64 task IDs as strings. */
export interface ReceiptRun extends RunInfo {
  job_id?: number;
  job_run_id?: number;
  partial?: boolean;
  repairs?: { type?: string; task_run_ids?: string[] }[];
  tasks?: {
    task_key?: string;
    task_run_id?: string;
    kind?: string;
    worker_task?: string;
    worker_key?: string;
    depends_on?: (string | undefined)[];
    run_if?: string;
    result_state?: string;
    receipt?: {
      workspace_id?: string;
      job_id?: string;
      job_run_id?: string;
      repair_count?: string;
      stage?: string;
      task_key?: string;
      task_run_id?: string;
      execution_count?: string;
    };
  }[];
}

/** Only the task wiring needed to identify notebooks and verify a reviewed conversion. */
export interface JobTaskInfo {
  task_key?: string;
  depends_on?: { task_key?: string; outcome?: string }[];
  run_if?: string;
  disabled?: boolean;
  max_retries?: number;
  retry_on_timeout?: boolean;
  disable_auto_optimization?: boolean;
  notebook_task?: { notebook_path?: string; base_parameters?: Record<string, string> };
  for_each_task?: { inputs?: string; concurrency?: number; task?: JobTaskInfo };
  /** Keep evidence of overrides without retaining their contents. */
  run_job_task?: { job_id?: number; has_overrides?: true };
}

/** One job's settings. Pagination markers must survive projection: a partial graph is not proof. */
export interface JobInfo {
  job_id?: number;
  has_more?: boolean;
  next_page_token?: string;
  run_as_user_name?: string;
  creator_user_name?: string;
  settings?: {
    run_as?: Record<string, unknown>;
    tags?: Record<string, string>;
    parameters?: { name?: string; default?: string }[];
    tasks?: JobTaskInfo[];
  };
}

/** One entry of a job's access-control list. */
export interface AclEntry {
  user_name?: string;
  group_name?: string;
  service_principal_name?: string;
  all_permissions?: { permission_level?: string }[];
}

export interface RunNowRequest {
  job_id: number;
  idempotency_token: string;
  job_parameters?: Record<string, string>;
}

export interface StatementParameter {
  name: string;
  /** Omitted = SQL NULL (the action write clears a column this way). */
  value?: string;
  type?: string;
}

export interface StatementRequest {
  warehouse_id: string;
  statement: string;
  parameters?: StatementParameter[];
  wait_timeout: string;
  on_wait_timeout: 'CANCEL' | 'CONTINUE';
  row_limit?: number;
}

/** A finished (or failed) statement: its state, error and rows, columns in position order. */
export interface StatementOutcome {
  state: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  columns: string[];
  rows: (string | null)[][];
  /** On success, true if the inline rows are partial or completeness cannot be verified. */
  truncated?: boolean;
}

export interface CurrentUser {
  userName?: string;
  groups?: { display?: string }[];
}

/** What a route may do through one identity (the app's, or the signed-in user's). */
export interface WorkspaceApi {
  /** Runs of a job that are queued or running now. */
  activeRuns(jobId: number): AsyncIterable<RunInfo>;
  /** Completed runs of a job, newest first, fetched `pageSize` at a time. */
  completedRuns(jobId: number, pageSize: number): AsyncIterable<RunInfo>;
  runNow(req: RunNowRequest): Promise<{ run_id?: number }>;
  getRun(runId: number, options?: { receipts: true }): Promise<ReceiptRun>;
  getJob(jobId: number): Promise<JobInfo>;
  /** A job's access-control list (`GET /api/2.0/permissions/jobs/{id}`). */
  jobAcl(jobId: string): Promise<AclEntry[]>;
  executeStatement(req: StatementRequest): Promise<StatementOutcome>;
  me(): Promise<CurrentUser>;
  /** A raw GET on the workspace REST API (Unity Catalog listing endpoints). */
  restGet(path: string, query: Record<string, string>): Promise<Record<string, unknown>>;
}
