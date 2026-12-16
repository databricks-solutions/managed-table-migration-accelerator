import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, it, vi } from 'vitest';
import { OverviewEvidence, PublishedWork } from './OverviewEvidence';

const query = vi.hoisted(() => vi.fn<(key: string) => unknown>());
const submit = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/useMigrationQuery', () => ({ useMigrationQuery: query }));
vi.mock('../../context/CatalogProvider', () => ({ useCatalog: () => ({ bumpRefresh: vi.fn() }) }));
vi.mock('../../hooks/useJobTrigger', () => ({ useJobTrigger: () => ({ trigger: submit }) }));
vi.mock('../../components/DataSurface', () => ({
  DataSurface: ({ result }: { result: { error: string | null } }) => result.error ? 'Check access' : 'Loading',
}));
vi.mock('../../components/RederiveAction', () => ({
  RederiveAction: ({ copy }: { copy: { label: string } }) => <button onClick={submit}>{copy.label}</button>,
}));
vi.mock('@databricks/appkit-ui/react', () => ({ Button: 'button' }));

const inventory = { tables_discovered: 4, schemas_discovered: 1, last_assessed_at: null };
const held = {
  scope_key: '*', plan_run_id: null, next_step_kind: 'blocked', next_job_alias: null,
  as_of: '2026-12-10T10:00:00.123456Z', snapshot_id: 's', evidence_complete: true,
  disposition: 'REVIEW', remaining_reasons: '["HELD"]', plan_finished: false, resume_needed: false,
  next_wave_id: null, next_bucket: null, next_selector_kind: null, next_selector: null, next_group_key: null,
  focus_pins: null, pin_applied_scope: null, remaining_tables: 0, needs_streaming_restart: false,
  needs_reshare: false, needs_compat: false, estate_discovered_tables: 4, estate_ineligible_tables: 4,
  estate_total_schemas: 0, estate_total_tables: 0, estate_migrated_tables: 0, estate_validated_tables: 0,
  estate_remaining_tables: 0, estate_blocked_tables: 0, estate_converted: 0, estate_open_pre_convert: 0,
  schemas_done: 0, schemas_in_progress: 0, schemas_blocked: 0,
};
const scoped = {
  ...held, scope_key: 'c.s', scope_status: 'BLOCKED', pin_rank: null, wave_count: 0, wave_index: null,
  held_review_tables: 4, held_blocked_tables: 0, held_streaming_waves: 0, rolled_back_waves: 0,
  unplanned_tables: 0, plan_stale_waves: 0,
};
const ok = (data: unknown) => ({ data, loading: false, error: null, warehouseStatus: null });
const base = {
  migration_next_actions: ok([held]), estate_discovery: ok([inventory]), coverage_report: ok([]),
  blocked_and_review: ok([1, 2, 3, 4].map((i) => ({ full_name: `c.s.t${i}`, eligibility: 'NEEDS_REVIEW' }))),
  freeze_ledger_open: ok([]), migration_next_actions_by_scope: ok([scoped]),
};
function render(overrides: Record<string, unknown> = {}, url = '/overview') {
  const results: Record<string, unknown> = { ...base, ...overrides };
  query.mockImplementation((key) => results[key] ?? ok([]));
  return renderToStaticMarkup(<MemoryRouter initialEntries={[url]}>
    <OverviewEvidence>{(evidence) => <>
      <span>{evidence.decision.disposition}:{evidence.row.scope_key}</span>
      <span>{evidence.row.next_step_kind}:{evidence.row.next_wave_id}</span>
      <PublishedWork evidence={evidence} />
    </>}</OverviewEvidence>
  </MemoryRouter>);
}

beforeEach(() => vi.clearAllMocks());

it('accepts held-only work without requesting a non-existent plan', () => {
  expect(render()).toContain('REVIEW:*');
  expect(render()).toContain('Review held tables');
  expect(query.mock.calls.map(([key]) => key)).not.toContain('current_plan');
  expect(submit).not.toHaveBeenCalled();
});

it('accepts AppKit-decoded JSON string cells but does not coerce invalid reason items', () => {
  const resolved = { migration_next_actions: ok([{ ...held, remaining_reasons: ['HELD'] }]),
    migration_next_actions_by_scope: ok([{ ...scoped, remaining_reasons: ['HELD'] }]) };
  expect(render(resolved, '/overview?focus=c.s')).toContain('REVIEW:c.s');
  expect(render({ migration_next_actions: ok([{ ...held, remaining_reasons: [['HELD']] }]) })).toContain('Refresh status');
});

it('shows a finished plan with held tables and a separate deferred item, never estate completion', () => {
  const row = { ...held, plan_run_id: 'p', plan_finished: true, estate_total_tables: 1,
    estate_discovered_tables: 5, estate_total_schemas: 1, estate_migrated_tables: 1, estate_validated_tables: 1 };
  const wave = {
    plan_run_id: 'p', wave_id: 'w', group_key: 'c.s', bucket: 'pilot', membership_complete: true, plan_stale: false,
    fully_migrated: true, optimize_pending: false, wave_state: 'DONE', total_tables: 1, remaining_tables: 0,
    converted: 0, validated: 1, cleaned: 0, converted_external: 0, open_post_convert_holding: 0, open_compat: 0,
    open_reshare: 0, blocked: 0, claimed: 0, converting: 0, rolling_back: 0, rolled_back: 0, deferred_post_convert: 1,
  };
  const result = render({ migration_next_actions: ok([row]), current_plan: ok([{ plan_run_id: 'p' }]),
    estate_discovery: ok([{ ...inventory, tables_discovered: 5 }]), wave_plan_status: ok([wave]) });
  expect(result).toContain('Plan finished · 4 tables still held');
  expect(result).toContain('1 deferred');
  expect(result).not.toContain('Migration finished');
});

