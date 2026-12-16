import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkloadNotice } from '../components/WorkloadNotice';
import { waveFixture } from '../lib/reviewWave.testutil';
import { heldTableCount } from '../pages/blocked/attention.pure';
import { BulkConvertPage } from '../pages/bulk/BulkConvertPage';
import { batchFixture } from '../pages/bulk/batchReview.testutil';
import { fixture } from '../pages/convert/rollback.testutil';
import { GuidedProgress } from '../pages/overview/GuidedSummary';
import { OverviewEvidence, PublishedWork } from '../pages/overview/OverviewEvidence';
import { guidedConvertScope, matchesWaveLink, reviewCount } from '../pages/overview/guidedConvertScope.pure';
import { runDisplay } from '../pages/runs/runReceipt.pure';
import { SetupHandoff } from '../pages/settings/SetupHandoff';
import { checkSnapshot, setupPublication, type SetupRead } from '../pages/settings/handoff.pure';
import { workloadNotice } from '../pages/workstreams/restartEvidence.pure';

const query = vi.hoisted(() => vi.fn<(key: string) => unknown>());
vi.mock('../hooks/useMigrationQuery', () => ({ useMigrationQuery: query }));
vi.mock('../context/CatalogProvider', () => ({ useCatalog: () => ({ catalog: 'test', schema: 'control' }) }));
vi.mock('../components/RederiveAction', () => ({ RederiveAction: () => null }));
vi.mock('../components/SectionHeader', () => ({ SectionHeader: () => null }));
vi.mock('../components/DataSurface', () => ({
  DataSurface: ({ result, children }: { result: SetupRead; children: (data: unknown) => ReactNode }) => children(result.data),
}));
vi.mock('../pages/bulk/BatchCard', () => ({
  BatchCard: () => { throw Error('Serial starts must not mount a batch card'); },
}));
vi.mock('@databricks/appkit-ui/react', () => ({ Button: 'button', Card: 'article', CardContent: 'div', Badge: 'span' }));

const http = vi.fn();
beforeEach(() => { vi.stubGlobal('fetch', http); });
afterEach(() => {
  vi.unstubAllGlobals();
  expect(http).not.toHaveBeenCalled();
  vi.resetAllMocks();
});

const cases = fixture<{ id: string; inputs: Record<string, unknown>; reason: string; decision: string }[]>('hardening_cases');
const scenario = (id: string) => cases.find((entry) => entry.id === id)!;
const [pilot] = waveFixture().summaries;
const group = { ...pilot, open_post_convert_holding: 0, deferred_post_convert: 0, open_reshare: 0,
  open_compat: 0, optimize_pending: false };
const estate = {
  as_of: '2026-12-12T11:00:00.000001Z', snapshot_id: 'one', plan_run_id: 'p', scope_key: '*',
  disposition: 'REVIEW', next_step_kind: 'blocked', next_job_alias: null, remaining_reasons: ['STREAMING'],
  evidence_complete: true, plan_finished: false, resume_needed: false, focus_pins: [], pin_applied_scope: null,
  next_wave_id: null, next_bucket: null, next_group_key: null, next_selector: null, next_selector_kind: null,
  estate_total_tables: 1, estate_discovered_tables: 1, estate_ineligible_tables: 0, estate_migrated_tables: 0,
  estate_validated_tables: 0, estate_remaining_tables: 1, estate_converted: 0, estate_blocked_tables: 0,
  estate_total_schemas: 1, schemas_done: 0, schemas_in_progress: 0, schemas_blocked: 0, estate_open_pre_convert: 0,
  remaining_tables: 0, needs_streaming_restart: false, needs_reshare: false, needs_compat: false,
};
type Row = Record<string, unknown>;
const ok = (data: Row[]): SetupRead => ({ data, loading: false, error: null });

