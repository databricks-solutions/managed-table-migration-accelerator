import { readFileSync } from 'node:fs';
import type { ComponentProps, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OverviewPage } from './OverviewPage';

// Render from the external query boundary through the real publication checks,
// focus frame, recommendation, rail and disclosures. Never use a workspace.
const mock = vi.hoisted(() => ({
  reads: new Map<string, unknown[]>(), runs: [] as { alias: string; run_id: number; state: string; run_page_url?: string }[],
  query: vi.fn<(key: string) => void>(), submit: vi.fn(), gate: vi.fn(), job: vi.fn(),
}));
vi.mock('../../hooks/useMigrationQuery', () => ({
  useMigrationQuery: (key: string) => {
    mock.query(key);
    return { data: mock.reads.get(key) ?? [], error: null, warehouseStatus: null, loading: false };
  },
}));
vi.mock('../../context/CatalogProvider', () => ({
  useCatalog: () => ({ catalog: 'control', schema: 'test', bumpRefresh: vi.fn() }),
}));
vi.mock('../../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({
  runs: mock.runs, isActive: (alias: string) => mock.runs.some((run) => run.alias === alias),
}) }));
vi.mock('../../hooks/useJobTrigger', () => ({ useJobTrigger: () => ({ trigger: mock.submit, phase: { status: 'idle' } }) }));
vi.mock('@databricks/appkit-ui/js', () => ({ sql: { string: String, int: Number } }));
vi.mock('@databricks/appkit-ui/react', () => {
  const slot = ({ children }: { children: ReactNode }) => children;
  return {
    Button: ({ children, asChild, disabled }: ComponentProps<'button'> & { asChild?: boolean }) =>
      asChild ? children : <button disabled={disabled}>{children}</button>,
    Badge: slot, Card: slot, CardContent: slot, Popover: slot, PopoverTrigger: slot, Label: slot, Input: () => null,
    AlertDialog: slot, AlertDialogTrigger: slot, AlertDialogContent: () => null, AlertDialogTitle: slot,
    AlertDialogDescription: slot, AlertDialogHeader: slot, AlertDialogFooter: slot, AlertDialogCancel: slot,
    PopoverContent: () => null, Command: slot, CommandInput: slot, CommandList: slot, CommandItem: slot,
    CommandEmpty: slot, CommandGroup: slot, cn: (...values: string[]) => values.filter(Boolean).join(' '),
  };
});
vi.mock('../../components/ConvertGateDialog', async (original) => {
  const { ConvertGateDialog } = await original<typeof import('../../components/ConvertGateDialog')>();
  return { ConvertGateDialog: (props: ComponentProps<typeof ConvertGateDialog>) => {
    mock.gate(props);
    return <ConvertGateDialog {...props} />;
  } };
});
vi.mock('../../components/JobTriggerDialog', async (original) => {
  const { JobTriggerDialog } = await original<typeof import('../../components/JobTriggerDialog')>();
  return { JobTriggerDialog: (props: ComponentProps<typeof JobTriggerDialog>) => {
    mock.job(props.alias);
    return <JobTriggerDialog {...props} />;
  } };
});
vi.mock('../../components/DataSurface', () => ({ DataSurface: () => null }));
vi.mock('../../components/SectionHeader', () => ({
  SectionHeader: ({ copy }: { copy: { title: string } }) => <h2>{copy.title}</h2>,
}));
vi.mock('../../components/CopyableName', () => ({ CopyableName: ({ value }: { value: string }) => value, CopyIconButton: () => null }));
vi.mock('../../components/InfoHint', () => ({ InfoHint: () => null }));
vi.mock('../../components/RederiveAction', () => ({ RederiveAction: () => null }));

