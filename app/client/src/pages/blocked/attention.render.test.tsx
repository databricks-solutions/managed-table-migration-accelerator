import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { copyViolations, lengthViolations } from '../../lib/copyRules.pure';
import { BlockedPage, HeldTables, MemberIssues } from './BlockedPage';
import { ATTENTION_COPY } from './attentionCopy';
import { readGroups } from '../tables/tableLookup.pure';

const mocks = vi.hoisted(() => ({
  read: vi.fn<(key: string, params: object) => unknown>(), fetch: vi.fn(), refresh: vi.fn(),
}));
vi.mock('../../hooks/useMigrationQuery', () => ({ useMigrationQuery: mocks.read }));
vi.mock('../../context/CatalogProvider', () => ({ useCatalog: () => ({ bumpRefresh: mocks.refresh }) }));
vi.mock('@databricks/appkit-ui/react', () => ({
  Card: 'section', CardContent: 'div', CardHeader: 'header', CardTitle: 'h2', CardDescription: 'p',
  Button: 'button', Badge: 'span', Skeleton: 'span', cn: () => '',
  Table: 'table', TableBody: 'tbody', TableCell: 'td', TableHead: 'th', TableHeader: 'thead', TableRow: 'tr',
}));
vi.mock('../../components/InfoHint', () => ({ InfoHint: () => null, InfoCard: () => null }));
vi.mock('../../components/RederiveAction', () => ({ RederiveAction: () => <span>Job launcher</span> }));

const held = ['non_delta_format', 'unfamiliar_hold'].map((code) => ({
  full_name: 'c.s.t', eligibility: 'NEEDS_REVIEW', state: 'ASSESSED', blocker_code: code,
  blockers: 'non_delta_format,unfamiliar_hold', remediation_statement: `Instructions for ${code}`,
  catalog: 'c', schema: 's', access_notes: 'Confirmation needed',
}));
const plan = { plan_run_id: 'p+1', wave_id: 'w&2', bucket: 'streaming' };
const summary = {
  ...plan, group_key: 'c.s', membership_complete: true, plan_stale: false, wave_state: 'IN_PROGRESS',
  total_tables: '1', dropped: '0', converting: '1', claimed: '1', rolling_back: 0, converted: 0,
  rolled_back: 0, blocked: 0, open_actions: 0, optimize_pending: false, deferred_post_convert: 0,
};
const group = readGroups([summary])![0];
const publication = {
  plan_run_id: plan.plan_run_id, scope_key: '*', snapshot_id: 's1', as_of: '2026-12-14T10:11:12.123456Z',
  evidence_complete: true, plan_finished: false, resume_needed: false, disposition: 'REVIEW',
  next_step_kind: 'blocked', next_job_alias: null, remaining_reasons: ['RECOVERY', 'PENDING_RESTART', 'HELD'],
  next_wave_id: null, next_bucket: null, next_group_key: null, next_selector: null, next_selector_kind: null,
  pin_applied_scope: null, focus_pins: '[]', estate_total_tables: '1', estate_discovered_tables: '2',
  estate_ineligible_tables: '1', estate_migrated_tables: '0', estate_validated_tables: '0',
  estate_converted: '0', estate_remaining_tables: '1', estate_blocked_tables: '0', estate_open_pre_convert: '0',
  estate_total_schemas: '1', schemas_done: '0', schemas_in_progress: '1', schemas_blocked: '0',
  remaining_tables: '0', needs_streaming_restart: false, needs_reshare: false, needs_compat: false,
};
const member = {
  ...plan, full_name: 'c.s.u', state: 'CONVERTING', eligibility: 'ELIGIBLE', state_revision: '9007199254740993',
  catalog: 'c', schema: 's', table_name: 'u', wave_member_count: '1', operation_id: 'convert:original',
  drift_kind: null, bucket_would_change: false,
};
const ok = (data: unknown) => ({ data, loading: false, error: null });
const marker = (value: string) => ({ __sql_type: 'STRING', value });
const reads = new Map<string, Record<string, unknown>>();
const render = (node: React.ReactNode = <BlockedPage />, url = '/blocked?table=c.s.t&fromPlan=p%2B1&fromWave=w%262&fromFocus=c.s') =>
  renderToStaticMarkup(<MemoryRouter initialEntries={[url]}>{node}</MemoryRouter>);

