import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ReceiptRun } from '../sdk/types.js';
import type { RunIterations } from '../sdk/runIterations.js';

// operation_receipts.MAX_ROWS includes the RUN itself.
export const MAX_RECEIPT_ROWS = 50_000;

// The Jobs selector can be a notebook, not the enclosing for-each task. A
// validation child is a schema, NEVER a wave inferred from today's plan.
const stages = {
  convert: ['convert', 'select_waves', 'convert_one_wave', 'convert_waves'],
  bulk_convert: ['convert', 'select_batch', 'convert_one_wave', 'convert_batch'],
  validate: ['validate', 'validate', 'validate', null],
  bulk_validate: ['validate', 'select_batch', 'validate_one_schema', 'validate_batch'],
  unfreeze_verify: ['unfreeze', 'unfreeze_verify', 'unfreeze_verify', null],
  bulk_unfreeze: ['unfreeze', 'select_batch', 'unfreeze_one_wave', 'unfreeze_batch'],
} as const;

export function supportsReceipts(alias: string): alias is keyof typeof stages {
  return Object.prototype.hasOwnProperty.call(stages, alias);
}

const id = z.string().refine((v) => /^[1-9]\d{0,18}$/.test(v) && BigInt(v) < 2n ** 63n);
const counter = z.union([z.literal('0'), id]);
const identity = z.object({
  workspace_id: id, job_id: id, job_run_id: id, repair_count: counter, stage: z.enum(['convert', 'validate', 'unfreeze']),
  task_key: z.string().regex(/^[\w-]+$/), task_run_id: id, execution_count: counter,
});
type Identity = z.infer<typeof identity>;
type Task = NonNullable<ReceiptRun['tasks']>[number];

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw new Error('Incomplete or conflicting operation evidence.');
}

function only<T>(items: T[]): T {
  requireEvidence(items.length === 1);
  return items[0];
}

function taskIdentity(task: Task): Identity {
  const pin = identity.parse(task.receipt);
  requireEvidence(pin.task_key === task.task_key && pin.task_run_id === task.task_run_id);
  return pin;
}

function sameTask(a: Identity, b: Identity) {
  return a.task_key === b.task_key && a.task_run_id === b.task_run_id && a.execution_count === b.execution_count;
}

function topology(tasks: Task[], selector: string, worker: string, loop: string | null) {
  function task(key: string, kind: string, parents: string[], runIf = 'ALL_SUCCESS') {
    const t = only(tasks.filter((entry) => entry.task_key === key));
    const deps = t.depends_on ?? [];
    requireEvidence(t.kind === kind && (t.run_if ?? 'ALL_SUCCESS') === runIf
      && deps.length === parents.length && parents.every((parent) => deps.includes(parent)));
    return t;
  }
  requireEvidence(tasks.length === (loop ? 4 : 3));
  const start = task(selector, 'notebookTask', []);
  const fanout = loop ? task(loop, 'forEachTask', [selector]) : undefined;
  if (fanout) requireEvidence(fanout.worker_key === worker);
  task('recompute_next_step', 'runJobTask', [loop ?? selector], 'ALL_DONE');
  const checker = task('check_outcome', 'notebookTask',
    loop ? [selector, loop, 'recompute_next_step'] : [selector, 'recompute_next_step'], 'ALL_DONE');
  requireEvidence(checker.worker_task === (loop ?? selector));
  return { selector: taskIdentity(start), final: taskIdentity(checker), fanout };
}

/** Derive the pin from the actual run. A repair that reused the previous selector
 * or verifier does not have a new, independently attributable operation. */
