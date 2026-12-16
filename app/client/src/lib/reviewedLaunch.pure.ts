import { validTriggerParams } from '../hooks/jobTriggerContract';
import type { TriggerParams } from './triggerParams.pure';
import type { WavePin } from './reviewScope.pure';

type Consent = { compaction: boolean; vacuum: boolean };
type BatchPin = { plan_run_id: string; batch_id: string };

// Never spread a proposal, form state or a pin into the Jobs request. In
// particular, the suggested tool arguments are not operator confirmations.
export function waveParams(pin: WavePin, digest: string, consent: Consent): TriggerParams | null {
  const params = {
    wave_ids: pin.wave_id,
    expected_plan_run_id: pin.plan_run_id,
    expected_scope_digest: digest,
    confirm_compaction_paused: consent.compaction,
    confirm_vacuum_window: consent.vacuum,
  };
  return validTriggerParams('convert', params) ? params : null;
}

export function batchParams(pin: BatchPin, digest: string, consent: Consent): TriggerParams | null {
  const params = {
    plan_run_id: pin.plan_run_id,
    batch_id: pin.batch_id,
    expected_batch_digest: digest,
    confirm_compaction_paused: consent.compaction,
    confirm_vacuum_window: consent.vacuum,
  };
  return validTriggerParams('bulk_convert', params) ? params : null;
}
