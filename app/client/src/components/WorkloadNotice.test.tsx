import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, expect, it, vi } from 'vitest';
import { AppShell } from './AppShell';
import { FreezePage } from '../pages/freeze/FreezePage';

const query = vi.hoisted(() => vi.fn<(key: string, params: unknown) => unknown>());
const trigger = vi.hoisted(() => vi.fn());
const readiness = vi.hoisted(() => vi.fn<() => string>());
vi.mock('../hooks/useMigrationQuery', () => ({ useMigrationQuery: query }));
vi.mock('../hooks/useControlPlaneReadiness', () => ({ useControlPlaneReadiness: () => ({
  state: { status: 'done', result: { kind: readiness() } }, ensure: vi.fn(),
}) }));
vi.mock('../hooks/useJobTrigger', () => ({ useJobTrigger: () => ({ trigger }) }));
vi.mock('../context/CatalogProvider', () => ({ useCatalog: () => ({
  workspaceId: '11', workspaceHost: 'https://workspace.example', catalog: 'c', schema: 'control', refreshToken: 'fixture',
}) }));
vi.mock('../hooks/useNowEveryMinute', () => ({ useNowEveryMinute: () => Date.parse('2026-12-12T12:00:00Z') }));
vi.mock('./RunPill', () => ({ RunPill: () => null }));
vi.mock('./RunSuccessBanner', () => ({ RunSuccessBanner: () => null }));
vi.mock('./RunFailureBanner', () => ({ RunFailureBanner: () => null }));
vi.mock('./PermissionsBanner', () => ({ PermissionsBanner: () => null }));
vi.mock('./ReReadButton', () => ({ ReReadButton: () => null }));
vi.mock('./GenieDock', () => ({ GenieDock: () => null }));
vi.mock('../tours/TourProvider', () => ({ TourProvider: 'div' }));
vi.mock('../tours/TourTriggers', () => ({ TakeATourButton: () => null }));
vi.mock('@databricks/appkit-ui/js', () => ({ sql: { string: (v: string) => v } }));
vi.mock('@databricks/appkit-ui/react', () => ({
  cn: () => '', Badge: 'span', Skeleton: 'div', Card: 'section', CardContent: 'div', CardHeader: 'div',
  CardTitle: 'h2', CardDescription: 'p', Table: 'table', TableBody: 'tbody', TableCell: 'td', TableHead: 'th',
  TableHeader: 'thead', TableRow: 'tr', SidebarProvider: 'div', Sidebar: () => null, SidebarInset: 'div',
  SidebarHeader: 'div', SidebarContent: 'div', SidebarFooter: 'div', SidebarRail: 'div', SidebarTrigger: 'div',
  useSidebar: () => ({ open: true, isMobile: false, openMobile: false, setOpenMobile: vi.fn() }),
  Tooltip: () => null, TooltipTrigger: () => null, TooltipContent: () => null,
}));

const estate = {
  scope_key: '*', plan_run_id: null, next_step_kind: 'done', next_job_alias: null,
  as_of: '2026-12-12T11:00:00Z', snapshot_id: 's', evidence_complete: true,
  disposition: 'EMPTY', remaining_reasons: '[]', plan_finished: false, resume_needed: false,
  next_wave_id: null, next_bucket: null, next_selector_kind: null, next_selector: null, next_group_key: null,
  focus_pins: null, pin_applied_scope: null, remaining_tables: 0, needs_streaming_restart: false,
  needs_reshare: false, needs_compat: false, estate_discovered_tables: 0, estate_ineligible_tables: 0,
  estate_total_schemas: 0, estate_total_tables: 0, estate_migrated_tables: 0, estate_validated_tables: 0,
  estate_remaining_tables: 0, estate_blocked_tables: 0, estate_converted: 0, estate_open_pre_convert: 0,
  schemas_done: 0, schemas_in_progress: 0, schemas_blocked: 0,
};
const pause = {
  ledger_key: 'PAUSE_WRITER_JOB|c.s.t|42', op_kind: 'PAUSE_WRITER_JOB', catalog: 'c', schema: 's',
  scope: 'TABLE', full_name: 'c.s.t', target_kind: 'JOB', target_id: '42', status: 'FROZEN', dry_run: false,
  plan_run_id: 'earlier', wave_id: 'w1', prior_pause_status: 'PAUSED', updated_at: '2026-12-09 11:00:00',
  frozen_at: '2026-12-09 10:00:00', prior_run_id: '110', freeze_run_id: '111',
  evidence: { ledger_key: 'PAUSE_WRITER_JOB|c.s.t|42', workspace_id: '11',
    freeze_job_run_id: '301' },
};
const action = {
  action_key: 'RESTART_STREAM|c.s.t|-', catalog: 'c', schema: 's', full_name: 'c.s.t', scope: 'TABLE',
  action_kind: 'RESTART_STREAM', status: 'OPEN', target_kind: 'NONE', target_id: null,
  wave_id: null, updated_at: estate.as_of, phase: 'POST_CONVERT',
};
const ok = (data: unknown[]) => ({ data, error: null, loading: false, warehouseStatus: null });
function render(overrides: Record<string, unknown> = {}, location = '/freeze') {
  const results: Record<string, unknown> = {
    migration_next_actions: ok([estate]), action_queue_open: ok([]), freeze_ledger_open: ok([]), ...overrides,
  };
  query.mockImplementation((key) => results[key] ?? ok([]));
  const html = renderToStaticMarkup(<MemoryRouter initialEntries={[location]}>
    <Routes><Route element={<AppShell />}>
      <Route path="/freeze" element={<FreezePage />} />
      <Route path="*" element={<div>Other page</div>} />
    </Route></Routes>
  </MemoryRouter>);
  expect(trigger).not.toHaveBeenCalled();
  expect(html).not.toMatch(/Freeze applied|Paused right now|Nothing is paused|currently idle|auto-paused|restarts on its own|retry/i);
  return html;
}

