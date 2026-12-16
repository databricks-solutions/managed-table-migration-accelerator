import type { WaveReview } from '../lib/reviewScope.pure';
import { WAVE_REVIEW_COPY as copy } from './waveReviewCopy';

export type AckItemId = keyof typeof copy.acks;
export type GateAcknowledged = Record<AckItemId, boolean>;
export const NO_ACKS: GateAcknowledged = { recency: false, compaction: false, vacuum: false, readers: false };

export interface GateChecklistInput {
  review: WaveReview;
  acknowledged: GateAcknowledged;
  typed: string;
  blockedByRun: boolean;
}

/** Human decisions only. No checkbox can satisfy a missing server check. */
export function checklistItems({ review, acknowledged }: GateChecklistInput) {
  if (review.kind !== 'ready') return [];
  const readers = review.report.impacts.external_readers;
  const ids: AckItemId[] = ['recency', 'compaction', 'vacuum'];
  if (readers.undecided.length || readers.fgac_required.length) ids.push('readers');
  return ids.map((id) => ({ id, ...copy.acks[id], done: acknowledged[id] === true }));
}

export function convertGateOutstanding(input: GateChecklistInput) {
  const { review, typed, blockedByRun } = input;
  const items: { id: string; label: string; done: boolean }[] = checklistItems(input);
  if (review.kind === 'ready') {
    const id = review.report.wave_id;
    items.push({ id: 'confirm', label: copy.type(id), done: typed === id });
  } else {
    items.push({ id: 'review', label: copy.inspect, done: false });
  }
  if (blockedByRun) items.push({ id: 'run', label: copy.inspectRuns, done: false });
  return { items, remaining: items.filter((item) => !item.done).length };
}

export function convertGateReady(input: GateChecklistInput): boolean {
  return input.review.kind === 'ready' && input.blockedByRun === false && convertGateOutstanding(input).remaining === 0;
}
