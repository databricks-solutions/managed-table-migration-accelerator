import type { useJobTrigger, TriggerPhase } from '../../hooks/useJobTrigger';
import { batchParams } from '../../lib/reviewedLaunch.pure';
import { readBatchReview, sameBatchReview, type BatchReview, type BatchTarget } from './batchReview.pure';

export const emptyBatchConsent = { typed: '', compaction: false, vacuum: false, recency: false, readers: false };
type Consent = typeof emptyBatchConsent;
type Trigger = ReturnType<typeof useJobTrigger>['trigger'];
export type BatchReviewState =
  | { status: 'loading' | 'checking' | 'invalid' }
  | { status: 'ready'; review: BatchReview };

export function batchConfirmed(review: BatchReview, consent: Consent): boolean {
  return consent.typed === review.batch_id && consent.recency === true && consent.compaction === true
    && consent.vacuum === true && (!review.readerWarning || consent.readers === true);
}

/** Created by a deliberate open/review click, never by a mount or focus effect. */
export function beginBatchReview(target: BatchTarget, publish: (state: BatchReviewState) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  const query = new URLSearchParams({ target: `batch:${target.batch_id}`, for: 'bulk_convert' });
  async function read() {
    try {
      const response = await fetch(`/api/convert/preflight?${query}`, {
        method: 'GET', cache: 'no-store', redirect: 'error', signal, headers: { accept: 'application/json' },
      });
      return response.status === 200 ? readBatchReview(target, await response.json()) : null;
    } catch {
      return null;
    }
  }

  let displayed: BatchReview | null = null;
  publish({ status: 'loading' });
  const loaded = read().then((review) => {
    if (signal.aborted) return;
    displayed = review;
    publish(review ? { status: 'ready', review } : { status: 'invalid' });
  });
  return {
    loaded,
    cancel() {
      displayed = null;
      controller.abort();
    },
    async confirm(approved: BatchReview | null, consent: Consent, trigger: Trigger): Promise<TriggerPhase | undefined> {
      // Even identical data from another open of this dialog needs its own human approvals.
      if (!approved || approved !== displayed || !batchConfirmed(approved, consent)) return;
      displayed = null; // Consume synchronously, before the first await or React render.
      publish({ status: 'checking' });
      const fresh = await read();
      if (signal.aborted) return;
      const { plan_run_id, batch_id, batch_digest } = approved;
      const params = fresh && sameBatchReview(approved, fresh)
        ? batchParams({ plan_run_id, batch_id }, batch_digest, { compaction: consent.compaction, vacuum: consent.vacuum })
        : null;
      if (!params) {
        publish({ status: 'invalid' });
        return;
      }
      return trigger('bulk_convert', params);
    },
  };
}
