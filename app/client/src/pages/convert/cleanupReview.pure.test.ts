import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { cleanupIntent, matchCleanup, readCleanupCandidates } from './cleanupReview.pure';

const row = {
  catalog: 'c', schema: 's', table_name: 't', full_name: 'c.s.t',
  conversion_cycle_id: 'cycle', uc_table_id: 'object', po_enabled: false,
  disposition: 'ELIGIBLE', reason: 'after_cleanup_deadline',
  deadline_at: '2026-01-15 01:00:00.654321', evaluated_at: '2026-01-15 01:00:00.654322',
};
const later = { ...row, evaluated_at: '2026-01-15 01:00:00.654323' };
const read = (data: unknown) => readCleanupCandidates({ data, loading: false, error: null });
const shown = read([row]);
if (!Array.isArray(shown)) throw Error('Expected a cleanup candidate');
const review = shown[0];
const consent = { review, typed: row.full_name, confirmed: true };

it('matches decoded identifier components to their exact spelling without losing other candidates', () => {
  const decoded = { ...row, catalog: false, schema: true, table_name: false, full_name: 'false.true.false' };
  expect(read([row, decoded])).toEqual([row, { ...decoded, catalog: 'false', schema: 'true', table_name: 'false' }]);
  expect(read([row, { ...decoded, table_name: true }])).toBe('failed');
});

it('distinguishes an initial idle read, loading, failed or incomplete evidence, and an empty result', () => {
  expect(read(null)).toBe('loading');
  expect(readCleanupCandidates({ data: [row], loading: true })).toBe('loading');
  expect(readCleanupCandidates({ data: [row], loading: false, error: 'denied' })).toBe('failed');
  expect(readCleanupCandidates({ data: [row], loading: false, errorCode: 'old schema' })).toBe('failed');
  expect(read([])).toStrictEqual([]);
  for (const data of [row, [null], [row, row], [later, { ...row, full_name: 'c.s.x', table_name: 'x' }],
    [row, { ...row, full_name: 'c.s.T', table_name: 'T' }]]) {
    expect(read(data)).toBe('failed');
  }
});

it('requires the exact SQL decision, three-part identity, and valid operation-specific timestamp evidence', () => {
  for (const change of [
    { full_name: '' }, { full_name: ' c.s.t' }, { full_name: 'c.s.*', table_name: '*' }, { full_name: 'c.s.t,c.s.x' },
    { schema: 'wrong' }, { uc_table_id: null }, { conversion_cycle_id: ' ' }, { conversion_cycle_id: 'cycle ' },
    { disposition: null }, { disposition: 'SKIP_PO' }, { reason: 'at_deadline' }, { po_enabled: true },
    { po_enabled: null }, { po_enabled: 'false' }, { evaluated_at: null }, { deadline_at: 'not a date' },
    { evaluated_at: row.deadline_at }, { evaluated_at: '2026-01-15T01:00:00.654320Z' },
  ]) expect(read([{ ...row, ...change }]), JSON.stringify(change)).toBe('failed');
  expect(read([{ ...row, full_name: 'c.s.商品-1', table_name: '商品-1' }])).toHaveLength(1);
});

it('ignores rounded days and converted_at, but requires a later check of the same deadline, cycle and object', () => {
  const fresh = { ...later, days_since_convert: '0', converted_at: null };
  expect(matchCleanup(review, read([fresh]))?.full_name).toBe('c.s.t');
  for (const data of [[], [row], [later, later], [{ ...later, evaluated_at: '2026-01-14T12:00:00Z' }],
    [{ ...later, full_name: 'c.s.T', table_name: 'T' }], [{ ...later, uc_table_id: 'other' }],
    [{ ...later, conversion_cycle_id: 'next' }], [{ ...later, deadline_at: '2026-01-15T01:00:00.654320Z' }],
    [{ ...later, po_enabled: true, disposition: 'SKIP_PO', reason: 'po_enabled' }]]) {
    expect(matchCleanup(review, read(data))).toBeNull();
  }
});

const age = JSON.parse(readFileSync(new URL(
  '../../../../../backend/src/tests/fixtures/recovery_age_cases.json', import.meta.url,
), 'utf8')) as { id: string; now: string | null; cleanup: boolean; reason: string }[];

it.each(age)('$id: only the server-supplied cleanup decision can proceed', async (example) => {
  // SQL omits all holds and unproven bounds. A stale picker cannot fill that gap.
  const deadline_at = example.id === 'R02-second-after' ? '2026-01-15T00:00:00Z' : row.deadline_at;
  const target = { ...row, deadline_at, evaluated_at: example.now, reason: example.reason };
  const result = read(example.cleanup ? [target] : []);
  const trigger = vi.fn();
  if (example.cleanup) {
    expect(result).toHaveLength(1);
    return;
  }
  await cleanupIntent().confirm(consent, () => Promise.resolve(result), trigger);
  expect(trigger).not.toHaveBeenCalled();
  expect(read([target])).toBe('failed');
});

it('discards a pending recheck on cancellation and consumes a failed recheck', async () => {
  const trigger = vi.fn();
  const intent = cleanupIntent();
  const pending = intent.confirm(consent, () => Promise.resolve(read([later])), trigger);
  intent.cancel();
  await pending;
  const failed = cleanupIntent();
  await failed.confirm(consent, () => Promise.reject(Error('warehouse stopped')), trigger);
  await failed.confirm(consent, () => Promise.resolve(read([later])), trigger);
  expect(trigger).not.toHaveBeenCalled();
});
