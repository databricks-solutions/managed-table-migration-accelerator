import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, it, vi } from 'vitest';
import { waveFixture } from '../lib/reviewWave.testutil';
import { batchFixture } from '../pages/bulk/batchReview.testutil';
import { WorkloadReview } from './WorkloadReview';
import { workloadPin } from './workloadReview.pure';

const mock = vi.hoisted(() => ({ query: vi.fn(), submit: vi.fn(), token: 'isolated' }));
vi.mock('../hooks/useMigrationQuery', () => ({ useMigrationQuery: mock.query }));
vi.mock('../context/CatalogProvider', async () => {
  const { createContext, useContext } = await import('react');
  const Token = createContext('page');
  return {
    useCatalog: () => ({ refreshToken: useContext(Token) }),
    CatalogProvider: ({ children }: { children: ReactNode }) => <Token value={mock.token}>{children}</Token>,
  };
});
vi.mock('@databricks/appkit-ui/js', () => ({ sql: { string: String } }));
vi.mock('@databricks/appkit-ui/react', () => ({
  AlertDialogCancel: 'button', AlertDialogFooter: 'footer', Spinner: 'span',
}));

const scope = { catalog: 'c', schema: 's', full_name: 'c.s.t', scope: 'TABLE', target_kind: 'JOB', target_id: '42' };
const action = { ...scope, action_kind: 'STOP_WRITER_JOB', action_key: 'STOP_WRITER_JOB|c.s.t|42',
  title: 'Pause night load', phase: 'PRE_CONVERT', status: 'OPEN', wave_id: null };
const plan = { ...scope, scope_catalog: 'c', scope_schema: 's', entity_kind: 'WRITER_JOB', entity_id: '42',
  entity_name: 'Night load', op_kind: 'PAUSE_WRITER_JOB', safety_class: 'DOWNTIME_UNTIL_UNFREEZE',
  has_open_freeze_action: true };
const prior = { ...scope, op_kind: 'PAUSE_WRITER_JOB', ledger_key: 'PAUSE_WRITER_JOB|c.s.t|42',
  action_key: action.action_key, dry_run: false, status: 'FROZEN', prior_pause_status: 'PAUSED' };
const fixture = waveFixture();
function render(alias: string, overrides: Record<string, unknown> = {}) {
  const reads: Record<string, unknown> = {
    current_plan: fixture.current, wave_plan_status: fixture.summaries, wave_members: fixture.members,
    action_queue_open_for_wave: [action], freeze_ledger_open: [], freeze_plan_for_scope: [plan], ...overrides,
  };
  mock.query.mockImplementation((key: string, args: { wave_id?: string; scope_schema?: string }) => {
    const selected = reads[`${key}:${args.wave_id || args.scope_schema}`] ?? reads[key];
    return Array.isArray(selected) ? { loading: false, data: selected, error: null } : selected;
  });
  const scope = alias.startsWith('bulk_') ? { plan_run_id: 'p1', batch_id: 'b1' } : { plan_run_id: 'p', wave_id: 'w' };
  const pin = workloadPin(alias, { ...scope, confirm_execute: true })!;
  return renderToStaticMarkup(<MemoryRouter>
    <WorkloadReview pin={pin} onSubmit={mock.submit}>
      {(impact, confirm) => <>{impact}<button onClick={confirm}>Confirm</button></>}
    </WorkloadReview>
  </MemoryRouter>);
}

beforeEach(() => {
  mock.query.mockReset();
  mock.submit.mockReset();
  mock.token = 'isolated';
});

it('bounds a writer pause and discloses active-run cancellation separately from table timing', () => {
  const html = render('freeze');
  expect(html).toContain('>Confirm<');
  expect(html).toMatch(/Night load/);
  expect(html).toMatch(/cancel.*active/i);
  expect(html).toMatch(/shared/i);
  expect(html).toMatch(/table switch/i);
  expect(mock.query).toHaveBeenCalledWith('action_queue_open_for_wave',
    { plan_run_id: 'p', wave_id: 'w', batch_id: '', scope_catalog: 'c', scope_schema: 's' });
  expect(mock.query).toHaveBeenCalledWith('freeze_plan_for_scope', { scope_catalog: 'c', scope_schema: 's' });
  expect(mock.submit).not.toHaveBeenCalled();
});

