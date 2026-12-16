import { expect, it } from 'vitest';
import { handoff, readIdentities, setupIssue, type SetupRead } from './handoff.pure';

it('offers one read-only destination and never asks an inherited plan to start again', () => {
  expect(handoff('ready', true)).toBe('continue');
  expect(handoff('ready', false)).toBe('review-assessment');
  for (const hasPlan of [true, false]) {
    expect(handoff('checking', hasPlan)).toBe('wait');
    expect(handoff('gap', hasPlan)).toBe('resolve-access');
    expect(handoff('incompatible', hasPlan)).toBe('review-version');
    expect(handoff('unknown', hasPlan)).toBe('review-status');
  }
});

const ok = { loading: false, error: null, data: [] };
const failure = { ...ok, error: 'Query execution failed', errorCode: 'BAD_REQUEST' };
const control = { catalog: 'c', schema: 's' };
const diag = { ok: true, target: 'c.s.migration_control_config', rows: 1 };
const grants = {
  control, sp_client_id: 'app', jobs_identity: 'operator', jobs_identity_mixed: false,
  tier1: [{ present: 'yes' }],
};
const inputs = {
  control, diag, grants, busy: false, error: null, queries: [ok] as SetupRead[],
  readiness: { status: 'idle' } as const,
};

it('separates app and job identities, including mixed or unreadable Jobs results', () => {
  expect(readIdentities(grants)).toEqual({ app: 'app', jobs: 'operator', mixed: false });
  expect(readIdentities(null)).toEqual({ app: null, jobs: null, mixed: false });
  const mixed = { ...grants, jobs_identity_mixed: true };
  expect(readIdentities(mixed)).toEqual({ app: 'app', jobs: null, mixed: true });
  expect(setupIssue({ ...inputs, grants: mixed })).toBe('mixed-jobs');
  expect(setupIssue({ ...inputs, grants: { ...grants, jobs_identity: null } })).toBe('incomplete');
});

it('does not reinterpret an opaque failure, incomplete response or cold warehouse as a grant gap', () => {
  expect(setupIssue(inputs)).toBeNull();
  expect(setupIssue({ ...inputs, diag: null })).toBe('checking');
  expect(setupIssue({ ...inputs, queries: [{ ...ok, loading: true, warehouseStatus: 'STARTING' }] })).toBe('starting');
  expect(setupIssue({ ...inputs, diag: { ...diag, ok: false, errorCode: 'CONFIG' } })).toBe('warehouse');
  expect(setupIssue({ ...inputs, diag: { ...diag, ok: false, error: 'SQL warehouse unavailable' } })).toBe('warehouse');
  expect(setupIssue({ ...inputs, queries: [failure], readiness: {
    status: 'done', result: { kind: 'READY', ready: true },
  } })).toBe('incomplete');
  for (const overrides of [
    { grants: null }, { error: 'offline' }, { grants: { ...grants, tier1: [] } },
    { grants: { ...grants, tier1: [{ present: 'unknown' }] } },
    { diag: { ok: true, target: diag.target } }, { diag: { ...diag, rows: 0 } },
    { queries: [{ ...ok, data: undefined }] },
  ]) expect(setupIssue({ ...inputs, ...overrides })).toBe('incomplete');
});

it('prefers specific compatibility evidence over grant advice and does not soften denied reads', () => {
  for (const [kind, expected] of [
    ['SCHEMA_STALE', 'column'], ['NOT_PROVISIONED', 'object'], ['PERMISSION', 'denied'], ['OTHER', 'incomplete'],
  ] as const) {
    expect(setupIssue({ ...inputs, queries: [failure], readiness: {
      status: 'done', result: { kind, ready: false },
    } })).toBe(expected);
  }
  expect(setupIssue({ ...inputs, diag: { ...diag, ok: false, error: '[INSUFFICIENT_PERMISSIONS]' } })).toBe('denied');
  const missing = { ...grants, tier1: [{ present: 'no' }] };
  expect(setupIssue({ ...inputs, grants: missing })).toBe('missing-access');
  expect(setupIssue({ ...inputs, grants: missing, diag: { ...diag, target: 'c.old.migration_control_config' } })).toBe('namespace');
  expect(setupIssue({ ...inputs, grants: { ...missing, control: { ...control, schema: 'old' } } })).toBe('namespace');
  expect(setupIssue({ ...inputs, grants: missing, queries: [failure],
    readiness: { status: 'done', result: { kind: 'SCHEMA_STALE', ready: false } } })).toBe('column');
});
