import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SettingsPage } from './SettingsPage';

const mock = vi.hoisted(() => ({
  query: vi.fn<(name: string) => unknown>(), grants: vi.fn(), diag: vi.fn(), readiness: vi.fn(),
  trigger: vi.fn(), fetch: vi.fn(),
}));
vi.mock('../../hooks/useMigrationQuery', () => ({ useMigrationQuery: mock.query }));
vi.mock('../../hooks/useControlPlaneReadiness', () => ({ useControlPlaneReadiness: mock.readiness }));
vi.mock('../../hooks/useJobTrigger', () => ({ useJobTrigger: () => ({ trigger: mock.trigger }) }));
vi.mock('../../context/CatalogProvider', () => ({ useCatalog: () => ({
  catalog: 'control', schema: 'test', user: 'installer', genieAvailable: false,
}) }));
vi.mock('./useAppGrantsPlan', () => ({ useAppGrantsPlan: mock.grants }));
vi.mock('./setupDiagnostic', () => ({ useSetupDiagnostic: mock.diag }));
vi.mock('./PermissionsPanel', () => ({ PermissionsPanel: () => <div id="permissions">Admin permissions</div> }));
vi.mock('./GrantsPanel', () => ({ GrantsPanel: () => <div>App grant requests</div> }));
vi.mock('../../components/RederiveAction', () => ({
  RederiveAction: ({ alias }: { alias: string }) => <button onClick={mock.trigger}>{alias}</button>,
}));
vi.mock('../../components/SectionHeader', () => ({
  SectionHeader: ({ copy, actions }: { copy: { title: string }; actions?: ReactNode }) => <><h2>{copy.title}</h2>{actions}</>,
}));
vi.mock('@databricks/appkit-ui/js', () => ({ sql: { string: String, int: Number } }));
vi.mock('@databricks/appkit-ui/react', () => {
  const slot = ({ children }: { children: ReactNode }) => children;
  return {
    Card: slot, CardContent: slot, Badge: slot, Alert: slot, AlertTitle: slot, AlertDescription: slot,
    Spinner: () => null, Table: 'table', TableHeader: 'thead', TableBody: 'tbody', TableRow: 'tr',
    TableHead: 'th', TableCell: 'td', Button: slot,
  };
});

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
  remaining_reasons: ['CONVERT'], next_wave_id: 'picked', next_group_key: 'main.sales', next_selector: 'main.sales',
  next_selector_kind: 'target_schema', next_bucket: 'pilot', remaining_tables: 1, estate_total_tables: 1,
  estate_discovered_tables: 1, estate_remaining_tables: 1, estate_total_schemas: 1,
};
const wave = {
  plan_run_id: 'plan1', group_key: 'main.sales', bucket: 'pilot', wave_id: 'picked', total_tables: 1,
  remaining_tables: 1, claimed: 0, converting: 0, rolling_back: 0, blocked: 0, rolled_back: 0, validated: 0,
  converted: 0, converted_external: 0, cleaned: 0, open_post_convert_holding: 0, deferred_post_convert: 0,
  open_compat: 0, open_reshare: 0, optimize_pending: false, membership_complete: true,
  plan_stale: false, fully_migrated: false, wave_state: 'READY',
};
const ok = (data: unknown[]) => ({ data, loading: false, error: null, errorCode: null, warehouseStatus: null });
const current = { plan_run_id: 'plan1' };
const inherited = {
  migration_next_actions: ok([active]), current_plan: ok([current]), wave_plan_status: ok([wave]),
  estate_discovery: ok([{ tables_discovered: '1', schemas_discovered: '1', last_assessed_at: null }]),
};
const noPlanReads = ['current_plan', 'wave_plan_status', 'wave_members', 'comms_feed',
  'wave_action_status', 'wave_convert_windows', 'wave_process_state'];