it('surfaces all reasons, with recovery and workload restoration first', () => {
  const remaining_reasons = '["HELD","RECOVERY","PENDING_RESTART","STREAMING","OPTIMIZE"]';
  const result = render({ migration_next_actions: ok([{ ...held, remaining_reasons }]) });
  expect(result).toContain('Review outstanding work');
  expect(result).toMatch(/Interrupted operation.*Workload restoration.*Held tables.*Streaming tables.*Optimization/);
  expect(submit).not.toHaveBeenCalled();
});

it('renders the started wave ahead of a waiting pin and refuses a conflicting focused rank', () => {
  const row = { ...held, plan_run_id: 'p', disposition: 'ACTIVE', next_step_kind: 'validate', next_job_alias: 'validate',
    remaining_reasons: '["VALIDATION","HELD"]', next_wave_id: 'w2', next_group_key: 'c.s', next_selector: 'c.s',
    next_selector_kind: 'target_schema', next_bucket: 'normal', estate_total_tables: 1, estate_discovered_tables: 5,
    estate_migrated_tables: 1, estate_converted: 1, estate_total_schemas: 1, focus_pins: [
      { scope_key: 'c.other', rank: 1, status: 'waiting' }, { scope_key: 'c.s', rank: 2, status: 'in_flight' },
    ] };
  const wave = { plan_run_id: 'p', wave_id: 'w2', group_key: 'c.s', bucket: 'normal', membership_complete: true,
    plan_stale: false, fully_migrated: false, optimize_pending: false, wave_state: 'IN_PROGRESS', total_tables: 1,
    remaining_tables: 0, converted: 1, validated: 0, cleaned: 0, converted_external: 0, open_post_convert_holding: 0,
    open_compat: 0, open_reshare: 0, blocked: 0, claimed: 0, converting: 0, rolling_back: 0, rolled_back: 0,
    deferred_post_convert: 0 };
  const scope = { ...scoped, ...row, focus_pins: null, scope_key: 'c.s', scope_status: 'ACTIVE',
    pin_rank: 2, wave_index: 1, wave_count: 1 };
  const result = { migration_next_actions: ok([row]), current_plan: ok([{ plan_run_id: 'p' }]),
    estate_discovery: ok([{ ...inventory, tables_discovered: 5 }]), wave_plan_status: ok([wave]),
    migration_next_actions_by_scope: ok([scope]) };
  expect(render(result)).toContain('validate:w2');
  expect(render(result, '/overview?focus=c.s')).toContain('validate:w2');
  const linked = render(result, '/overview?focus=c.s&fromPlan=old&fromWave=first&fromFocus=c.src&table=c.s.t1');
  expect(linked).toContain('validate:w2');
  expect(linked).toContain('href="/blocked?fromPlan=old&amp;fromWave=first&amp;fromFocus=c.src&amp;table=c.s.t1"');
  expect(render({ ...result, migration_next_actions_by_scope: ok([{ ...scope, pin_rank: 1 }]) },
    '/overview?focus=c.s')).not.toContain('validate:w2');
  expect(submit).not.toHaveBeenCalled();
});

it('never shows a stale or failed read as permission to act', () => {
  expect(render({ coverage_report: { ...ok([]), error: 'denied' } })).toContain('Check access');
  expect(render({ freeze_ledger_open: { ...ok([]), loading: true } })).toContain('Loading');
  expect(render({ blocked_and_review: ok([]) })).toContain('Refresh status');
  expect(render({ migration_next_actions: ok([{ ...held, plan_run_id: 'p' }]),
    current_plan: { ...ok([{ plan_run_id: 'p' }]), error: 'mixed plan' } })).toContain('Check access');
});

it('does not promise that recomputing repairs inconsistent evidence', () => {
  const html = render({
    migration_next_actions: ok([]),
    estate_discovery: ok([{ ...inventory, tables_discovered: 1 }]),
  });
  expect(html).toContain('The inventory contains 1 table.');
  expect(html).toMatch(/records may disagree.*migration owner/i);
  expect(html).not.toContain('Migration finished');
  expect(submit).not.toHaveBeenCalled();
});

it('keeps read-only refresh separate from an explicit recompute after profiling', () => {
  for (const result of [render({ migration_next_actions: ok([]) }), render({
    migration_next_actions: ok([]), estate_discovery: ok([{ ...inventory, tables_discovered: 0, schemas_discovered: 0 }]),
    coverage_report: ok([{ finished_at: held.as_of, latest_run_id: 'p', system_information_schema_ok: true,
      catalog_filter: 'c', schema_filter: 's', tables_discovered_latest_run: 0 }]),
  })]) {
    expect(result).toContain('Refresh status');
    expect(result).toContain('Recompute recommendation');
    expect(result).toContain('A scan alone does not publish a recommendation.');
    expect(result).toContain('If a refresh still shows no recommendation, use Recompute recommendation.');
    expect(result).not.toMatch(/Run the profiler|Plan the waves|FINISHED/);
  }
  expect(submit).not.toHaveBeenCalled();
});

it('renders only an exact focused publication, never falls back to the estate', () => {
  const url = '/overview?focus=c.s';
  expect(render({}, url)).toContain('REVIEW:c.s');
  for (const rows of [[], [scoped, scoped], [{ ...scoped, snapshot_id: 'old' }]]) {
    expect(render({ migration_next_actions_by_scope: ok(rows) }, url)).toContain('Refresh status');
  }
  expect(render({}, `${url}&focus=c.s`)).toContain('Refresh status');
});
