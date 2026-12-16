import { describe, expect, it } from 'vitest';
import {
  appliedFreezeForScope,
  ledgerWorker,
  parseLedgerTs,
  schemaPauseMismatch,
  type FreezeLedgerRow,
} from './appliedFreeze.pure';

const now = new Date('2026-09-21T12:00:00Z');
const pin = { planRunId: 'plan-1', waveId: 'wave_02', now };
const frozen = (op: string, when: string, wave = 'wave_02'): FreezeLedgerRow => ({
  op_kind: op, full_name: 'c.s.t', target_kind: op === 'STOP_PIPELINE' ? 'PIPELINE' : 'JOB',
  catalog: 'c', schema: 's', scope: 'TABLE', ledger_key: `${op}|c.s.t|1`, target_id: '1',
  status: 'FROZEN', frozen_at: when, wave_id: wave, plan_run_id: 'plan-1', dry_run: false,
});

describe('appliedFreezeForScope', () => {
  it('reports applied + grouped ops for the wave', () => {
    const r = appliedFreezeForScope(
      [frozen('PAUSE_JOB', '2026-09-21T11:30:00Z'), frozen('STOP_PIPELINE', '2026-09-21T11:31:00Z')],
      pin,
    );
    expect(r.applied).toBe(true);
    expect(r.frozenCount).toBe(2);
    expect(r.stale).toBe(false);
    expect(r.ops.map((o) => o.op_kind).sort()).toEqual(['PAUSE_JOB', 'STOP_PIPELINE']);
  });

  it('is not applied when the only rows are for another wave', () => {
    const r = appliedFreezeForScope([frozen('PAUSE_JOB', '2026-09-21T11:30:00Z', 'wave_09')], pin);
    expect(r.applied).toBe(false);
    expect(r.frozenCount).toBe(0);
  });

  it('flags stale when a freeze is older than the threshold', () => {
    const r = appliedFreezeForScope([frozen('PAUSE_JOB', '2026-09-18T11:00:00Z')], pin);
    expect(r.applied).toBe(true);
    expect(r.stale).toBe(true);
  });

  it('ignores non-FROZEN rows', () => {
    const r = appliedFreezeForScope(
      [{ ...frozen('PAUSE_JOB', ''), status: 'PLANNED', frozen_at: null }],
      pin,
    );
    expect(r.applied).toBe(false);
  });

  // M4: lockstep with backend executor — a FROZEN ledger row is only an APPLIED freeze when
  // dry_run = false. A dry-run FROZEN row (planned + captured prior state, no API call) must
  // never count as coverage.
  it('does NOT count a FROZEN row when dry_run is true (backend lockstep)', () => {
    const r = appliedFreezeForScope(
      [{ ...frozen('PAUSE_JOB', '2026-09-21T11:30:00Z'), dry_run: true }],
      pin,
    );
    expect(r.applied).toBe(false);
    expect(r.frozenCount).toBe(0);
  });

  it('requires a real record with unambiguous scope and both pins, not a reused wave ordinal', () => {
    const row = frozen('PAUSE_JOB', '2026-09-21T11:30:00Z');
    expect(appliedFreezeForScope([row], { waveId: pin.waveId }).applied).toBe(false);
    for (const patch of [
      { dry_run: null }, { dry_run: undefined }, { status: 'LEGACY_FROZEN' },
      { plan_run_id: 'plan-0' }, { plan_run_id: null }, { scope: 'SCHEMA' },
      { target_id: null }, { target_kind: 'PIPELINE' }, { ledger_key: 'PAUSE_JOB|c.other.t|1' },
    ]) expect(appliedFreezeForScope([{ ...row, ...patch }], pin).applied).toBe(false);
    expect(appliedFreezeForScope([row, { ...row, status: 'RESTORE_PENDING' }], pin).applied).toBe(false);
  });

  it('names the recorded maintenance work without asserting present state', () => {
    const r = appliedFreezeForScope([frozen('PAUSE_JOB', '2026-09-21T11:30:00Z')], pin);
    expect(r.ops.find((o) => o.op_kind === 'PAUSE_JOB')?.label).toBe('Maintenance job (OPTIMIZE/VACUUM)');
  });
});