// Same settled reads on both sides of the handoff. Diagnostics and installer
// permissions have their own render tests; this starts with a readable schema.
function project(row: Row, waves: Row[], { held = [], ledger = [], coverage = [] }: {
  held?: Row[]; ledger?: Row[]; coverage?: Row[];
} = {}) {
  const reads: Record<string, SetupRead> = {
    migration_next_actions: ok([row]), blocked_and_review: ok(held), freeze_ledger_open: ok(ledger),
    current_plan: ok([{ plan_run_id: 'p' }]), wave_plan_status: ok(waves), coverage_report: ok(coverage),
    wave_plan_integrity: ok([{ inconsistent_rows: 0 }]), manifest_freshness: ok([{}]), workstream_counts: ok([{}]),
    estate_discovery: ok([{ tables_discovered: row.estate_discovered_tables,
      schemas_discovered: row.estate_discovered_tables ? 1 : 0, last_assessed_at: null }]),
  };
  query.mockClear().mockImplementation((key) => reads[key]);
  const publication = setupPublication(row);
  const setup = renderToStaticMarkup(<MemoryRouter>
    <SetupHandoff issue={checkSnapshot(publication, reads)} hasPlan={!!publication?.plan_run_id}
      disposition={publication?.disposition} identities={{ app: 'app', jobs: 'runner', mixed: false }} />
  </MemoryRouter>);
  const overview = renderToStaticMarkup(<MemoryRouter>
    <OverviewEvidence>{(evidence) => <>
      <GuidedProgress row={evidence.row} /><PublishedWork evidence={evidence} />
    </>}</OverviewEvidence>
  </MemoryRouter>);
  return { setup, overview };
}

it('distinguishes two zero-count installations without inferring an assessment from installation', () => {
  const zero = { ...estate, plan_run_id: null, estate_total_schemas: 0, estate_discovered_tables: 0,
    estate_total_tables: 0, estate_remaining_tables: 0 };
  const first = project({ ...zero, disposition: 'NOT_ASSESSED', remaining_reasons: ['NOT_ASSESSED'],
    next_step_kind: 'replan', next_job_alias: 'profiler' }, []);
  expect(first.setup).toContain('No assessment recorded');
  expect(query).not.toHaveBeenCalledWith('current_plan', {});
  const empty = project({ ...zero, disposition: 'EMPTY', remaining_reasons: [], next_step_kind: 'done' }, [], {
    coverage: [{ finished_at: estate.as_of, latest_run_id: 'scan', system_information_schema_ok: true,
      tables_discovered_latest_run: 0, catalog_filter: 'c', schema_filter: 's' }],
  });
  expect(empty.setup).toContain('The assessment found no active tables');
  expect(query).not.toHaveBeenCalledWith('current_plan', {});
  for (const { setup, overview } of [first, empty]) {
    expect(setup).toContain('Review assessment');
    expect(setup).toContain('href="/overview"');
    expect(overview).not.toMatch(/Migration finished|Refresh status/);
  }
});

it('keeps an inherited plan separate from a single reviewed table and retires a stale deep link', () => {
  const row = { ...estate, disposition: 'ACTIVE', next_step_kind: 'convert', next_job_alias: 'convert',
    next_wave_id: 'w', next_bucket: 'pilot', next_group_key: 'c.s', next_selector: 'c.s', next_selector_kind: 'target_schema',
    remaining_reasons: ['HELD', 'CONVERT'], remaining_tables: 1, estate_discovered_tables: 132, estate_total_tables: 121,
    estate_validated_tables: 2, estate_migrated_tables: 2, estate_ineligible_tables: 11, estate_remaining_tables: 119 };
  const other = { ...group, wave_id: 'sibling', bucket: 'normal', total_tables: '118', remaining_tables: 118, dry_run_ok: 118 };
  const done = { ...group, wave_id: 'previous', total_tables: '2', validated: 2, fully_migrated: true,
    remaining_tables: 0, dry_run_ok: 0, wave_state: 'DONE' };
  const held = Array.from({ length: 11 }, (_, i) => ({ full_name: `c.s.held${i}`, eligibility: 'NEEDS_REVIEW' }));
  const { setup, overview } = project(row, [other, done, group], { held });
  expect(setup).toContain('Continue migration');
  expect(overview).toContain('2 of 121 planned tables migrated · 11 held for review');
  expect(overview).toContain('132 discovered · 2 tables validated · 119 left to convert');
  const link = new URLSearchParams('plan_run_id=p&wave=w');
  expect(matchesWaveLink(link, group)).toBe(true);
  expect(reviewCount(guidedConvertScope(group, 'p', [other, done, group])!)).toBe(1);
  const replacement = { ...group, plan_run_id: String(scenario('S01').inputs.replacement_plan) };
  expect(matchesWaveLink(link, replacement)).toBe(false);
  expect(guidedConvertScope(group, replacement.plan_run_id, [replacement])).toBeNull();
  const stale = project(row, [other, done, replacement], { held });
  expect(stale.setup).toContain('Review migration status');
  expect(stale.overview).toContain('Refresh status');
});

