import { performance } from 'node:perf_hooks';
import type { ComponentProps, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { Disclosure } from '../../components/Disclosure';
import { OverviewPage } from './OverviewPage';

// One selected pilot, one ready table per schema. Scale the real plan checks
// and the focus picker together, without manufacturing one request per group.
function fixture(groups: number) {
  const plan = 'plan1';
  const waves = Array.from({ length: groups }, (_, i) => ({
    plan_run_id: plan, wave_id: `w${i}`, group_key: `demo.s${i}`, wave_schema: `s${i}`,
    bucket: i === 0 ? 'pilot' : 'normal', schema_count: 1, wave_order: i + 1, wave_state: 'READY',
    total_tables: 1, dry_run_ok: 1, remaining_tables: 1, dropped: 0, claimed: 0, converting: 0,
    rolling_back: 0, blocked: 0, rolled_back: 0, validated: 0, converted: 0, converted_external: 0,
    cleaned: 0, open_post_convert_holding: 0, deferred_post_convert: 0, open_compat: 0, open_reshare: 0,
    optimize_pending: false, membership_complete: true, plan_stale: false, fully_migrated: false,
  }));
  const scopes = waves.map((wave) => ({
    snapshot_id: 'snapshot1', as_of: '2026-12-12T11:00:00.000001Z', plan_run_id: plan,
    scope_key: wave.group_key, scope_status: 'ACTIVE', wave_index: 1, wave_count: 1,
    held_streaming_waves: 0, rolled_back_waves: 0, held_review_tables: 0, held_blocked_tables: 0,
    unplanned_tables: 0, plan_stale_waves: 0, pin_rank: null,
    next_wave_id: wave.wave_id, next_group_key: wave.group_key, next_bucket: wave.bucket,
    next_selector: wave.group_key, next_selector_kind: 'target_schema', remaining_tables: 1,
    disposition: 'ACTIVE', evidence_complete: true, plan_finished: false, resume_needed: false,
    next_step_kind: 'convert', next_job_alias: 'convert', remaining_reasons: '["CONVERT"]',
    pin_applied_scope: null, focus_pins: '[]', needs_streaming_restart: false, needs_reshare: false,
    needs_compat: false, estate_ineligible_tables: 0, estate_migrated_tables: 0, estate_validated_tables: 0,
    estate_converted: 0, estate_blocked_tables: 0, estate_open_pre_convert: 0, schemas_done: 0,
    schemas_in_progress: 0, schemas_blocked: 0, estate_total_tables: 1, estate_total_schemas: 1,
    estate_discovered_tables: 1, estate_remaining_tables: 1,
  }));
  return {
    migration_next_actions: [{ ...scopes[0], scope_key: '*', estate_total_tables: groups,
      estate_discovered_tables: groups, estate_remaining_tables: groups, estate_total_schemas: groups }],
    estate_discovery: [{ tables_discovered: groups, schemas_discovered: groups, last_assessed_at: null }],
    coverage_report: [], current_plan: [{ plan_run_id: plan }], wave_plan_status: waves,
    blocked_and_review: [], freeze_ledger_open: [], migration_next_actions_by_scope: scopes,
    team_pins: [{ focus_pins: '[]' }],
    workstream_counts: [{ streaming: 0, external_writer: 0, path_access: 0, compat_mode: 0, below_floor: 0, ownership: 0 }],
  };
}

const mock = vi.hoisted(() => {
  const rows: Record<string, unknown[]> = {};
  const calls: [string, Record<string, unknown>][] = [];
  return { rows, calls, fetch: vi.fn(), trigger: vi.fn(), preflight: vi.fn() };
});
vi.mock('../../context/CatalogProvider', () => ({
  useCatalog: () => ({ catalog: 'control', schema: 'test', refreshToken: 'initial' }),
}));
vi.mock('../../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({ runs: [], isActive: () => false }) }));
vi.mock('../../hooks/useJobTrigger', () => ({
  useJobTrigger: () => ({ trigger: mock.trigger, phase: { status: 'idle' } }),
}));
vi.mock('../../hooks/useConvertPreflight', () => ({ useConvertPreflight: mock.preflight }));

// Keep useMigrationQuery (including the real SQL markers and scope defaults),
// OverviewEvidence, the recommendation and the closed conversion dialog real.
vi.mock('@databricks/appkit-ui/react', () => {
  const slot = ({ children }: { children: ReactNode }) => children;
  return {
    useAnalyticsQuery: (key: string, params: Record<string, unknown>) => {
      mock.calls.push([key, params]);
      return { data: mock.rows[key] ?? [], error: null, loading: false, warehouseStatus: null };
    },
    Button: ({ children, asChild, disabled, type }: ComponentProps<'button'> & { asChild?: boolean }) =>
      asChild ? children : <button type={type} disabled={disabled}>{children}</button>,
    AlertDialog: slot, AlertDialogTrigger: slot, Card: slot, CardHeader: slot, CardTitle: slot,
    CardDescription: slot, CardContent: slot, Badge: slot, Tooltip: slot, TooltipTrigger: slot,
    TooltipContent: () => null, Popover: slot, PopoverTrigger: slot, PopoverContent: () => null,
    Command: slot, CommandInput: slot, CommandList: slot, CommandItem: slot, CommandEmpty: slot, CommandGroup: slot,
    Label: slot, Input: () => null, cn: (...values: string[]) => values.filter(Boolean).join(' '),
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  expect(mock.fetch).not.toHaveBeenCalled();
  expect(mock.trigger).not.toHaveBeenCalled();
  expect(mock.preflight).not.toHaveBeenCalled();
});

function render() {
  mock.calls = [];
  const start = performance.now();
  const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/overview']}><OverviewPage /></MemoryRouter>);
  const elapsed = performance.now() - start;
  const face = html.split('<details')[0];
  expect(face).toContain('demo.s0');
  expect(face).toContain('VACUUM window across all clients');
  expect(face).toContain('Rollback requires proof');
  expect(face).toContain('<button type="button">Review conversion of 1 table</button>');
  expect(html.match(/Review conversion of/g)).toHaveLength(1);
  return elapsed;
}

it.each([1, 30, 300])('renders the review without any detail reads or launches for %i groups', (groups) => {
  vi.stubGlobal('fetch', mock.fetch);
  mock.rows = fixture(groups);
  const measure = process.env.MTM_MEASURE_OVERVIEW === '1';
  if (measure) {
    render();
    render();
  }
  const samples = Array.from({ length: measure ? 11 : 1 }, render);
  const unique = new Set(mock.calls.map((pair) => JSON.stringify(pair)));
  if (measure) {
    console.info(JSON.stringify({ groups, samplesMs: samples.map((ms) => Number(ms.toFixed(3))),
      medianMs: Number([...samples].sort((a, b) => a - b)[5].toFixed(3)), warehouseWaitMs: 0,
      calls: mock.calls.length, unique: unique.size, queries: mock.calls }));
  }

  const marker = (value: string) => ({ __sql_type: 'STRING', value });
  const base = { catalog: marker('control'), schema: marker('test'), refresh_token: marker('initial') };
  const scoped = { ...base, scope_catalog: marker(''), scope_schema: marker('') };
  expect(unique.size).toBe(9);
  expect(mock.calls).toHaveLength(9);
  expect(mock.calls).toEqual(expect.arrayContaining([
    ['migration_next_actions', base], ['estate_discovery', base], ['coverage_report', base],
    ['current_plan', base], ['wave_plan_status', scoped], ['blocked_and_review', scoped],
    ['freeze_ledger_open', base], ['migration_next_actions_by_scope', base], ['team_pins', base],
  ]));
});

it('keeps the shared-job warning outside the optional workstream counts', () => {
  vi.stubGlobal('fetch', mock.fetch);
  mock.rows = fixture(1);
  const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/overview']}><OverviewPage /></MemoryRouter>);
  expect(html).toMatch(/Shared jobs can affect several groups\.[\s\S]*?<details data-layer="workstreams"/);
  expect(html).not.toContain('href="/workstreams/streaming');
});

it('renders closed content by default but mounts lazy children only when initially open', () => {
  const Probe = vi.fn(() => 'secondary evidence');
  const panel = (options: { lazy?: boolean; defaultOpen?: boolean }) =>
    renderToStaticMarkup(<Disclosure title="Evidence" layer="probe" {...options}><Probe /></Disclosure>);
  const closed = panel({ lazy: true });
  expect(closed).toMatch(/<summary\b[^>]*>.*Evidence/);
  expect(closed).not.toMatch(/\sopen=|secondary evidence/);
  expect(Probe).not.toHaveBeenCalled();
  expect(panel({})).toContain('secondary evidence');
  expect(panel({ lazy: true, defaultOpen: true })).toMatch(/<details\b[^>]*\sopen=.*secondary evidence/);
  expect(Probe).toHaveBeenCalledTimes(2);
});