describe('parseLedgerTs (timezone-safe frozen_at)', () => {
  it('parses a zoneless string as UTC, equal to the explicit-Z form', () => {
    // AppKit serializes a Databricks TIMESTAMP with no zone designator; it must be
    // read as UTC (mirroring backend executor._aware), NOT the app host's local zone.
    const zoneless = parseLedgerTs('2026-09-18 11:30:00');
    const zoned = parseLedgerTs('2026-09-18T11:30:00Z');
    expect(zoneless).not.toBeNull();
    expect(zoneless).toBe(zoned);
  });

  it('parses an explicit-offset string as-is (does not re-pin to UTC)', () => {
    // 11:30 at +05:30 is 06:00Z.
    expect(parseLedgerTs('2026-09-18T11:30:00+05:30')).toBe(Date.UTC(2026, 8, 18, 6, 0, 0));
  });

  it('parses a zoneless fractional-seconds string without producing NaN', () => {
    expect(parseLedgerTs('2026-09-18 11:30:00.123456')).not.toBeNull();
  });

  it('returns null for null, empty, whitespace, and unparseable input', () => {
    expect(parseLedgerTs(null)).toBeNull();
    expect(parseLedgerTs(undefined)).toBeNull();
    expect(parseLedgerTs('')).toBeNull();
    expect(parseLedgerTs('   ')).toBeNull();
    expect(parseLedgerTs('not-a-date')).toBeNull();
  });
});

describe('appliedFreezeForScope — timezone-safe staleness (M6)', () => {
  const nowUtc = new Date('2026-09-21T12:00:00Z');
  const zonelessFrozen = (when: string) => frozen('PAUSE_JOB', when);

  it('flags stale from a ZONELESS frozen_at older than 72h (read as UTC)', () => {
    // 2026-09-18 11:30 UTC -> 72.5h before 2026-09-21 12:00 UTC.
    const r = appliedFreezeForScope([zonelessFrozen('2026-09-18 11:30:00')], {
      ...pin, staleHours: 72, now: nowUtc,
    });
    expect(r.applied).toBe(true);
    expect(r.stale).toBe(true);
  });

  it('does NOT flag stale from a ZONELESS frozen_at within 72h (read as UTC)', () => {
    // 2026-09-18 13:00 UTC -> 71h before 2026-09-21 12:00 UTC.
    const r = appliedFreezeForScope([zonelessFrozen('2026-09-18 13:00:00')], {
      ...pin, staleHours: 72, now: nowUtc,
    });
    expect(r.applied).toBe(true);
    expect(r.stale).toBe(false);
  });

  it('flags stale at exactly the 72h boundary (>=)', () => {
    const r = appliedFreezeForScope([zonelessFrozen('2026-09-18 12:00:00')], {
      ...pin, staleHours: 72, now: nowUtc,
    });
    expect(r.stale).toBe(true);
  });

  it('never flags stale from an unparseable frozen_at (degrade honestly)', () => {
    const r = appliedFreezeForScope(
      [{ ...zonelessFrozen('not-a-date') }],
      { ...pin, staleHours: 72, now: nowUtc },
    );
    expect(r.applied).toBe(true); // record only, not proof of coverage
    expect(r.stale).toBe(false); // but its age is unknowable -> not stale
  });
});

