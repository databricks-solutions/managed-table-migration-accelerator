import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  actionIssue, blockerIssue, gateIssue, heldTableCount, ledgerIssues, memberIssues, publishedIssues,
  waveIssues,
} from './attention.pure';
import { blockedSections } from './blockedGroups.pure';

const cases = JSON.parse(readFileSync(
  new URL('../../../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url), 'utf8',
)) as { id: string; inputs: Record<string, unknown>; decision: string; reason: string }[];
function fixture(id: string) {
  const row = cases.find((item) => item.id === id);
  if (!row) throw new Error(`Missing fixture ${id}`);
  return row;
}
const table = { scope: 'TABLE', full_name: 'c.s.t', catalog: 'c', schema: 's' };
const pair = { plan_run_id: 'p', wave_id: 'w' };
const held = { ...table, eligibility: 'BLOCKED', blockers: null, blocker_code: 'non_delta_format' };

it('counts only distinct named held tables, not reasons, in either presentation', () => {
  const rows = [held, { ...held, blocker_code: 'new_reason' }, { ...held, full_name: null }];
  expect(heldTableCount(rows)).toBe(1);
  expect(heldTableCount([{ full_name: '' }, { full_name: '  ' }])).toBe(0);
  const [section] = blockedSections(rows);
  expect(section.tables).toBe(1);
  expect(section.groups.map((group) => group.tables)).toEqual([1, 1]);
  const [a, b] = rows.map((row) => blockerIssue(row));
  expect(a.key).not.toEqual(b.key);
  expect(b.code).toBe('new_reason');
  expect(b.routes).toContain('/runbook');
});

it('keeps independent obligations on the same job and a schema action without a table', () => {
  const writer = { ...table, action_kind: 'STOP_WRITER_JOB', target_id: '42', target_kind: 'JOB', wave_id: null };
  const actions = ['c.s.t', 'c.s.u'].map((full_name) =>
    actionIssue({ ...writer, full_name, action_key: `STOP_WRITER_JOB|${full_name}|42` }));
  expect(actions[0].key).not.toEqual(actions[1].key);
  expect(actions[0].routes).toContain('/freeze');
  expect(actions[0].routes).toContain('/workstreams/writer_jobs');
  const schema = actionIssue({ ...table, full_name: null, scope: 'SCHEMA', action_kind: 'FREEZE_COMPACTION',
    action_key: 'FREEZE_COMPACTION|c.s|-', target_id: null, target_kind: 'NONE' });
  expect(schema.scope).toBe('c.s');
  expect(schema.table).toBeNull();
  expect(schema.routes).toContain('/freeze');
});

it('routes all workstreams, unowned and manual rows without dropping unknown kinds', () => {
  for (const [kind, route] of [
    ['STOP_STREAM', '/workstreams/streaming'], ['FIX_PATH_ACCESS', '/workstreams/path_access'],
    ['ENABLE_COMPAT', '/workstreams/compat_mode'], ['UPGRADE_CONSUMER_DBR', '/workstreams/below_floor'],
    ['LEASE_OWNERSHIP', '/workstreams/ownership'], ['RETIRE_MAINTENANCE_JOB', '/workstreams/maintenance'],
    ['RESHARE_D2D', '/waves'], ['FUTURE_ACTION', '/runbook'], ['RESTART_STREAM', '/runbook'],
  ]) {
    expect(actionIssue({ ...table, action_kind: kind, target_id: null, target_kind: 'NONE' }).routes).toContain(route);
  }
  expect(blockerIssue({ ...held, blocker_code: 'external_writer_blocks_managed' }).routes)
    .toContain('/workstreams/external_writer');
});

it('separates advisories and explicit deferrals from required restoration even if nonblocking', () => {
  expect(actionIssue({ ...table, action_kind: 'RESTART_STREAM', blocking: false }).section).toBe('required');
  expect(actionIssue({ ...table, action_kind: 'RETIRE_MAINTENANCE_JOB', blocking: false }).section).toBe('advisory');
  const deferred = actionIssue({ ...table, status: 'DEFERRED', action_kind: 'ENABLE_COMPAT',
    resolution: 'Deferred: Readers use UC open APIs; Compatibility Mode not needed' });
  expect(deferred.section).toBe('advisory');
  expect(deferred.title).toContain('Not needed: readers use UC open APIs');
  expect(gateIssue({ ...pair, verdict: 'WARN', reason: 'schedule risk' })?.section).toBe('advisory');
  expect(gateIssue({ ...pair, verdict: 'PASS' })).toBeNull();
});

it('does not turn a successful resolution or an advisory action into a group problem', () => {
  for (const verdict of ['GO', 'RESOLVED']) expect(gateIssue({ ...pair, verdict, passed: true })).toBeNull();
  const done = { ...pair, membership_complete: true, plan_stale: false, wave_state: 'DONE', converting: 0, claimed: 0,
    rolling_back: 0, rolled_back: 0, blocked: 0, converted: 0, open_actions: 1, open_blocking: 0,
    open_post_convert_holding: 0, optimize_pending: false };
  expect(waveIssues(done)).toEqual([]);
  expect(waveIssues({ ...done, wave_state: 'AWAITING_ACTIONS', open_actions: 0,
    optimize_pending: true }).map((item) => item.code)).toEqual(['OPTIMIZE']);
  expect(waveIssues({ ...done, wave_state: 'NEW' })[0].title).toBe('Cannot verify a check');
});

it('keeps clipped and unattributed evidence explicit without adopting an old pin', () => {
  const action = actionIssue({ ...table, ...pair, action_kind: 'RESTART_WRITER_JOB', status: 'OPEN',
    target_kind: 'JOB', target_id: '13', owner: 'ops', action_key: 'RESTART_WRITER_JOB|c.s.t|13' });
  expect(action.routes).toContain('/freeze');
  expect(action.routes.join('')).not.toMatch(/\?/);
  const scan = blockerIssue({ ...held, blocker_code: 'path_based_access_blocks_managed' });
  expect(scan.evidence.join(' ')).toMatch(/scan.*unavailable/i);
  const mismatched = blockerIssue({ ...held, blocker_code: 'path_based_access_blocks_managed' },
    { full_name: 'c.s.t', state: 'CONVERTED', path_access_scan_status: 'CLEAN' });
  expect(mismatched.evidence).not.toContain('CLEAN');
});

it('E01 distinguishes a missing check, an external assessment and missing proof on migrated or dropped members', () => {
  const e01 = fixture('E01');
  const issue = gateIssue({ ...pair, ...e01.inputs, verdict: e01.decision, reason: e01.reason });
  expect(issue?.title).toBe('Cannot verify a check');
  expect(issue?.routes).toContain('/runs');
  const external = blockerIssue({ ...held, state: 'BLOCKED', blocker_code: e01.reason });
  expect(external.remedy).toMatch(/schema/);
  expect(external.routes).toContain('/coverage');
  for (const state of ['CONVERTED', 'CLEANED', 'VALIDATED', 'CONVERTED_EXTERNAL', 'DROPPED']) {
    const migrated = blockerIssue({ ...held, state, blocker_code: e01.reason });
    expect(migrated.remedy).toMatch(/owner/i);
    expect(migrated.remedy).not.toMatch(/rescan|assess/i);
  }
});

it('separates recent VACUUM, incomplete history and an unconfirmed window', () => {
  const remedies = [fixture('E02').reason, 'vacuum_history_unavailable', 'vacuum_window_unconfirmed']
    .map((blocker_code) => blockerIssue({ ...held, blocker_code }));
  expect(remedies[0].remedy).toMatch(/wait/i);
  expect(remedies[1].remedy).toMatch(/history/i);
  expect(remedies[2].remedy).toMatch(/every client|all clients/i);
  expect(remedies[2].verify).toMatch(/quiet history/i);
});

it('W02 preserves pending effects, preview and restore as different observations', () => {
  const w02 = fixture('W02');
  const pending = { ...table, ...pair, ...w02.inputs, target_kind: 'JOB', target_id: '42', op_kind: 'PAUSE_JOB',
    ledger_key: 'PAUSE_JOB|c.s.t|42' };
  const [pause] = ledgerIssues([pending]);
  expect(pause.title).toMatch(/pause not verified/i);
  expect(pause.remedy).toMatch(/original worker/i);
  expect(pause.verify).toMatch(/terminat|ended/i);
  expect(pause.routes).toContain('/freeze');
  expect(ledgerIssues([{ ...pending, status: 'RESTORE_PENDING' }])[0].title).toBe('Restore not verified');
  expect(ledgerIssues([{ ...pending, status: 'PLANNED', dry_run: true }])[0].section).toBe('advisory');
  expect(ledgerIssues([{ ...pending, status: 'FROZEN', dry_run: true }])[0].title).not.toBe('Pause recorded');
  expect(ledgerIssues([pending, pending]).every((item) => item.title !== 'Pause recorded')).toBe(true);
  const worker = { workspace_id: '12', ledger_key: pending.ledger_key, freeze_job_run_id: '34' };
  expect(ledgerIssues([{ ...pending, evidence: worker }])[0].evidence).toContain('Worker run: 34');
  expect(ledgerIssues([{ ...pending, evidence: { ...worker, ledger_key: 'different' } }])[0].evidence)
    .not.toContain('Worker run: 34');
  expect(ledgerIssues([{ ...pending, status: 'FAILED' }])[0].title).toMatch(/fail/i);
  expect(ledgerIssues([{ ...pending, status: 'LEGACY_FROZEN' }])[0].title).toMatch(/legacy/i);
});

it('D01 keeps both recovery and restart visible and does not choose a next action', () => {
  const d01 = fixture('D01');
  const publication = { remaining_reasons: JSON.stringify([d01.reason, 'PENDING_RESTART', 'UNFAMILIAR']) };
  const issues = publishedIssues([publication], 'p');
  expect(issues.map((issue) => issue.code)).toEqual(expect.arrayContaining(['RECOVERY', 'PENDING_RESTART', 'UNFAMILIAR']));
  expect(issues.find((issue) => issue.code === 'PENDING_RESTART')?.routes).toContain('/freeze');
  expect(waveIssues({ ...pair, ...d01.inputs }).some((issue) => issue.title === 'Conversion interrupted')).toBe(true);
  expect(publishedIssues([{ remaining_reasons: 'not JSON' }], 'p')[0].title).toBe('Cannot verify a check');
});

it('R04 routes unresolved rollback to historical inspection with original ownership, never a repeat', () => {
  const r04 = fixture('R04');
  const [issue] = memberIssues({ ...table, ...pair, state: 'ROLLING_BACK', operation_id: r04.inputs.owner });
  expect(issue.title).toBe('Rollback needs recovery');
  expect(issue.operation).toBe('rollback:1');
  expect(issue.routes).toEqual(expect.arrayContaining(['/runs', '/convert']));
  expect(issue.verify).toMatch(/restor/i);
  expect(issue.remedy).not.toMatch(/retry|submit|run again/i);
});

it('S01 requires new review after a plan change, even when the wave name is the same', () => {
  const s01 = fixture('S01');
  const issue = gateIssue({ ...s01.inputs, verdict: 'FAIL', reason: s01.reason });
  expect(issue?.title).toBe('Plan changed');
  expect(issue?.routes).toContain('/waves');
  expect(issue?.remedy).toMatch(/approval/i);
});

it('O02 offers inspection without assigning a failed check or inferring a restart from state', () => {
  const o02 = fixture('O02');
  expect(o02.decision).toBe('FAILED');
  const [issue] = memberIssues({ ...table, ...pair, state: 'CONVERTED', eligibility: 'ELIGIBLE', operation_id: null });
  expect(issue.title).toMatch(/validation/i);
  expect(issue.title).not.toMatch(/unsuccessful|failed/i);
  expect(issue.remedy).toContain('Validation unsuccessful?');
  expect(issue.routes).toContain('/runs');
  expect(issue.verify).toMatch(/restart/i);
  expect(JSON.stringify(issue)).not.toContain(o02.reason);
  expect(memberIssues({ ...table, ...pair, state: 'BLOCKED', eligibility: 'ELIGIBLE' })[0].section).toBe('plan');
});
