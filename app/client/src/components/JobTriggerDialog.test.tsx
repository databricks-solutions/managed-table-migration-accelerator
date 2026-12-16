import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TriggerPhase } from '../hooks/useJobTrigger';
import { JobTriggerDialog, type JobTriggerDialogProps } from './JobTriggerDialog';
import { RederiveAction } from './RederiveAction';

const controls = vi.hoisted(() => {
  const idle = (): TriggerPhase => ({ status: 'idle' });
  return { phase: idle(), trigger: vi.fn(), isActive: vi.fn<(alias: string) => boolean>() };
});
vi.mock('../hooks/useJobTrigger', () => ({ useJobTrigger: () => controls }));
const read = vi.hoisted(() => vi.fn());
type FrameProps = { children: ReactNode; onOpenAutoFocus: EventListener; onCloseAutoFocus: () => void };
const frame = vi.hoisted(() => vi.fn<(props: FrameProps) => void>());
vi.mock('../hooks/useMigrationQuery', () => ({ useMigrationQuery: read }));
vi.mock('../context/ActiveRunsProvider', () => ({
  useActiveRuns: () => ({
    isActive: controls.isActive,
    runs: [{ alias: 'conductor', run_id: 99, run_page_url: 'https://example.invalid/run/99' }],
  }),
}));
// Show the content normally mounted by the portal. This covers the actual
// phase branches and links, not browser focus or native dialog interaction.
vi.mock('@databricks/appkit-ui/react', () => {
  const slot = ({ children }: { children: ReactNode }) => children;
  return {
    Alert: 'div', AlertTitle: 'h3', AlertDescription: 'div',
    AlertDialog: slot, AlertDialogCancel: slot, AlertDialogContent: (props: FrameProps) => {
      frame(props);
      return props.children;
    },
    AlertDialogDescription: slot, AlertDialogFooter: slot, AlertDialogHeader: slot,
    AlertDialogTitle: slot, AlertDialogTrigger: slot,
    Popover: slot, PopoverContent: slot, PopoverTrigger: slot,
    Button: ({ disabled, children }: { disabled: boolean; children: ReactNode }) =>
      <button disabled={disabled}>{children}</button>,
    Checkbox: 'input', Input: 'input', Label: 'label', Spinner: 'span', cn: () => '',
  };
});

function render(props: Partial<JobTriggerDialogProps> = {}) {
  return renderToStaticMarkup(<MemoryRouter>
    <JobTriggerDialog alias="conductor" triggerLabel="Review" title="Review changes" confirmLabel="Send" {...props} />
  </MemoryRouter>);
}

function popover() {
  return renderToStaticMarkup(<MemoryRouter>
    <RederiveAction alias="conductor" triggerLabel="Review" title="Recompute" confirmLabel="Send" />
  </MemoryRouter>);
}

beforeEach(() => {
  controls.phase = { status: 'idle' };
  controls.isActive.mockReturnValue(false);
  controls.trigger.mockReset();
  read.mockReset();
  frame.mockClear();
});

afterEach(() => vi.unstubAllGlobals());

it('starts at the review title and leaves trigger restoration to AppKit unless focus was lost', async () => {
  class Element extends EventTarget {
    focus = vi.fn();
  }
  const title = new Element();
  class Frame extends Element {
    querySelector = vi.fn(() => title);
  }
  vi.stubGlobal('HTMLElement', Element);
  const body = { id: 'body' };
  const fallback = { focus: vi.fn() };
  const doc = { body, activeElement: { id: 'opener' }, getElementById: vi.fn(() => fallback) };
  vi.stubGlobal('document', doc);
  render();
  const { onOpenAutoFocus, onCloseAutoFocus } = frame.mock.lastCall![0];
  const dialog = new Frame();
  dialog.addEventListener('open', onOpenAutoFocus);
  expect(dialog.dispatchEvent(new Event('open', { cancelable: true }))).toBe(false);
  expect(dialog.querySelector).toHaveBeenCalledWith('[data-slot="alert-dialog-title"]');
  expect(title.focus).toHaveBeenCalledOnce();
  onCloseAutoFocus();
  await Promise.resolve();
  expect(fallback.focus).not.toHaveBeenCalled();
  doc.activeElement = body;
  onCloseAutoFocus();
  await Promise.resolve();
  expect(doc.getElementById).toHaveBeenCalledWith('page-content');
  expect(fallback.focus).toHaveBeenCalledOnce();
  expect(controls.trigger).not.toHaveBeenCalled();
});

it('exposes the affected list before approval and announces submission without relying on a spinner', () => {
  const value = `c.s.${'long'.repeat(50)}`;
  const html = render({ affected: { scope: 'c.s', count: 1, names: [value] }, confirmText: 'c.s' });
  expect(html).toMatch(/<ul[^>]*aria-label="Tables this will change"[^>]*tabindex="0".*id="confirm-text-label".*id="confirm-text" aria-labelledby="confirm-text-label"/i);
  expect(html).toContain(value);
  controls.phase = { status: 'submitting' };
  expect(render()).toMatch(/role="status"[^>]*>Submitting/);
  expect(controls.trigger).not.toHaveBeenCalled();
});