beforeEach(() => vi.clearAllMocks());

it('keeps the workload announcement mounted when quiet and excludes the route from the live region', () => {
  expect(render({}, '/runs')).toContain('role="status" aria-atomic="true"></div><div>Other page');
  const name = `c.s.${'long_name'.repeat(24)}`;
  const ledger_key = `PAUSE_WRITER_JOB|${name}|42`;
  const html = render({ freeze_ledger_open: ok([{ ...pause, full_name: name, ledger_key,
    evidence: { ...pause.evidence, ledger_key } }]) }, '/runs');
  expect(html).toMatch(/role="status" aria-atomic="true".*Pause recorded.*<\/div><div>Other page/);
  expect(html).toContain(name);
});

it('keeps an estate-wide notice on other routes without blocking the page', () => {
  for (const url of ['/runs', '/overview?focus=c.other', '/settings']) {
    const html = render({ freeze_ledger_open: ok([pause]) }, url);
    expect(html).toMatch(/role="status".*Pause recorded.*c\.s\.t.*Other page/);
    expect(html).toContain('href="/freeze"');
    expect(html).toContain('2026-12-09 11:00:00');
    expect(html).toContain('/jobs/runs/301?o=11');
  }
});

it('shares the three reads and explains prior pauses, age and limits of restoration', () => {
  const html = render({ freeze_ledger_open: ok([pause]), action_queue_open: ok([action]) });
  expect(query.mock.calls.map(([key]) => key).sort()).toEqual([
    'action_queue_open', 'freeze_ledger_open', 'migration_next_actions',
  ]);
  for (const text of ['Already paused', '3d ago', 'Stale', 'earlier', 'w1', 'Manual', 'Restart not verified',
    'checkpoint', 'full refresh', '07-freeze-bracket', 'confirm_maintenance_workspace', 'Predictive Optimization']) {
    expect(html).toContain(text);
  }
  expect(html).not.toMatch(/\/jobs\/runs\/(110|111|42)/);
});

it('does not substitute a freeze run for pending restoration or tell operators to repeat an uncertain effect', () => {
  const ledger = [{ ...pause, status: 'RESTORE_PENDING', evidence: { ...pause.evidence, restore_job_run_id: '509' } }];
  const html = render({ freeze_ledger_open: ok(ledger) });
  expect(html).toContain('Restore pending');
  expect(html).toContain('/jobs/runs/509?o=11');
  expect(html).not.toContain('/jobs/runs/301');
  expect(html).toContain('original worker');
  expect(html).toContain('Do not repeat');
  expect(html).toContain('recover-an-interrupted-bracket');
});

it('keeps both pending statuses and an independent manual restart request visible across routes', () => {
  const ledger = [{ ...pause, status: 'RESTORE_PENDING' }, {
    ...pause, status: 'FREEZE_PENDING', full_name: 'c.s.second', ledger_key: 'PAUSE_WRITER_JOB|c.s.second|42',
  }];
  const html = render({ freeze_ledger_open: ok(ledger), action_queue_open: ok([{
    ...action, full_name: 'c.s.reader', action_key: 'RESTART_STREAM|c.s.reader|-',
  }]) }, '/runs');
  for (const text of ['Pause pending', 'Restore pending', 'Manual', 'c.s.reader', 'Restart not verified', 'Do not repeat']) {
    expect(html).toContain(text);
  }
});

