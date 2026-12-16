import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, vi } from 'vitest';
import { overviewLandingState, profilerScopeLabel } from './overviewLanding.pure';
import { useOverviewLanding } from './useOverviewLanding';

const query = vi.hoisted(() => vi.fn<(key: string) => unknown>());
vi.mock('../../hooks/useMigrationQuery', () => ({ useMigrationQuery: query }));

const empty = { tables_discovered: '0', schemas_discovered: 0, last_assessed_at: null };
const inventory = { tables_discovered: '5', schemas_discovered: '2', last_assessed_at: '2026-12-10 00:00:00' };
const profile = {
  workspace_id: null, latest_run_id: 'run', finished_at: '2026-12-10 10:00:00.123456',
  tables_discovered_latest_run: '0', system_information_schema_ok: true,
  catalog_filter: 'sales', schema_filter: '*', manifest_tables: null,
};
const publication = {
  as_of: '2026-12-10T10:00:00.123456Z', disposition: 'NOT_ASSESSED', next_step_kind: 'replan',
  estate_total_schemas: '0', estate_discovered_tables: 0,
};
const assessed = { ...publication, disposition: 'EMPTY', next_step_kind: 'done' };
const planned = {
  ...publication, disposition: 'ACTIVE', next_step_kind: 'prep',
  estate_total_schemas: '2', estate_discovered_tables: '5',
};

const ok = (data: unknown) => ({ loading: false, error: null, warehouseStatus: null, data });
const reads = { migration_next_actions: ok([]), estate_discovery: ok([empty]), coverage_report: ok([]) };