beforeEach(() => {
  reads.clear();
  reads.set('blocked_and_review', ok(held));
  reads.set('migration_next_actions', ok([publication]));
  reads.set('wave_plan_status', ok([summary]));
  mocks.read.mockReset().mockImplementation((key) => reads.get(key) ?? ok([]));
  vi.stubGlobal('fetch', mocks.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it('renders all four lists, publication without queue rows, and no automatic group reads or launches', () => {
  const html = render();
  for (const title of ['Held before planning', 'Problems in the plan', 'Required follow-up', 'Advisories and deferred decisions']) {
    expect(html).toContain(title);
  }
  expect(html).toContain('Restore not verified');
  expect(html).toContain('Conversion interrupted');
  expect(html).toContain('2026-12-14T10:11:12.123456Z');
  expect(html).toContain('Show affected tables');
  expect(html).toContain('Highlighted');
  expect(html).toContain('href="/freeze?fromPlan=p%2B1&amp;fromWave=w%262&amp;fromFocus=c.s&amp;table=c.s.t"');
  expect(html).not.toMatch(/Job launcher|confirm_|target_schema|\/api\/|ready to convert|all done/i);
  for (const key of ['wave_members', 'preflight_scope', 'workstream_counts']) {
    expect(mocks.read.mock.calls.map(([k]) => k)).not.toContain(key);
  }
  for (const key of ['blocked_and_review', 'migration_next_actions', 'wave_plan_status', 'action_queue_open', 'freeze_ledger_open']) {
    expect(mocks.read).toHaveBeenCalledWith(key, {});
  }
  expect(mocks.read).toHaveBeenCalledWith('action_queue_deferred_for_wave', {
    plan_run_id: marker(''), wave_id: marker(''), batch_id: marker(''),
  });
});

it.each([false, true])('shows a distinct count and full remedies for both reasons (flat=%s)', (flat) => {
  const html = render(<HeldTables rows={held} flat={flat} />);
  expect(html).toContain('1 table');
  expect(html).not.toContain('2 tables');
  for (const row of held) expect(html).toContain(row.remediation_statement);
  expect(html).toContain('Confirmation needed');
  expect(html).toContain('How to verify');
  expect(html).toContain('Owner');
});

it('discards cached failed reads without suppressing independent or deferred work', () => {
  reads.set('blocked_and_review', { ...ok(held), error: 'denied' });
  reads.set('action_queue_open', { ...ok([{ title: 'Cached' }]), loading: true });
  reads.set('freeze_ledger_open', { ...ok([]), errorCode: 'SCHEMA_STALE' });
  reads.set('action_queue_deferred_for_wave', ok([{
    action_key: 'RESHARE_D2D|c.s.d|-', action_kind: 'RESHARE_D2D', status: 'DEFERRED', scope: 'TABLE',
    full_name: 'c.s.d', resolution: 'Deferred: recipient offline', catalog: 'c', schema: 's',
  }]));
  const html = render();
  expect(html).toContain('Cannot verify');
  expect(html).toContain('Deferred: recipient offline');
  expect(html).toContain('Restore not verified');
  expect(html).not.toMatch(/Cached|Instructions for|0 tables|No blockers|No holds|Job launcher/);
});

it('renders schema actions, manual streams, exact permission requests, previews and previous evidence', () => {
  reads.set('migration_next_actions', ok([{ ...publication, evidence_complete: false }]));
  reads.set('action_queue_open', ok([
    { action_kind: 'STOP_STREAM', action_key: 'STOP_STREAM|c.s.t|-', target_kind: 'NONE', target_id: null,
      full_name: 'c.s.t', catalog: 'c', schema: 's', scope: 'TABLE', status: 'OPEN', wave_id: null,
      owner: 'owner-team', assignee: 'on-call', remediation_api: 'Recorded manual instructions' },
    { action_kind: 'FREEZE_COMPACTION', action_key: 'FREEZE_COMPACTION|cat.shared|-', scope: 'SCHEMA',
      catalog: 'cat', schema: 'shared', full_name: null, title: 'Pause schema maintenance', status: 'OPEN' },
  ]));
  reads.set('freeze_ledger_open', ok([{
    ledger_key: 'PAUSE_JOB|c.s.t|9', op_kind: 'PAUSE_JOB', scope: 'TABLE', full_name: 'c.s.t',
    target_kind: 'JOB', target_id: '9', catalog: 'c', schema: 's', status: 'PLANNED', dry_run: true,
    plan_run_id: null, wave_id: null,
  }]));
  reads.set('convert_authority_for_plan', ok([{
    full_name: 'c.s.u', actor: 'migration-team', status: 'NEEDS_GRANT', reason: 'Recorded gap',
    grant_requests_json: [{ statement: 'recorded instruction', ask_text: 'Ask the named administrator' }],
  }]));
  const html = render();
  for (const text of ['cat.shared', 'owner-team', 'on-call', 'Recorded manual instructions',
    'Ask the named administrator', 'migration-team', 'Previous evidence', 'Preview', 'Manual']) {
    expect(html).toContain(text);
  }
  expect(html).not.toContain('Pause recorded');
  expect(html).toMatch(/href="\/runbook/);
});

it('binds only the selected wave on expansion, and keeps operation ownership separate from Jobs IDs', () => {
  reads.set('wave_members', ok([member]));
  reads.set('preflight_scope', ok([{ ...member, current_plan_run_id: plan.plan_run_id, scope_count: '1',
    producer_evidence_ok: false, blockers: 'vacuum_history_unavailable', reader_readiness: 'UNDECIDED' }]));
  const html = render(<MemberIssues group={group} />);
  expect(mocks.read).toHaveBeenCalledWith('wave_members', { wave_id: marker('w&2') });
  expect(mocks.read).toHaveBeenCalledWith('preflight_scope', {
    target_wave_id: marker('w&2'), target_full_name: marker(''), target_catalog: marker(''), target_schema: marker(''),
  });
  expect(html).toContain('convert:original');
  expect(html).toContain('9007199254740993');
  expect(html).toContain('Conversion interrupted');
  expect(html).toContain('Cannot verify a check');
  expect(html).toMatch(/href="\/runs/);
  expect(html).toMatch(/href="\/convert/);
  expect(html).not.toMatch(/jobs\/|recover_operation_id|confirm_|resume|retry/i);
});

it('rejects reused ordinals, changed revisions and clipped reads', () => {
  for (const data of [[{ ...member, plan_run_id: 'old' }], [{ ...member, wave_member_count: '2' }], []]) {
    reads.set('wave_members', ok(data));
    const html = render(<MemberIssues group={group} />);
    expect(html).toMatch(/Cannot verify|Plan changed/);
    expect(html).not.toContain('convert:original');
  }
  reads.set('wave_members', ok([member]));
  reads.set('preflight_scope', ok([{ ...member, current_plan_run_id: plan.plan_run_id, scope_count: '1',
    state_revision: '9007199254740994', blockers: 'old_code' }]));
  expect(render(<MemberIssues group={group} />)).not.toContain('old_code');
});

it('keeps scan results and warnings distinct from eligibility and required follow-up', () => {
  reads.set('blocked_and_review', ok([{ ...held[0], blocker_code: 'path_based_access_blocks_managed' }]));
  reads.set('table_manifest_flagged', ok([{ full_name: 'c.s.t', path_access_scan_status: 'NOT_COVERABLE',
    path_access_scan_notes: 'External source', path_redirect_optin_status: 'INACTIVE' }]));
  reads.set('wave_plan_status', ok([{ ...summary, wave_writer_verdict: 'WARN_WINDOW' }]));
  const html = render();
  expect(html).toContain('NOT_COVERABLE');
  expect(html).toContain('External source');
  expect(html).toContain('href="/workstreams/path_access?fromPlan=p%2B1');
  expect(html.split('id="attention-advisory"')[1]).toContain('WARN_WINDOW');
  expect(html).not.toMatch(/mark fixed|safe to convert/i);
});

it('shows missing publication evidence even when the remaining detail reads succeed', () => {
  reads.set('migration_next_actions', ok([]));
  expect(render()).toContain('Cannot verify a check');
  reads.set('migration_next_actions', ok([{ ...publication, plan_run_id: 'prior-plan' }]));
  const html = render();
  expect(html).toContain('Plan changed');
  expect(html).toContain('Previous evidence');
  expect(html).not.toContain('plan=prior-plan');
});

it('does not order an assessment for a migrated member, or infer an unsuccessful validation', () => {
  const converted = { ...member, state: 'CONVERTED', operation_id: null };
  reads.set('wave_members', ok([converted]));
  reads.set('preflight_scope', ok([{ ...converted, current_plan_run_id: plan.plan_run_id, scope_count: '1',
    producer_evidence_ok: false, blockers: null }]));
  const html = render(<MemberIssues group={group} />);
  expect(html).toContain('Validation unsuccessful?');
  expect(html).toContain('Ask the owner');
  expect(html).not.toMatch(/assessment for the exact|rowcount|validated|\/coverage/i);
});

it('keeps pre-conversion reader advice separate from blockers, including protected data', () => {
  const blocked = { ...member, state: 'BLOCKED', operation_id: null };
  reads.set('wave_members', ok([blocked]));
  for (const [reader_readiness, copy] of [['UNDECIDED', 'UC open APIs first'], ['FGAC_REQUIRED', 'filters or masks']]) {
    reads.set('preflight_scope', ok([{ ...blocked, current_plan_run_id: plan.plan_run_id, scope_count: '1',
      producer_evidence_ok: true, blockers: null, reader_readiness }]));
    const html = render(<MemberIssues group={group} />);
    expect(html).toContain('Blocked in the plan');
    expect(html).toContain('Advisories');
    expect(html).toContain(copy);
  }
});

it('does not bury published work below highlighted open actions', () => {
  reads.set('action_queue_open', ok(Array.from({ length: 15 }, (_, i) => ({
    full_name: 'c.s.t', scope: 'TABLE', action_kind: 'RESTART_STREAM', action_key: `RESTART_STREAM|c.s.t|${i}`,
  }))));
  const html = render();
  expect(html).toContain('Restore not verified');
  expect(html).toContain('Show more');
});

it('allows inspection of a recorded negative check even on an otherwise ready group, without assigning it to a member', () => {
  reads.set('wave_plan_status', ok([{ ...summary, wave_state: 'READY', converting: 0, claimed: 0 }]));
  reads.set('wave_gate_latest', ok([{ ...plan, source: '03_dry_run', gate_kind: 'STREAM_STOP_COVERAGE',
    verdict: 'FAIL', passed: false, reason: 'No matching coverage', evaluation_id: 'preview-4', job_run_id: '702' }]));
  const html = render().split('id="attention-plan"')[1].split('id="attention-required"')[0];
  expect(html).toContain('Show affected tables');
  expect(html).toContain('Previous check failed');
  expect(html).toContain('No matching coverage');
  expect(html).toContain('Recorded run: 702');
  expect(html).not.toMatch(/jobs\/|c\.s\.u|Cannot verify a check/);
  expect(mocks.read.mock.calls.map(([key]) => key)).not.toContain('wave_members');
});

it('flags old discovery details when publication evidence is incomplete, preserving independent workload evidence', () => {
  reads.set('migration_next_actions', ok([{ ...publication, evidence_complete: false,
    remaining_reasons: ['INCOMPLETE_EVIDENCE', 'RECOVERY'] }]));
  reads.set('action_queue_open', ok([{ action_kind: 'FIX_PATH_ACCESS', status: 'OPEN',
    full_name: 'c.s.t', action_key: 'FIX_PATH_ACCESS|c.s.t|-' }]));
  const html = render();
  expect(html.split('id="attention-held"')[1].split('id="attention-plan"')[0]).toContain('Previous evidence');
  const required = html.split('id="attention-required"')[1].split('id="attention-advisory"')[0];
  expect(required.match(/INCOMPLETE_EVIDENCE/g)).toHaveLength(1);
  expect(required.split('FIX_PATH_ACCESS')[1]).toContain('Previous evidence');
});

it('keeps headings and guidance within the shared plain language rules', () => {
  for (const section of [...Object.values(ATTENTION_COPY.sections), ...Object.values(ATTENTION_COPY.guides)]) {
    expect(lengthViolations(section.title, 'title'), section.title).toEqual([]);
    for (const value of Object.values(section)) {
      expect(copyViolations(value), value).toEqual([]);
      expect(lengthViolations(value, 'subtitle'), value).toEqual([]);
    }
  }
});
