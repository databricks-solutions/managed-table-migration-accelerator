import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { coerceQueryBooleans } from '../../lib/coerceQueryBooleans.pure';
import { HistoricalGates } from './HistoricalGates';
import { historicalGates } from './historicalGates.pure';

const read = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/useMigrationQuery', () => ({ useMigrationQuery: read }));
// Keep the real DataSurface state transitions without loading the browser chart bundle in Node.
vi.mock('@databricks/appkit-ui/react', () => ({ Skeleton: 'div' }));
vi.mock('../../components/ControlPlaneStaleCard', () => ({ ControlPlaneStaleCard: () => null }));

const plan = 'example-plan';
const wave = 'wave_01';
const execution = {
  plan_run_id: plan, wave_id: wave, gate_kind: 'COMPACTION_COVERAGE',
  source: '04_convert', evaluation_id: 'exec', evaluated_at: '2026-01-03 10:00:00.123456',
  verdict: 'PASS', passed: true, item_count: 0, notes: null, job_run_id: '42',
};
const preview = {
  ...execution, source: '03_dry_run', evaluation_id: 'preview', evaluated_at: '2026-01-04T10:00:00Z',
  job_run_id: null,
};

it('shows each missing wave check as unknown, without inventing a source or time', () => {
  expect(historicalGates([], plan, wave)).toMatchObject(
    ['COMPACTION_COVERAGE', 'STREAM_STOP_COVERAGE', 'WRITER_STOP_COVERAGE', 'OWNERSHIP_COVERAGE'].map(
      (kind) => ({ kind, verdict: 'UNKNOWN', source: null, observedAt: null }),
    ),
  );
});

it('matches both pins exactly, ignoring other generations, other waves and schema observations', () => {
  const other = [
    { ...execution, plan_run_id: 'previous-plan' }, { ...execution, wave_id: 'wave_02' },
    { ...execution, wave_id: null }, { ...execution, plan_run_id: null },
  ];
  expect(historicalGates(other, plan, wave)).toEqual(historicalGates([], plan, wave));
  expect(historicalGates([...other, execution], plan, wave)[0]).toMatchObject({
    verdict: 'PASS', source: '04_convert', observedAt: execution.evaluated_at,
  });
});

it.each(['03_dry_run', '03c_freeze'])('retains %s provenance after AppKit normalization', (source) => {
  const rows = coerceQueryBooleans([
    { ...preview, source, gate_kind: 'STREAM_STOP_COVERAGE', passed: 'true', item_count: '0' },
    { ...execution, gate_kind: 'WRITER_STOP_COVERAGE', passed: 'false', verdict: 'FAIL', item_count: '1' },
  ]);
  expect(historicalGates(rows ?? [], plan, wave)).toMatchObject([
    { verdict: 'UNKNOWN' },
    { verdict: 'PASS', source, observedAt: preview.evaluated_at },
    { verdict: 'FAIL', source: '04_convert', observedAt: execution.evaluated_at },
    { verdict: 'UNKNOWN' },
  ]);
});

it.each(['03_dry_run', '03c_freeze'])('never replaces a known execution gap with a later %s pass', (source) => {
  const gap = { ...execution, verdict: 'FAIL', passed: false, item_count: null, notes: 'partial' };
  const rows = [{ ...preview, source }, gap];
  for (const ordered of [rows, [...rows].reverse()]) {
    expect(historicalGates(ordered, plan, wave)[0]).toMatchObject({
      verdict: 'FAIL', source: '04_convert', observedAt: execution.evaluated_at,
    });
  }
});

it('E01: preserves an unknown execution observation without promoting a preview or inventing a gap', () => {
  const unknown = { ...execution, verdict: 'UNKNOWN', passed: false, item_count: null };
  expect(historicalGates([preview, unknown], plan, wave)[0]).toMatchObject({
    verdict: 'UNKNOWN', source: '04_convert', observedAt: execution.evaluated_at,
  });
});

it('does not attribute a live convert permission check to a preview', () => {
  const rows = [{ ...preview, gate_kind: 'OWNERSHIP_COVERAGE' }];
  expect(historicalGates(rows, plan, wave)[3].verdict).toBe('UNKNOWN');
});

it.each([
  { evaluation_id: '' }, { evaluated_at: 'invalid' }, { evaluated_at: null }, { evaluated_at: '0' },
  { job_run_id: ' ' }, { notes: 'incomplete' }, { notes: undefined }, { item_count: null }, { item_count: '' },
  { item_count: '1' }, { passed: null }, { passed: false }, { verdict: 'FAIL' }, { verdict: 'NOT_REQUIRED' },
])('never falls back to a pass for incomplete or conflicting execution evidence %j', (patch) => {
  expect(historicalGates([preview, { ...execution, ...patch }], plan, wave)[0].verdict).toBe('UNKNOWN');
});

it('rejects unsupported sources, reused evaluation IDs and ambiguous results', () => {
  const reused = { ...execution, gate_kind: 'OWNERSHIP_COVERAGE' };
  expect(historicalGates([reused], plan, wave)[3].verdict).toBe('PASS');
  for (const rows of [
    [execution, reused], [{ ...preview, source: 'legacy' }], [execution, { ...execution, evaluation_id: 'other' }],
  ]) {
    expect(historicalGates(rows, plan, wave).every((check) => check.verdict === 'UNKNOWN')).toBe(true);
  }
});

function renderHistory(data: unknown[], state = {}) {
  read.mockReturnValue({ data, loading: false, error: null, warehouseStatus: null, ...state });
  return renderToStaticMarkup(createElement(HistoricalGates, { plan, wave }));
}

it('discloses historical checks, distinguishing advisory previews from execution without a launch', () => {
  const html = renderHistory([execution, { ...preview, gate_kind: 'STREAM_STOP_COVERAGE' }]);
  expect(read).toHaveBeenCalledWith('wave_gate_latest', {});
  expect(html).toMatch(/<details\b[^>]*><summary\b/);
  for (const text of [plan, wave, execution.source, execution.evaluated_at, preview.source, preview.evaluated_at,
    'Advisory preview', 'Execution', 'Unknown']) {
    expect(html).toContain(text);
  }
  expect(html).toContain('do not show whether conversion is safe now');
  expect(html).not.toMatch(/<button|<form|ready to convert|text-success|bg-success/i);
});

it('makes missing history explicit and never renders cached results during loading or errors', () => {
  expect(renderHistory([])).toContain('Unknown');
  for (const state of [{ loading: true }, { error: 'unavailable' }]) {
    expect(renderHistory([execution], state)).not.toContain(execution.evaluated_at);
  }
});