// Exercise the hook at the query boundary, including AppKit's runtime strings and nulls.
function read(results: Record<string, unknown>) {
  query.mockImplementation((key) => results[key]);
  const outputs: ReturnType<typeof useOverviewLanding>[] = [];
  function Probe() {
    outputs.push(useOverviewLanding());
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return outputs[0];
}

function landing(discovery: unknown = [empty], coverage: unknown = [], next: unknown = []) {
  return overviewLandingState({ discovery, coverage, next });
}

describe('useOverviewLanding', () => {
  it('returns the same three query results to DataSurface, without reading a plan', () => {
    query.mockClear();
    const result = read(reads);
    expect(result.landing).toEqual({ kind: 'NEVER_PROFILED' });
    expect(result.nextQ).toBe(reads.migration_next_actions);
    expect(result.discoveryQ).toBe(reads.estate_discovery);
    expect(result.coverageQ).toBe(reads.coverage_report);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it.each(Object.entries(reads))('does not classify a pending, failed or absent %s read, even with cached rows', (key, result) => {
    const pending = { ...result, loading: true, warehouseStatus: 'STARTING' };
    expect(read({ ...reads, [key]: pending })).toMatchObject({ loading: true, landing: null });
    expect(read({ ...reads, [key]: { ...result, error: 'read failed' } })).toMatchObject({ loading: false, landing: null });
    expect(read({ ...reads, [key]: ok(null) }).landing).toBeNull();
    expect(read({ ...reads, [key]: ok(undefined) }).landing).toBeNull();
  });
});

describe('overviewLandingState', () => {
  it('distinguishes a successful empty read from a missing or duplicate aggregate', () => {
    expect(landing()).toEqual({ kind: 'NEVER_PROFILED' });
    expect(landing([empty], [], [publication])).toEqual({ kind: 'NEVER_PROFILED' });
    for (const rows of [[], [null], [{}], [empty, empty]]) expect(landing(rows)).toBeNull();
  });

  it('rejects malformed counts instead of treating them as zero', () => {
    for (const value of [null, undefined, '', '  ', false, -1, '-1', 1.5, '1.5', '0x0', '0e0', 'NaN', Infinity, 2 ** 53]) {
      expect(landing([{ ...empty, tables_discovered: value }])).toBeNull();
      expect(landing([{ ...empty, schemas_discovered: value }])).toBeNull();
      expect(landing([empty], [{ ...profile, tables_discovered_latest_run: value }])).toBeNull();
      expect(landing([empty], [], [{ ...publication, estate_discovered_tables: value }])).toBeNull();
      expect(landing([empty], [], [{ ...publication, estate_total_schemas: value }])).toBeNull();
    }
  });

  it('requires consistent discovery evidence, including a real nullable assessment timestamp', () => {
    expect(landing([{ ...empty, schemas_discovered: 1 }])).toBeNull();
    expect(landing([{ ...inventory, schemas_discovered: 0 }])).toBeNull();
    expect(landing([{ ...inventory, schemas_discovered: 6 }])).toBeNull();
    expect(landing([{ ...empty, last_assessed_at: inventory.last_assessed_at }])).toBeNull();
    expect(landing([{ ...inventory, last_assessed_at: 'invalid' }])).toBeNull();
  });

  it('accepts inventory as positive evidence without a recommendation or attributed run', () => {
    expect(landing([inventory])).toEqual({
      kind: 'PROFILED_UNPLANNED', tables: 5, schemas: 2, lastAssessedAt: inventory.last_assessed_at,
    });
    expect(landing([{ ...inventory, last_assessed_at: null }], [profile])?.kind).toBe('PROFILED_UNPLANNED');
  });

  it('requires a unique latest, successfully completed zero-result profile to name an empty scope', () => {
    const older = {
      ...profile, latest_run_id: 'older', workspace_id: 'other', catalog_filter: 'other',
      finished_at: '2026-12-10T05:00:00.123455-05:00',
    };
    const zero = { kind: 'ZERO_DISCOVERY', scopeLabel: 'sales.*' };
    expect(landing([empty], [older, profile])).toEqual(zero);
    expect(landing([empty], [profile], [assessed])).toEqual(zero);
    expect(landing([empty], [profile, { ...older, finished_at: profile.finished_at }])).toBeNull();
    for (const patch of [
      { latest_run_id: ' ' }, { finished_at: null }, { finished_at: '2026-02-30 10:00:00' },
      { system_information_schema_ok: false }, { system_information_schema_ok: null },
      { tables_discovered_latest_run: 1 }, { manifest_tables: 1 }, { schema_filter: null },
    ]) expect(landing([empty], [older, { ...profile, ...patch }])).toBeNull();
  });

  it('rejects duplicate coverage for one workspace or run, even at different finish times', () => {
    const earlier = { ...profile, finished_at: '2026-12-09 10:00:00' };
    expect(landing([empty], [profile, { ...earlier, latest_run_id: 'older' }])).toBeNull();
    expect(landing([empty], [profile, { ...earlier, workspace_id: 'other' }])).toBeNull();
  });

  it('never trusts an older publication, even after a zero-result profile within the same millisecond', () => {
    const as_of = '2026-12-10T10:00:00.123455Z';
    expect(landing([empty], [profile], [{ ...assessed, as_of }])).toBeNull();
    expect(landing([inventory], [profile], [{ ...planned, as_of }])).toBeNull();
    expect(landing([inventory], [], [{ ...planned, as_of: '2026-12-09 23:59:59' }])).toBeNull();
    expect(landing([inventory], [], [{ ...planned, as_of: null }])).toBeNull();
  });

  it('rejects contradictory first-run and empty contexts and duplicate publications', () => {
    expect(landing([empty], [profile], [publication])).toBeNull();
    expect(landing([inventory], [], [publication])).toBeNull();
    expect(landing([empty], [], [assessed])).toBeNull();
    expect(landing([inventory], [], [planned, planned])).toBeNull();
  });

  it('bounds active counts by discovery without equating them: the manifest includes DROPPED rows', () => {
    expect(landing([inventory], [], [planned])?.kind).toBe('READY');
    expect(landing([inventory], [], [{ ...planned, estate_discovered_tables: '4' }])?.kind).toBe('READY');
    const needsPlan = { ...publication, disposition: 'NEEDS_PLAN', estate_discovered_tables: '5' };
    expect(landing([inventory], [], [needsPlan])?.kind).toBe('READY');
    expect(landing([inventory], [], [assessed])?.kind).toBe('READY');
    expect(landing([inventory], [], [{ ...planned, estate_discovered_tables: 6 }])).toBeNull();
    expect(landing([inventory], [], [{ ...planned, estate_total_schemas: '3' }])).toBeNull();
  });

  it('does not require a workspace run to cover the entire manifest', () => {
    const partial = { ...profile, tables_discovered_latest_run: '1', manifest_tables: '2', system_information_schema_ok: false };
    expect(landing([inventory], [partial], [planned])?.kind).toBe('READY');
    expect(landing([inventory], [{ ...partial, manifest_tables: '6' }], [planned])).toBeNull();
  });
});

describe('profilerScopeLabel', () => {
  it('reports the whole estate when both filters are unset/wildcard', () => {
    expect(profilerScopeLabel(null, null)).toBe('all catalogs');
    expect(profilerScopeLabel('*', '*')).toBe('all catalogs');
    expect(profilerScopeLabel('', '')).toBe('all catalogs');
  });
  it('joins a concrete scope', () => {
    expect(profilerScopeLabel('sales', '*')).toBe('sales.*');
    expect(profilerScopeLabel('sales', 'orders')).toBe('sales.orders');
    expect(profilerScopeLabel(null, 'orders')).toBe('*.orders');
    expect(profilerScopeLabel('sales', null)).toBe('sales.*');
  });
});
