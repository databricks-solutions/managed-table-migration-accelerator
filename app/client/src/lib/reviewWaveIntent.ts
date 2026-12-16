import { convertGateReady, type GateChecklistInput } from '../components/gateChecklist.pure';
import type { TriggerParams, TriggerPhase } from '../hooks/useJobTrigger';
import { waveParams } from './reviewedLaunch.pure';
import { sameWaveReview, type WaveReview } from './reviewScope.pure';

export async function fetchWaveReview(waveId: string, signal: AbortSignal): Promise<unknown> {
  const target = encodeURIComponent(`wave:${waveId}`);
  const response = await fetch(`/api/convert/preflight?target=${target}`, {
    method: 'GET', signal, cache: 'no-store', redirect: 'error', headers: { accept: 'application/json' },
  });
  if (response.status !== 200) throw Error(`Preflight ${response.status}`);
  const report: unknown = await response.json();
  signal.throwIfAborted();
  return report;
}

/** One per displayed review, consumed before yielding to React or the network.
 * Cancel can abandon a queued check, never recall an already submitted job. */
export function waveIntent() {
  let consumed = false;
  const controller = new AbortController();
  const { signal } = controller;
  async function confirm(
    input: GateChecklistInput,
    recheck: (signal: AbortSignal) => Promise<WaveReview>,
    trigger: (alias: 'convert', params: TriggerParams) => Promise<TriggerPhase>,
  ): Promise<TriggerPhase | { status: 'changed' }> {
    const { review, acknowledged } = input;
    if (consumed || signal.aborted || review.kind !== 'ready' || !convertGateReady(input)) return { status: 'idle' };
    consumed = true;
    let fresh: WaveReview;
    try {
      fresh = await recheck(signal);
    } catch {
      return { status: 'changed' };
    }
    if (signal.aborted) return { status: 'idle' };
    if (!sameWaveReview(review, fresh)) return { status: 'changed' };
    const params = waveParams(review.pin, review.report.scope_digest, {
      compaction: acknowledged.compaction, vacuum: acknowledged.vacuum,
    });
    return params ? trigger('convert', params) : { status: 'changed' };
  }
  return { confirm, cancel: () => controller.abort() };
}