describe('original worker identity', () => {
  const row: FreezeLedgerRow = { ...frozen('PAUSE_JOB', '2026-09-18T11:30:00Z'), prior_run_id: '123', freeze_run_id: '678' };
  const local = { workspaceId: '11', workspaceHost: 'https://workspace.example' };
  const evidence = { ledger_key: row.ledger_key, workspace_id: '11', freeze_job_run_id: '9007199254740993' };
  it('links the recorded Jobs worker, including decoded AppKit JSON and large string IDs', () => {
    expect(ledgerWorker({ ...row, evidence: JSON.stringify(evidence) }, local)?.url)
      .toBe('https://workspace.example/jobs/runs/9007199254740993?o=11');
    const restore = { ...row, status: 'RESTORE_PENDING', evidence: { ...evidence, restore_job_run_id: '42' } };
    expect(ledgerWorker(restore, local)?.url).toBe('https://workspace.example/jobs/runs/42?o=11');
    expect(ledgerWorker({ ...restore, evidence }, local)).toBeNull();
  });

  it('never guesses from another workspace, target, timestamp, stage UUID or run history', () => {
    for (const candidate of [
      undefined, '{bad', { ...evidence, ledger_key: 'PAUSE_JOB|c.s.another|1' },
      { ...evidence, workspace_id: null }, { ...evidence, freeze_job_run_id: '2026-12-15T12:00:00Z' },
      { ...evidence, freeze_job_run_id: 42 }, { ...evidence, freeze_job_run_id: '../42' },
      { ...evidence, freeze_job_run_id: '0' }, { ...evidence, freeze_job_run_id: ' 1' },
    ]) expect(ledgerWorker({ ...row, evidence: candidate }, local)).toBeNull();
    for (const workspaceId of ['12', null]) {
      expect(ledgerWorker({ ...row, evidence }, { ...local, workspaceId })?.url).toBeNull();
    }
  });

  it('does not infer the worker stage of ambiguous records', () => {
    for (const status of ['UNKNOWN', 'LEGACY_FROZEN', 'FAILED', 'PLANNED']) {
      expect(ledgerWorker({ ...row, status, evidence }, local)).toBeNull();
    }
  });
});

describe('schemaPauseMismatch', () => {
  const plan = { scope_catalog: 'c', scope_schema: 's', full_name: 'c.s.t', entity_kind: 'STREAM',
    op_kind: 'STOP_STREAM_JOB', entity_id: '42', has_open_freeze_action: true };
  const action = { catalog: 'c', schema: 's', full_name: 'c.s.t', scope: 'TABLE', target_id: '42',
    target_kind: 'JOB', action_kind: 'STOP_STREAM', action_key: 'STOP_STREAM|c.s.t|42', wave_id: null };
  it('compares open actions by logical identity, never by a wave number or target ID alone', () => {
    expect(schemaPauseMismatch([plan], [action])).toBe(false);
    expect(schemaPauseMismatch([plan], [{ ...action, target_kind: 'PIPELINE' }])).toBe(true);
    expect(schemaPauseMismatch([plan], [{ ...action, full_name: 'c.s.other' }])).toBe(true);
    expect(schemaPauseMismatch([plan], [])).toBe(true);
    expect(schemaPauseMismatch([], [action])).toBe(true);
    expect(schemaPauseMismatch([{ ...plan, has_open_freeze_action: false }], [])).toBe(false);
    expect(schemaPauseMismatch([{ ...plan, has_open_freeze_action: false }], [action])).toBe(true);
    expect(schemaPauseMismatch([plan], [action, action])).toBe(true);
  });
  it('allows several tables to reference one setting without borrowing a sibling schema pause', () => {
    const po = { ...plan, op_kind: 'DISABLE_PO', entity_kind: 'PO', entity_id: null };
    const setting = { ...action, action_kind: 'FREEZE_COMPACTION', action_key: 'FREEZE_COMPACTION|c.s|-',
      scope: 'SCHEMA', target_kind: 'NONE', target_id: null, full_name: null };
    expect(schemaPauseMismatch([po, { ...po, full_name: 'c.s.other' }], [setting])).toBe(false);
    expect(schemaPauseMismatch([po], [{ ...setting, schema: 'sibling' }])).toBe(true);
  });
});
