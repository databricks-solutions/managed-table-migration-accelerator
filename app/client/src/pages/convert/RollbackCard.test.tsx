import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readRecoveryReview } from './recoveryReview.pure';
import { historical, impact, past, table } from './rollback.testutil';
import { RollbackCard, RollbackReview } from './RollbackCard';

const query = vi.hoisted(() => vi.fn());
const picker = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/useMigrationQuery', () => ({ useMigrationQuery: query }));
vi.mock('../../context/CatalogProvider', () => ({ useCatalog: () => ({ catalog: 'c', schema: 's', refreshToken: 'refresh' }) }));
vi.mock('../../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({ runs: [], isActive: () => false }) }));
vi.mock('../../components/TablePicker', () => ({ TablePicker: (props: object) => { picker(props); return null; } }));
vi.mock('../../components/SectionHeader', () => ({ SectionHeader: () => null }));
vi.mock('@databricks/appkit-ui/react', () => ({
  Card: 'article', CardContent: 'section', Button: 'button', Label: 'label', Input: 'input', Spinner: 'span',
  AlertDialog: ({ children }: { children: React.ReactNode }) => children,
  AlertDialogTrigger: ({ children }: { children: React.ReactNode }) => children,
  AlertDialogContent: 'article', AlertDialogHeader: 'header', AlertDialogTitle: 'h2', AlertDialogDescription: 'p',
  AlertDialogFooter: 'footer', AlertDialogCancel: 'button',
}));
const fetchMock = vi.fn<typeof fetch>();
const candidate = { ...table, conversion_cycle_id: 'a', uc_table_id: 'uc:a', disposition: 'ELIGIBLE',
  state: 'VALIDATED', deadline_at: impact.base.rollback_deadline, evaluated_at: impact.base.evaluated_at };

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  query.mockReturnValue({ data: [candidate], loading: false, error: null });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function card() {
  return renderToStaticMarkup(<MemoryRouter initialEntries={['/convert?table=c.s.t&plan_run_id=today&wave_id=w1']}>
    <RollbackCard />
  </MemoryRouter>);
}

it('highlights a table link without selecting, looking up impact or assuming current wave IDs', () => {
  const html = card();
  expect(query.mock.calls).toStrictEqual([['rollback_candidates', {}]]);
  expect(picker).toHaveBeenCalledWith(expect.objectContaining({ value: '' }));
  expect(html).toContain('c.s.t');
  expect(html).toContain('Original plan ID');
  expect(html).toContain('Original wave ID');
  expect(html).not.toMatch(/value="(?:today|w1|c\.s\.t)"/);
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Review rollback/);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('keeps the past-ID lookup and interrupted-operation procedure available without picker evidence', () => {
  query.mockReturnValueOnce({ loading: false, data: [candidate], error: 'unavailable' });
  const html = card();
  expect(picker).toHaveBeenCalledWith(expect.objectContaining({ options: [], error: true }));
  for (const text of ['Original plan ID', 'Inspect original operation', 'original worker', 'individual tasks', 'table_manifest',
    'audit_log', 'DESCRIBE HISTORY', 'freeze_ledger', 'recover_operation_id', 'Jobs run ID', 'RECOVERY_PENDING',
    'publish', 'EXTERNAL', 'still MANAGED', 'new rollback', '09-rollback-and-cleanup#recover-an-interrupted-operation']) {
    expect(html).toContain(text);
  }
  expect(html).not.toMatch(/<input[^>]+recover_operation_id/);
  expect(fetchMock).not.toHaveBeenCalled();
});

function panel(value: unknown, selected = false) {
  const review = readRecoveryReview(selected ? table : past, value)!;
  return renderToStaticMarkup(<MemoryRouter>
    <RollbackReview review={review} candidate={selected ? candidate : undefined} onConfirm={vi.fn()} />
  </MemoryRouter>);
}

it('displays complete historical impact, both UTC bounds and initially blank, disabled approval for eligible work only', () => {
  const html = panel(historical);
  for (const text of ['past / w1', 'Complete', 'c.s.t', 'c.s.old', 'VALIDATED', 'ELIGIBLE', 'EXPIRED',
    'before_rollback_deadline', 'after_cleanup_deadline', '2026-01-03 00:00:00.123456 UTC',
    '2026-01-15 00:00:00.123456 UTC', '2026-01-15 00:00:19.123463 UTC', '1768435200123456', '1768435219123463',
    '9007199254740993', 'uc:a', '336 hours', 'strictly before', 'strictly after', 'checkpoint', 'full refresh',
    'Reason', 'Type', 'Roll back 1 table']) expect(html).toContain(text);
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Roll back 1 table/);
  expect(html.match(/value=""/g)).toHaveLength(2);
  expect(html).not.toContain(historical.expected_recovery_digest);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('discloses deployment, missing evidence, wrong object, newer cycle and interruption without a launch', () => {
  const reason = 'Cannot verify cycle-v1 support.';
  const unsupported = panel({ ...historical, reason, expected_recovery_digest: undefined });
  expect(unsupported).toContain(reason);
  expect(unsupported).not.toContain('<input');
  const incomplete = panel({ complete: false, selector: past, members: [], reason: 'Clipped read' });
  expect(incomplete).toContain('Clipped read');
  expect(incomplete).not.toContain('0 eligible');
  for (const patch of [{ uc_table_id: 'different' }, { conversion_cycle_id: 'next' },
    { operation_id: 'rollback:1', disposition: 'RECOVERY_PENDING', reason: 'inspect_operation' },
    { rollback_deadline: null, rollback_deadline_us: null, cleanup_deadline: null, cleanup_deadline_us: null,
      disposition: 'UNVERIFIABLE', reason: 'unproven_cycle' }]) {
    const html = panel({ ...historical, selector: table, members: [{ ...impact.base, ...patch }] }, true);
    expect(html).not.toContain('<input');
    expect(html).toContain('Inspect original operation');
  }
  expect(fetchMock).not.toHaveBeenCalled();
});
