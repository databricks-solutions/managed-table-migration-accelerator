import { describe, it, expect } from 'vitest';
import { actionNextMove, requiresRecencyAck } from './actionNextMove.pure';
import type { OpenActionRow } from './actionsCard.pure';

const row = (over: Partial<OpenActionRow>): OpenActionRow => ({
  action_kind: 'FREEZE_COMPACTION',
  scope: 'TABLE',
  phase: 'PRE_CONVERT',
  status: 'OPEN',
  target_kind: 'NONE',
  target_id: null,
  title: null,
  full_name: 'c.s.t',
  remediation_sql: null,
  ...over,
});

describe('actionNextMove', () => {
  it('routes an auto-freezable JOB compaction to FREEZE', () => {
    const h = actionNextMove(row({ action_kind: 'FREEZE_COMPACTION', target_kind: 'JOB', target_id: '42' }));
    expect(h.move).toBe('FREEZE');
    expect(h.exit).toBe('freeze');
  });
  it('routes a schema-scoped compaction (PO) to FREEZE', () => {
    const h = actionNextMove(row({ action_kind: 'FREEZE_COMPACTION', scope: 'SCHEMA', target_kind: 'NONE' }));
    expect(h.move).toBe('FREEZE');
  });
  it('requires independent maintenance checks, never a bypass', () => {
    const h = actionNextMove(row({ action_kind: 'FREEZE_COMPACTION', scope: 'TABLE', target_kind: 'NONE', target_id: null }));
    expect(h.move).toBe('CHECK_MAINTENANCE');
    expect(h.exit).toBe('none');
    expect(h.guidance).toMatch(/every client/i);
    expect(h.guidance).toContain('VACUUM');
    expect(h.guidance).toContain('120 minutes');
    expect(h.guidance).toMatch(/scheduled through conversion/i);
  });
  it('inspects an unresolved pause before considering another operation', () => {
    const h = actionNextMove(row({ action_kind: 'STOP_STREAM', target_kind: 'JOB', target_id: '42', status: 'IN_PROGRESS' }));
    expect(h.guidance).toMatch(/original worker/i);
    expect(h.guidance).toMatch(/do not repeat/i);
    expect(h.move).not.toBe('FREEZE');
  });
  it('does not equate attribution with permission or promise automatic restoration', () => {
    const pause = actionNextMove(row({ action_kind: 'STOP_WRITER_JOB', target_kind: 'JOB', target_id: '42' }));
    expect(pause.guidance).toMatch(/workspace/i);
    expect(pause.guidance).not.toMatch(/automatically|restarts it/i);
    for (const action_kind of ['STOP_STREAM', 'FREEZE_COMPACTION', 'STOP_WRITER_JOB', 'NEW']) {
      const h = actionNextMove(row({ action_kind }));
      expect(h.label + h.guidance).not.toMatch(/skip|then convert/i);
    }
    expect(actionNextMove(row({ action_kind: 'STOP_STREAM' })).guidance).toMatch(/checkpoint/i);
  });
  it('routes restart obligations to inspection even when phase or target attribution is missing', () => {
    const stream = actionNextMove(row({ action_kind: 'RESTART_STREAM', phase: null }));
    expect(stream.exit).toBe('freeze');
    expect(stream.guidance).toMatch(/readers and writers/i);
    expect(actionNextMove(row({ action_kind: 'RESTART_WRITER_JOB' })).guidance).toMatch(/schedule.*not prove/i);
    expect(actionNextMove(row({ action_kind: 'UNFREEZE_COMPACTION' })).guidance).toMatch(/maintenance/i);
    expect(actionNextMove(row({ action_kind: 'UNKNOWN', phase: 'POST_CONVERT' })).move).toBe('MANUAL');
  });
  it('routes FIX_PATH_ACCESS to FIX_AND_RESCAN', () => {
    expect(actionNextMove(row({ action_kind: 'FIX_PATH_ACCESS' })).move).toBe('FIX_AND_RESCAN');
    expect(actionNextMove(row({ action_kind: 'FIX_PATH_ACCESS' })).exit).toBe('rescan');
  });
  it('routes LEASE_OWNERSHIP to LEASE', () => {
    expect(actionNextMove(row({ action_kind: 'LEASE_OWNERSHIP' })).move).toBe('LEASE');
  });
  it('does not infer self-grant or authorization from a permission action, even after a grant attempt', () => {
    for (const status of ['OPEN', 'IN_PROGRESS']) {
      const h = actionNextMove(row({ action_kind: 'LEASE_OWNERSHIP', status }));
      expect(h.guidance).toMatch(/stored.*request/i);
      expect(h.guidance).toMatch(/verify/i);
      expect(h.guidance).not.toMatch(/can grant itself|then convert/i);
    }
  });
  it('prefers names, requires a scan verdict and never treats an upgrade as redirect consent', () => {
    const h = actionNextMove(row({ action_kind: 'FIX_PATH_ACCESS' }));
    expect(h.guidance).toMatch(/name-based.*scan.*verdict/i);
    expect(h.guidance).toMatch(/eligible.*opt.in/i);
  });
  it.each([
    ['RESHARE_D2D', /share.*recipient/i],
    ['ENABLE_COMPAT', /open APIs.*read-only/i],
    ['RETIRE_MAINTENANCE_JOB', /every table.*shared writer/i],
    ['ENABLE_PREDICTIVE_OPTIMIZATION', /effective.*setting/i],
    ['ENABLE_AUTO_LIQUID', /clustering.*layout/i],
    ['RESTORE_OWNERSHIP', /grant.*hand.back/i],
  ] as const)('identifies separate verification for %s', (action_kind, guidance) => {
    expect(actionNextMove(row({ action_kind })).guidance).toMatch(guidance);
  });
  it('routes UPGRADE_CONSUMER_DBR to ADVISORY', () => {
    expect(actionNextMove(row({ action_kind: 'UPGRADE_CONSUMER_DBR' })).move).toBe('ADVISORY');
  });
  it.each(['RESHARE_D2D', 'ENABLE_COMPAT', 'RESTORE_OWNERSHIP', 'RETIRE_MAINTENANCE_JOB', 'ENABLE_PREDICTIVE_OPTIMIZATION', 'ENABLE_AUTO_LIQUID'])(
    'routes post-convert kind %s to AFTER_CONVERT',
    (kind) => {
      expect(actionNextMove(row({ action_kind: kind, phase: 'POST_CONVERT' })).move).toBe('AFTER_CONVERT');
    },
  );
  it('routes an unattributed STOP_STREAM/STOP_WRITER_JOB to MANUAL', () => {
    expect(actionNextMove(row({ action_kind: 'STOP_STREAM', target_kind: 'NONE', target_id: null })).move).toBe('MANUAL');
    expect(actionNextMove(row({ action_kind: 'STOP_WRITER_JOB', target_kind: 'NONE', target_id: null })).move).toBe('MANUAL');
  });
  it('routes an attributed STOP_STREAM to FREEZE (auto-stoppable)', () => {
    expect(actionNextMove(row({ action_kind: 'STOP_STREAM', target_kind: 'PIPELINE', target_id: 'p1' })).move).toBe('FREEZE');
  });
  it('falls back to MANUAL for an unknown pre-convert kind', () => {
    expect(actionNextMove(row({ action_kind: 'SOME_NEW_KIND', phase: 'PRE_CONVERT' })).move).toBe('MANUAL');
  });
  it('always returns a non-empty label and guidance', () => {
    const h = actionNextMove(row({}));
    expect(h.label.length).toBeGreaterThan(0);
    expect(h.guidance.length).toBeGreaterThan(0);
  });
});

describe('requiresRecencyAck', () => {
  it('is true when any row is a by-hand compaction', () => {
    expect(
      requiresRecencyAck([
        row({ action_kind: 'FIX_PATH_ACCESS' }),
        row({ action_kind: 'FREEZE_COMPACTION', scope: 'TABLE', target_kind: 'NONE', target_id: null }),
      ]),
    ).toBe(true);
  });
  it('is false without manual maintenance', () => {
    expect(requiresRecencyAck([row({ action_kind: 'FIX_PATH_ACCESS' })])).toBe(false);
  });
  it('is false for an empty or nullish list', () => {
    expect(requiresRecencyAck([])).toBe(false);
    // @ts-expect-error nullish guard
    expect(requiresRecencyAck(undefined)).toBe(false);
  });
});
