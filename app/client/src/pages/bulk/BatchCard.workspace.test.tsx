import { act, Children, isValidElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { BatchCard, type BatchMemberRow } from './BatchCard';
import { BatchConsent, BatchReviewDialog } from './BatchReviewDialog';
import { batchFixture } from './batchReview.testutil';

const config = vi.hoisted(() => ({
  catalog: 'c', schema: 's', user: null, refreshToken: 'same',
  workspaceHost: 'one.example', workspaceId: '1',
}));
vi.mock('../../context/CatalogProvider', () => ({ useCatalog: () => config }));
vi.mock('../../context/ActiveRunsProvider', () => ({ useActiveRuns: () => ({ runs: [], isActive: () => false }) }));
vi.mock('react-router', () => ({ Link: () => null, useLocation: () => ({ key: 'same' }) }));
vi.mock('../../components/Stepper', () => ({ Stepper: () => null }));
vi.mock('../../components/FinishStepCta', () => ({ FinishStepCta: () => null }));
vi.mock('./BulkPrechecksPanel', () => ({ BulkPrechecksPanel: () => null }));

// Keep the actual keyed dialog and its layout cleanup. Only the AppKit presentation
// is stripped so React can reconcile the card in Node without a browser or DOM.
function dialogOnly(children: ReactNode): ReactNode {
  return Children.map(children, (child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return null;
    return child.type === BatchReviewDialog ? child : dialogOnly(child.props.children);
  });
}
type Dialog = { open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode };
let dialog: Dialog;
let confirm: ComponentProps<typeof BatchConsent>['onConfirm'];
vi.mock('@databricks/appkit-ui/react', () => ({
  Card: ({ children }: { children: ReactNode }) => dialogOnly(children),
  Badge: 'span', CardHeader: 'div', CardTitle: 'h2', CardContent: 'div', CardDescription: 'div',
  AlertDialog: (props: Dialog) => { dialog = props; return props.children; },
  AlertDialogTrigger: () => null, AlertDialogHeader: 'header', AlertDialogTitle: 'h2',
  AlertDialogDescription: 'p', AlertDialogFooter: 'footer', AlertDialogCancel: 'button', Button: 'button', Spinner: 'span',
}));
vi.mock('../../components/JobTriggerDialog', () => ({
  JobTriggerDialog: () => null,
  ReviewDialogContent: ({ children }: { children: ReactNode }) => {
    Children.forEach(children, (child) => {
      if (isValidElement<ComponentProps<typeof BatchConsent>>(child) && child.type === BatchConsent) {
        confirm = child.props.onConfirm;
      }
    });
    return null;
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  config.workspaceHost = 'one.example';
  config.workspaceId = '1';
});

const flush = (action: () => void) => act(() => Promise.resolve().then(action));

it.each([
  ['workspaceHost', 'ready'], ['workspaceId', 'ready'],
  ['workspaceHost', 'checking'], ['workspaceId', 'checking'],
] as const)('remounts and invalidates consent when only %s changes while %s', async (field, phase) => {
  const { rows, rollup, response } = batchFixture();
  let settle!: (reply: Response) => void;
  const delayed = new Promise<Response>((resolve) => { settle = resolve; });
  const http = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(response)).mockReturnValueOnce(delayed);
  vi.stubGlobal('fetch', http);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', { HTMLIFrameElement: class {} });
  const container = Object.assign(new EventTarget(), { nodeType: 11, ownerDocument: new EventTarget() });
  const root = createRoot(container as DocumentFragment);
  const render = () => flush(() => root.render(
    <BatchCard members={rows as BatchMemberRow[]} rollup={rollup} planRunId="p1" bulkMaxParallel={4} />,
  ));
  try {
    await render();
    await flush(() => dialog.onOpenChange(true));
    await render();
    expect(dialog.open).toBe(true);
    const originalConfirm = confirm;
    const approve = () => originalConfirm({ typed: 'b1', recency: true, compaction: true, vacuum: true, readers: true });
    if (phase === 'checking') await flush(approve);
    const reads = phase === 'checking' ? 2 : 1;
    expect(http).toHaveBeenCalledTimes(reads);
    const signal = http.mock.calls[reads - 1][1]?.signal;
    expect(signal?.aborted).toBe(false);

    config[field] = field === 'workspaceHost' ? 'two.example' : '2';
    await render();
    expect(dialog.open).toBe(false);
    expect(signal?.aborted).toBe(true);
    await flush(approve); // A callback from the old form must be inert.
    await flush(() => settle(Response.json(response))); // A late, identical reply ignores abort.
    expect(http).toHaveBeenCalledTimes(reads);
    expect(http.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  } finally {
    await flush(() => root.unmount());
  }
});
