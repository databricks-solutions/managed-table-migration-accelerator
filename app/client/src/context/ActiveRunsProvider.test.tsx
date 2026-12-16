import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useJobTrigger } from '../hooks/useJobTrigger';
import { ActiveRunsProvider, useActiveRuns } from './ActiveRunsProvider';

const initial = {
  workspaceHost: 'example.invalid', workspaceId: '10', user: 'operator', catalog: 'c', schema: 's',
  refreshToken: 'initial', bumpRefresh: vi.fn(),
};
let scope = { ...initial };
vi.mock('./CatalogProvider', () => ({ useCatalog: () => scope }));

const requestId = '00000000-0000-4000-8000-000000000001';
const post = vi.fn<typeof fetch>();
let root: Root;
let activity: ReturnType<typeof useActiveRuns>;
let job: ReturnType<typeof useJobTrigger>;

// Node-only, no host elements. Mount the real provider and unmount just the
// trigger so React runs the hook's layout cleanup while the POST is pending.
function Activity() {
  const current = useActiveRuns();
  useLayoutEffect(() => { activity = current; });
  return null;
}
function Dialog() {
  const current = useJobTrigger();
  useLayoutEffect(() => { job = current; });
  return null;
}
async function render(open: boolean) {
  // Flush the provider's initial async Jobs poll as well as the render.
  await act(() => {
    root.render(<ActiveRunsProvider><Activity />{open && <Dialog />}</ActiveRunsProvider>);
    return Promise.resolve();
  });
}

beforeEach(async () => {
  scope = { ...initial };
  const doc = new EventTarget();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { document: doc, setTimeout, clearTimeout, HTMLIFrameElement: class {} }));
  vi.stubGlobal('document', doc);
  vi.stubGlobal('crypto', { randomUUID: () => requestId });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => init.method === 'POST'
    ? post(url, init) : Promise.resolve(Response.json({ runs: [] })));
  root = createRoot(Object.assign(new EventTarget(), { nodeType: 11, ownerDocument: doc }) as unknown as DocumentFragment);
  await render(true);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('keeps a late lost response in Activity through navigation and refresh without rearming the caller', async () => {
  let reject!: (error: Error) => void;
  post.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  const closed = job;
  let result!: ReturnType<typeof job.trigger>;
  act(() => { result = closed.trigger('profiler'); });
  await render(false);
  await act(async () => {
    reject(new Error('offline'));
    expect(await result).toEqual({ status: 'idle' });
    expect(await closed.trigger('profiler')).toEqual({ status: 'idle' });
    activity.refetch();
  });
  scope.refreshToken = 'refreshed';
  await render(true);
  expect(activity.uncertainSubmissions).toStrictEqual([{ alias: 'profiler', requestId }]);
  expect(activity.runs).toEqual([]);
  expect(activity.successes).toEqual([]);
  expect(activity.failures).toEqual([]);
  expect(job.phase).toEqual({ status: 'idle' });
  expect(post).toHaveBeenCalledTimes(1);
});

it('keeps the request after an inline error closes and dismisses only the inspected request', async () => {
  post.mockRejectedValueOnce(new Error('lost'));
  await act(async () => { await job.trigger('profiler'); });
  expect(job.phase).toMatchObject({ status: 'error', retryable: false });
  const first = { alias: 'profiler', requestId };
  const second = { alias: 'profiler', requestId: '00000000-0000-4000-8000-000000000002' };
  await render(false);
  expect(activity.uncertainSubmissions).toEqual([first]);
  act(() => { activity.markUncertain(second); activity.dismissUncertain(first.requestId); });
  expect(activity.uncertainSubmissions).toEqual([second]);
  expect(post).toHaveBeenCalledTimes(1);
});

it.each(['user', 'workspaceHost', 'workspaceId'] as const)('isolates old and late notices on %s change', async (key) => {
  const old = activity;
  const submission = { alias: 'convert', requestId };
  act(() => { old.markUncertain(submission); old.markUncertain(submission); });
  expect(activity.uncertainSubmissions).toEqual([submission]);
  scope[key] += '-other';
  await render(false);
  act(() => old.markUncertain(submission));
  expect(activity.uncertainSubmissions).toEqual([]);
  expect(post).not.toHaveBeenCalled();
});
