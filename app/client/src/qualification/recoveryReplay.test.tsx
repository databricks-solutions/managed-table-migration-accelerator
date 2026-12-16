import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useJobTrigger } from '../hooks/useJobTrigger';
import { beginRollbackReview } from '../hooks/useRollbackImpact';
import { memberIssues } from '../pages/blocked/attention.pure';
import { RollbackReview } from '../pages/convert/RollbackCard';
import { rollbackSelector, type RecoveryReview, type RollbackSelector } from '../pages/convert/recoveryReview.pure';
import { fixture, impact, table } from '../pages/convert/rollback.testutil';

vi.mock('../context/ActiveRunsProvider', () => ({
  useActiveRuns: () => ({ isActive: () => false, markActive: vi.fn(), refetch: vi.fn() }),
}));
vi.mock('../components/TablePicker', () => ({ TablePicker: () => null }));
vi.mock('../components/SectionHeader', () => ({ SectionHeader: () => null }));
vi.mock('../components/JobTriggerDialog', () => ({ ReviewDialogContent: 'section' }));
vi.mock('../hooks/useMigrationQuery', () => ({ useMigrationQuery: vi.fn() }));
vi.mock('../context/CatalogProvider', () => ({ useCatalog: vi.fn() }));
vi.mock('@databricks/appkit-ui/react', () => ({ AlertDialogFooter: 'footer', AlertDialogCancel: 'button' }));

const cases = fixture<{ id: string; inputs: Record<string, string>; decision: string; reason: string }[]>('hardening_cases');
const scenario = (id: string) => cases.find((entry) => entry.id === id)!;
const http = vi.fn<typeof fetch>();
const uuid = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-03T00:00:00Z'));
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal('fetch', http);
  vi.stubGlobal('crypto', { randomUUID: uuid });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

// These are ordinary impact reads. The browser never asks the engine to
// reconcile a live operation or claims to know its independently observed type.
async function inspect(selector: RollbackSelector, member: object, url: string, typed: string) {
  let trigger!: ReturnType<typeof useJobTrigger>['trigger'];
  function Probe() { trigger = useJobTrigger().trigger; return null; }
  renderToStaticMarkup(<Probe />);
  http.mockResolvedValueOnce(Response.json({ selector, complete: true, members: [{ ...impact.base, ...member }] }));
  let review!: RecoveryReview;
  const session = beginRollbackReview(selector, (state) => { if (state.status === 'ready') review = state.review; });
  await session.loaded;
  expect(review).toMatchObject({ digest: null, counts: { ELIGIBLE: 0 } });
  const html = renderToStaticMarkup(<MemoryRouter>
    <RollbackReview review={review} candidate={{ ...table, conversion_cycle_id: 'a', uc_table_id: 'uc:a' }} onConfirm={vi.fn()} />
  </MemoryRouter>);
  expect(html).toContain('Inspect original operation');
  expect(html).toContain('href="/runs"');
  expect(html).not.toMatch(/<input|Roll back 1 table/);
  await session.confirm(review, { typed, reason: 'Inspect only' }, trigger);
  session.cancel();
  expect(http).toHaveBeenCalledExactlyOnceWith(`/api/rollback/impact?${url}`, expect.objectContaining({ method: 'GET' }));
  expect(uuid).not.toHaveBeenCalled();
  return html;
}

it.each([
  ['R01', 'CONVERTING', 'Conversion interrupted'],
  ['R04', 'ROLLING_BACK', 'Rollback needs recovery'],
])('%s hands the original owner to inspection, never a replay', async (id, state, title) => {
  const { owner } = scenario(id).inputs;
  const row = { ...table, state, operation_id: owner };
  expect(memberIssues(row)[0]).toMatchObject({ title, operation: owner });
  expect(rollbackSelector({ ...table, recover_operation_id: owner })).toBeNull();
  const html = await inspect(table, { ...row, disposition: 'UNVERIFIABLE', reason: 'active_claim' }, 'full_name=c.s.t', 'c.s.t');
  expect(html).toContain('UNVERIFIABLE · active_claim');
  expect(html).toContain(`Operation: ${owner}`);
  expect(html).toContain('Verify the original worker has stopped');
});

it('R02 shows the exact three-second gap at equality without a new command', async () => {
  const { inputs, reason } = scenario('R02');
  const html = await inspect(table, { disposition: 'EXPIRED', reason, evaluated_at: inputs.now,
    rollback_deadline: '2026-01-15T00:00:00Z', rollback_deadline_us: '1768435200000000',
    cleanup_deadline: '2026-01-15T00:00:03Z', cleanup_deadline_us: '1768435203000000' }, 'full_name=c.s.t', 'c.s.t');
  expect(html).toContain('EXPIRED · at_deadline');
  expect(html).toContain('Rollback before: 2026-01-15 00:00:00.000000 UTC');
  expect(html).toContain('Cleanup after: 2026-01-15 00:00:03.000000 UTC');
});

it('R03 shows a superseded-only historical wave, not a rollback for the newer cycle', async () => {
  const { inputs, decision, reason } = scenario('R03');
  const selector = { plan_run_id: inputs.plan_run_id, wave_id: inputs.wave_id };
  const html = await inspect(selector, { disposition: decision, reason, conversion_cycle_id: inputs.current_cycle },
    'plan_run_id=plan-a&wave_id=w', 'plan-a / w');
  expect(html).toContain('SUPERSEDED · different_current_cycle');
  expect(html).toContain('1 reviewed · 0 eligible');
});