function render(overrides: Record<string, unknown> = {}) {
  const reads: Record<string, unknown> = {
    ...inherited, wave_plan_integrity: ok([{ inconsistent_rows: '0' }]),
    manifest_freshness: ok([{ last_assessed_at: null }]), workstream_counts: ok([{ streaming: 0 }]),
    ...overrides,
  };
  mock.query.mockClear().mockImplementation((name) => reads[name] ?? ok([]));
  const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/settings']}><SettingsPage /></MemoryRouter>);
  expect(html).toMatch(/<h2[^>]*>(Finish setup|Current migration)<\/h2>/);
  expect(html).toContain('href="/runs"');
  expect(html).toContain('href="/freeze"');
  expect(html).toContain('Admin permissions');
  expect(html).toContain('App grant requests');
  expect(html).toContain('upgrading-an-existing-control-plane');
  expect(html).toContain('scope-v1');
  expect(html).toContain('cycle-v1');
  return html;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', mock.fetch);
  mock.grants.mockReturnValue({ busy: false, error: null, plan: {
    sp_client_id: 'app-principal', jobs_identity: 'jobs-runner', jobs_identity_mixed: false,
    control: { catalog: 'control', schema: 'test' }, tier1: [{ present: 'yes' }],
  } });
  mock.diag.mockReturnValue({ ok: true, target: 'control.test.migration_control_config', rows: 1 });
  mock.readiness.mockReturnValue({ state: { status: 'done', result: { kind: 'READY', ready: true } }, ensure: vi.fn() });
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(mock.fetch).not.toHaveBeenCalled();
  expect(mock.trigger).not.toHaveBeenCalled();
});

it('uses the prepared plan with one read-only click, no Genie requirement and no duplicate reads', () => {
  const html = render();
  expect(html).toContain('Current migration');
  expect(html).not.toContain('Finish setup');
  expect(html.match(/href="\/overview"/g)).toHaveLength(1);
  expect(html.split('<details')[0]).toContain('Continue migration');
  expect(html).toMatch(/<details[^>]*>.*<summary.*Query health.*<table/s);
  for (const name of ['app-principal', 'installer', 'jobs-runner', 'data_mode=real', 'data_mode=none',
    'catalog_filter', 'schema_filter', '30–45', 'plan_id']) expect(html).toContain(name);
  const keys = mock.query.mock.calls.map(([name]) => name);
  expect(new Set(keys).size).toBe(keys.length);
  expect(keys).toContain('current_plan');
  expect(keys).not.toContain('wave_members');
});

it('qualifies a single reported job identity without blocking handoff when read coverage is unknown', () => {
  // Both [jobs-runner] and [jobs-runner, null] produce the same non-mixed response.
  const summary = render().split('<details')[0];
  expect(summary).toMatch(/Reported job identity.*jobs-runner.*unreadable jobs.*cannot confirm that every deployed job/i);
  expect(summary).toContain('Continue migration');
});

it('does not certify older jobs from successful reads or direct the operator to a second grant or scan', () => {
  const html = render();
  const summary = html.split('<details')[0];
  expect(summary).toMatch(/cannot verify job versions.*deployment owner/);
  expect(summary).not.toMatch(/rescan|grant access|install complete/i);
  expect(html).toMatch(/older jobs.*review parameters/i);
  expect(html).toMatch(/bindings.*task wiring.*not just tags/i);
  expect(html).toMatch(/cleanup.*only on submission/i);
  expect(html).toContain('Never submit a job to test compatibility');
});

it('identifies mixed jobs and namespace drift without suggesting a new grant', () => {
  mock.diag.mockReturnValueOnce({ ok: true, target: 'control.other.migration_control_config', rows: 1 });
  const wrongTarget = render().split('<details')[0];
  expect(wrongTarget).toContain('does not match the deployment');
  mock.grants.mockReturnValueOnce({ busy: false, error: null, plan: {
    sp_client_id: 'app-principal', jobs_identity_mixed: true, jobs_identity: 'cannot-pick-one',
    control: { catalog: 'control', schema: 'test' }, tier1: [{ present: 'no' }],
  } });
  const mixed = render().split('<details')[0];
  expect(mixed).toContain('Multiple identities');
  expect(mixed).not.toContain('cannot-pick-one');
  for (const summary of [wrongTarget, mixed]) {
    expect(summary).toContain('Review upgrade procedure');
    expect(summary).not.toMatch(/Review app access|Continue migration|Review assessment/);
  }
});

