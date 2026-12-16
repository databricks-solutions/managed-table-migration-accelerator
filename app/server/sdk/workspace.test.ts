/**
 * The exact requests the adapter sends to the AppKit workspace client (appkit 0.89: the modular
 * SDK, camelCase fields, bigint ids, tagged unions, a `request()` seam) and how it maps the
 * answers onto the app's shapes. This is the ONE test that knows the SDK's shapes: an SDK
 * upgrade rewrites it, and server/sdk/consumers.test.ts must keep passing unchanged.
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { JobsClient } from '@databricks/sdk-jobs/v2';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { supportsReviewedJob } from '../jobs/review-capability.js';
import { reviewedJob } from '../jobs/reviewed-job.testutil.js';
import { runControlQuery } from '../mcp/read-query.js';
import {
  bindWorkspace,
  executeWithTimeout,
  requireSucceeded,
  rowObjects,
  setWorkspaceForTest,
  toNumber,
  toStatementOutcome,
  type RawClient,
} from './workspace.js';

type Rec = { path: string; args: unknown[] };

async function* gen<T>(items: T[]): AsyncIterable<T> {
  for (const i of items) yield await Promise.resolve(i);
}

function rawClient(answers: Record<string, unknown> = {}) {
  const calls: Rec[] = [];
  const rec =
    (path: string) =>
    (...args: unknown[]) => {
      calls.push({ path, args });
      const a = answers[path];
      return typeof a === 'function' ? (a as (...x: unknown[]) => unknown)(...args) : a;
    };
  const raw = {
    jobs: {
      listRunsIter: rec('jobs.listRunsIter'),
      runNow: rec('jobs.runNow'),
      getRun: rec('jobs.getRun'),
      getJob: rec('jobs.getJob'),
    },
    statementExecution: { executeStatement: rec('statementExecution.executeStatement') },
    currentUser: { me: rec('currentUser.me') },
    request: rec('request'),
  };
  return { raw: raw as unknown as RawClient, calls };
}

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

async function all<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe('bigint ids and times', () => {
  it('convert to numbers and survive JSON', () => {
    expect(toNumber(1_234_567_890_123_456n, 'run_id')).toBe(1_234_567_890_123_456);
    expect(toNumber(undefined, 'x')).toBeUndefined();
    expect(toNumber(5, 'x')).toBe(5);
  });

  it('an id beyond 2^53 fails loud instead of being rounded to another run', () => {
    expect(() => toNumber(2n ** 60n, 'run_id')).toThrow('run_id 1152921504606846976 is outside the safe integer range');
  });
});

describe('jobs', () => {
  it('active runs: listRunsIter(jobId bigint, activeOnly) and every run field mapped', async () => {
    const { raw, calls } = rawClient({
      'jobs.listRunsIter': () =>
        gen([
          {
            runId: 5n,
            runPageUrl: 'u',
            startTime: 10n,
            endTime: 20n,
            numberInJob: 5n,
            state: { lifeCycleState: 'RUNNING', resultState: 'SUCCESS', stateMessage: 'm' },
            jobParameters: [{ name: 'a', value: 'b', default: 'c' }],
          },
        ]),
    });
    const runs = await all(bindWorkspace(raw).activeRuns(42));
    expect(calls).toEqual([
      { path: 'jobs.listRunsIter', args: [{ jobId: 42n, stateConstraint: { $case: 'activeOnly', activeOnly: true } }] },
    ]);
    expect(runs).toEqual([
      {
        run_id: 5,
        run_page_url: 'u',
        start_time: 10,
        end_time: 20,
        state: { life_cycle_state: 'RUNNING', result_state: 'SUCCESS', state_message: 'm' },
        job_parameters: [{ name: 'a', value: 'b', default: 'c' }],
      },
    ]);
    expect(() => JSON.stringify(runs)).not.toThrow();
  });

  it('completed runs: completedOnly with the page size', async () => {
    const { raw, calls } = rawClient({ 'jobs.listRunsIter': () => gen([]) });
    await all(bindWorkspace(raw).completedRuns(42, 3));
    expect(calls[0].args).toEqual([
      { jobId: 42n, stateConstraint: { $case: 'completedOnly', completedOnly: true }, limit: 3 },
    ]);
  });

  it('runNow sends job id, idempotency token and parameters, and returns the run id as a number', async () => {
    const { raw, calls } = rawClient({ 'jobs.runNow': Promise.resolve({ runId: 99n }) });
    expect(await bindWorkspace(raw).runNow({ job_id: 1, idempotency_token: 't', job_parameters: { k: 'v' } })).toEqual({
      run_id: 99,
    });
    expect(calls[0].args).toEqual([{ jobId: 1n, idempotencyToken: 't', jobParameters: { k: 'v' } }]);
  });

  it('getRun returns only the run page', async () => {
    const { raw, calls } = rawClient({ 'jobs.getRun': Promise.resolve({ runPageUrl: 'p', runId: 3n }) });
    expect(await bindWorkspace(raw).getRun(3)).toEqual({ run_page_url: 'p' });
    expect(calls[0].args).toEqual([{ runId: 3n }]);
  });

  it.each(['convert', 'bulk_convert'] as const)('decodes the %s bundle through the installed Jobs Get SDK offline', async (alias) => {
    vi.stubEnv('DATABRICKS_JOB_CONDUCTOR', '1');
    vi.stubEnv('MIGRATION_CATALOG', 'control');
    vi.stubEnv('MIGRATION_SCHEMA', 'migration');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const job = reviewedJob(alias, 42);
    const requests: string[] = [];
    const jobs = new JobsClient({
      host: 'https://example.invalid',
      profileOptions: { noProfile: true, disableEnv: true },
      credentials: { name: () => 'offline', authHeaders: () => Promise.resolve([]) },
      httpClient: {
        send: ({ method, url }) => {
          requests.push(`${method} ${url}`);
          return Promise.resolve({ statusCode: 200, headers: new Headers(), body: Response.json(job).body });
        },
      },
    });
    const { raw } = rawClient({ 'jobs.getJob': jobs.getJob.bind(jobs) });
    const sdk = bindWorkspace(raw);
    const decoded = await sdk.getJob(42);
    const tasks = decoded.settings?.tasks;
    const worker = tasks?.[1].for_each_task?.task;
    expect(tasks?.[0].notebook_task?.base_parameters).toEqual(job.settings.tasks[0].notebook_task.base_parameters);
    expect(worker?.notebook_task?.base_parameters).toEqual(job.settings.tasks[1].for_each_task.task.notebook_task.base_parameters);
    expect(worker).toMatchObject({ max_retries: 0, disable_auto_optimization: true });
    const tail = job.settings.tasks[2];
    expect(tasks?.[2]).toMatchObject(tail);
    expect(await supportsReviewedJob(alias, { jobId: 42, sdk })).toBe(true);
    const overrides = [
      { job_parameters: { pin_action: 'CLEAR' } }, { pipeline_params: { full_refresh: true } },
      { jar_params: ['x'] }, { notebook_params: { key: 'x' } }, { python_params: ['x'] },
      { spark_submit_params: ['x'] }, { python_named_params: { key: 'x' } }, { sql_params: { key: 'x' } },
      { dbt_commands: ['x'] },
    ];
    for (const override of overrides) {
      tail.run_job_task = { job_id: 1, ...override };
      const projected = (await sdk.getJob(42)).settings?.tasks?.[2].run_job_task;
      expect(projected).toEqual({ job_id: 1, has_overrides: true });
      expect(await supportsReviewedJob(alias, { jobId: 42, sdk }), JSON.stringify(override)).toBe(false);
    }
    tail.run_job_task = { job_id: 2 };
    expect(await supportsReviewedJob(alias, { jobId: 42, sdk })).toBe(false);
    tail.run_job_task = { job_id: 1 };
    expect(await supportsReviewedJob(alias, { jobId: 42, sdk })).toBe(true);
    job.settings.tasks[1].for_each_task.task.retry_on_timeout = true;
    expect(await supportsReviewedJob(alias, { jobId: 42, sdk })).toBe(false);
    job.settings.tasks[1].for_each_task.task.retry_on_timeout = false;
    Object.assign(tail, { run_job_task: undefined, sql_task: { warehouse_id: 'other' } });
    expect(await supportsReviewedJob(alias, { jobId: 42, sdk })).toBe(false);
    expect(requests).toEqual(Array(6 + 2 * overrides.length).fill('GET https://example.invalid/api/2.2/jobs/get?job_id=42'));
  });

  it('getJob preserves review evidence, including pagination and the nested SDK task oneofs', async () => {
    const response = {
      jobId: 8n,
      nextPageToken: 'more',
      hasMore: true,
      settings: {
        tags: { mtm_review: 'scope-v1' },
        parameters: [{ name: 'expected_scope_digest', default: '' }, { name: 'allow_unreviewed', default: 'false' }],
        tasks: [{
          taskKey: 'convert_waves',
          dependsOn: [{ taskKey: 'select_waves' }],
          runIf: 'ALL_SUCCESS',
          maxRetries: 1,
          retryOnTimeout: true,
          task: {
            $case: 'forEachTask',
            forEachTask: {
              inputs: '{{tasks.select_waves.values.wave_targets}}',
              task: {
                taskKey: 'convert_one_wave',
                maxRetries: 0,
                retryOnTimeout: false,
                disableAutoOptimization: true,
                task: {
                  $case: 'notebookTask',
                  notebookTask: {
                    notebookPath: '/notebooks/04_convert',
                    baseParameters: { selected_scope_digest: '{{input.scope_digest}}', wave_id: '' },
                  },
                },
              },
            },
          },
        }],
      },
    } satisfies Awaited<ReturnType<RawClient['jobs']['getJob']>>;
    const { raw, calls } = rawClient({ 'jobs.getJob': Promise.resolve(response) });
    const job = await bindWorkspace(raw).getJob(8);
    expect(calls).toEqual([{ path: 'jobs.getJob', args: [{ jobId: 8n }] }]);
    expect(job).toEqual({
      job_id: 8,
      next_page_token: 'more',
      has_more: true,
      settings: {
        tags: { mtm_review: 'scope-v1' },
        parameters: response.settings.parameters,
        tasks: [{
          task_key: 'convert_waves',
          depends_on: [{ task_key: 'select_waves' }],
          run_if: 'ALL_SUCCESS',
          max_retries: 1,
          retry_on_timeout: true,
          for_each_task: {
            inputs: '{{tasks.select_waves.values.wave_targets}}',
            task: {
              task_key: 'convert_one_wave',
              max_retries: 0,
              retry_on_timeout: false,
              disable_auto_optimization: true,
              notebook_task: {
                notebook_path: '/notebooks/04_convert',
                base_parameters: { selected_scope_digest: '{{input.scope_digest}}', wave_id: '' },
              },
            },
          },
        }],
      },
    });
    expect(() => JSON.stringify(job)).not.toThrow();
  });

  it.each([
    [{ $case: 'servicePrincipalName', servicePrincipalName: 'sp' }, { service_principal_name: 'sp' }],
    [{ $case: 'userName', userName: 'u@x' }, { user_name: 'u@x' }],
    [{ $case: 'groupName', groupName: 'g' }, { group_name: 'g' }],
    [undefined, undefined],
  ])('getJob maps run_as %j to the REST names the permissions view reads', async (identity, runAs) => {
    const { raw, calls } = rawClient({
      'jobs.getJob': Promise.resolve({
        runAsUserName: 'u@x',
        creatorUserName: 'c@x',
        settings: {
          runAs: identity ? { identity } : undefined,
          tasks: [
            { task: { $case: 'notebookTask', notebookTask: { notebookPath: '/n' } } },
            { task: { $case: 'sqlTask' } },
            {},
          ],
        },
      }),
    });
    expect(await bindWorkspace(raw).getJob(8)).toEqual({
      run_as_user_name: 'u@x',
      creator_user_name: 'c@x',
      settings: {
        run_as: runAs,
        tasks: [{ notebook_task: { notebook_path: '/n' } }, { notebook_task: undefined }, { notebook_task: undefined }],
      },
    });
    expect(calls[0].args).toEqual([{ jobId: 8n }]);
  });

  it('jobAcl GETs /api/2.0/permissions/jobs/{id} through the request seam', async () => {
    const { raw, calls } = rawClient({
      request: () =>
        json({
          access_control_list: [
            { group_name: 'g', all_permissions: [{ permission_level: 'CAN_MANAGE_RUN', inherited: false }] },
          ],
        }),
    });
    expect(await bindWorkspace(raw).jobAcl('12')).toEqual([
      {
        user_name: undefined,
        group_name: 'g',
        service_principal_name: undefined,
        all_permissions: [{ permission_level: 'CAN_MANAGE_RUN' }],
      },
    ]);
    expect(calls[0].args).toEqual([{ method: 'GET', path: '/api/2.0/permissions/jobs/12', query: {} }]);
  });

  it("a refused ACL read throws the seam's ApiError (status and error code), which callers degrade on", async () => {
    // AppKit's request() throws on any non-2xx (modular.js toApiError), like the legacy apiClient.
    const denied = Object.assign(new Error('PERMISSION_DENIED'), { statusCode: 403, errorCode: 'PERMISSION_DENIED' });
    const { raw } = rawClient({ request: () => Promise.reject(denied) });
    await expect(bindWorkspace(raw).jobAcl('12')).rejects.toBe(denied);
  });
});

describe('inline SQL result completeness', async () => {
  // Use the same decoder as AppKit's bundled executeStatement, without constructing a client.
  const appkit = createRequire(createRequire(import.meta.url).resolve('@databricks/appkit'));
  const entry = appkit.resolve('@databricks/sdk-statementexecution/v1');
  const { unmarshalStatementResponseSchema: decoder } = await import(new URL('./model.js', pathToFileURL(entry)).href) as {
    unmarshalStatementResponseSchema: { parse(value: unknown): Awaited<ReturnType<RawClient['statementExecution']['executeStatement']>> };
  };
  const chunk = { chunk_index: 0, row_offset: 0, row_count: 1 };
  const manifest = {
    format: 'JSON_ARRAY', truncated: false, total_row_count: '1', total_chunk_count: 1, chunks: [chunk],
    schema: { column_count: 1, columns: [{ name: 'wave_id', position: 0 }] },
  };
  const result = { ...chunk, data_array: [['wave_01']] };
  const response = { status: { state: 'SUCCEEDED' }, manifest, result };

  it('propagates a partial first chunk to the review guard without fetching anything else', async () => {
    const partial = decoder.parse({ ...response, result: { ...result, next_chunk_internal_link: '/next' } });
    expect(partial.manifest?.totalRowCount).toBe(1n);
    expect(partial.result?.nextChunkInternalLink).toBe('/next');
    const { raw, calls } = rawClient({ 'statementExecution.executeStatement': Promise.resolve(partial) });
    vi.stubEnv('MIGRATION_CATALOG', 'test');
    vi.stubEnv('MIGRATION_SCHEMA', 'migration');
    setWorkspaceForTest({ app: () => bindWorkspace(raw), warehouseId: () => Promise.resolve('offline') });
    onTestFinished(() => {
      setWorkspaceForTest(null);
      vi.unstubAllEnvs();
    });
    await expect(runControlQuery('preflight_scope', { target_wave_id: 'wave_01' })).rejects.toThrow(/incomplete|truncated/i);
    expect(calls.map((c) => c.path)).toEqual(['statementExecution.executeStatement']);
    // Ordinary (unreviewed) reads still see the same inline rows.
    await expect(runControlQuery('action_queue_open')).resolves.toEqual([{ wave_id: 'wave_01' }]);
  });

  it('accepts complete single-chunk and explicitly empty JSON results', () => {
    expect(toStatementOutcome(decoder.parse(response))).toMatchObject({
      truncated: false, columns: ['wave_id'], rows: [['wave_01']],
    });
    const empty = { ...manifest, total_row_count: 0, total_chunk_count: 0, chunks: [] };
    for (const data of [undefined, {}, { data_array: [] }]) {
      expect(toStatementOutcome(decoder.parse({ ...response, manifest: empty, result: data })))
        .toMatchObject({ truncated: false, rows: [] });
    }
    const zero = { ...chunk, row_count: 0 };
    expect(toStatementOutcome(decoder.parse({
      ...response, manifest: { ...manifest, total_row_count: 0, chunks: [zero] }, result: zero,
    }))).toMatchObject({ truncated: false, rows: [] });
  });

  it('flags truncation, skipped chunks, ignored payloads and inconsistent counts without discarding returned rows', () => {
    for (const change of [
      { truncated: true }, { truncated: undefined }, { total_row_count: 2 }, { total_row_count: 0 }, { total_row_count: -1 },
      { total_row_count: '9007199254740993' }, { total_row_count: undefined },
      { total_chunk_count: 2 }, { total_chunk_count: 0 }, { total_chunk_count: -1 }, { total_chunk_count: 0.5 },
      { total_chunk_count: undefined }, { chunks: [] }, { chunks: [chunk, chunk] }, { format: 'ARROW_STREAM' },
      { schema: { ...manifest.schema, column_count: 2 } },
      { schema: { columns: [{ name: 'wave_id', position: -1 }] } },
    ]) {
      const out = toStatementOutcome(decoder.parse({ ...response, manifest: { ...manifest, ...change } }));
      expect(out, JSON.stringify(change)).toMatchObject({ truncated: true, rows: result.data_array });
    }
    for (const change of [
      { chunk_index: 1 }, { row_offset: 1 }, { row_count: 0 }, { row_count: 2 },
      { next_chunk_index: 1 }, { next_chunk_index: 0 }, { next_chunk_internal_link: '/more' },
    ]) {
      for (const updated of [
        { result: { ...result, ...change } },
        { manifest: { ...manifest, chunks: [{ ...chunk, ...change }] } },
      ]) {
        expect(toStatementOutcome(decoder.parse({ ...response, ...updated })), JSON.stringify(updated))
          .toMatchObject({ truncated: true, rows: result.data_array });
      }
    }
    for (const data of [undefined, {}, { ...chunk }, { ...result, data_array: [[]] },
      { ...result, external_links: [{ chunk_index: 0 }] }, { ...result, attachment: 'ignored' }]) {
      expect(toStatementOutcome(decoder.parse({ ...response, result: data }))).toMatchObject({ truncated: true });
    }
  });

  it('does not turn malformed metadata into a complete review', () => {
    expect(() => decoder.parse({ ...response, manifest: { ...manifest, truncated: 'false' } })).toThrow();
    const decoded = decoder.parse(response);
    for (const change of [
      { manifest: undefined }, { manifest: {} }, { manifest: { ...decoded.manifest, truncated: null } },
      { manifest: { ...decoded.manifest, totalRowCount: '1' } }, { manifest: { ...decoded.manifest, chunks: [null] } },
      { result: { ...decoded.result, rowOffset: null } }, { result: { dataArray: [null] } },
    ]) {
      const malformed = { ...decoded, ...change } as typeof decoded;
      expect(toStatementOutcome(malformed)).toMatchObject({ truncated: true });
    }
  });
});

describe('statements', () => {
  const resp = {
    statementId: 's1',
    status: { state: 'FAILED', error: { message: 'm', errorCode: 'BAD_REQUEST' } },
    manifest: {
      schema: {
        columns: [
          { name: 'b', position: 1 },
          { name: 'a', position: 0 },
        ],
      },
    },
    result: { dataArray: [['1', null]] },
  };

  it('sends every request field camelCase (rowLimit as bigint) and maps state, error, columns and rows', async () => {
    const { raw, calls } = rawClient({ 'statementExecution.executeStatement': Promise.resolve(resp) });
    const parameters = [
      { name: 'p', value: 'v', type: 'STRING' },
      { name: 'n', type: 'STRING' },
    ];
    expect(
      await bindWorkspace(raw).executeStatement({
        warehouse_id: 'w',
        statement: 'S',
        parameters,
        wait_timeout: '30s',
        on_wait_timeout: 'CANCEL',
        row_limit: 5,
      })
    ).toEqual({
      state: 'FAILED',
      errorCode: 'BAD_REQUEST',
      errorMessage: 'm',
      columns: ['a', 'b'],
      rows: [['1', null]],
    });
    expect(calls[0].args).toEqual([
      {
        warehouseId: 'w',
        statement: 'S',
        parameters,
        waitTimeout: '30s',
        onWaitTimeout: 'CANCEL',
        rowLimit: 5n,
      },
    ]);
  });

  it("no row limit is sent as undefined; non-string cells keep today's string form", async () => {
    const { raw, calls } = rawClient({
      'statementExecution.executeStatement': Promise.resolve({ result: { dataArray: [[1, true, null, 'x', 7n]] } }),
    });
    const out = await bindWorkspace(raw).executeStatement({
      warehouse_id: 'w',
      statement: 'S',
      wait_timeout: '5s',
      on_wait_timeout: 'CANCEL',
    });
    expect(out.rows).toEqual([['1', 'true', null, 'x', '7']]);
    expect((calls[0].args[0] as { rowLimit?: bigint }).rowLimit).toBeUndefined();
  });

  it('an empty response maps to nulls and no rows', async () => {
    const { raw } = rawClient({ 'statementExecution.executeStatement': Promise.resolve({}) });
    expect(
      await bindWorkspace(raw).executeStatement({
        warehouse_id: 'w',
        statement: 'S',
        wait_timeout: '5s',
        on_wait_timeout: 'CANCEL',
      })
    ).toEqual({ state: null, errorCode: null, errorMessage: null, columns: [], rows: [] });
  });

  it('helpers: rows as objects, requireSucceeded, and the timeout', async () => {
    const o = {
      state: 'SUCCEEDED',
      errorCode: null,
      errorMessage: null,
      columns: ['a', '', 'c'],
      rows: [['1', 'x', '3']],
    };
    expect(rowObjects(o)).toEqual([{ a: '1', c: '3' }]);
    expect(requireSucceeded(o)).toBe(o);
    expect(() => requireSucceeded({ ...o, state: 'FAILED', errorMessage: 'why' })).toThrow('why');
    expect(() => requireSucceeded({ ...o, state: 'CANCELED' })).toThrow('statement CANCELED');
    const never = { executeStatement: () => new Promise<never>(() => undefined) } as never;
    await expect(
      executeWithTimeout(
        never,
        { warehouse_id: 'w', statement: 'S', wait_timeout: '5s', on_wait_timeout: 'CANCEL' },
        5,
        'slow'
      )
    ).rejects.toThrow('slow');
  });
});

describe('identity calls', () => {
  it('me calls SCIM me({}) and maps user name and group display names', async () => {
    const { raw, calls } = rawClient({
      'currentUser.me': Promise.resolve({ userName: 'u', groups: [{ display: 'g', value: '1' }], id: '9' }),
    });
    expect(await bindWorkspace(raw).me()).toEqual({ userName: 'u', groups: [{ display: 'g' }] });
    expect(calls[0].args).toEqual([{}]);
  });

  it('restGet is a GET with the query through the request seam', async () => {
    const { raw, calls } = rawClient({ request: () => json({ catalogs: [] }) });
    expect(await bindWorkspace(raw).restGet('/api/2.1/unity-catalog/catalogs', { max_results: '0' })).toEqual({
      catalogs: [],
    });
    expect(calls[0].args).toEqual([
      { method: 'GET', path: '/api/2.1/unity-catalog/catalogs', query: { max_results: '0' } },
    ]);
  });

  it('a failed restGet rethrows the seam error unchanged', async () => {
    const failed = Object.assign(new Error('Response from server (Internal Server Error)'), { statusCode: 500 });
    const { raw } = rawClient({ request: () => Promise.reject(failed) });
    await expect(bindWorkspace(raw).restGet('/x', {})).rejects.toBe(failed);
  });
});
