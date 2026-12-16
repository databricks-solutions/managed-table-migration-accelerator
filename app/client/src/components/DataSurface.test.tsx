import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { UseAnalyticsQueryResult } from '@databricks/appkit-ui/react';
import { DataSurface } from './DataSurface';

vi.mock('../hooks/useControlPlaneReadiness', () => ({
  useControlPlaneReadiness: () => ({ state: { status: 'done', result: { kind: 'READY' } }, ensure: vi.fn() }),
}));
vi.mock('./ControlPlaneStaleCard', () => ({ ControlPlaneStaleCard: () => null }));
vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: 'section', AlertTitle: 'h3', AlertDescription: 'div', Skeleton: 'div',
}));

function surface(error: string | null) {
  const result = { loading: !error, error, data: null, warehouseStatus: null } as UseAnalyticsQueryResult<string[]>;
  return renderToStaticMarkup(
    <DataSurface result={result} emptyTitle="No rows">{() => 'Loaded'}</DataSurface>,
  );
}

it('exposes a named loading status while the decorative skeletons are busy', () => {
  expect(surface(null)).toMatch(/role="status"[^>]*>Loading migration data/);
});

it('puts the recovery action ahead of long diagnostics and preserves the full message', () => {
  const error = `Warehouse unavailable: ${'synthetic-detail-'.repeat(30)}`;
  const html = surface(error);
  expect(html).toMatch(/Refresh.*Query health.*<details[^>]*>.*<summary[^>]*>.*Warehouse unavailable/);
  expect(html).toContain(error);
  expect(html).not.toMatch(/<details[^>]* open/);
  expect(surface('Short error')).toContain('Short error');
  expect(surface('Short error')).not.toContain('<details');
});