export function receiptScope(alias: string, run: ReceiptRun, workspace: string | null) {
  requireEvidence(supportsReceipts(alias) && run.partial === false && run.tasks);
  const [stage, selectorKey, worker, loop] = stages[alias];
  const taskIds = new Set(run.tasks.map((task) => id.parse(task.task_run_id)));
  requireEvidence(taskIds.size === run.tasks.length);
  const { selector, final, fanout } = topology(run.tasks, selectorKey, worker, loop);
  const { workspace_id, job_id, job_run_id, repair_count } = selector;
  requireEvidence(selector.stage === stage && job_id === String(run.job_id) && job_run_id === String(run.run_id)
    && workspace_id === workspace);
  const pin = { workspace_id, job_id, job_run_id, repair_count, stage };
  const matches = (row: Identity) => row.workspace_id === workspace_id && row.job_id === job_id
    && row.job_run_id === job_run_id && row.repair_count === repair_count && row.stage === stage;
  requireEvidence(matches(final));
  const history = run.repairs ?? [];
  let current: Set<string> | undefined;
  if (history.length || repair_count !== '0') {
    requireEvidence(history.length === Number(repair_count) + 1
      && history.every((event, i) => event.type === (i ? 'REPAIR' : 'ORIGINAL')));
    const attempts = history.flatMap((event) => z.array(id).nonempty().parse(event.task_run_ids));
    requireEvidence(new Set(attempts).size === attempts.length);
    current = new Set(history[history.length - 1].task_run_ids);
    for (const taskId of taskIds) requireEvidence(current.has(taskId));
  }
  // A contradictory run or worker state is never enough to certify work, even
  // if the final task appears green. Negative worker receipts remain useful.
  const checked = run.state?.result_state === 'SUCCESS' && run.tasks.every((t) => t.result_state === 'SUCCESS');
  return { pin, matches, selector, worker, loopId: fanout?.task_run_id, loopResult: fanout?.result_state,
    taskIds, current, checked };
}

const text = z.string().min(1);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const verdict = z.enum(['SUCCEEDED', 'FAILED', 'REFUSED', 'PARTIAL', 'UNKNOWN', 'NO_OP']);
const nullable = z.string().nullable();
const receipt = identity.extend({
  receipt_id: hash, receipt_kind: z.enum(['EXPECTED', 'STARTED', 'RESULT', 'CHECK', 'VERIFICATION', 'COMPLETE', 'RUN']),
  child_key: text.nullable(), target_key: text.nullable(), keys_json: nullable,
  full_name: nullable, operation_id: nullable, conversion_cycle_id: nullable, target_id: nullable,
  outcome: verdict.nullable(), reason: nullable, check_num: z.string().regex(/^[1-9]\d{0,4}$/).transform(Number).nullable(),
  check_name: nullable, status: nullable, detail: nullable, evidence_digest: hash.nullable(),
  recorded_at: text, receipt_count: text,
}).strict();
type Row = Omit<z.infer<typeof receipt>, 'recorded_at' | 'receipt_count'>;

