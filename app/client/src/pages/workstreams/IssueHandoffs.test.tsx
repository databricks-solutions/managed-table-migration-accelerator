import { readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkstreamsPage } from './WorkstreamsPage';
import { WorkstreamDetailPage } from './WorkstreamDetailPage';
import { RunbookPage } from '../runbook/RunbookPage';

const mock = vi.hoisted(() => ({
  rows: new Map<string, unknown[]>(),
  failed: new Set<string>(),
  read: vi.fn<(name: string, params: unknown) => void>(),
  dialog: vi.fn<(alias: string, params: unknown, disabled: boolean) => void>(),
  rederive: vi.fn<(scope: unknown) => void>(),
  refresh: vi.fn(),
  submit: vi.fn(),
}));
vi.mock('../../hooks/useMigrationQuery', () => ({
  useMigrationQuery: (key: string, params: { workstream?: string }) => {
    mock.read(key, params);
    const lookup = params.workstream ?? key;
    return { loading: false, error: mock.failed.has(lookup) ? 'unavailable' : null, data: mock.rows.get(lookup) ?? [] };
  },
}));
vi.mock('../../context/CatalogProvider', () => ({ useCatalog: () => ({ bumpRefresh: mock.refresh }) }));
vi.mock('../../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({ runs: [] }) }));
vi.mock('../../hooks/useControlPlaneReadiness', () => ({
  useControlPlaneReadiness: () => ({ state: { status: 'done', result: { status: 'READY' } } }),
}));
vi.mock('@databricks/appkit-ui/js', () => ({ sql: { string: String } }));
vi.mock('@databricks/appkit-ui/react', () => {
  const slot = ({ children }: { children: ReactNode }) => children;
  return {
    Card: slot, CardContent: slot, Badge: slot, Button: slot, Label: slot, Input: slot, Checkbox: slot,
    Table: slot, TableHeader: slot, TableHead: slot, TableBody: slot, TableRow: slot, TableCell: slot,
    Empty: slot, EmptyHeader: slot, EmptyMedia: slot, EmptyTitle: slot, EmptyDescription: slot,
    Alert: slot, AlertDescription: slot, AlertTitle: slot, Skeleton: slot, cn: () => '',
  };
});
vi.mock('../../components/Primer', () => ({ Primer: () => null }));
vi.mock('../../components/SectionHeader', () => ({
  SectionHeader: ({ actions, copy }: { actions?: ReactNode; copy: { title: string } }) => <>{copy.title}{actions}</>,
}));
vi.mock('../../components/InfoHint', () => ({ InfoHint: () => null }));
vi.mock('../../components/ActionNotesDialog', () => ({ ActionNotesDialog: () => null }));
vi.mock('../../components/HandBackButton', () => ({ HandBackButton: () => null }));
vi.mock('../../components/RederiveAction', () => ({
  RederiveAction: ({ scopeEditor }: { scopeEditor: unknown }) => {
    mock.rederive(scopeEditor);
    return null;
  },
}));
vi.mock('../../components/JobTriggerDialog', () => ({
  JobTriggerDialog: ({ alias, params, triggerDisabled }: { alias: string; params: unknown; triggerDisabled?: boolean }) => {
    mock.dialog(alias, params, !!triggerDisabled);
    return null;
  },
}));

const table = { catalog: 'c', schema: 's', table_name: 'target', full_name: 'c.s.target' };
const sibling = { ...table, table_name: 'other', full_name: 'c.s.other' };
const action = { ...table, action_key: 'a', scope: 'TABLE', status: 'OPEN', phase: 'POST_CONVERT',
  owner: 'Workload owner', assignee: 'Ops team', target_id: '42', target_kind: 'JOB' };
const context = 'fromPlan=p%2B1&fromWave=w1&fromFocus=c.s&table=c.s.target';
const render = (path: string, query = context) => renderToStaticMarkup(
  <MemoryRouter initialEntries={[`${path}?${query}`]}>
    <Routes>
      <Route path="/workstreams" element={<WorkstreamsPage />} />
      <Route path="/workstreams/:workstream" element={<WorkstreamDetailPage />} />
      <Route path="/runbook" element={<RunbookPage />} />
    </Routes>
  </MemoryRouter>,
);
const linked = /<mark\b[^>]*>c\.s\.target<\/mark>/;
const href = (html: string, path: string) => {
  const link = [...html.matchAll(/href="([^"]+)"/g)].map(m => m[1].replaceAll('&amp;', '&'))
    .find(s => s.split('?')[0] === path);
  expect(link, path).toBeDefined();
  expect(Object.fromEntries(new URLSearchParams(link?.split('?')[1]))).toEqual(Object.fromEntries(new URLSearchParams(context)));
};

beforeEach(() => {
  vi.clearAllMocks();
  mock.rows.clear();
  mock.failed.clear();
  vi.stubGlobal('fetch', mock.submit);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(mock.submit).not.toHaveBeenCalled();
  expect(mock.refresh).not.toHaveBeenCalled();
});

it('preserves context through all eight links and distinguishes overlapping flags from recommendations', () => {
  const keys = ['streaming', 'path_access', 'external_writer', 'compat_mode', 'below_floor', 'ownership', 'writer_jobs', 'maintenance'];
  mock.rows.set('workstream_counts', [{ ...Object.fromEntries(keys.map(k => [k, '3'])), below_floor: null }]);
  const html = render('/workstreams');
  for (const key of keys) href(html, `/workstreams/${key}`);
  expect(html).toMatch(/overlap/i);
  expect(html).toMatch(/recommendations/i);
  expect(html).toContain('Unknown');
  expect(html).not.toContain('24 tables');
});

it.each(['external_writer', 'below_floor', 'path_access', 'compat_mode', 'writer_jobs', 'streaming'])(
  '%s marks only real matches, retains peers and keeps broad review separate from a link', (key) => {
    const data = { ...table, access_notes: 'Unidentified consumer', consumer_runtime_notes: 'Older runtime',
      path_access_scan_notes: 'Inaccessible file', path_access_scan_status: 'NOT_COVERABLE', has_path_based_access: true };
    mock.rows.set(key, [sibling, data]);
    const html = render(`/workstreams/${key}`);
    expect(html).toMatch(linked);
    expect(html).toContain(sibling.full_name);
    expect(html).toContain('Refresh evidence');
    expect(html).toMatch(/previous evidence/i);
    href(html, '/workstreams');
    href(html, '/blocked');
    href(html, '/runs');
    if (key === 'external_writer') expect(html).toMatch(/Unidentified consumer.*owner|owner.*Unidentified consumer/i);
    if (key === 'below_floor') expect(html).toContain('Older runtime');
    if (key === 'streaming') {
      expect(mock.read.mock.calls.some(([name]) => name === 'wave_members')).toBe(false);
      expect(mock.rederive).not.toHaveBeenCalled();
      href(html, '/freeze');
    }
    if (key === 'writer_jobs') {
      expect(mock.dialog.mock.calls).toEqual([['freeze', { target_schema: 'c.s', confirm_execute: false }, false]]);
      href(html, '/freeze');
    }
    if (key === 'compat_mode') {
      expect(html).toContain('Preferred: UC open APIs');
      expect(html.indexOf('Preferred: UC open APIs')).toBeLessThan(html.indexOf('Fallback: Compatibility Mode'));
      expect(html).toMatch(/read-only/i);
    }
    if (key === 'path_access') {
      expect(html).toContain('Inaccessible file');
      expect(html).toMatch(/workspace-wide/i);
      expect(html).not.toMatch(/mark fixed/i);
      expect(mock.dialog.mock.calls).toEqual(Array(2).fill([
        'profiler', { run_profiler: false, run_source_scan: true, scan_mode: 'broad' }, false,
      ]));
    }
    const original = [...mock.dialog.mock.calls];
    mock.dialog.mockClear();
    expect(render(`/workstreams/${key}`, 'table=c.s.missing')).not.toContain('<mark');
    expect(mock.dialog.mock.calls).toEqual(original);
  },
);

it('shows a linked path finding beyond the first page without filtering locations or opt-in decisions', () => {
  mock.rows.set('path_access', [{ ...table, has_path_based_access: false, path_redirect_verdict: 'ELIGIBLE',
    path_redirect_eligible: true }, { ...sibling, path_redirect_optin_status: 'ACTIVE' }]);
  mock.rows.set('path_access_locations', [
    ...Array.from({ length: 30 }, (_, i) => ({ ...sibling, source_path: `file${i}` })),
    { ...table, source_path: 'linked-source', line_number: 71 },
  ]);
  const html = render('/workstreams/path_access');
  expect(html).toContain('linked-source');
  expect(html).toContain('31 locations');
  expect(mock.dialog.mock.calls.filter(([, p]) => Object.hasOwn(p as object, 'path_redirect_action'))).toEqual([
    ['profiler', expect.objectContaining({ path_redirect_action: 'accept', path_redirect_tables: table.full_name, confirm_execute: false }), true],
    ['profiler', expect.objectContaining({ path_redirect_action: 'accept', path_redirect_tables: table.full_name, confirm_execute: true }), true],
    ['profiler', expect.objectContaining({ path_redirect_action: 'revoke', path_redirect_tables: sibling.full_name, confirm_execute: true }), false],
  ]);
});

it('shows the recorded principal, exact grant ask and real Authorize scope, even for one highlighted row', () => {
  const ask = 'Forward the exact recorded request to the owner.';
  const rows = [
    { ...sibling, status: 'SELF_AUTHORIZABLE', actor: 'convert-person' },
    { ...table, status: 'NEEDS_GRANT', reason: 'Recorded reason', actor: 'convert-person',
      grant_requests_json: JSON.stringify([{ statement: 'stored', ask_text: ask, self_grantable: false }]) },
  ];
  mock.rows.set('convert_authority_for_plan', rows);
  const html = render('/workstreams/ownership');
  expect(html).toMatch(linked);
  expect(html).toContain('convert-person');
  expect(html).toContain('Recorded reason');
  expect(html).toMatch(/aria-label="[^"]*Forward the exact recorded request to the owner\."/);
  expect(html).toMatch(/schema-wide.*planned tables.*held/i);
  expect(mock.dialog.mock.calls).toEqual([false, true].map(confirm_execute =>
    ['lease_ownership', { target_schema: 'c.s', confirm_execute }, false]));
  mock.dialog.mockClear();
  mock.rows.set('convert_authority_for_plan', [...rows, { ...sibling, full_name: 'c.d.other', status: 'UNKNOWN' }]);
  render('/workstreams/ownership');
  expect(mock.dialog.mock.calls).toEqual([false, true].map(confirm_execute =>
    ['lease_ownership', { target_schema: '', confirm_execute }, true]));
});

it('counts multiple maintenance actions once per table and keeps dry-run-first schema scope', () => {
  mock.rows.set('action_queue_open', [
    { ...action, action_kind: 'ENABLE_AUTO_LIQUID', title: 'Layout', detail: 'Recorded layout', remediation_sql: 'existing advice' },
    { ...action, action_key: 'b', action_kind: 'RETIRE_MAINTENANCE_JOB', title: 'Review job' },
  ]);
  const html = render('/workstreams/maintenance');
  expect(html).toMatch(linked);
  expect(html).toMatch(/2 open actions.*1 distinct table/);
  for (const text of ['Recorded layout', 'Workload owner', 'Ops team', 'existing advice']) expect(html).toContain(text);
  expect(html).toMatch(/beyond the recommendations/i);
  expect(mock.dialog.mock.calls).toEqual([['enable_optimization', {
    target_schema: 'c.s', enable_po_on_convert: false, auto_liquid_policy: 'enable_eligible', confirm_execute: false,
  }, false]]);
});

it('W02 keeps pending effects inspect-only, alongside schema, deferred, unowned and unknown work', () => {
  const cases = JSON.parse(readFileSync(new URL('../../../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url), 'utf8')) as
    { id: string; inputs: { status: string }; decision: string }[];
  const pending = cases.find(c => c.id === 'W02');
  expect(pending).toMatchObject({ decision: 'PENDING', inputs: { status: 'FREEZE_PENDING' } });
  mock.rows.set('migration_runbook', [
    { ...table, source_kind: 'FREEZE_LEDGER', item_kind: 'PAUSE_JOB', status: pending?.inputs.status, statement: 'Inspect only' },
    { ...table, source_kind: 'ACTION', item_kind: 'RESHARE_D2D', status: 'DEFERRED', statement: 'Stored instruction' },
    { ...table, full_name: null, scope: 'SCHEMA', source_kind: 'ACTION', item_kind: 'FREEZE_COMPACTION', status: 'OPEN' },
    { ...sibling, source_kind: 'BLOCKER', item_kind: 'NEW_CODE', status: 'BLOCKED' },
  ]);
  mock.rows.set('action_queue_open', [{ ...action, action_kind: 'NEW_ACTION', title: 'Missing statement', detail: 'Source details' }]);
  const html = render('/runbook', `${context}&scope=c.s`);
  expect(html).toMatch(linked);
  expect(html).toMatch(/4 runbook items.*2 distinct tables/);
  expect(html).toMatch(/original worker.*do not repeat/i);
  expect(html).toMatch(/schema.*c\.s/i);
  expect(html).toMatch(/deferred/i);
  expect(html).toMatch(/aria-label="[^"]*Stored instruction"/);
  for (const text of ['NEW_CODE', 'NEW_ACTION', 'Source details', 'Workload owner', 'Ops team']) expect(html).toContain(text);
  for (const path of ['/runbook', '/freeze', '/waves', '/blocked']) href(html, path);
  expect(mock.dialog).not.toHaveBeenCalled();
});

it('never treats an unavailable read as zero open decisions or a clean path scan', () => {
  mock.rows.set('compat_mode', [table]);
  mock.rows.set('path_access', [{ ...table, has_path_based_access: true }]);
  mock.failed.add('action_queue_open');
  mock.failed.add('path_access_locations');
  const readers = render('/workstreams/compat_mode');
  expect(readers).not.toMatch(/0\s*(?:<\/span>)?\s*(?:still to decide|with open decisions)/);
  expect(readers).toMatch(/cannot verify.*open decisions/i);
  expect(render('/workstreams/path_access')).not.toMatch(/0\s*(?:<\/span>)?\s*with located usages/);
  expect(render('/workstreams/maintenance')).not.toContain('No maintenance recommendations');
});

it('keeps unidentified streams visible and does not offer raw pause commands from a queue row', () => {
  mock.rows.set('action_queue_open', [{ ...action, action_kind: 'STOP_STREAM', target_id: null, target_kind: 'NONE',
    title: 'Unidentified stream', remediation_api: 'unsafe-to-repeat' }]);
  const html = render('/workstreams/streaming');
  expect(html).toMatch(/Unidentified stream.*checkpoint/i);
  expect(html).not.toContain('unsafe-to-repeat');
  href(html, '/runbook');
});

it('keeps preview and pending evidence distinct without offering to copy a pending effect', () => {
  mock.rows.set('migration_runbook', [
    { ...table, source_kind: 'FREEZE_LEDGER', item_kind: 'PAUSE_JOB', status: 'PLANNED', statement: 'Recorded preview' },
    { ...sibling, source_kind: 'FREEZE_LEDGER', item_kind: 'PAUSE_JOB', status: 'RESTORE_PENDING', statement: 'Inspect restoration' },
  ]);
  const html = render('/runbook');
  expect(html).toContain('Preview only');
  expect(html).toContain('Inspect restoration');
  expect(html).not.toMatch(/aria-label="[^"]*Inspect restoration"/);
  expect(html).toMatch(/original worker.*do not repeat/i);
});

it('shows the real grant scope even for an installer hand-back linked from one table', () => {
  mock.rows.set('migration_runbook', [
    { ...table, full_name: null, scope: 'SCHEMA', source_kind: 'ACTION', item_kind: 'RESTORE_OWNERSHIP',
      status: 'OPEN', title: 'Hand back convert rights on c.s' },
  ]);
  const html = render('/runbook');
  expect(html).toContain('Grant scope: <code>c.s</code>');
  expect(html).toMatch(/installer.*hand-back/i);
  expect(html).not.toMatch(linked);
  expect(html).toMatch(/1 runbook item.*0 distinct tables/);
  expect(html).not.toContain('Review evidence and scope');
  href(html, '/settings');
});

it('does not downgrade an external writer hold to advice when there is no matching action kind', () => {
  mock.rows.set('external_writer', [{ ...table, blockers: 'external_writer_blocks_managed', eligibility: 'NEEDS_REVIEW' }]);
  mock.rows.set('action_queue_open', [{ ...action, action_kind: 'SOME_NEW_KIND' }]);
  const html = render('/workstreams/external_writer');
  expect(html).toContain('external_writer_blocks_managed');
  expect(html).not.toMatch(/advisory workstream|advice only/i);
  expect(html).toMatch(/external writer.*can block conversion/i);
  expect(mock.rederive).toHaveBeenCalledWith({ defaultCatalog: 'c', defaultSchema: 's', requireScope: true });
});

it('does not let a highlighted table set a cross-schema reassessment scope', () => {
  mock.rows.set('path_access', [table, { ...sibling, catalog: 'other', schema: 'different', full_name: 'other.different.other' }]);
  render('/workstreams/path_access');
  expect(mock.rederive).toHaveBeenCalledWith({ defaultCatalog: '', defaultSchema: '', requireScope: true });
});

it('keeps manual guidance in the scoped runbook and copies only recorded, non-pending instructions', () => {
  mock.rows.set('action_queue_open', [
    { ...action, action_kind: 'UNMAPPED', remediation_api: 'Recorded manual instruction' },
    { ...action, action_key: 'b', action_kind: 'STOP_WRITER_JOB', status: 'IN_PROGRESS', remediation_api: 'Do not repeat' },
  ]);
  const html = render('/runbook', `${context}&scope=c.s`);
  expect(html).toContain('Resolve by hand');
  expect(html.match(/href="\/runbook\?/g)).toHaveLength(1); // Only "Show all items" clears the schema.
  expect(html).toMatch(/aria-label="[^"]*Recorded manual instruction"/);
  expect(html).not.toMatch(/aria-label="[^"]*Do not repeat"/);
  href(html, '/freeze');
});