const empty = {
  as_of: '2026-12-12T11:00:00.000001Z', snapshot_id: 'test', plan_run_id: null, scope_key: '*',
  evidence_complete: true, plan_finished: false, resume_needed: false, disposition: 'EMPTY',
  next_step_kind: 'done', next_job_alias: null, remaining_reasons: '[]',
  next_wave_id: null, next_bucket: null, next_group_key: null, next_selector: null, next_selector_kind: null,
  pin_applied_scope: null, focus_pins: '[]', estate_total_tables: 0, estate_discovered_tables: 0,
  estate_ineligible_tables: 0, estate_migrated_tables: 0, estate_validated_tables: 0, estate_converted: 0,
  estate_remaining_tables: 0, estate_blocked_tables: 0, estate_open_pre_convert: 0, estate_total_schemas: 0,
  schemas_done: 0, schemas_in_progress: 0, schemas_blocked: 0,
  remaining_tables: 0, needs_streaming_restart: false, needs_reshare: false, needs_compat: false,
};
const active = {
  ...empty, disposition: 'ACTIVE', plan_run_id: 'plan1', next_step_kind: 'convert', next_job_alias: 'convert',
  remaining_reasons: '["CONVERT"]', next_wave_id: 'picked', next_group_key: 'main.sales',
  next_selector: 'main.sales', next_selector_kind: 'target_schema', next_bucket: 'pilot', remaining_tables: 1,
  estate_total_tables: 1, estate_discovered_tables: 1, estate_remaining_tables: 1, estate_total_schemas: 1,
  max_downtime_min: 2, eta_copy_min: 3, downstream_count: 4,
  directive: 'OLD DIRECTIVE', next_next_preview: 'OLD PREVIEW', exact_command: 'OLD COMMAND',
};
const wave = {
  plan_run_id: 'plan1', group_key: 'main.sales', bucket: 'pilot', wave_id: 'picked', wave_order: 1,
  wave_schema: 'sales', schema_count: 1, total_tables: 1, dry_run_ok: 1, remaining_tables: 1, dropped: 0,
  claimed: 0, converting: 0, rolling_back: 0, blocked: 0, rolled_back: 0, validated: 0, converted: 0,
  converted_external: 0, cleaned: 0, open_post_convert_holding: 0, deferred_post_convert: 0, open_compat: 0,
  open_reshare: 0, optimize_pending: false, membership_complete: true, plan_stale: false,
  fully_migrated: false, wave_state: 'READY', planned_total_bytes: '2000000000',
};
const purpose = 'Migrate external tables to Unity Catalog managed tables';
const idleReads = ['wave_members', 'freeze_plan_for_scope', 'action_queue_open_for_wave', 'optimize_layout_for_scope',
  'convert_authority_for_wave', 'preflight_scope', 'schema_locations', 'wave_gate_latest', 'audit_log_feed'];
type Row = Record<string, unknown>;
function render(row: Row, waves: Row[], focused?: Row) {
  mock.reads.set('migration_next_actions', [row]);
  mock.reads.set('team_pins', [{ focus_pins: row.focus_pins }]);
  mock.reads.set('estate_discovery', [{ tables_discovered: row.estate_discovered_tables,
    schemas_discovered: row.estate_discovered_tables ? 1 : 0, last_assessed_at: null }]);
  mock.reads.set('wave_plan_status', waves);
  mock.reads.set('current_plan', [{ plan_run_id: 'plan1' }]);
  if (focused) mock.reads.set('migration_next_actions_by_scope', [{ ...row, scope_key: 'main.sales',
    scope_status: 'BLOCKED', wave_index: null, wave_count: waves.length, held_streaming_waves: 0,
    rolled_back_waves: 0, held_review_tables: row.estate_ineligible_tables, held_blocked_tables: 0,
    unplanned_tables: 0, plan_stale_waves: 0, pin_rank: null, ...focused }]);
  mock.reads.set('blocked_and_review', Array.from({ length: Number(row.estate_ineligible_tables) },
    (_, i) => ({ full_name: `main.sales.hold${i}`, eligibility: 'NEEDS_REVIEW' })));
  return renderToStaticMarkup(<MemoryRouter initialEntries={[focused ? '/overview?focus=main.sales' : '/overview']}>
    <OverviewPage />
  </MemoryRouter>);
}
const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
beforeEach(() => {
  vi.clearAllMocks();
  mock.reads.clear();
  mock.runs = [];
  vi.stubGlobal('fetch', mock.submit);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(mock.submit).not.toHaveBeenCalled();
  for (const [key] of mock.query.mock.calls) expect(idleReads).not.toContain(key);
});

