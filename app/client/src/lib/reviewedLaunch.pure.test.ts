import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { waveParams, batchParams } from './reviewedLaunch.pure';

const reviewed = JSON.parse(readFileSync(new URL('./reviewedRequests.fixture.json', import.meta.url), 'utf8')) as {
  batch: { params: Record<string, unknown> };
};
const accepted = { compaction: true, vacuum: true };
const wave = { plan_run_id: 'p1', wave_id: 'w1' };
const batch = { plan_run_id: 'p1', batch_id: 'b1' };
const digest = 'a'.repeat(64);

it('copies only reviewed wave fields and echoes both independent approvals', () => {
  const selection = { ...wave, include_streaming: true, bucket: 'streaming', operator: 'synthetic' };
  expect(waveParams(selection, digest, accepted)).toStrictEqual({
    wave_ids: 'w1', expected_plan_run_id: 'p1', expected_scope_digest: digest,
    confirm_compaction_paused: true, confirm_vacuum_window: true,
  });
});

it('matches the same strict batch body as the browser oracle', () => {
  const selection = { ...batch, confirm_execute: true, confirm: true };
  expect(batchParams(selection, digest, accepted)).toStrictEqual(reviewed.batch.params);
});

it.each([{ compaction: false, vacuum: true }, { compaction: true, vacuum: false },
  { compaction: false, vacuum: false }])('does not infer either approval: %o', (consent) => {
  expect(waveParams(wave, digest, consent)).toBeNull();
  expect(batchParams(batch, digest, consent)).toBeNull();
});

it.each(['', ' p1', 'p1,p2', 'p1;p2', 'p1\n'])('never repairs a partial or ambiguous pin %j', (value) => {
  expect(waveParams({ ...wave, wave_id: value }, digest, accepted)).toBeNull();
  expect(batchParams({ ...batch, batch_id: value }, digest, accepted)).toBeNull();
  expect(waveParams({ ...wave, plan_run_id: value }, digest, accepted)).toBeNull();
  expect(batchParams({ ...batch, plan_run_id: value }, digest, accepted)).toBeNull();
});

it.each(['', digest.toUpperCase(), digest.slice(1), `${digest}0`])('rejects malformed digests %s', (value) => {
  expect(waveParams(wave, value, accepted)).toBeNull();
  expect(batchParams(batch, value, accepted)).toBeNull();
});
