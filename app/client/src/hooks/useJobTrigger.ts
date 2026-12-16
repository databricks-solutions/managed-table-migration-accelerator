import { useLayoutEffect, useRef, useState } from 'react';
import { TRIGGER_COPY } from '../components/triggerCopy';
import { useActiveRuns } from '../context/ActiveRunsProvider';
import { activeRunSeed } from '../context/activeRuns.pure';
import type { TriggerParams } from '../lib/triggerParams.pure';
import {
  lockedError, queuedPin, requestIdSchema, triggerResponse, uncertain, validTriggerParams, type TriggerPhase,
} from './jobTriggerContract';

export type { TriggerPhase } from './jobTriggerContract';
export type { TriggerParams } from '../lib/triggerParams.pure';

// Cover the gap between dispatch and the first active-run observation, even
// across two mounted controls or a close/reopen. The server still owns dedup.
const pending = new Map<string, string>();
const SUBMISSION_TIMEOUT_MS = 60_000;

/** One confirmation per review. Only a reset and a new render can arm a new
 * intent. A stale callback or duplicate must not fire a caller's success effects. */
export function useJobTrigger() {
  const [phase, setPhase] = useState<TriggerPhase>({ status: 'idle' });
  const [generation, setGeneration] = useState(0);
  const intent = useRef({ generation, consumed: false });
  const { isActive, markActive, markUncertain, refetch } = useActiveRuns();
  // A final review may be awaiting a read while an active-run poll lands.
  const active = useRef<typeof isActive | null>(isActive);
  useLayoutEffect(() => {
    active.current = isActive;
    return () => { active.current = null; };
  }, [isActive]);

  async function trigger(alias: string, params?: TriggerParams): Promise<TriggerPhase> {
    if (!active.current || intent.current.generation !== generation || intent.current.consumed) {
      return { status: 'idle' };
    }
    intent.current.consumed = true;
    setPhase({ status: 'submitting' });
    const next = await submit(alias, params, active.current(alias));
    // Activity outlives the dialog. Record the validated parent or the original
    // uncertain request before retiring UI callbacks. A conflict is another run.
    if ((next.status === 'success' || next.status === 'conflict') && next.runId) {
      const run = activeRunSeed(alias, next.runId, next.runPageUrl);
      markActive(next.status === 'success' ? run : { ...run, state: null });
      refetch();
    } else if (next.status === 'error' && next.uncertain) {
      markUncertain(next.uncertain);
    }
    if (!active.current || intent.current.generation !== generation) return { status: 'idle' };
    setPhase(next);
    return next;
  }

  function reset() {
    if (intent.current.generation !== generation) return;
    intent.current = { generation: generation + 1, consumed: false };
    setGeneration(generation + 1);
    setPhase({ status: 'idle' });
  }

  return { phase, trigger, reset };
}

async function submit(alias: string, params: TriggerParams | undefined, running: boolean): Promise<TriggerPhase> {
  // Do not strip unexpected fields from a reviewed request to make it pass.
  if (!validTriggerParams(alias, params)) return lockedError(TRIGGER_COPY.invalid);
  const pin = queuedPin(alias, params);
  if (running && !pin) return lockedError(TRIGGER_COPY.active);
  const key = pin ? JSON.stringify([alias, params?.pin_action, params?.pin_scope, params?.pin_rank]) : alias;
  if (pin ? pending.has(key) : [...pending.values()].includes(alias)) return lockedError(TRIGGER_COPY.pending);

  pending.set(key, alias);
  let requestId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    requestId = requestIdSchema.parse(crypto.randomUUID());
    const controller = new AbortController();
    // Bound both the POST and the body read. Aborting our wait does not cancel
    // a Jobs run and is never evidence that nothing happened.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Submission timeout'));
      }, SUBMISSION_TIMEOUT_MS);
    });
    const response = fetch(`/api/jobs/${alias}/trigger`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: requestId, params: cleanParams(params) }),
      signal: controller.signal,
    }).then(async (res) => ({ status: res.status, data: await res.json() as unknown }));
    const { status, data } = await Promise.race([response, timeout]);
    return triggerResponse(status, data, alias, requestId);
  } catch {
    return requestId ? uncertain(alias, requestId) : lockedError(TRIGGER_COPY.noRequestId);
  } finally {
    clearTimeout(timer);
    pending.delete(key);
  }
}

/** Drop undefined/empty params so an optional knob left blank is never sent. */
export function cleanParams(p?: TriggerParams): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  if (!p) return out;
  for (const [k, v] of Object.entries(p)) {
    if (v !== undefined && v !== '') out[k] = v;
  }
  return out;
}