it('does not route a held-only installation with two causes on the same table back through planning', () => {
  const held = ['E01', 'E02'].map((id) => ({
    full_name: 'c.s.t', eligibility: 'NEEDS_REVIEW', blocker_code: scenario(id).reason,
  }));
  expect(heldTableCount(held)).toBe(1);
  const { overview } = project({ ...estate, plan_run_id: null, estate_total_schemas: 0, estate_total_tables: 0,
    estate_remaining_tables: 0, estate_ineligible_tables: 1, remaining_reasons: ['HELD'] }, [], { held });
  expect(overview).toContain('Review held tables');
  expect(overview).toContain('href="/blocked"');
  expect(overview).not.toMatch(/Review planning|Migration finished/);
  expect(query).not.toHaveBeenCalledWith('current_plan', {});
});

it('D01: a held stream becomes an interruption, not a fresh start, after reopening with an old pause', () => {
  const stream = { ...group, bucket: 'streaming' };
  const held = project(estate, [stream]);
  expect(held.overview).toContain('Review streaming tables');
  expect(held.overview).toContain('/workstreams/streaming');
  const d01 = scenario('D01');
  const row = { ...estate, disposition: d01.decision, remaining_reasons: [d01.reason, 'PENDING_RESTART'] };
  const target = { catalog: 'c', schema: 's', full_name: 'c.s.t', scope: 'TABLE', target_kind: 'JOB',
    target_id: '42', updated_at: estate.as_of };
  const ledger = [{ ...target, plan_run_id: 'older', wave_id: 'w', frozen_at: '2026-12-08 10:00:00',
    op_kind: 'STOP_STREAM_JOB', ledger_key: 'STOP_STREAM_JOB|c.s.t|42', status: 'FROZEN', dry_run: false }];
  const actions = [{ ...target, action_kind: 'RESTART_STREAM', action_key: 'RESTART_STREAM|c.s.t|42',
    status: 'OPEN', wave_id: null }];
  const { overview } = project(row, [{ ...stream, dry_run_ok: 0, ...d01.inputs }], { ledger });
  expect(overview).toMatch(/Inspect original operation.*\/freeze/);
  expect(overview).not.toMatch(/Review streaming tables|Migration finished|Resume/);
  expect(workloadNotice(row, { ledger, actions, now: Date.parse(row.as_of) })).toMatchObject({
    state: 'observed', recovery: true, pendingRestart: true,
    records: [{ scope: 'c.s.t', plan: 'older', wave: 'w', display: 'pause-recorded', stale: true }],
    actions: [{ scope: 'c.s.t', kind: 'RESTART_STREAM' }],
  });
  expect(runDisplay({ jobs: 'SUCCESS', currentState: 'CONVERTING' }))
    .toMatchObject({ operation: 'UNKNOWN', validation: 'UNKNOWN', restartVerified: false, canRetry: false });
});

