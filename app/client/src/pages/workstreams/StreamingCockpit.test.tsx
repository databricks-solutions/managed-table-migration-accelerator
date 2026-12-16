import { readFileSync } from 'node:fs';
import type { ComponentProps, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StreamingCockpit, StreamingDetails } from './StreamingCockpit';
import { WriterJobsCockpit } from './WriterJobsCockpit';

const mock = vi.hoisted(() => ({
  results: new Map<string, unknown>(),
  read: vi.fn<(key: string) => void>(),
  dialog: vi.fn<(alias: string, params: unknown, confirm?: string) => void>(),
  submit: vi.fn(),
}));
vi.mock('../../hooks/useMigrationQuery', () => ({
  useMigrationQuery: (key: string) => {
    mock.read(key);
    return mock.results.get(key) ?? { loading: false, error: null, data: [] };
  },
}));
vi.mock('../../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({ runs: [] }) }));
vi.mock('../../context/CatalogProvider', () => ({
  useCatalog: () => ({ workspaceHost: 'https://workspace.example', workspaceId: '11' }),
}));
vi.mock('@databricks/appkit-ui/js', () => ({ sql: { string: String } }));
vi.mock('@databricks/appkit-ui/react', () => {
  const slot = ({ children }: { children: ReactNode }) => children;
  return { Card: slot, CardContent: slot, Button: slot, Badge: slot, cn: () => '' };
});
vi.mock('../../components/SectionHeader', () => ({ SectionHeader: () => null }));
vi.mock('../../components/DataSurface', () => ({
  DataSurface: ({ result, children }: { result: { data: unknown[] }; children: (rows: unknown[]) => ReactNode }) =>
    result.data?.length ? children(result.data) : null,
}));
vi.mock('../../components/ConvertGateDialog', () => ({ ConvertGateDialog: () => 'Review conversion' }));
vi.mock('../../components/LocationPlanForScope', () => ({ LocationPlanForScope: () => null }));
vi.mock('../../components/JobTriggerDialog', () => ({
  JobTriggerDialog: ({ alias, params, confirmText }: { alias: string; params: unknown; confirmText?: string }) => {
    mock.dialog(alias, params, confirmText);
    return alias;
  },
}));

type Wave = ComponentProps<typeof StreamingDetails>['wave'];
const wave = {
  plan_run_id: 'current', wave_id: 'w1', group_key: 'c.a', bucket: 'streaming', wave_state: 'DONE',
  total_tables: 1, dropped: 0, claimed: 0, rolling_back: 0, converting: 0, schema_count: 1,
  dry_run_ok: 0, remaining_tables: 0, converted: 0, converted_external: 0, validated: 1, cleaned: 0,
  membership_complete: true, plan_stale: false,
} as Wave;
const table = { full_name: 'c.a.t', catalog: 'c', schema: 'a', table_name: 't' };
const member = { ...wave, ...table, state: 'VALIDATED', operation_id: null, state_revision: '3', wave_member_count: 1 };
const record = { ...table, scope: 'TABLE', plan_run_id: null, wave_id: null, target_kind: 'JOB', target_id: '42' };
const row = { ...record, ledger_key: 'STOP_STREAM_JOB|c.a.t|42', op_kind: 'STOP_STREAM_JOB', dry_run: false,
  prior_pause_status: 'PAUSED', updated_at: '2026-11-12 03:45:00' };
const ok = (key: string, data: unknown[]) => mock.results.set(key, { data, loading: false, error: null });
const render = (node: ReactNode = <StreamingDetails wave={wave} />) =>
  renderToStaticMarkup(<MemoryRouter initialEntries={['/workstreams/streaming?plan=current&wave=w1']}>{node}</MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', mock.submit);
  mock.results.clear();
  ok('wave_members', [member]);
  ok('current_plan', [{ plan_run_id: 'current' }]);
  ok('streaming_waves', [{ ...wave, total: 1 }]);
  ok('wave_plan_status', [wave]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(mock.submit).not.toHaveBeenCalled();
});

it('does not read member or workload detail for a wave link before explicit selection', () => {
  expect(render(<StreamingCockpit />)).toContain('Select streaming wave w1');
  expect(mock.read.mock.calls.flat()).toEqual(['streaming_waves', 'current_plan', 'wave_plan_status']);
  expect(mock.dialog).not.toHaveBeenCalled();
});

it('does not let stale wave summaries mask a failed plan read', () => {
  mock.results.set('current_plan', { data: [{ plan_run_id: 'current' }], error: 'failed', loading: false });
  const html = render(<StreamingCockpit />);
  expect(html).toContain('Cannot verify workload status');
  expect(html).toContain('/freeze');
  expect(mock.dialog).not.toHaveBeenCalled();
});

it('empty reads and validation never verify restart; preview and guarded execution keep the complete wave pin', () => {
  const html = render();
  expect(html).toContain('Restart not verified — inspect the run');
  expect(html).toMatch(/restored schedule does not prove a run started/i);
  expect(html).toContain('href="/runs"');
  expect(html).toContain('href="/freeze"');
  expect(html).toMatch(/readers and writers.*checkpoints.*full refresh/i);
  expect(html).toMatch(/rollback.*fresh/i);
  expect(html).not.toMatch(/streams restarted|restart verified|safe to skip/i);
  const pin = { plan_run_id: 'current', wave_id: 'w1' };
  expect(mock.dialog.mock.calls).toEqual([
    ['unfreeze_verify', { ...pin, confirm_execute: false }, undefined],
    ['unfreeze_verify', { ...pin, confirm_execute: true }, 'w1'],
  ]);
});

it('keeps null-pin work and unidentified readers visible without attribution by reused ordinal', () => {
  ok('action_queue_open', [
    { ...record, action_key: 'one', action_kind: 'RESTART_STREAM', phase: 'PRE_CONVERT' },
    { ...record, action_key: 'two', action_kind: 'RESTART_WRITER_JOB' },
    { ...record, action_key: 'three', action_kind: 'STOP_STREAM', full_name: 'c.a.old', wave_id: 'w1' },
  ]);
  ok('streaming_plan', [{ full_name: table.full_name, type: 'UNKNOWN', job_or_pipeline_id: null, role: 'READ' }]);
  ok('freeze_ledger_open', [{ ...row, status: 'FROZEN', plan_run_id: 'previous', wave_id: 'old' }]);
  const html = render();
  expect(html).toMatch(/role="status"[^>]*>0 passed a dry run/);
  for (const label of ['Workload records', 'Open workload actions', 'Stream records']) {
    expect(html).toMatch(new RegExp(`<ul[^>]*aria-label="${label}"[^>]*tabindex="0"`, 'i'));
  }
  expect(html).toContain('Restart the streaming job');
  expect(html).toContain('Restart the writer job');
  expect(html).toContain('Open workload actions: 2');
  expect(html).not.toContain('c.a.old');
  expect(html).toMatch(/unattributed/i);
  expect(html).toContain('READ');
  expect(html).toContain('Pause recorded');
  expect(html).toContain('PAUSED');
  expect(html).toContain('previous');
  expect(html).toContain(row.updated_at);
  expect(html).toContain('Restart not verified — inspect the run');
});

it.each([
  ['FREEZE_PENDING', 'Pause pending'], ['RESTORE_PENDING', 'Restore pending'], ['FAILED', 'Inspect failure'],
  ['LEGACY_FROZEN', 'Inspect legacy pause'], ['UNKNOWN', 'Unknown'],
])('directs %s to original worker inspection, not a repeat or a claim of success', (status, text) => {
  ok('freeze_ledger_open', [{ ...row, status, evidence: 'prior-cycle: verified', notes: 'timeout' }]);
  const html = render();
  expect(html).toContain(text);
  expect(html).toMatch(/original worker/i);
  expect(html).toMatch(/do not repeat/i);
  expect(html).not.toMatch(/retry|streams restarted|prior-cycle/i);
  expect(html).toContain('07-freeze-bracket');
});

it('links only a correlated local worker, not the prior workload run, stage ID or foreign worker', () => {
  const evidence = { ledger_key: row.ledger_key, workspace_id: '11', restore_job_run_id: '456' };
  const pending = { ...row, status: 'RESTORE_PENDING', prior_run_id: '123', freeze_run_id: '789' };
  ok('freeze_ledger_open', [{ ...pending, evidence }]);
  const html = render();
  expect(html).toContain('https://workspace.example/jobs/runs/456?o=11');
  expect(html).not.toMatch(/runs\/(123|789)/);
  ok('freeze_ledger_open', [{ ...pending, evidence: { ...evidence, workspace_id: '22' } }]);
  expect(render()).not.toContain('/jobs/runs/');
});

it('never presents a preview or an inconsistent dry run as applied work', () => {
  ok('freeze_ledger_open', [{ ...row, status: 'PLANNED', dry_run: true }]);
  expect(render()).toMatch(/preview only/i);
  ok('freeze_ledger_open', [{ ...row, status: 'FROZEN', dry_run: true }]);
  const html = render();
  expect(html).toContain('Unknown');
  expect(html).not.toContain('Pause recorded');
});

it.each(['wave_members', 'streaming_plan', 'action_queue_open', 'freeze_ledger_open'])(
  'withholds scoped results while %s is slow or unreadable, including stale data', (key) => {
    ok('freeze_ledger_open', [{ ...row, status: 'FROZEN' }]);
    for (const loading of [true, false]) {
      mock.results.set(key, { loading, data: key === 'wave_members' ? [member] : [row], error: loading ? null : 'failed' });
      const html = render();
      expect(html).toContain(loading ? 'Checking' : 'Cannot verify workload status');
      expect(html).not.toMatch(/Pause recorded|Review conversion|actions: 0/i);
      expect(mock.dialog).not.toHaveBeenCalled();
    }
  },
);

it('never widens a mismatched roster to other schemas or offers a preview on stale pins', () => {
  ok('wave_members', [{ ...member, plan_run_id: 'old' }]);
  ok('freeze_ledger_open', [{ ...row, status: 'FROZEN' }]);
  const html = render();
  expect(html).toContain('Cannot verify workload status');
  expect(html).not.toContain('Pause recorded');
  expect(mock.dialog).not.toHaveBeenCalled();
});

const writer = { ...table, writer_classes: 'SCHEDULED_JOB', writer_schedule_verdict: 'SAFE_NOW' };
it('W01 writer coverage is historical, not proof of a pause or restart; preview only for one whole schema', () => {
  const cases = JSON.parse(readFileSync(
    new URL('../../../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url), 'utf8',
  )) as { id: string; decision: string; allowed_effects: string[] }[];
  expect(cases.find((c) => c.id === 'W01')).toMatchObject({ decision: 'REFUSED', allowed_effects: ['preview_freeze'] });
  ok('table_manifest_flagged', [writer]);
  ok('writer_sources', [{ full_name: table.full_name, writer_class: 'SCHEDULED_JOB', entity_id: '42', entity_type: 'JOB' }]);
  ok('wave_gate_latest', [{ plan_run_id: 'previous', wave_id: 'w1', gate_kind: 'WRITER_STOP_COVERAGE',
    passed: true, verdict: 'PASS', item_count: 0, evaluated_at: row.updated_at, evaluation_id: '123',
    source: '03c_freeze', notes: null }]);
  const html = render(<WriterJobsCockpit />);
  expect(html).toContain('previous');
  expect(html).toContain(row.updated_at);
  expect(html).not.toMatch(/writers stopped|safe to convert now/i);
  expect(html).toMatch(/restored schedule does not prove a run started/i);
  expect(html).toMatch(/whole schema/i);
  expect(html).toMatch(/cancel.*active runs/i);
  expect(mock.dialog.mock.calls).toEqual([['freeze', { target_schema: 'c.a', confirm_execute: false }, undefined]]);
});

it('does not infer a single writer preview scope from mixed or incomplete records', () => {
  for (const schema of [null, 'other', '*']) {
    ok('table_manifest_flagged', [writer, { ...writer, schema, full_name: 'c.other.t' }]);
    render(<WriterJobsCockpit />);
  }
  expect(mock.dialog).not.toHaveBeenCalled();
});

it('reports a writer evidence failure instead of displaying stale sources or an empty coverage report', () => {
  ok('table_manifest_flagged', [writer]);
  mock.results.set('writer_sources', { data: [{ ...table, entity_id: 'old-job' }], error: 'failed', loading: false });
  mock.results.set('wave_gate_latest', { data: [], error: 'failed', loading: false });
  const html = render(<WriterJobsCockpit />);
  expect(html).toContain('Cannot verify workload status');
  expect(html).not.toContain('old-job');
  expect(mock.dialog).not.toHaveBeenCalled();
});
