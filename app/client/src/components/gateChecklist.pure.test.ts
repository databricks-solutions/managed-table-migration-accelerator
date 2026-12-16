import { expect, it } from 'vitest';
import { readWaveReview, inspection } from '../lib/reviewScope.pure';
import { member, waveFixture } from '../lib/reviewWave.testutil';
import {
  checklistItems, convertGateOutstanding, convertGateReady, NO_ACKS, type GateChecklistInput,
} from './gateChecklist.pure';

const approvals = { compaction: true, vacuum: true, recency: true, readers: false };
const ready: GateChecklistInput = {
  review: readWaveReview(waveFixture()), typed: 'w', blockedByRun: false, acknowledged: approvals,
};

it('requires explicit, initially empty maintenance and recency attestations on every review', () => {
  expect(NO_ACKS).toEqual({ compaction: false, vacuum: false, recency: false, readers: false });
  const initial = { ...ready, typed: '', acknowledged: NO_ACKS };
  expect(convertGateOutstanding(initial).remaining).toBe(4);
  expect(checklistItems(initial).map((i) => i.id)).toEqual(['recency', 'compaction', 'vacuum']);
  const vacuum = checklistItems(initial).find((i) => i.id === 'vacuum')!;
  expect(vacuum.detail).toMatch(/all clients/i);
  expect(vacuum.detail).toMatch(/120 minutes/);
  expect(vacuum.detail).toMatch(/active or scheduled through conversion/);
  expect(convertGateReady(initial)).toBe(false);
  expect(convertGateReady(ready)).toBe(true);
  expect(convertGateOutstanding(ready).remaining).toBe(0);
});

it.each(['recency', 'compaction', 'vacuum'])('cannot infer %s from the other boxes or proposal', (id) => {
  for (const value of [false, null, 'true', undefined]) {
    const input = { ...ready, acknowledged: { ...approvals, [id]: value } };
    expect(convertGateOutstanding(input).remaining).toBe(1);
    expect(convertGateReady(input)).toBe(false);
  }
});

it.each(['', 'w ', ' w', 'W', 'w,x', 'c.s', 'pilot'])('requires the unmodified reviewed ID, not "%s"', (typed) => {
  expect(convertGateReady({ ...ready, typed })).toBe(false);
  expect(convertGateOutstanding({ ...ready, typed }).items.find((i) => i.id === 'confirm')?.done).toBe(false);
});

it('cannot acknowledge a failed permission or coverage read, active run, missing scope or changed review', () => {
  const granted = { ...approvals, readers: true, actions: true, freeze: true, permissions: true };
  expect(convertGateReady({ ...ready, acknowledged: granted, blockedByRun: true })).toBe(false);
  const failed = waveFixture();
  failed.report.impacts.authority.not_authorized = 1;
  const gap = waveFixture();
  gap.report.impacts.freeze.coverage.writer = 'UNVERIFIED';
  for (const review of [readWaveReview(gap), readWaveReview(failed), inspection('read'), inspection('changed')]) {
    const input = { ...ready, acknowledged: granted, review };
    expect(convertGateReady(input)).toBe(false);
    expect(checklistItems(input)).toEqual([]);
  }
});

it.each(['UNDECIDED', 'FGAC_REQUIRED'])('keeps the additional %s reader acknowledgement UI-only', (code) => {
  const f = waveFixture();
  f.scope[0].reader_readiness = code;
  f.report.impacts.external_readers[code === 'UNDECIDED' ? 'undecided' : 'fgac_required'] = [member.full_name];
  const input = { ...ready, review: readWaveReview(f) };
  expect(convertGateReady(input)).toBe(false);
  expect(checklistItems(input).find((i) => i.id === 'readers')?.detail).toMatch(/reader teams/);
  expect(convertGateReady({ ...input, acknowledged: { ...approvals, readers: true } })).toBe(true);
});