it('offers inspection and no confirmation on stale, failed, mismatched and pending reads', () => {
  for (const bad of [
    { wave_members: { data: fixture.members, error: 'denied', loading: false } },
    { action_queue_open_for_wave: { data: [action], errorCode: 'TIMEOUT', loading: false } },
    { freeze_plan_for_scope: [] }, { freeze_ledger_open: [{ ...prior, status: 'RESTORE_PENDING' }] },
    { current_plan: [{ plan_run_id: 'next' }] },
  ]) {
    const html = render('freeze', bad);
    expect(html).not.toContain('>Confirm<');
    expect(html).toContain('href="/freeze"');
    expect(html).toContain('07-freeze-bracket');
  }
  expect(render('freeze', { wave_members: { data: fixture.members, loading: true } })).not.toContain('>Confirm<');
  mock.token = 'page';
  expect(render('freeze')).not.toContain('>Confirm<');
  expect(mock.submit).not.toHaveBeenCalled();
});

it('reviews forward restoration from the original obligation, without requiring a pause plan or restart receipt', () => {
  const html = render('unfreeze_verify', { action_queue_open_for_wave: [], freeze_ledger_open: [prior] });
  expect(html).toContain('>Confirm<');
  expect(html).toMatch(/previously paused|already paused/i);
  expect(html).toMatch(/schedule.*(not|never).*run/i);
  expect(html).toMatch(/checkpoint/i);
  expect(html).not.toMatch(/as they ran before|restart verified/i);
  expect(mock.query).not.toHaveBeenCalledWith('freeze_plan_for_scope', expect.anything());
  expect(mock.submit).not.toHaveBeenCalled();
});

it('reads the entire selected batch and all affected schemas only inside the review', () => {
  const groups = batchFixture().rows.map((r) => ({ ...r, batch_next_step: 'bulk_freeze', batch_rollup: 'AWAITING_ACTIONS',
    open_pre_convert: 1, open_pre_convert_auto: 1 }));
  const overrides: Record<string, unknown> = { current_plan: [{ plan_run_id: 'p1' }], wave_parallel_groups: groups,
    wave_plan_status: groups.map((r) => ({ ...fixture.summaries[0], ...r, remaining_tables: r.dry_run_ok })),
    action_queue_open_for_wave: [{ ...action, schema: 's1', full_name: 'c.s1.t', action_key: 'STOP_WRITER_JOB|c.s1.t|42' }],
    'freeze_plan_for_scope:s1': [{ ...plan, scope_schema: 's1', full_name: 'c.s1.t' }], 'freeze_plan_for_scope:s2': [] };
  groups.forEach((r, i) => {
    overrides[`wave_members:${r.wave_id}`] = [{ ...fixture.members[0], plan_run_id: 'p1', wave_id: r.wave_id,
      bucket: 'normal', schema: `s${i + 1}`, full_name: `c.s${i + 1}.t`, state: i ? 'VALIDATED' : 'DRY_RUN_OK' }];
  });
  const html = render('bulk_freeze', overrides);
  expect(html).toContain('>Confirm<');
  expect(html).toContain('c.s1.t');
  expect(html).toContain('c.s2.t');
  expect(mock.query).toHaveBeenCalledWith('action_queue_open_for_wave',
    { plan_run_id: 'p1', wave_id: '', batch_id: 'b1', scope_catalog: '', scope_schema: '' });
  overrides['wave_members:w2'] = [];
  expect(render('bulk_freeze', overrides)).not.toContain('>Confirm<');
  expect(mock.submit).not.toHaveBeenCalled();
});