it('keeps 132 discovered, 121 planned, 2 migrated and 11 held distinct from one reviewed table', () => {
  const html = render({ ...active, estate_discovered_tables: '132', estate_total_tables: '121',
    estate_migrated_tables: '2', estate_validated_tables: '2', estate_remaining_tables: '119',
    estate_ineligible_tables: '11', remaining_reasons: '["HELD","CONVERT"]' },
  [{ ...wave, wave_id: 'other', bucket: 'normal', total_tables: 120, remaining_tables: 118, validated: 2 }, wave]);
  const face = text(html.split('<details')[0]);
  expect(face).toContain(purpose);
  expect(face).toContain('2 of 121 planned tables migrated · 11 held for review');
  expect(face).toContain('132 discovered');
  expect(face).toContain('119 left to convert');
  expect(face).toContain('Next: Review 1 table in main.sales');
  expect(face).toContain('This review won’t change any tables.');
  expect(face).toContain('Parallel copy estimates can be too short for one large table.');
  for (const fact of ['You approve', 'Estimated table switch', 'Time workloads remain paused', 'Rollback',
    '14 days', 'Copy estimate', 'Review conversion of 1 table', 'Review 11 held tables']) expect(face).toContain(fact);
  expect(html.match(/Review conversion of/g)).toHaveLength(1);
  expect(html).toContain('href="/blocked?fromPlan=plan1&amp;fromWave=picked"');
  expect(html.match(/aria-current="step"/g)).toHaveLength(1);
  expect(text(html)).toMatch(/Discover.*Prepare.*Convert.*Verify.*Finish/);
  expect(text(html)).toMatch(/Why this group\?.*pilot.*2\.0 GB.*4 downstream.*Technical details/is);
  expect(html).not.toMatch(/OLD |Review conversion of 119|Review conversion of 121/);
  expect(mock.gate.mock.calls).toStrictEqual([[{ planRunId: 'plan1', waveId: 'picked', bucket: 'pilot', count: 1 }]]);
  expect(html).not.toContain('Team priorities');
  expect(html).not.toMatch(/>Conversion<\/a>/);
});

it('keeps a running conversion above the inspection link with no second review or stage claim', () => {
  mock.runs = [{ alias: 'convert', state: 'RUNNING', run_id: 52, run_page_url: '/jobs/test/52' }];
  const html = render(active, [wave]);
  expect(text(html)).toMatch(/Running · convert · 52.*Inspect Activity/);
  expect(html).toContain('href="/jobs/test/52"');
  expect(html).toContain('href="/runs?fromPlan=plan1&amp;fromWave=picked"');
  expect(html).not.toContain('aria-current="step"');
  expect(mock.gate).not.toHaveBeenCalled();
});

it('does not turn a stale focus or an incomplete group into a different group’s review', () => {
  const stale = render(active, [wave], { snapshot_id: 'old', scope_status: 'ACTIVE', wave_index: 1 });
  expect(stale).toContain('No unique, current recommendation matches main.sales');
  const drift = render(active, [{ ...wave, membership_complete: false }]);
  for (const html of [stale, drift]) {
    expect(html).toContain('Refresh status');
    expect(html).not.toMatch(/aria-current="step"|Review conversion|Migration finished/);
  }
  expect(mock.gate).not.toHaveBeenCalled();
  expect(mock.job).not.toHaveBeenCalled();
});

it('keeps uncertainty explicit before review and attributes a pin only to its published scope', () => {
  const pinned = { ...active, max_downtime_min: null, eta_copy_min: null, downstream_count: null,
    pin_applied_scope: 'main.sales', focus_pins: [{ rank: 1, scope_key: 'main.sales', status: 'applied' }] };
  expect(render(pinned, [wave])).toContain('Team priorities');
  const html = render(pinned, [{ ...wave, planned_total_bytes: null }],
    { scope_status: 'ACTIVE', pin_applied_scope: null, wave_index: 1, pin_rank: 1 });
  expect(html).toContain('Pinned by your team');
  expect(text(html.split('<details')[0])).toMatch(/Estimated table switch: unknown.*Copy estimate: unknown.*Review conversion/);
  expect(text(html)).toMatch(/Size unknown.*Downstream count unknown.*team prioritized this scope/);
  expect(mock.gate).toHaveBeenCalledTimes(2);
});

it('never mounts idle permission, manual or finish reads, even with an exact publication', () => {
  const lease = render({ ...active, next_step_kind: 'lease', next_job_alias: 'lease_ownership',
    remaining_reasons: '["AUTHORIZE"]' }, [wave]);
  expect(lease).toContain('Review permissions');
  const actions = render({ ...active, disposition: 'REVIEW', next_step_kind: 'actions', next_job_alias: null,
    remaining_reasons: '["ACTIONS"]' }, [wave]);
  expect(text(actions)).toMatch(/main.sales.*picked.*1 table.*Inspect open actions/);
  expect(actions).not.toContain('aria-current="step"');
  expect(mock.gate).not.toHaveBeenCalled();
  expect(mock.job).not.toHaveBeenCalled();
});

