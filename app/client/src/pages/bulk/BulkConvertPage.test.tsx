import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import type { JobTriggerDialogProps } from '../../components/JobTriggerDialog';
import { batchFixture } from './batchReview.testutil';
import { BatchConsent } from './BatchReviewDialog';
import { batchReviewTarget, readBatchReview } from './batchReview.pure';
import { BulkConvertPage } from './BulkConvertPage';

const query = vi.hoisted(() => vi.fn<(key: string) => unknown>());
const active = vi.hoisted(() => vi.fn(() => false));
const runs = vi.hoisted(() => vi.fn((): object[] => []));
const dryRun = vi.hoisted(() => vi.fn<(props: JobTriggerDialogProps) => void>());
const request = vi.fn();
vi.mock('../../hooks/useMigrationQuery', () => ({ useMigrationQuery: query }));
// Rendering cannot construct a launch. The submission suite uses the real builder and hook.
vi.mock('../../lib/reviewedLaunch.pure', () => ({
  batchParams: () => { throw new Error('Consent cannot be inferred during render'); },
}));
vi.mock('../../context/CatalogProvider', () => ({ useCatalog: () => ({ refreshToken: '1', catalog: 'c', schema: 's', user: null }) }));
vi.mock('../../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({ runs: runs(), isActive: active }) }));
vi.mock('../../components/SectionHeader', () => ({ SectionHeader: () => null }));
vi.mock('../../components/Stepper', () => ({ Stepper: () => null }));
vi.mock('../../components/FinishStepCta', () => ({ FinishStepCta: () => null }));
vi.mock('../../components/JobTriggerDialog', () => ({
  JobTriggerDialog: (props: JobTriggerDialogProps) => {
    if (props.triggerDisabled) return null;
    if (props.alias === 'dry_run') dryRun(props);
    return <span>{props.alias}:{JSON.stringify(props.params)}</span>;
  },
}));
vi.mock('../../components/DataSurface', () => ({
  DataSurface: ({ result, children }: { result: { loading: boolean; error: string | null; data: unknown[] }; children: (rows: unknown[]) => ReactNode }) =>
    result.loading || result.error || !result.data.length ? 'Read unavailable' : children(result.data),
}));
vi.mock('@databricks/appkit-ui/react', () => ({
  Badge: 'span', Card: 'div', CardHeader: 'div', CardTitle: 'h2', CardContent: 'div', CardDescription: 'div',
  AlertDialog: ({ children }: { children: ReactNode }) => children,
  AlertDialogTrigger: ({ children }: { children: ReactNode }) => children,
  AlertDialogContent: () => null, AlertDialogFooter: 'div', AlertDialogCancel: 'button',
  Button: 'button', Label: 'label', Input: 'input',
  Checkbox: ({ id, checked }: { id: string; checked: boolean }) => <input type="checkbox" id={id} checked={checked} readOnly />,
}));

const ok = (data: unknown[]) => ({ loading: false, error: null, data });
function render(rows = batchFixture().rows, plan = {}) {
  vi.stubGlobal('fetch', request);
  query.mockImplementation((key) => key === 'current_plan' ? { ...ok([{ plan_run_id: 'p1' }]), ...plan } : ok(rows));
  return renderToStaticMarkup(<MemoryRouter><BulkConvertPage /></MemoryRouter>);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('displays the proposed review without preloading details, offering resume, or mixing ledger reads', () => {
  const html = render();
  expect(html).toContain('Review conversion of 1 table');
  expect(html).toContain('Inspect individual wave checks');
  expect(html).toContain('1 deferred');
  expect(html).toContain('Workload restart or restore is outstanding.');
  expect(html).toMatch(/estimated table switch.*workloads may stay paused longer/i);
  expect(html).not.toMatch(/≤.*downtime/);
  expect(html).toMatch(/check marks.*not.*verification/i);
  expect(html).not.toMatch(/resume|bulk_convert:/i);
  expect(query.mock.calls.map(([key]) => key)).toEqual(['current_plan', 'wave_parallel_groups']);
  expect(request).not.toHaveBeenCalled();
});

it('separates planned wave capacity from the tables and waves still targeted for conversion', () => {
  const { rows } = batchFixture();
  const html = render(rows);
  expect(html).toContain('Planned capacity: Up to 2 waves in parallel');
  expect(html).toContain('Batch plan: 2 tables');
  expect(html).toContain('Remaining to convert: 1 table in 1 wave');
  expect(html).toContain('Review conversion of 1 table');

  // A partially converted wave still has targets even though it isn't READY.
  const partial = render([rows[0], { ...rows[1], wave_state: 'IN_PROGRESS', fully_migrated: false,
    table_count: '3', total_tables: '3', dry_run_ok: '2' }]);
  expect(partial).toContain('Batch plan: 4 tables');
  expect(partial).toContain('Remaining to convert: 3 tables in 2 waves');
  expect(partial).toContain('Review conversion of 3 tables');
  expect(request).not.toHaveBeenCalled();
});

it('shows each mixed warehouse recommendation without suggesting a single batch size', () => {
  const { rows } = batchFixture();
  const sized = rows.map((r, i) => ({ ...r, recommended_warehouse: i ? 'Large' : 'Small' }));
  const html = render(sized);
  expect(html).toContain('Warehouse size varies by wave');
  expect(html).toContain('c.s1 (w1): Small');
  expect(html).toContain('c.s2 (w2): Large');
  expect(html).not.toContain('Suggested warehouse:');
  expect(render()).toContain('Warehouse size not reported');
  expect(render(sized.map((r) => ({ ...r, recommended_warehouse: 'Large' })))).toContain('Suggested warehouse: Large');
});

it('keeps known sizes visible and marks only the missing wave as unreported', () => {
  const { rows } = batchFixture();
  const html = render(rows.map((r, i) => ({ ...r, recommended_warehouse: i ? ' Medium ' : '  ' })));
  expect(html).toContain('Warehouse size missing for some waves');
  expect(html).toContain('c.s1 (w1): not reported');
  expect(html).toContain('c.s2 (w2): Medium');
  expect(html).not.toContain('Suggested warehouse:');
  expect(html).toContain('Review conversion of 1 table');
  expect(request).not.toHaveBeenCalled();
});

it('still identifies mixed sizes when a third wave has no sizing advice', () => {
  const { rows } = batchFixture();
  const sizes = ['Small', 'Large', null];
  const html = render([...rows, { ...rows[1], wave_id: 'w3', group_key: 'c.s3', wave_order: 3 }]
    .map((r, i) => ({ ...r, group_count: 3, plan_wave_count: 3, parallel_degree: 3, recommended_warehouse: sizes[i] })));
  expect(html).toContain('Warehouse size varies by wave');
  expect(html).toContain('c.s1 (w1): Small');
  expect(html).toContain('c.s2 (w2): Large');
  expect(html).toContain('c.s3 (w3): not reported');
});

it('shows the reviewed names, exclusions, obligations and four independent, unchecked acknowledgements', () => {
  const { rows, rollup, response } = batchFixture();
  const review = readBatchReview(batchReviewTarget(rollup, rows, 'p1')!, response)!;
  const html = renderToStaticMarkup(<BatchConsent review={review} onConfirm={vi.fn()} />);
  expect(html).toContain('1 table to convert · 2 reviewed · 2 waves');
  expect(html).toMatch(/<ul[^>]*aria-label="Reviewed tables"[^>]*tabindex="0".*type="checkbox".*Cancel.*disabled="">Convert/i);
  expect(html).toMatch(/c\.s1\.café.*Convert.*c\.s2\.café.*Excluded/);
  expect(html).toContain('1 deferred');
  expect(html).toContain('external readers');
  expect(html).toContain('Writer schedule (advisory): UNKNOWN');
  expect(html).toMatch(/all clients.*VACUUM.*120 minutes.*active or scheduled through conversion/);
  expect(html).toContain('does not authorize VACUUM');
  expect(html).toContain('Type b1 to confirm');
  expect(html.match(/type="checkbox"/g)).toHaveLength(4);
  expect(html).not.toMatch(/ checked=|resume/i);
  expect(html).toMatch(/disabled="">Convert 1 table/);
});

it('keeps the batch unavailable during another conversion', () => {
  runs.mockReturnValue([{ alias: 'convert', run_id: 9 }]);
  expect(render()).not.toContain('Review conversion of');
  runs.mockReturnValue([]);
  active.mockReturnValue(true);
  expect(render()).not.toContain('Review conversion of');
  expect(request).not.toHaveBeenCalled();
});

it('does not offer the action on a cached failed, loading, duplicated, mixed, stale or clipped plan', () => {
  const { rows } = batchFixture();
  const data = [{ plan_run_id: 'p1' }];
  for (const plan of [{ loading: true }, { error: 'denied' }, { data: [...data, ...data] }, { data: [] }])
    expect(render(rows, plan)).not.toMatch(/Review conversion of|bulk_convert:/);
  for (const invalid of [rows.slice(0, 1), [...rows, { ...rows[0], plan_run_id: 'p2' }], rows.map((r) => ({ ...r, plan_run_id: 'p2' }))])
    expect(render(invalid)).not.toMatch(/Review conversion of|bulk_convert:|Suggested batch|Recommended next/);
  expect(request).not.toHaveBeenCalled();
});

it('keeps interruptions inspect-only, serial starts isolated and serial validation available', () => {
  const { rows } = batchFixture();
  const interrupted = rows.map((r) => ({ ...r, batch_recommended: false, batch_disposition: 'REVIEW',
    batch_remaining_reasons: 'Inspect the original run.', batch_next_step: null, converting: 1, batch_rollup: 'BLOCKED' }));
  expect(render(interrupted)).toContain('Inspect the original run.');
  expect(render(interrupted)).not.toMatch(/Remaining to convert:|Review conversion of|bulk_convert:/);
  const serial = { ...rows[0], bucket: 'streaming', blocked_from_parallel: true, parallel_degree: 1,
    group_count: 1, plan_wave_count: 1, batch_explicit_start: true, batch_recommended: false };
  expect(render([serial])).toContain('Serial waves');
  expect(render([serial])).not.toMatch(/Review conversion of|bulk_convert:/);
  const validate = { ...serial, table_count: 2, total_tables: 2, dry_run_ok: 0, converted: 2, batch_next_step: 'bulk_validate',
    wave_state: 'IN_PROGRESS', batch_explicit_start: false, batch_recommended: true };
  const html = render([validate]);
  expect(html).toMatch(/c\.s1.*bulk_validate:/);
  expect(html).toContain('One wave at a time');
  expect(html).not.toMatch(/No parallel conversion|Remaining to convert:|Review conversion of|bulk_convert:/);
  expect(request).not.toHaveBeenCalled();
});

function reassess(first: string, second: string) {
  return render(batchFixture().rows.map((r, i) => ({
    ...r, group_key: i === 0 ? first : second, batch_recommended: false, batch_disposition: 'REVIEW',
    batch_next_step: 'bulk_dry_run', rolled_back: 1, dry_run_ok: 0, validated: 0, fully_migrated: false,
    wave_state: 'ROLLED_BACK', batch_rollup: 'ROLLED_BACK',
  })));
}

it('labels each reassessment literally, discloses sibling waves and escapes both LIKE filters', () => {
  const html = reassess('main_us.sales__1', 'c.s2');
  expect(dryRun.mock.calls.map(([props]) => props.params)).toStrictEqual([
    { catalog_filter: 'main\\_us', schema_filter: 'sales\\_\\_1' },
    { catalog_filter: 'c', schema_filter: 's2' },
  ]);
  expect(dryRun.mock.calls[0][0].triggerLabel).toContain('main_us.sales__1');
  expect(dryRun.mock.calls[0][0].description).toMatch(/other waves/i);
  expect(html).toMatch(/whole schema.*other waves/i);
  expect(request).not.toHaveBeenCalled();
});

it.each(['main', 'main.*', 'main.', 'main.s%', 'main.s?', 'main.s.t', ' main.s', 'main.s\\_1'])(
  'routes %j to individual schema inspection without widening or dropping an exact sibling',
  (group) => {
    const html = reassess(group, 'c.s2');
    expect(dryRun.mock.calls.map(([props]) => props.params)).toStrictEqual([{ catalog_filter: 'c', schema_filter: 's2' }]);
    expect(html).toContain('href="/waves?plan=p1&amp;wave=w1"');
    expect(html).toMatch(/choose individual schemas/i);
    expect(request).not.toHaveBeenCalled();
  },
);

it('retains separate schema checks and preview/execute choices without offering conversion', () => {
  const { rows } = batchFixture();
  const html = reassess('c.s1', 'c.s2');
  expect(html.match(/dry_run:/g)).toHaveLength(2);
  expect(html).not.toMatch(/Review conversion of|bulk_convert:/);
  const pause = render(rows.map((r) => ({ ...r, batch_next_step: 'bulk_freeze',
    batch_rollup: 'AWAITING_ACTIONS', open_pre_convert: 1, open_pre_convert_auto: 1 })));
  expect(pause.match(/bulk_freeze:/g)).toHaveLength(2);
  expect(pause).toMatch(/confirm_execute&quot;:false.*confirm_execute&quot;:true/);
  expect(request).not.toHaveBeenCalled();
});