it('names each affected schema and warns about maintenance origin without adding an app parameter', () => {
  const po = { ...action, target_kind: 'NONE', target_id: null, full_name: null, scope: 'SCHEMA',
    action_kind: 'FREEZE_COMPACTION', action_key: 'FREEZE_COMPACTION|c.s|-' };
  const maintenance = { ...action, action_kind: 'FREEZE_COMPACTION', action_key: 'FREEZE_COMPACTION|c.s.t|42' };
  const schema = { ...plan, entity_kind: 'PO', entity_id: null, entity_name: null, op_kind: 'DISABLE_PO', safety_class: 'WONT_RUN' };
  const job = { ...plan, entity_kind: 'COMPACTION_JOB', op_kind: 'PAUSE_JOB', safety_class: 'SAFE_WINDOW',
    operation_classes: 'VACUUM' };
  const html = render('freeze', { action_queue_open_for_wave: [po, maintenance],
    freeze_plan_for_scope: [schema, { ...schema, full_name: 'c.s.sibling' }, job] });
  expect(html).toContain('>Confirm<');
  expect(html).toMatch(/entire schema.*c.s/);
  expect(html).toContain('c.s.sibling');
  expect(html).toMatch(/preview .*in Jobs/);
  expect(html).toMatch(/jobs 1 · pipelines 0 · schema settings 1/);
  expect(html).toMatch(/VACUUM job/);
  expect(html).not.toContain('confirm_maintenance_workspace');
});

it('allows batch restore with an independently recorded obligation and no outstanding action', () => {
  const groups = batchFixture().rows.map((r) => ({ ...r, batch_next_step: 'bulk_unfreeze', batch_all_validated: true,
    batch_rollup: 'AWAITING_ACTIONS', dry_run_ok: 0, validated: 1, fully_migrated: true, wave_state: 'DONE' }));
  const overrides: Record<string, unknown> = { current_plan: [{ plan_run_id: 'p1' }], wave_parallel_groups: groups,
    wave_plan_status: groups.map((r) => ({ ...fixture.summaries[0], ...r, remaining_tables: 0 })),
    action_queue_open_for_wave: [], freeze_ledger_open: [{ ...prior, full_name: 'c.s2.t', schema: 's2',
      action_key: 'STOP_WRITER_JOB|c.s2.t|42', ledger_key: 'PAUSE_WRITER_JOB|c.s2.t|42' }] };
  groups.forEach((r, i) => {
    overrides[`wave_members:${r.wave_id}`] = [{ ...fixture.members[0], plan_run_id: 'p1', wave_id: r.wave_id,
      bucket: 'normal', schema: `s${i + 1}`, full_name: `c.s${i + 1}.t`, state: 'VALIDATED' }];
  });
  const html = render('bulk_unfreeze', overrides);
  expect(html).toContain('>Confirm<');
  expect(html).toContain('Pause recorded');
  expect(mock.query).not.toHaveBeenCalledWith('freeze_plan_for_scope', expect.anything());
  expect(mock.submit).not.toHaveBeenCalled();
});

it('reads all schemas in a catalog wave without attributing a sibling-only setting or an unrelated action', () => {
  const schema = { ...plan, entity_kind: 'PO', entity_id: null, entity_name: null, op_kind: 'DISABLE_PO',
    safety_class: 'WONT_RUN', scope_schema: 'x', full_name: 'c.x.sibling', has_open_freeze_action: false };
  const unrelated = { ...action, target_kind: 'NONE', target_id: null, full_name: null, scope: 'SCHEMA',
    schema: 'other', action_kind: 'FREEZE_COMPACTION', action_key: 'FREEZE_COMPACTION|c.other|-', title: 'Unrelated' };
  const html = render('freeze', {
    wave_plan_status: [{ ...fixture.summaries[0], group_key: 'c', total_tables: '2', schema_count: 2, dry_run_ok: 2, remaining_tables: 2 }],
    wave_members: [{ ...fixture.members[0], wave_member_count: '2' },
      { ...fixture.members[0], wave_member_count: '2', schema: 'x', full_name: 'c.x.t' }],
    action_queue_open_for_wave: [action, unrelated], 'freeze_plan_for_scope:x': [schema],
  });
  expect(html).toContain('>Confirm<');
  expect(html).toContain('c.x.t');
  expect(html).not.toContain('c.x.sibling');
  expect(html).not.toContain('Unrelated');
  expect(html).not.toMatch(/Disable Predictive Optimization/);
  expect(html).not.toMatch(/Running pipelines stop/);
  expect(mock.query).toHaveBeenCalledWith('action_queue_open_for_wave',
    { plan_run_id: 'p', wave_id: 'w', batch_id: '', scope_catalog: '', scope_schema: '' });
  expect(mock.query).toHaveBeenCalledWith('freeze_plan_for_scope', { scope_catalog: 'c', scope_schema: 'x' });
});
