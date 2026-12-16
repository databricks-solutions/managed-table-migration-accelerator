import { useLayoutEffect, useRef, useState } from 'react';
import {
  readRecoveryReview, rollbackParams, rollbackSelector, sameRecoveryReview,
  type Approval, type RecoveryReview, type RollbackSelector,
} from '../pages/convert/recoveryReview.pure';
import type { useJobTrigger } from './useJobTrigger';

type Trigger = ReturnType<typeof useJobTrigger>['trigger'];
export type RollbackState =
  | { status: 'loading' | 'checking' | 'invalid' }
  | { status: 'ready'; review: RecoveryReview; generation: number };

async function read(selector: RollbackSelector, signal: AbortSignal) {
  try {
    const response = await fetch(`/api/rollback/impact?${new URLSearchParams(selector)}`, {
      method: 'GET', cache: 'no-store', redirect: 'error', signal, headers: { accept: 'application/json' },
    });
    return response.status === 200 ? readRecoveryReview(selector, await response.json()) : null;
  } catch {
    return null;
  }
}

// Only retire a review, never open a window. A slow read or a clock behind
// the warehouse must not extend the interval the server observed. Round down.
function staleAt({ nextBoundaryUs, evaluatedUs }: RecoveryReview, started: number) {
  if (nextBoundaryUs === null || evaluatedUs === null) return Infinity;
  return Math.min(Number(nextBoundaryUs / 1000n), started + Number((nextBoundaryUs - evaluatedUs) / 1000n));
}

/** One open dialog. Every replacement read consumes the old approvals, even
 * when the next snapshot is identical. Only the explicit confirm path submits. */
export function beginRollbackReview(selected: RollbackSelector, publish: (state: RollbackState) => void) {
  const selector = rollbackSelector(selected);
  let current: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let displayed: RecoveryReview | null = null;
  let expires = Infinity;
  let generation = 0;
  let closed = false;

  function discard() {
    displayed = null;
    current?.abort();
    clearTimeout(timer);
  }

  function suspend() {
    discard();
    publish({ status: 'loading' });
  }

  function recheck() {
    void refresh();
  }

  async function refresh() {
    if (closed) return;
    suspend();
    if (!selector) return publish({ status: 'invalid' });
    if (document.hidden) return;
    current = new AbortController();
    const { signal } = current;
    const started = Date.now();
    const review = await read(selector, signal);
    if (signal.aborted) return;
    if (!review) return publish({ status: 'invalid' });
    expires = staleAt(review, started);
    const remaining = expires - Date.now();
    if (remaining <= 0) return publish({ status: 'invalid' });
    if (Number.isFinite(remaining)) timer = setTimeout(recheck, Math.min(remaining, 2_147_483_647));
    displayed = review;
    publish({ status: 'ready', review, generation: ++generation });
  }

  function cancel() {
    closed = true;
    discard();
    window.removeEventListener('blur', suspend);
    window.removeEventListener('focus', recheck);
    document.removeEventListener('visibilitychange', recheck);
  }

  window.addEventListener('blur', suspend);
  window.addEventListener('focus', recheck);
  document.addEventListener('visibilitychange', recheck);
  return {
    loaded: refresh(),
    cancel,
    async confirm(approved: RecoveryReview | null, input: Approval, trigger: Trigger) {
      if (!selector || !approved || approved !== displayed || !current) return;
      const params = rollbackParams(approved, input);
      if (!params) return;
      displayed = null; // lock synchronously, including a second click before React renders
      const { signal } = current;
      const started = Date.now();
      if (started >= expires || document.hidden) return refresh();
      publish({ status: 'checking' });
      const fresh = await read(selector, signal);
      if (signal.aborted) return;
      cancel();
      if (!fresh || !sameRecoveryReview(approved, fresh) || document.hidden ||
        Date.now() >= Math.min(expires, staleAt(fresh, started))) {
        return publish({ status: 'invalid' });
      }
      return trigger('rollback', params);
    },
  };
}

/** Opened by a deliberate review click, never by a URL or a candidate read. */
export function useRollbackImpact(selector: RollbackSelector) {
  const [state, setState] = useState<RollbackState | null>(null);
  const session = useRef<ReturnType<typeof beginRollbackReview> | null>(null);
  useLayoutEffect(() => () => session.current?.cancel(), []);

  function open(next: boolean) {
    session.current?.cancel();
    session.current = next ? beginRollbackReview(selector, setState) : null;
    if (!next) setState(null);
  }

  function confirm(input: Approval, trigger: Trigger) {
    return state?.status === 'ready' ? session.current?.confirm(state.review, input, trigger) : undefined;
  }
  return { state, open, confirm };
}