it.each([
  ['compat', 'enable_compat', 'COMPAT', 'Review reader access'],
  ['reshare', 'reshare', 'RESHARE', 'Review sharing'],
])('keeps the common %s review dormant until selected', (step, alias, reason, label) => {
  const html = render({ ...active, estate_migrated_tables: 1, estate_validated_tables: 1, estate_remaining_tables: 0,
    next_step_kind: step, next_job_alias: alias, remaining_tables: 0, remaining_reasons: JSON.stringify([reason]) },
  [{ ...wave, dry_run_ok: 0, remaining_tables: 0, validated: 1, fully_migrated: true,
    wave_state: 'AWAITING_ACTIONS', open_post_convert_holding: 1, [`open_${step}`]: 1 }]);
  expect(text(html)).toContain(label);
  expect(html.match(/aria-current="step"/g)).toHaveLength(1);
  expect(mock.job).not.toHaveBeenCalled();
});

it('distinguishes the scheduled writer pause, conversion, validation, restoration and optimization reviews', () => {
  const paused = render({ ...active, next_step_kind: 'freeze', next_job_alias: 'freeze', remaining_reasons: '["FREEZE"]' },
    [{ ...wave, wave_writer_verdict: 'MUST_STOP', wave_state: 'AWAITING_ACTIONS' }]);
  expect(text(paused)).toContain('Pause affected workloads');
  expect(text(paused)).toMatch(/writer/i);
  expect(render(active, [wave])).toContain('Review conversion of 1 table');
  const migrated = { ...active, estate_migrated_tables: 1, estate_remaining_tables: 0, remaining_tables: 0 };
  const switched = { ...wave, dry_run_ok: 0, remaining_tables: 0, wave_state: 'IN_PROGRESS' };
  const verify = render({ ...migrated, estate_converted: 1, next_step_kind: 'validate', next_job_alias: 'validate',
    remaining_reasons: '["VALIDATION"]' }, [{ ...switched, converted: 1 }]);
  expect(text(verify)).toMatch(/1 awaiting validation.*Verify results/);
  const validated = { ...migrated, estate_validated_tables: 1 };
  const finish = { ...switched, validated: 1, fully_migrated: true, wave_state: 'AWAITING_ACTIONS', optimize_pending: true };
  const restore = render({ ...validated, next_step_kind: 'unfreeze', next_job_alias: 'unfreeze_verify',
    remaining_reasons: '["PENDING_RESTART","OPTIMIZE"]' }, [finish]);
  expect(text(restore)).toContain('Restart and verify');
  expect(text(restore)).toMatch(/schedule.*not prove/i);
  expect(restore).not.toContain('Review optimization');
  const optimize = { ...validated, next_step_kind: 'optimize', next_job_alias: 'enable_optimization',
    remaining_reasons: '["OPTIMIZE"]' };
  const html = render(optimize, [finish], { scope_status: 'ACTIVE', wave_index: 1 });
  expect(text(html)).toMatch(/1 table validated · 0 left to convert.*Review optimization/);
  expect(text(html.split('<details')[0])).toMatch(/Finish decision.*Predictive Optimization.*Skipping.*Review optimization/);
  expect(html).toContain('Pin for the team');
  expect(html).toContain('Predictive Optimization');
  expect(html).not.toMatch(/All done|Migration finished|Restart verified|writer ran|schedule restored/i);
  expect(html.match(/aria-current="step"/g)).toHaveLength(1);
  expect(mock.job.mock.calls).toStrictEqual([['validate'], ['conductor']]);
  const conflict = render({ ...optimize, remaining_reasons: '["OPTIMIZE","PENDING_RESTART"]' }, [finish]);
  expect(conflict).toContain('/freeze');
  expect(conflict).not.toMatch(/Review optimization|aria-current="step"/);
});