it('presents only a submission and links to its exact run rather than the latest by alias', () => {
  controls.phase = { status: 'success', runId: '42', runPageUrl: 'https://example.invalid/run/42' };
  for (const output of [render(), popover()]) {
    expect(output).toContain('Submitted');
    expect(output).toContain('role="status"');
    expect(output).toContain('href="https://example.invalid/run/42"');
    expect(output).not.toMatch(/Started|Succeeded|run\/99|>Send</);
  }
  controls.phase = { status: 'success', runId: '42' };
  expect(render()).toContain('href="/runs"');
  expect(render()).not.toContain('run/99');
});

it('leaves only inspection and close after an uncertain submission or conflict', () => {
  for (const phase of [
    { status: 'error', message: 'Submission uncertain — inspect Activity', retryable: false },
    { status: 'conflict', message: 'Inspect Activity. It may not be yours.', runId: '42' },
  ] as const) {
    controls.phase = phase;
    for (const output of [render(), popover()]) {
      expect(output).toContain(phase.message);
      expect(output).toContain('href="/runs"');
      expect(output).not.toMatch(/>Send<|try again|retry|couldn.t start|run\/99/i);
    }
  }
  expect(controls.trigger).not.toHaveBeenCalled();
});

it('keeps the active-run lock except on queued pin changes, which still require confirmation', () => {
  controls.isActive.mockReturnValue(true);
  expect(render()).toContain('<button disabled="">Review</button>');
  expect(render({ params: { pin_action: 'none' } })).toContain('<button disabled="">Review</button>');
  const pin = render({ params: { pin_action: 'clear' }, confirmText: 'clear' });
  expect(pin).toContain('<button>Review</button>');
  expect(pin).toContain('<button disabled="">Send</button>');
  expect(controls.trigger).not.toHaveBeenCalled();
});

it('never offers a confirm action with an incomplete or legacy selector', () => {
  for (const output of [
    render({ alias: 'bulk_freeze', params: { batch_id: 'b1', confirm_execute: true } }),
    render({ alias: 'cleanup', params: { full_name: 'c.s.t' } }),
    render({ alias: 'campaign', params: {} }),
  ]) {
    expect(output).toMatch(/review the exact scope/i);
    expect(output).not.toMatch(/undefined|>Send</);
  }
  expect(controls.trigger).not.toHaveBeenCalled();
});

it('reserves even well-formed recovery parameters for the dedicated fresh review', () => {
  for (const output of [
    render({ alias: 'rollback', params: { full_name: 'c.s.t', reason: 'Restore', expected_recovery_digest: 'b'.repeat(64) } }),
    render({ alias: 'cleanup', params: { full_name: 'c.s.t', confirm_vacuum: true } }),
  ]) {
    expect(output).not.toContain('>Send<');
    expect(output).toMatch(/review the exact scope/i);
  }
  expect(controls.trigger).not.toHaveBeenCalled();
});

it('cannot substitute prefilled flags in a generic dialog for a wave or batch review', () => {
  const flags = { confirm_compaction_paused: true, confirm_vacuum_window: true };
  for (const output of [
    render({ alias: 'convert', params: {
      wave_ids: 'w1', expected_plan_run_id: 'p1', expected_scope_digest: 'a'.repeat(64), ...flags,
    } }),
    render({ alias: 'bulk_convert', params: {
      batch_id: 'b1', plan_run_id: 'p1', expected_batch_digest: 'a'.repeat(64), ...flags,
    } }),
  ]) {
    expect(output).toMatch(/review.*conversion/i);
    expect(output).not.toContain('>Send<');
  }
  expect(controls.trigger).not.toHaveBeenCalled();
});

it('names the real schema and distinguishes readiness, sibling checks, preview and execution', () => {
  const campaign = render({ alias: 'campaign', params: { target_schema: 'c.s' } });
  expect(campaign).toContain('c.s');
  expect(campaign).toMatch(/readiness only/i);
  for (const alias of ['dry_run', 'validate']) {
    const check = render({ alias, params: { catalog_filter: 'c', schema_filter: 's' } });
    expect(check).toContain('c.s');
    expect(check).toMatch(/other waves/i);
  }
  const group = { plan_run_id: 'p1', wave_id: 'w1' };
  expect(render({ alias: 'freeze', params: { ...group, confirm_execute: false } })).toContain('Preview');
  expect(render({ alias: 'freeze', params: { ...group, confirm_execute: true } })).toContain('Execute');
  expect(controls.trigger).not.toHaveBeenCalled();
});

it('never mounts a workload reader or exposes an unguarded execute button in a closed dialog', () => {
  for (const alias of ['freeze', 'unfreeze_verify', 'bulk_freeze', 'bulk_unfreeze']) {
    const scope = alias.startsWith('bulk_') ? { batch_id: 'b1' } : { wave_id: 'w1' };
    const params = { plan_run_id: 'p1', ...scope };
    expect(render({ alias, params: { ...params, confirm_execute: false } })).toContain('>Send<');
    expect(render({ alias, params: { ...params, confirm_execute: true } })).not.toContain('>Send<');
  }
  const schema = { target_schema: 'c.s' };
  expect(render({ alias: 'freeze', params: { ...schema, confirm_execute: false } })).toContain('Preview');
  expect(render({ alias: 'freeze', params: { ...schema, confirm_execute: true } })).toMatch(/review the exact scope/i);
  expect(render({ alias: 'lease_ownership', params: { ...schema, confirm_execute: true } })).toContain('>Send<');
  expect(read).not.toHaveBeenCalled();
  expect(controls.trigger).not.toHaveBeenCalled();
});