// operation_receipts._json uses sorted, ASCII-escaped compact JSON. Receipt
// content is flat; detail and keys_json are already serialized strings.
function canonical(value: unknown, keys?: string[]) {
  return JSON.stringify(value, keys).replace(/[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Same bytes as _digest([outcome, sorted(body, key=receipt_id)]), without a second
 * full-run JSON buffer. The transport count and Delta timestamp are not sealed. */
function runDigest(outcome: string, body: Row[]) {
  const keys = Object.keys(body[0]).sort();
  const hash = createHash('sha256').update(`[${canonical(outcome)},[`);
  for (const [i, row] of body.sort((a, b) => a.receipt_id < b.receipt_id ? -1 : 1).entries()) {
    if (i) hash.update(',');
    hash.update(canonical(row, keys));
  }
  return hash.update(']]').digest('hex');
}

type Scope = ReturnType<typeof receiptScope>;

/** The loop's resolved iterations, not a task template or the absence of a
 * conflicting ID, prove which worker ran for each schema/wave on this repair. */
function workerAttempts(scope: Scope, iterations?: RunIterations) {
  // An ORIGINAL event can enumerate only top-level tasks. In that shape
  // require every child directly from its exact, loop-listed task run.
  // Never apply this exception to a repair or a partial iteration list.
  const parentOnly = scope.pin.repair_count === '0' && scope.current?.size === scope.taskIds.size
    && iterations?.every((entry) => entry.fromTaskRead);
  if (scope.current && !parentOnly) requireEvidence(scope.current.size === scope.taskIds.size + (iterations?.length ?? 0));
  if (!scope.loopId) return new Map([['single', scope.selector]]);
  requireEvidence(iterations);
  const attempts = new Map<string, Identity>();
  const seen = new Set(scope.taskIds);
  for (const entry of iterations) {
    const attempt = taskIdentity(entry);
    const key = canonical(entry.child);
    requireEvidence(entry.child.every((part) => part?.trim()) && !attempts.has(key)
      && scope.matches(attempt) && attempt.task_key === scope.worker
      && !seen.has(attempt.task_run_id) && (!scope.current || parentOnly || scope.current.has(attempt.task_run_id)));
    attempts.set(key, attempt);
    seen.add(attempt.task_run_id);
  }
  return attempts;
}

/** Only the Python writer folds targets and children. Verify the exact snapshot
 * its selector-owned RUN binds, then report that verdict and sample evidence. */
export function readReceipts(rows: Record<string, unknown>[], scope: Scope, iterations?: RunIterations) {
  requireEvidence(rows.length >= 2 && rows.length <= MAX_RECEIPT_ROWS);
  const ids = new Set<string>();
  const content = rows.map((raw) => {
    const { recorded_at: _time, receipt_count, ...r } = receipt.parse(raw);
    requireEvidence(receipt_count === String(rows.length) && scope.matches(r) && !ids.has(r.receipt_id));
    ids.add(r.receipt_id);
    return r;
  });
  const run = only(content.filter((r) => r.receipt_kind === 'RUN'));
  const body = content.filter((r) => r.receipt_kind !== 'RUN');
  const selector = only(body.filter((r) => r.receipt_kind === 'EXPECTED'));
  requireEvidence(sameTask(run, scope.selector) && sameTask(run, selector)
    && run.outcome && run.check_num === body.length && run.evidence_digest
    && [run.child_key, run.keys_json, run.target_key, run.full_name, run.operation_id, run.conversion_cycle_id,
      run.target_id, run.reason, run.check_name, run.status, run.detail].every((v) => v === null));
  const runKey = [run.workspace_id, run.job_id, run.job_run_id, run.repair_count, run.task_key,
    run.task_run_id, run.execution_count, run.stage, 'RUN', null, null, body.length];
  requireEvidence(run.receipt_id === createHash('sha256').update(canonical(runKey)).digest('hex')
    && run.evidence_digest === runDigest(run.outcome, body));
  const attempts = workerAttempts(scope, iterations);
  for (const r of body) {
    if (r === selector) continue;
    const attempt = r.child_key && attempts.get(r.child_key);
    requireEvidence(attempt && sameTask(r, attempt));
  }

  const children = body.filter((r) => r.receipt_kind === 'COMPLETE');
  requireEvidence(children.length === attempts.size && new Set(children.map((c) => c.child_key)).size === attempts.size);
  if (run.outcome === 'SUCCEEDED' || run.outcome === 'NO_OP') {
    requireEvidence(scope.checked && (!iterations || iterations.every((entry) => entry.result_state === 'SUCCESS')));
  }
  const results = body.filter((r) => r.receipt_kind === 'RESULT');
  const checks = body.filter((r) => r.receipt_kind === 'CHECK');
  const verifications = body.filter((r) => r.receipt_kind === 'VERIFICATION');
  const limit = 50;
  const sample = (entries: Row[]) => entries.slice(0, limit).map(({ evidence_digest: _digest, keys_json: _keys, ...row }) => row);
  return {
    ...scope.selector, outcome: run.outcome, run_receipt_id: run.receipt_id, receipt_count: rows.length,
    target_count: results.length, child_count: children.length, check_count: checks.length,
    verification_count: verifications.length, sample_limit_per_kind: limit,
    children: sample(children), results: sample(results), checks: sample(checks), verifications: sample(verifications),
  };
}