const decisions = JSON.parse(readFileSync(
  new URL('../../../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url), 'utf8',
)) as { id: string; inputs: Row; decision: string; reason: string }[];
it.each([
  ['D01', 'Inspect original operation', '/runs'], ['D02', 'Blocked tables', '/blocked'],
  ['D03', 'Plan finished · 4 tables still held', '/blocked'], ['D04', 'Rolled-back tables', '/runs'],
])('renders %s as inspection in estate and focus without a rail or launch', (id, label, route) => {
  const { inputs, decision, reason } = decisions.find((d) => d.id === id)!;
  expect(decision).toBe('REVIEW');
  const total = Number(inputs.total_tables ?? 1);
  const validated = Number(inputs.validated ?? 0);
  const held = Number(inputs.held ?? 0);
  const row = { ...empty, plan_run_id: 'plan1', disposition: decision, remaining_reasons: JSON.stringify([reason]),
    next_step_kind: 'blocked', plan_finished: id === 'D03', estate_discovered_tables: total + held,
    estate_total_schemas: 1, estate_total_tables: total, estate_ineligible_tables: held,
    estate_migrated_tables: validated, estate_validated_tables: validated, estate_remaining_tables: total - validated,
    estate_blocked_tables: inputs.blocked ?? 0 };
  const status = { ...wave, dry_run_ok: 0, ...inputs, remaining_tables: total - validated, fully_migrated: id === 'D03' };
  if (id === 'D01') mock.reads.set('freeze_ledger_open', [{ catalog: 'main', schema: 'sales', plan_run_id: 'plan1',
    wave_id: 'picked', dry_run: false, status: 'FROZEN', ledger_key: 'STOP_STREAM_JOB|main.sales.t|1' }]);
  const scope = id === 'D04' ? { scope_status: 'ROLLED_BACK', rolled_back_waves: 1 } : {};
  for (const focused of [false, true]) {
    const html = render(row, [status], focused ? scope : undefined);
    const origin = `fromPlan=plan1${focused ? '&amp;fromFocus=main.sales' : ''}`;
    expect(text(html)).toContain(label);
    expect(html).toContain(`href="${route}?${origin}"`);
    expect(html).not.toMatch(/aria-current="step"|Migration finished|Review conversion|Resume|100%/);
    if (id === 'D01') {
      expect(html).toContain('Pause recorded');
      expect(html).toContain(`href="/freeze?${origin}"`);
      expect(html).toContain('original worker');
    }
  }
  // The only dialog is the optional pin control, disabled without a reason.
  expect(mock.job.mock.calls).toStrictEqual([['conductor']]);
  expect(mock.gate).not.toHaveBeenCalled();
});

it.each([['1', '1 active table.'], ['2', '2 active tables.']])(
  'uses the correct planning label for the AppKit string count %s', (count, label) => {
    const html = render({ ...empty, disposition: 'NEEDS_PLAN', next_step_kind: 'replan', next_job_alias: 'wave_planner',
      estate_discovered_tables: count, remaining_reasons: '["UNPLANNED"]' }, []);
    expect(text(html)).toContain(`The inventory contains ${label}`);
    expect(mock.job.mock.calls).toStrictEqual([['wave_planner']]);
    expect(mock.gate).not.toHaveBeenCalled();
  },
);

it('explains setup, missing evidence and an empty scan without charts or a default group', () => {
  const setup = render({ ...empty, disposition: 'NOT_ASSESSED', next_step_kind: 'replan', next_job_alias: 'profiler',
    remaining_reasons: '["NOT_ASSESSED"]' }, []);
  expect(setup).toContain('Review assessment setup');
  expect(text(setup)).toMatch(/migration records.*source tables/);
  const plan = render({ ...empty, disposition: 'NEEDS_PLAN', next_step_kind: 'replan', next_job_alias: 'wave_planner',
    estate_discovered_tables: 1, remaining_reasons: '["UNPLANNED"]' }, []);
  expect(plan).toContain('Review planning');
  expect(text(plan)).toContain('1 active table.');
  expect(text(plan).match(/invalidates earlier reviews/g)).toHaveLength(1);
  expect(text(plan)).toMatch(/eligible tables.*across all schemas.*without converting tables/);
  const unknown = render({ ...active, snapshot_id: null }, [wave]);
  expect(unknown).toContain('Refresh status');
  mock.reads.set('coverage_report', [{ latest_run_id: 'scan', finished_at: empty.as_of,
    tables_discovered_latest_run: 0, catalog_filter: 'main', schema_filter: 'sales', system_information_schema_ok: true }]);
  const none = render(empty, []);
  expect(none).toContain('No active tables found');
  expect(none).toContain('main.sales');
  for (const html of [setup, plan, unknown, none]) {
    expect(html).toContain(purpose);
    expect(html).not.toMatch(/aria-current="step"|Migration finished|0 of 0/);
  }
  expect(mock.job.mock.calls).toStrictEqual([['profiler'], ['wave_planner']]);
  expect(mock.gate).not.toHaveBeenCalled();
  expect(mock.query).not.toHaveBeenCalledWith('burndown_from_audit_log');
});
