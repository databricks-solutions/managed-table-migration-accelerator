import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { exactRunInstruction, runDisplay } from './runReceipt.pure';

function fixture<T>(name: string): T {
  const url = new URL(`../../../../../backend/src/tests/fixtures/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as T;
}

const cases: Record<string, { alias: string; outcome: string; children: string[] }> = fixture('operation_receipt_cases');
const vectors: { columns: string[] } & Record<string, (string | null)[][]> = fixture('operation_receipt_rows');
const hardening: { id: string; inputs: Record<string, unknown>; decision: string; forbidden_effects: string[] }[] =
  fixture('hardening_cases');

function rows(key: string) {
  return vectors[key].map((values) => Object.fromEntries(vectors.columns.map((name, i) => [name, values[i]])));
}

const inspection = { operation: 'UNKNOWN', validation: 'UNKNOWN', restartVerified: false, canRetry: false };

it('does not certify the operation from Jobs or today’s table state', () => {
  expect(runDisplay({ jobs: 'SUCCESS', currentState: 'VALIDATED', verifiedResult: null }))
    .toMatchObject({ ...inspection, currentState: 'VALIDATED', jobs: 'Job finished' });
});

it('O01: a mixed conversion needs inspection, even with a green Jobs result', () => {
  const example = hardening.find(({ id }) => id === 'O01')!;
  expect(example.inputs.results).toStrictEqual(cases.partial.children);
  expect(example.decision).toBe('PARTIAL');
  expect(example.forbidden_effects).toEqual(['retry_all', 'report_finished']);
  const attempt = { jobs: 'SUCCESS', currentState: 'CONVERTED', ...example.inputs, receipts: rows('partial') };
  expect(runDisplay(attempt)).toMatchObject(inspection);
});

it('O02: a failed required check leaves CONVERTED, distinct from an unverified restart', () => {
  const example = hardening.find(({ id }) => id === 'O02')!;
  expect(example.inputs).toStrictEqual({ rows: [100, 99], restarts: [false] });
  expect(example.decision).toBe(cases.failed.outcome);
  expect(example.forbidden_effects).toEqual(['report_validated', 'infer_restart']);
  const attempt = { jobs: 'FAILED', currentState: 'CONVERTED', ...example.inputs, receipts: rows('failed') };
  expect(runDisplay(attempt)).toMatchObject({ ...inspection, jobs: 'Failed', currentState: 'CONVERTED' });
});

it.each(Object.entries(cases))('leaves %s to the exact-run reader, including complete raw seals', (key, example) => {
  const receipts = rows(key);
  const seal = receipts.find((row) => row.receipt_kind === 'RUN')!;
  expect(seal.outcome).toBe(example.outcome);
  const attempt = { alias: example.alias, run_id: Number(seal.job_run_id), jobs: 'SUCCESS', receipts, outcome: seal.outcome };
  expect(runDisplay(attempt)).toMatchObject(inspection);
  expect(exactRunInstruction(attempt)).toBe(`mtm_get_run_status ${JSON.stringify({ alias: example.alias, run_id: 31 })}`);
});

it.each([
  ['no evidence', []],
  ['missing child', rows('partial').filter((row) => row.task_run_id !== '42')],
  ['wrong parent', rows('convert').map((row) => ({ ...row, job_run_id: '32' }))],
  ['superseded repair', [...rows('validate'), ...rows('repair')]],
  ['clipped read', rows('validate').slice(1)],
  ['delayed cache', rows('failed')],
  ['pending restart', rows('validate')],
] as const)('keeps inspection only on %s, regardless of cached state', (_, receipts) => {
  const attempt = {
    jobs: 'SUCCESS', currentState: 'VALIDATED', run_id: 31, receipts, stage_run_ledger: { no_op: true },
    validation_results: [{ status: 'PASS' }], gate: 'PASS', audit: 'SUCCESS', actions: [],
  };
  expect(runDisplay(attempt)).toMatchObject({ ...inspection, currentState: 'VALIDATED' });
});

it.each([
  ['PENDING', 'Submitted'], ['QUEUED', 'Submitted'], ['RUNNING', 'Running'],
  ['SUCCESS', 'Job finished'], ['FAILED', 'Failed'], ['CANCELED', 'Cancelled'], ['CANCELLED', 'Cancelled'],
  ['SUCCESS_WITH_FAILURES', 'Job finished with task failures'], ['SUBMISSION_UNCERTAIN', 'Submission uncertain'],
  [null, 'Status unavailable'], ['unrecognized', 'Status unavailable'],
])('reports Jobs %s as %s, never as an operation result', (jobs, label) => {
  expect(runDisplay({ jobs })).toMatchObject({ ...inspection, jobs: label });
});

it('never suggests alias-only browsing or guesses an ID', () => {
  for (const run_id of [0, -1, Number.MAX_SAFE_INTEGER + 1]) {
    expect(exactRunInstruction({ alias: 'convert', run_id })).toBeNull();
  }
  expect(exactRunInstruction({ alias: ' convert', run_id: 31 })).toBeNull();
});