it('distinguishes assessed empty, unassessed and unplanned without firing plan-only queries', () => {
  const none = ok([{ tables_discovered: '0', schemas_discovered: '0', last_assessed_at: null }]);
  for (const reads of [
    { estate_discovery: none, migration_next_actions: ok([empty]), coverage_report: ok([{
      finished_at: empty.as_of, latest_run_id: 'r', system_information_schema_ok: true,
      catalog_filter: 'c', schema_filter: 's', tables_discovered_latest_run: '0',
    }]) },
    { estate_discovery: none, migration_next_actions: ok([{ ...empty, disposition: 'NOT_ASSESSED',
      next_step_kind: 'replan', next_job_alias: 'profiler', remaining_reasons: '["NOT_ASSESSED"]' }]) },
    { migration_next_actions: ok([{ ...empty, estate_discovered_tables: 1, disposition: 'NEEDS_PLAN',
      next_step_kind: 'replan', next_job_alias: 'wave_planner', remaining_reasons: '["UNPLANNED"]' }]) },
  ]) {
    const html = render(reads);
    expect(html).toContain('Finish setup');
    expect(html).toContain('Review assessment');
    expect(html).not.toMatch(/Continue migration|Plan unresolved|Failed/);
    expect(html.match(/href="\/overview"/g)).toHaveLength(1);
    for (const [key] of mock.query.mock.calls) expect(noPlanReads).not.toContain(key);
  }
});

it('never treats missing, mixed, stale or incomplete evidence as a first run or a prepared plan', () => {
  for (const overrides of [
    { migration_next_actions: ok([]) }, { migration_next_actions: ok([active, active]) },
    { migration_next_actions: ok([{ ...active, evidence_complete: false }]) }, { estate_discovery: ok([]) },
    { current_plan: ok([current, current]) }, { current_plan: ok([{ plan_run_id: 'old' }]) },
    { current_plan: { ...ok([current]), error: 'Query execution failed', errorCode: 'BAD_REQUEST' } },
    { wave_plan_status: ok([wave, { ...wave, plan_run_id: 'old' }]) }, { wave_plan_integrity: ok([]) },
    { wave_plan_integrity: ok([{ inconsistent_rows: null }]) }, { wave_plan_integrity: ok([{ inconsistent_rows: '1' }]) },
    { coverage_report: { ...ok([]), error: 'offline' } }, { streaming_plan: { ...ok([]), error: 'offline' } },
  ]) {
    const html = render(overrides);
    expect(html).toContain('Review migration status');
    expect(html).not.toMatch(/Continue migration|Review assessment|Install complete|No plan yet/);
  }
});

it('keeps an access review distinct from a missing object, stale reader, warehouse and opaque failure', () => {
  const failure = { migration_next_actions: { ...ok([active]), error: 'Query execution failed', errorCode: 'BAD_REQUEST' } };
  for (const [kind, message] of [
    ['PERMISSION', /Review app access/], ['SCHEMA_STALE', /missing column/i], ['NOT_PROVISIONED', /table or view/i],
  ] as const) {
    mock.readiness.mockReturnValue({ state: { status: 'done', result: { kind, ready: false } }, ensure: vi.fn() });
    const html = render(failure);
    expect(html).toMatch(message);
    expect(html).not.toMatch(/Continue migration|Review assessment/);
    if (kind !== 'PERMISSION') expect(html).not.toContain('Review app access');
    for (const [key] of mock.query.mock.calls) expect(noPlanReads).not.toContain(key);
  }
  mock.diag.mockReturnValue({ ok: false, target: 'control.test.migration_control_config', errorCode: 'CONFIG' });
  expect(render()).toMatch(/warehouse.*Review migration status/is);
  mock.diag.mockReturnValue(null);
  const waiting = render({ coverage_report: { ...ok([]), loading: true, warehouseStatus: 'STARTING' } });
  expect(waiting).toMatch(/warehouse.*starting/i);
  expect(waiting).not.toContain('href="/overview"');
});