it('preserves explicit deferral on a finished plan without counting external conversion as validation', () => {
  const row = { ...estate, plan_finished: true, disposition: 'FINISHED', next_step_kind: 'done',
    remaining_reasons: [], estate_remaining_tables: 0, estate_migrated_tables: 1, schemas_done: 1 };
  const done = { ...group, wave_state: 'DONE', converted_external: 1, dry_run_ok: 0, fully_migrated: true,
    remaining_tables: 0, deferred_post_convert: 1 };
  const { overview } = project(row, [done]);
  expect(overview).toContain('Migration finished');
  expect(overview).toContain('0 tables validated');
  expect(overview).toMatch(/1 deferred.*\/runbook/);
  expect(project(row, [{ ...done, optimize_pending: true }]).overview).not.toContain('Migration finished');
});

it('W03: keeps the recorded schema pause separate from the missing one on another route', () => {
  const { ledger, missing } = scenario('W03').inputs as { ledger: Row; missing: string[] };
  const [catalog, schema] = missing[0].split('.');
  const reads: Record<string, SetupRead> = {
    migration_next_actions: ok([{ ...estate, remaining_reasons: ['BLOCKED'] }]),
    freeze_ledger_open: ok([{ ...ledger, full_name: null, updated_at: estate.as_of }]),
    action_queue_open: ok([{ catalog, schema, scope: 'SCHEMA', full_name: null, target_kind: 'NONE', target_id: null,
      action_kind: 'FREEZE_COMPACTION', action_key: `FREEZE_COMPACTION|${catalog}.${schema}|-`,
      status: 'OPEN', updated_at: estate.as_of }]),
  };
  query.mockImplementation((key) => reads[key]);
  const render = () => renderToStaticMarkup(<MemoryRouter initialEntries={['/runs']}>
    <WorkloadNotice><main>Activity</main></WorkloadNotice>
  </MemoryRouter>);
  // A missing projection is not a schema-wide row with two explicit SQL nulls.
  const incomplete = render();
  expect(incomplete).toContain('Cannot verify workload status');
  expect(incomplete).not.toContain('Pause recorded');
  reads.freeze_ledger_open = ok([{ ...ledger, full_name: null, plan_run_id: null, wave_id: null, updated_at: estate.as_of }]);
  query.mockClear();
  const html = render();
  expect(html).toMatch(/Pause recorded.*<code>c\.a<\/code>.*1 open workload action.*<code>c\.b<\/code>/);
  expect(html).toContain('href="/freeze"');
  expect(html).not.toMatch(/<button|Cannot verify workload status/);
  expect(query.mock.calls.map(([key]) => key).sort()).toEqual(['action_queue_open', 'freeze_ledger_open', 'migration_next_actions']);
});

it('W04: consumes separate published singletons for a shared job plus a serial streaming start', () => {
  const conflict = scenario('W04');
  const waves = conflict.inputs.waves as { plan_run_id: string; wave_id: string; bucket: string; schema: string }[];
  const [template] = batchFixture().rows;
  const serial = [...waves, { plan_run_id: 'p', wave_id: 'w3', bucket: 'streaming', schema: 'streams' }]
    .map((wave, i) => ({ ...template, ...wave, group_key: `c.${wave.schema}`, batch_id: `b${i + 1}`,
      batch_order: i + 1, wave_order: i + 1, group_count: 3, plan_wave_count: 3, parallel_degree: 1,
      blocked_from_parallel: true, batch_recommended: false, batch_started: false, batch_rollup: 'READY',
      batch_remaining_reasons: '', batch_open_freeze: 0, batch_explicit_start: wave.bucket === 'streaming',
      conflict_reason: wave.bucket === 'streaming' ? 'streaming_isolated' : conflict.reason }));
  query.mockImplementation((key) => ok(key === 'current_plan' ? [{ plan_run_id: 'p' }] : serial));
  const html = renderToStaticMarkup(<MemoryRouter><BulkConvertPage /></MemoryRouter>);
  expect(html).toMatch(/No parallel-safe batches.*\/waves.*Serial waves.*3 waves/);
  expect(html).not.toContain('Review conversion');
  expect(query.mock.calls).toStrictEqual([['current_plan', {}], ['wave_parallel_groups', {}]]);
});
