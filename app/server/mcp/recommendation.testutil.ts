import { backendStepJobAlias } from './stepJobAlias.testutil.js';

const aliases = backendStepJobAlias();
const reasons: Record<string, string> = {
  unfreeze: 'PENDING_RESTART', validate: 'VALIDATION', lease: 'AUTHORIZE', replan: 'UNPLANNED',
};

/** Warehouse-shaped row from conductor.build_next_action_row (stringified booleans and JSON). */
export function recommendation(kind: string, overrides: Record<string, unknown> = {}) {
  const active = !!aliases[kind] && kind !== 'replan';
  const group = active ? 'cat.bronze' : null;
  return {
    as_of: '2026-12-13T12:01:02.345678Z', scope_key: '*', snapshot_id: 'snapshot-1',
    disposition: active ? 'ACTIVE' : kind === 'replan' ? 'NEEDS_PLAN' : kind === 'done' ? 'FINISHED' : 'REVIEW',
    evidence_complete: 'true', plan_finished: String(kind === 'done'),
    remaining_reasons: JSON.stringify(kind === 'done' ? [] : [reasons[kind] ?? kind.toUpperCase()]),
    plan_run_id: kind === 'replan' ? null : 'p1', next_wave_id: active ? 'wave_02' : null,
    next_step_kind: kind, next_job_alias: aliases[kind] ?? null, next_bucket: active ? 'normal' : null,
    next_group_key: group, next_selector: group, resume_needed: 'false',
    ...overrides,
  };
}

export const liveWave = {
  plan_run_id: 'p1', wave_id: 'wave_02', group_key: 'cat.bronze', bucket: 'normal',
  converting: '0', rolling_back: '0', claimed: '0', plan_stale: 'false',
  wave_state: 'READY', fully_migrated: 'false', membership_complete: 'true',
};