it('keeps conflicting pending work inspection-only even when one row has a worker ID', () => {
  const html = render({ freeze_ledger_open: ok([pause, { ...pause, status: 'FREEZE_PENDING' }]) }, '/runs');
  expect(html).toContain('Cannot verify workload status');
  expect(html).toContain('Do not repeat');
  expect(html).not.toMatch(/Pause recorded|\/jobs\/runs\//);
});

it('reports each prior schema setting and explains what must remain paused', () => {
  const settings = ['one', 'two'].map((schema) => ({
    ...pause, schema, scope: 'SCHEMA', full_name: null, op_kind: 'DISABLE_PO', target_id: null,
    target_kind: 'NONE', ledger_key: `DISABLE_PO|c.${schema}|-`, evidence: null,
    prior_pause_status: null, prior_po_enabled: schema === 'one',
  }));
  const html = render({ freeze_ledger_open: ok(settings) });
  for (const text of ['c.one', 'c.two', 'Previously on', 'Previously off', 'Keep previously paused',
    '14-day rollback window', 'shared writer', 'fresh restart after rollback']) expect(html).toContain(text);
});

it('keeps available records on malformed reads and distinguishes read errors from ambiguous observations', () => {
  for (const [kind, text] of [['PERMISSION', 'permission'], ['NOT_PROVISIONED', 'not provisioned'], ['SCHEMA_STALE', 'out of date']]) {
    readiness.mockReturnValue(kind);
    const html = render({ freeze_ledger_open: ok([pause]), action_queue_open: { ...ok([]), error: 'private details' } });
    expect(html).toContain('Cannot verify workload status');
    expect(html).toContain('Pause recorded');
    expect(html).toContain(text);
    expect(html).not.toContain('private details');
  }
  const malformed = render({ freeze_ledger_open: ok([pause]), action_queue_open: { ...ok([]), data: {} } });
  expect(malformed).toContain('Cannot verify workload status');
  expect(malformed).toContain('Pause recorded');
  const plan = { scope_catalog: 'c', scope_schema: 's', full_name: 'c.s.t', entity_kind: 0 };
  expect(render({ freeze_plan_for_scope: ok([plan]) }, '/freeze?scope=c.s')).toContain('Cannot verify workload status');
});

it('surfaces published work without rows, and does not treat a missing publication or failed read as empty', () => {
  const reported = { ...estate, disposition: 'REVIEW', next_step_kind: 'blocked', remaining_reasons: ['RECOVERY', 'PENDING_RESTART'] };
  const html = render({ migration_next_actions: ok([reported]) }, '/runs');
  expect(html).toContain('Recovery');
  expect(html).toContain('Restart not verified');
  for (const failures of [
    { migration_next_actions: ok([]) }, { migration_next_actions: ok([estate, estate]) },
    { freeze_ledger_open: { ...ok([pause]), error: 'denied' } },
    { action_queue_open: { ...ok([]), error: 'timeout' } },
  ]) {
    const failed = render(failures);
    expect(failed).toContain('Cannot verify workload status');
    expect(failed).not.toContain('No open workload records');
  }
  expect(render({ action_queue_open: { ...ok([]), loading: true } })).toContain('Checking workload status');
  expect(render({ action_queue_open: { ...ok([]), loading: true, warehouseStatus: 'STARTING' } }))
    .toContain('warehouse');
  expect(render()).toContain('No open workload records');
  expect(render()).toContain('claim');
});

it('separates previews, pending changes, failures and legacy evidence', () => {
  for (const [status, copy] of [['PLANNED', 'Preview only'], ['FREEZE_PENDING', 'Pause pending'],
    ['FAILED', 'Inspect failure'], ['LEGACY_FROZEN', 'Inspect legacy pause'], ['UNKNOWN', 'Unknown']]) {
    const html = render({ freeze_ledger_open: ok([{ ...pause, status, dry_run: status === 'PLANNED' }]) });
    expect(html).toContain(copy);
    expect(html).not.toContain('Pause recorded');
  }
});

it('keeps schema context separate, reports discrepancies, and never overstates an empty plan', () => {
  const plan = { scope_catalog: 'c', scope_schema: 's', full_name: 'c.s.t', entity_kind: 'WRITER_JOB',
    entity_id: '42', entity_name: 'writer', op_kind: 'PAUSE_WRITER_JOB', has_open_freeze_action: true, safety_class: 'SAFE_WINDOW' };
  const html = render({ freeze_plan_for_scope: ok([plan]) }, '/freeze?scope=c.s');
  expect(query).toHaveBeenCalledWith('freeze_plan_for_scope', { scope_catalog: 'c', scope_schema: 's' });
  expect(html).toContain('disagree');
  expect(html).not.toMatch(/\bSafe\b|nothing runs continuously/i);
  expect(render({ freeze_plan_for_scope: ok([]) }, '/freeze?scope=c.s')).not.toMatch(/no-op|no pause needed/i);
});
