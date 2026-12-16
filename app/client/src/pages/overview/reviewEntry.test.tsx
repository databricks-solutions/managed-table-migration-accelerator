import { readFileSync } from 'node:fs';
import type { ComponentProps, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextStep } from './OverviewPage';
import { FocusModeContext } from './focusModeContext';
import { ConvertPage, ExpertSelection, SchemaCheck } from '../convert/ConvertPage';
import { WaveMembers, WavesPage } from '../waves/WavesPage';
import { StreamingCockpit, StreamingDetails } from '../workstreams/StreamingCockpit';
import { REVIEW_ENTRY } from './reviewEntryCopy';
import { waveFixture } from '../../lib/reviewWave.testutil';
import { readWaveReview } from '../../lib/reviewScope.pure';

// Test the boundary the pages own. The real dialogs have separate preflight/POST suites.
const mock = vi.hoisted(() => ({
  reads: new Map<string, unknown>(), runs: [] as { alias: string }[],
  query: vi.fn<(key: string, params: unknown) => void>(),
  gates: vi.fn<(props: unknown) => void>(),
  jobs: vi.fn<(alias: string, params: unknown) => void>(),
  preflight: vi.fn(),
  submit: vi.fn(),
}));
vi.mock('../../hooks/useMigrationQuery', () => ({
  useMigrationQuery: (key: string, params: unknown) => {
    mock.query(key, params);
    return mock.reads.get(key) ?? { loading: false, data: [], error: null };
  },
}));
vi.mock('../../hooks/useJobTrigger', () => ({ useJobTrigger: () => ({ trigger: mock.submit }) }));
vi.mock('../../hooks/useConvertPreflight', () => ({ useConvertPreflight: mock.preflight }));
vi.mock('../../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({ runs: mock.runs }) }));
vi.mock('../../context/CatalogProvider', () => ({ useCatalog: () => ({}) }));
vi.mock('../../hooks/useNowEveryMinute', () => ({ useNowEveryMinute: () => Date.parse('2026-01-06T00:00:00Z') }));
vi.mock('@databricks/appkit-ui/js', () => ({ sql: { string: String, int: Number } }));
vi.mock('@databricks/appkit-ui/react', () => {
  const slot = ({ children }: { children: ReactNode }) => children;
  return { Button: slot, Badge: slot, Card: slot, CardContent: slot, Label: slot, Input: () => null, Checkbox: () => null };
});
vi.mock('../../components/ConvertGateDialog', () => ({ ConvertGateDialog: (props: unknown) => {
  mock.gates(props);
  return 'Review conversion';
} }));
vi.mock('../../components/JobTriggerDialog', () => ({
  JobTriggerDialog: ({ alias, params }: { alias: string; params: unknown }) => {
    mock.jobs(alias, params);
    return alias;
  },
}));
vi.mock('../../components/DataSurface', () => ({
  DataSurface: ({ result, children }: { result: { data: unknown[] }; children: (rows: unknown[]) => ReactNode }) =>
    result.data.length ? children(result.data) : null,
}));
vi.mock('../../components/SectionHeader', () => ({
  SectionHeader: ({ actions, children, subtitle }: { actions: ReactNode; children: ReactNode; subtitle: string }) =>
    <>{subtitle}{children}{actions}</>,
}));
vi.mock('../../components/CopyableName', () => ({ CopyableName: () => null, CopyIconButton: () => null }));
vi.mock('../../components/Disclosure', () => ({ Disclosure: ({ children }: { children: ReactNode }) => children }));
vi.mock('../../components/Stepper', () => ({ Stepper: () => null }));
vi.mock('../../components/InfoHint', () => ({ InfoHint: () => null }));
vi.mock('../../components/RederiveAction', () => ({ RederiveAction: () => null }));
vi.mock('../../components/ReplanDialog', () => ({ ReplanDialog: () => null }));
vi.mock('../../components/FinishStepCta', () => ({ FinishStepCta: () => null }));
vi.mock('../../components/LocationPlanForScope', () => ({ LocationPlanForScope: () => null }));
vi.mock('../../components/Primer', () => ({ Primer: () => null }));
vi.mock('../../components/PagedTable', () => ({ PagedTable: ({ caption }: { caption?: string }) => caption ?? null }));
vi.mock('../../components/EstateSubline', () => ({ EstateSubline: () => null }));
vi.mock('../../components/SchemaPicker', () => ({ SchemaPicker: () => null }));
vi.mock('../../components/BucketPicker', () => ({ BucketPicker: () => null }));
vi.mock('../../components/WavePicker', () => ({ WavePicker: () => null }));
vi.mock('../convert/RollbackCard', () => ({ RollbackCard: () => null }));
vi.mock('../convert/CleanupCard', () => ({ CleanupCard: () => null }));
vi.mock('./FocusMode', () => ({}));
vi.mock('./TeamPins', () => ({}));
vi.mock('./OverviewBridge', () => ({}));
// Exercise the scope controls *after* the operator opens the read-only entry.
// GuidedSummary.test renders the untouched initial boundary and checks idle reads.
vi.mock('./GuidedSummary', async (original) => ({
  ...await original<typeof import('./GuidedSummary')>(),
  ReviewEntry: ({ children }: { children: ReactNode }) => children,
}));

type Wave = ComponentProps<typeof StreamingDetails>['wave'];
const wave = {
  plan_run_id: 'p', wave_id: 'w', group_key: 'c.s', bucket: 'normal', wave_state: 'READY', wave_label: 'Normal',
  total_tables: 1, dropped: 0, claimed: 0, rolling_back: 0, converting: 0, schema_count: 1, wave_schema: 's',
  dry_run_ok: 1, remaining_tables: 1, blocked: 0, converted: 0, converted_external: 0, validated: 0, cleaned: 0,
  membership_complete: true, plan_stale: false,
  open_actions: 1, open_pre_convert: 1, open_post_convert: 0,
} as Wave;
const sibling = { ...wave, wave_id: 'pilot', bucket: 'pilot' };
const streaming = { ...wave, bucket: 'streaming' };
const member = {
  plan_run_id: 'p', wave_id: 'w', full_name: 'c.s.t', catalog: 'c', schema: 's', table_name: 't',
  wave_member_count: 1, operation_id: null, state: 'DRY_RUN_OK', state_revision: '9007199254740993', bucket: 'normal',
};
const hold = {
  action_key: 'FREEZE_COMPACTION|c.s.t|1', scope: 'TABLE', catalog: 'c', schema: 's', full_name: 'c.s.t',
  action_kind: 'FREEZE_COMPACTION', phase: 'PRE_CONVERT', status: 'OPEN', target_kind: 'JOB', target_id: '1',
  plan_run_id: null, wave_id: null,
};
const plan = { scope_catalog: 'c', scope_schema: 's', full_name: 'c.s.t', has_open_freeze_action: true,
  safety_class: 'SAFE_WINDOW', entity_kind: 'COMPACTION_JOB', entity_id: '1', op_kind: 'PAUSE_JOB' };
const restart = { ...hold, action_kind: 'RESTART_STREAM', phase: 'POST_CONVERT', action_key: 'RESTART_STREAM|c.s.t|1' };
const recorded = { ...hold, action_key: 'STOP_STREAM|c.s.t|1', ledger_key: 'STOP_STREAM_JOB|c.s.t|1', op_kind: 'STOP_STREAM_JOB', status: 'FROZEN',
  dry_run: false, prior_pause_status: 'PAUSED', plan_run_id: 'p', wave_id: 'w', frozen_at: '2026-01-02 15:30:00' };
const validated = { ...wave, dry_run_ok: 0, remaining_tables: 0, validated: 1, open_pre_convert: 0,
  open_post_convert: 1, wave_state: 'AWAITING_ACTIONS' };
const ok = (key: string, data: unknown[]) => mock.reads.set(key, { data, error: null, loading: false });
function permissionReview(canClose = true) {
  const f = waveFixture(undefined, { plan_run_id: 'p', wave_id: 'w', bucket: 'normal' });
  const authority = { ...f.report.impacts.authority, actor: 'convert-user', not_authorized: 1, text: 'Needs MODIFY.',
    self_grantable: 1, authorize_can_close: canClose, counts: { ...f.report.impacts.authority.counts, AUTHORIZED: 0, SELF_AUTHORIZABLE: 1 },
    tables: [{ full_name: member.full_name, status: 'SELF_AUTHORIZABLE', reason: 'Missing MODIFY', basis: null,
      basis_via: null, missing: ['MODIFY'], grant_requests: [{ statement: 'recorded statement', ask_text: 'Recorded permission request.' }] }] };
  const report = { ...f.report, verdict: 'NEEDS_PERMISSION', impacts: { ...f.report.impacts, authority },
    next_step: { tool: 'mtm_authorize_convert', reversible: true, mutating: true,
      args: { wave_id: 'w', plan_run_id: 'p', confirm_execute: true, confirm: true } } };
  return readWaveReview({ ...f, report });
}
const render = (node: ReactNode, path = '/') =>
  renderToStaticMarkup(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);
const guided = (kind: string, summary = wave, overrides: Record<string, unknown> = {}) => {
  const row = {
    scope_key: 'c.s', next_step_kind: kind, plan_run_id: 'p', next_wave_id: 'w', next_selector: summary.group_key,
    next_group_key: summary.group_key, next_selector_kind: 'target_schema', next_bucket: summary.bucket,
    remaining_tables: 1, as_of: '2026-01-01T00:00:00Z', max_downtime_min: 5, eta_copy_min: 6,
    exact_command: 'databricks bundle run job_04_convert -t dev --params target_schema=c.s',
    ...overrides,
  };
  const evidence = { row, estate: row, decision: { disposition: kind === 'actions' ? 'REVIEW' : 'ACTIVE', reasons: [] },
    plans: [{ plan_run_id: 'p' }], waves: [sibling, summary] };
  return render(<FocusModeContext.Provider value={{ focus: 'c.s', status: 'ACTIVE' }}>
    <NextStep evidence={evidence as unknown as ComponentProps<typeof NextStep>['evidence']} />
  </FocusModeContext.Provider>);
};
beforeEach(() => {
  vi.clearAllMocks();
  mock.reads.clear();
  mock.runs = [];
  ok('current_plan', [{ plan_run_id: 'p' }]);
  ok('wave_plan_status', [sibling, wave]);
  ok('wave_members', [member]);
  mock.preflight.mockReturnValue(permissionReview());
  vi.stubGlobal('fetch', mock.submit);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(mock.submit).not.toHaveBeenCalled();
});

it('routes the actual focused wave, Waves expansion, expert choice and isolated stream to exactly the review props', () => {
  expect(guided('convert')).not.toContain('target_schema=c.s');
  render(<WaveMembers wave={wave} rows={[sibling, wave]} current="p" busy={false} />);
  render(<ExpertSelection selected={wave} current="p" rows={[sibling, wave]} candidates={[wave]} busy={false} />);
  ok('wave_members', [{ ...member, bucket: 'streaming' }]);
  render(<StreamingDetails wave={streaming} />);
  const props = { planRunId: 'p', waveId: 'w', bucket: 'normal', count: 1 };
  expect(mock.gates.mock.calls).toStrictEqual([
    [props], [{ ...props, triggerSize: 'sm' }], [props], [{ ...props, bucket: 'streaming', triggerSize: 'sm' }],
  ]);
});

it.each([1, 2])('labels %i matching expert waves without implying a selection', (n) => {
  ok('wave_plan_status', [wave, sibling].slice(0, n));
  expect(render(<ConvertPage />, '/convert')).toContain(`${n} matching wave${n === 1 ? '' : 's'} · plan p`);
  expect(mock.gates).not.toHaveBeenCalled();
});

it.each(['1', '2'])('labels a streaming count of %s from AppKit', (total) => {
  ok('streaming_waves', [{ ...streaming, total }]);
  const html = render(<StreamingCockpit />, '/workstreams/streaming?plan=p&wave=w');
  expect(html).toContain(`${total} streaming table${total === '1' ? '' : 's'}<`);
});

it('does not select a wave on navigation, even when only one candidate matches', () => {
  ok('wave_plan_status', [streaming]);
  ok('streaming_waves', [{ ...streaming, total: 1 }]);
  const link = '/convert?plan=p&wave=w&streaming=1';
  expect(render(<ConvertPage />, link)).toContain('Select a named wave');
  expect(render(<WavesPage />, link)).toContain('Select w');
  expect(render(<StreamingCockpit />, link)).toContain('Select streaming wave w');
  expect(render(<StreamingCockpit />, '/workstreams/streaming?plan=old&wave=w')).toContain('Review plan');
  expect(guided('convert', streaming)).toContain(
    'href="/workstreams/streaming?plan=p&amp;wave=w&amp;fromPlan=p&amp;fromWave=w&amp;fromFocus=c.s"',
  );
  expect(mock.gates).not.toHaveBeenCalled();
  expect(mock.jobs).not.toHaveBeenCalled();
});

it('keeps streaming follow-ups reachable from expert Convert even when conversion is not offered', () => {
  const done = { ...streaming, remaining_tables: 0, dry_run_ok: 0, validated: 1, wave_state: 'DONE' };
  const html = render(<ExpertSelection selected={done} current="p" rows={[done]} candidates={[done]} busy={false} />);
  expect(html).toContain('/workstreams/streaming?plan=p&amp;wave=w');
  expect(html).toContain('/waves?plan=p&amp;wave=w');
  expect(html).toContain(REVIEW_ENTRY.streamWarning);
  expect(mock.gates).not.toHaveBeenCalled();
});

it('does not mount review on stale pins, ambiguity hidden by a filter, claims, queued work or older member data', () => {
  guided('convert', wave, { plan_run_id: 'old' });
  guided('convert', { ...wave, claimed: 1 });
  guided('convert', { ...wave, converting: 1 });
  mock.runs = [{ alias: 'convert' }];
  expect(guided('convert')).toContain('Inspect Activity');
  render(<ExpertSelection selected={wave} current="p" rows={[wave, { ...wave, bucket: 'pilot' }]} candidates={[wave]} busy={false} />);
  render(<ExpertSelection selected={{ ...wave, plan_run_id: 'old' }} current="p" rows={[wave]} candidates={[wave]} busy={false} />);
  ok('wave_members', [{ ...member, plan_run_id: 'old' }]);
  render(<WaveMembers wave={wave} rows={[wave]} current="p" busy={false} />);
  ok('wave_members', [{ ...member, bucket: 'streaming', state: 'CONVERTING' }]);
  render(<StreamingDetails wave={streaming} />);
  expect(mock.gates).not.toHaveBeenCalled();
  expect(mock.jobs).not.toHaveBeenCalled();
});

it('shows inspection only for legacy continuation and for identified and unknown manual actions', () => {
  ok('action_queue_open_for_wave', ['FREEZE_COMPACTION', 'UNKNOWN_KIND'].map((action_kind) => ({
    ...hold, action_kind, action_key: action_kind, target_kind: 'NONE', target_id: null,
  })));
  const output = guided('actions', { ...wave, open_actions: 2, open_pre_convert: 2 });
  expect(output).toContain('href="/runbook?scope=c.s&amp;fromPlan=p&amp;fromWave=w&amp;fromFocus=c.s"');
  expect(output).toContain('href="/freeze?scope=c.s&amp;fromPlan=p&amp;fromWave=w&amp;fromFocus=c.s"');
  expect(output).toContain('href="/blocked?fromPlan=p&amp;fromWave=w&amp;fromFocus=c.s"');
  expect(output).toContain('every client');
  expect(output).not.toMatch(/skip|anyway/i);
  const interrupted = guided('resume');
  expect(interrupted).toContain('Inspect Activity');
  expect(interrupted).toContain('/freeze');
  expect(interrupted).toContain('original worker');
  expect(mock.jobs).not.toHaveBeenCalled();
  expect(mock.gates).not.toHaveBeenCalled();
});

it('keeps exact campaign and schema check parameters independent of conversion consent', () => {
  guided('prep');
  guided('validate');
  render(<SchemaCheck schema="c.s" plan="p" onSelect={vi.fn()} />);
  render(<SchemaCheck schema="c.s_1" plan="p" onSelect={vi.fn()} />);
  render(<SchemaCheck schema="c.s" plan={null} onSelect={vi.fn()} />);
  for (const schema of ['c', 'c.*', 'c.%', 'c.s,c.b']) render(<SchemaCheck schema={schema} plan="p" onSelect={vi.fn()} />);
  guided('validate', { ...wave, schema_count: 2, group_key: 'c' });
  guided('prep', { ...wave, wave_schema: 'other' });
  expect(mock.jobs.mock.calls).toStrictEqual([
    ['campaign', { target_schema: 'c.s' }],
    ['validate', { catalog_filter: 'c', schema_filter: 's' }],
    ['campaign', { target_schema: 'c.s', confirm_compaction_paused: false, include_streaming: false }],
    ['dry_run', { catalog_filter: 'c', schema_filter: 's\\_1' }],
  ]);
  expect(mock.gates).not.toHaveBeenCalled();
});

it('offers individual schema validation and keeps streaming restoration independent of starting a conversion', () => {
  const converted = { ...wave, wave_state: 'IN_PROGRESS', remaining_tables: 0, dry_run_ok: 0, converted: 1 };
  const multi = { ...converted, total_tables: 2, converted: 2, group_key: 'c', schema_count: 2 };
  const m = { ...member, state: 'CONVERTED', wave_member_count: 2 };
  ok('wave_members', [m, { ...m, schema: 'b', full_name: 'c.b.t' }]);
  expect(render(<WaveMembers wave={multi} rows={[multi]} current="p" busy={false} />)).toContain(REVIEW_ENTRY.schemaWarning);
  ok('wave_members', [{ ...m, bucket: 'streaming', wave_member_count: 1 }]);
  expect(render(<StreamingDetails wave={{ ...converted, bucket: 'streaming' }} />)).not.toMatch(/streams restarted/i);
  expect(mock.jobs.mock.calls).toStrictEqual([
    ['validate', { catalog_filter: 'c', schema_filter: 's' }],
    ['validate', { catalog_filter: 'c', schema_filter: 'b' }],
    ['validate', { catalog_filter: 'c', schema_filter: 's' }],
    ['unfreeze_verify', { plan_run_id: 'p', wave_id: 'w', confirm_execute: false }],
    ['unfreeze_verify', { plan_run_id: 'p', wave_id: 'w', confirm_execute: true }],
  ]);
  expect(mock.gates).not.toHaveBeenCalled();
});

it('pins pause and Authorize previews and executions, never offering a legacy skip or a schema fallback', () => {
  ok('freeze_plan_for_scope', [plan]);
  ok('action_queue_open_for_wave', [hold]);
  const output = guided('freeze');
  expect(output).not.toMatch(/skip|anyway/i);
  expect(output).toContain('Estimated table switch');
  expect(output).toContain('5 min');
  expect(output).toContain('Copy estimate');
  expect(output).toContain('6 min');
  expect(output).toContain('Time workloads remain paused');
  expect(output).toContain('confirm_maintenance_workspace');
  expect(output).toContain('07-freeze-bracket');
  expect(output).toContain('recorded obligations');
  expect(mock.query).toHaveBeenCalledWith('action_queue_open_for_wave', {
    scope_catalog: 'c', scope_schema: 's', plan_run_id: 'p', wave_id: 'w', batch_id: '',
  });
  expect(guided('lease')).not.toMatch(/skip|anyway/i);
  mock.reads.set('wave_members', { loading: false, data: [member], error: 'read failed' });
  guided('freeze');
  guided('lease', wave, { next_wave_id: '' });
  expect(mock.jobs.mock.calls).toStrictEqual(['freeze', 'lease_ownership'].flatMap((alias) =>
    [false, true].map((confirm_execute) => [alias, { plan_run_id: 'p', wave_id: 'w', confirm_execute }])));
  expect(mock.gates).not.toHaveBeenCalled();
});

it('shows the stored permission identity and ask before granting; unmatched evidence is inspection only', () => {
  const html = guided('lease');
  expect(html).toContain('convert-user');
  expect(html).toContain('MODIFY');
  expect(html).toContain('Recorded permission request.');
  expect(html).toContain('Grant missing permissions');
  expect(mock.preflight).toHaveBeenCalledWith({ plan_run_id: 'p', wave_id: 'w', bucket: 'normal' });
  mock.jobs.mockClear();
  mock.preflight.mockReturnValue(permissionReview(false));
  expect(guided('lease')).toContain('Recorded permission request.');
  const mismatch = permissionReview();
  if (!mismatch.report?.actionable_members?.length) throw new Error('Missing permission fixture');
  mismatch.report.actionable_members[0].full_name = 'other.schema.table';
  mismatch.report.impacts.authority.tables[0].full_name = 'other.schema.table';
  mock.preflight.mockReturnValue(mismatch);
  guided('lease');
  mock.preflight.mockReturnValue({ ...permissionReview(), kind: 'inspect', reason: 'operation' });
  expect(guided('lease')).toContain('/runs');
  mock.preflight.mockReturnValue(null);
  guided('lease');
  expect(mock.jobs).not.toHaveBeenCalledWith('lease_ownership', expect.objectContaining({ confirm_execute: true }));
});

it('does not request workload detail for other steps, stale pins or unverified members', () => {
  guided('convert');
  guided('lease');
  guided('freeze', wave, { plan_run_id: 'old' });
  expect(mock.query.mock.calls.map(([key]) => key)).not.toContain('wave_members');
  for (const rows of [[], [{ ...member, plan_run_id: 'old' }], [{ ...member, wave_member_count: 2 }]]) {
    ok('wave_members', rows);
    for (const step of ['freeze', 'unfreeze', 'actions']) expect(guided(step)).toContain('Review plan');
  }
  for (const [key] of mock.query.mock.calls) expect(['freeze_plan_for_scope', 'action_queue_open_for_wave']).not.toContain(key);
});

it('never treats retained results from slow or failed reads as current', () => {
  ok('freeze_plan_for_scope', [plan]);
  ok('action_queue_open_for_wave', [hold]);
  for (const key of ['wave_members', 'action_queue_open_for_wave', 'freeze_plan_for_scope', 'freeze_ledger_open']) {
    const result = mock.reads.get(key) ?? { data: [recorded] };
    for (const patch of [{ error: null, loading: true }, { error: 'unavailable', loading: false },
      { error: null, errorCode: 'NOT_PROVISIONED', loading: false }, { error: null, loading: undefined }]) {
      mock.reads.set(key, { ...result, ...patch });
      const html = guided('freeze');
      expect(html).toContain('role="status"');
      expect(html).toContain('/freeze');
      expect(html).not.toContain('nightly');
    }
    ok(key, key === 'freeze_ledger_open' ? [] : (result as { data: unknown[] }).data);
  }
  expect(mock.jobs).not.toHaveBeenCalled();
});

it('explains a conflicting, manual or missing pause record without mounting execution', () => {
  ok('freeze_plan_for_scope', [plan]);
  for (const rows of [[], [{ ...hold, target_id: '9' }], [{ ...hold, target_id: null, target_kind: 'NONE' }],
    [{ ...hold, phase: 'POST_CONVERT' }], [hold, { ...hold, action_key: 'duplicate' }]]) {
    ok('action_queue_open_for_wave', rows);
    const html = guided('freeze');
    expect(html).toMatch(/inspect/i);
    expect(html).toContain('/freeze');
  }
  expect(mock.jobs.mock.calls.every(([, params]) => !(params as { confirm_execute: boolean }).confirm_execute)).toBe(true);
});

it('does not let a matched pause hide an unrecognized obligation', () => {
  ok('freeze_plan_for_scope', [plan]);
  ok('action_queue_open_for_wave', [hold, { ...hold, action_kind: 'NEW_WORKLOAD', action_key: 'NEW_WORKLOAD|c.s.t|1' }]);
  const html = guided('freeze', { ...wave, open_actions: 2, open_pre_convert: 2 });
  expect(mock.jobs).not.toHaveBeenCalledWith('freeze', expect.objectContaining({ confirm_execute: true }));
  expect(html).toContain('New Workload');
  expect(html).toContain('/runbook?scope=c.s');
});

it('names schema effects, but refuses to use only a sibling’s attribution to pause a whole schema', () => {
  const po = { ...plan, entity_kind: 'PO', entity_id: null, op_kind: 'DISABLE_PO', safety_class: 'WONT_RUN' };
  ok('action_queue_open_for_wave', [{ ...hold, action_key: 'FREEZE_COMPACTION|c.s|-',
    scope: 'SCHEMA', full_name: null, target_kind: 'NONE', target_id: null }]);
  ok('freeze_plan_for_scope', [{ ...po, full_name: 'c.s.other' }]);
  expect(guided('freeze')).toMatch(/selected table/i);
  expect(mock.jobs).not.toHaveBeenCalledWith('freeze', expect.objectContaining({ confirm_execute: true }));
  ok('freeze_plan_for_scope', [po, { ...po, full_name: 'c.s.other' }]);
  expect(guided('freeze')).toContain('entire schema c.s');
  expect(mock.jobs).toHaveBeenCalledWith('freeze', { plan_run_id: 'p', wave_id: 'w', confirm_execute: true });
  mock.jobs.mockClear();
  ok('wave_members', [{ ...member, state: 'VALIDATED' }]);
  guided('freeze', { ...validated, open_pre_convert: 1, open_post_convert: 0 });
  expect(mock.jobs).not.toHaveBeenCalledWith('freeze', expect.objectContaining({ confirm_execute: true }));
});

it('keeps multi-schema manual obligations visible without widening to unrelated schema actions', () => {
  const m = { ...member, wave_member_count: 2 };
  ok('wave_members', [m, { ...m, schema: 'b', full_name: 'c.b.t' }]);
  ok('action_queue_open_for_wave', ['s', 'b', 'other'].map((schema) => ({
    ...hold, scope: 'SCHEMA', full_name: null, schema, action_key: schema, action_kind: 'UNKNOWN_KIND',
    target_id: null, target_kind: 'NONE', title: `Inspect ${schema} manually`,
  })));
  const summary = { ...wave, group_key: 'c', total_tables: 2, remaining_tables: 2, dry_run_ok: 2,
    schema_count: 2, open_actions: 2, open_pre_convert: 2 };
  const html = guided('actions', summary);
  expect(html).toContain('Inspect s manually');
  expect(html).toContain('Inspect b manually');
  expect(html).not.toContain('Inspect other manually');
  expect(html).toContain('/runbook?scope=c.b');
  expect(guided('freeze', summary)).toContain('/freeze?scope=c.b');
  expect(mock.jobs).not.toHaveBeenCalled();
});

it('bounds a multi-schema restore to the exact wave and names the previously enabled schema setting', () => {
  const m = { ...member, state: 'VALIDATED', wave_member_count: 2 };
  ok('wave_members', [m, { ...m, schema: 'b', full_name: 'c.b.t' }]);
  const po = { ...recorded, full_name: null, scope: 'SCHEMA', schema: 'b', target_id: null, target_kind: 'NONE',
    ledger_key: 'DISABLE_PO|c.b|-', op_kind: 'DISABLE_PO', action_key: 'FREEZE_COMPACTION|c.b|-',
    prior_po_enabled: true, prior_pause_status: null };
  ok('freeze_ledger_open', [po]);
  const restore = { ...hold, action_kind: 'UNFREEZE_COMPACTION', phase: 'POST_CONVERT',
    full_name: null, scope: 'SCHEMA', target_id: null, target_kind: 'NONE' };
  ok('action_queue_open_for_wave', ['b', 'other'].map((schema) =>
    ({ ...restore, schema, action_key: `UNFREEZE_COMPACTION|c.${schema}|-` })));
  const html = guided('unfreeze', { ...validated, group_key: 'c', total_tables: 2, validated: 2, schema_count: 2 });
  expect(html).toContain('previously enabled');
  expect(html).toContain('Entire schema c.b');
  expect(html).toContain('Restore the prior Predictive Optimization setting');
  expect(html).not.toContain('Resume OPTIMIZE');
  expect(html).not.toContain('c.other');
  expect(mock.query).toHaveBeenCalledWith('action_queue_open_for_wave', {
    scope_catalog: 'c', scope_schema: '', plan_run_id: 'p', wave_id: 'w', batch_id: '',
  });
  expect(mock.jobs.mock.calls).toStrictEqual([false, true].map((confirm_execute) =>
    ['unfreeze_verify', { plan_run_id: 'p', wave_id: 'w', confirm_execute }]));
});

it('shows null-pin restart work after validation with separate pinned preview and execution', () => {
  ok('wave_members', [{ ...member, state: 'VALIDATED' }]);
  ok('action_queue_open_for_wave', [{ ...restart, title: 'Streams restarted', remediation_sql: 'OLD WORKLOAD COMMAND' }]);
  ok('freeze_ledger_open', [recorded]);
  const html = guided('unfreeze', validated, { remaining_tables: 0 });
  expect(html).toContain('Restart not verified');
  expect(html).toContain('c.s.t');
  expect(html).toContain('Pause recorded');
  expect(html).toContain('previously paused');
  expect(html).toContain('Stale');
  expect(html).toContain('14-day');
  expect(html).toMatch(/schedule.*not prove/i);
  expect(html).toContain('checkpoints');
  expect(html).toContain('/runs');
  expect(html).not.toMatch(/streams restarted|auto-restored|exact restore|safe to skip|OLD WORKLOAD COMMAND/i);
  expect(mock.jobs.mock.calls).toStrictEqual([false, true].map((confirm_execute) =>
    ['unfreeze_verify', { plan_run_id: 'p', wave_id: 'w', confirm_execute }]));
});

it('does not offer restoration on the strength of a dropped table outside the visible roster', () => {
  const m = { ...member, wave_member_count: 2 };
  ok('wave_members', [{ ...m, state: 'DROPPED' },
    { ...m, table_name: 'active', full_name: 'c.s.active', state: 'VALIDATED' }]);
  ok('freeze_ledger_open', [recorded]);
  const html = guided('unfreeze', { ...validated, dropped: 1, open_actions: 0, open_post_convert: 0 });
  expect(html).toContain('Restart not verified');
  expect(mock.jobs).not.toHaveBeenCalled();
});

it('retains an unattributed restart and a pending worker during pause review without offering another launch', () => {
  ok('action_queue_open_for_wave', [hold, { ...restart, target_id: null, target_kind: 'NONE', action_key: 'RESTART_STREAM|c.s.t|-' }]);
  ok('freeze_ledger_open', [{ ...recorded, status: 'FREEZE_PENDING',
    evidence: JSON.stringify({ ledger_key: recorded.ledger_key, workspace_id: '9', freeze_job_run_id: '123' }) }]);
  ok('freeze_plan_for_scope', [plan]);
  const html = guided('freeze', { ...wave, open_actions: 2, open_post_convert: 1 });
  expect(html).toContain('Pause pending');
  expect(html).toContain('Pause run 123');
  expect(html).toContain('Do not repeat');
  expect(html).toContain('Restart the streaming job');
  expect(html).toMatch(/unidentified|unattributed/i);
  expect(mock.jobs).not.toHaveBeenCalled();
});

it('W02 leaves pending, preview-only, mismatched and missing evidence inspectable without repeating an effect', () => {
  const cases = JSON.parse(readFileSync(
    new URL('../../../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url), 'utf8',
  )) as { id: string; decision: string; inputs: Record<string, unknown> }[];
  const pending = cases.find((item) => item.id === 'W02')!;
  expect(pending.decision).toBe('PENDING');
  ok('wave_members', [{ ...member, state: 'VALIDATED' }]);
  ok('action_queue_open_for_wave', [restart]);
  for (const patch of [pending.inputs, { status: 'RESTORE_PENDING' }, { status: 'PLANNED', dry_run: true },
    { dry_run: true }, { status: 'LEGACY_FROZEN' }, { status: 'FAILED' }, { status: 'UNKNOWN' },
    { target_id: '2' }, { full_name: 'c.s.other' }, { plan_run_id: 'old', wave_id: null }, null]) {
    ok('freeze_ledger_open', patch ? [{ ...recorded, ...patch }] : []);
    const html = guided('unfreeze', validated, { remaining_tables: 0 });
    expect(html).toContain('Restart not verified');
    expect(html).toContain('original worker');
    expect(html).toContain('/freeze');
    expect(html).not.toMatch(/retry|safe to skip|streams restarted/i);
  }
  expect(mock.jobs).not.toHaveBeenCalledWith('unfreeze_verify', expect.objectContaining({ confirm_execute: true }));
});

it('keeps an original same-table obligation after replanning, but inspects possible shared effects outside the wave', () => {
  ok('wave_members', [{ ...member, state: 'VALIDATED' }]);
  ok('action_queue_open_for_wave', [restart]);
  const original = { ...recorded, plan_run_id: 'old', wave_id: 'other' };
  ok('freeze_ledger_open', [original]);
  expect(guided('unfreeze', validated)).toContain('old');
  expect(mock.jobs).toHaveBeenCalledWith('unfreeze_verify', { plan_run_id: 'p', wave_id: 'w', confirm_execute: true });
  mock.jobs.mockClear();
  ok('freeze_ledger_open', [recorded, { ...original, full_name: 'c.s.peer', action_key: 'STOP_STREAM|c.s.peer|1',
    ledger_key: 'STOP_STREAM_JOB|c.s.peer|1' }]);
  expect(guided('unfreeze', validated)).toMatch(/outside this group|different groups/i);
  expect(mock.jobs).not.toHaveBeenCalled();
});

it('W01 distinguishes preview from a pause and explains writer cancellation without trusting one previous run', () => {
  const cases = JSON.parse(readFileSync(
    new URL('../../../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url), 'utf8',
  )) as { id: string; decision: string; inputs: { launch: { continuous: string }; runs: number[] } }[];
  const active = cases.find((item) => item.id === 'W01')!;
  expect(active.decision).toBe('REFUSED');
  expect(active.inputs.runs.length).toBeGreaterThan(1);
  const writer = { ...hold, action_kind: 'STOP_WRITER_JOB', action_key: 'STOP_WRITER_JOB|c.s.t|1' };
  ok('action_queue_open_for_wave', [writer]);
  ok('freeze_plan_for_scope', [{ ...plan, entity_kind: 'WRITER_JOB', op_kind: 'PAUSE_WRITER_JOB' }]);
  ok('freeze_ledger_open', [{ ...writer, op_kind: 'PAUSE_WRITER_JOB', ledger_key: 'PAUSE_WRITER_JOB|c.s.t|1',
    prior_pause_status: active.inputs.launch.continuous, prior_run_id: null, status: 'PLANNED', dry_run: true }]);
  const html = guided('freeze', wave, { eta_copy_min: null, max_downtime_min: ' ' });
  expect(html).toContain('Preview only');
  expect(html).toMatch(/cancel.*active runs/i);
  expect(html).not.toMatch(/Pause recorded|idle|0 min/);
});
