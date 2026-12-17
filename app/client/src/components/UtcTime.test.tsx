import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { UtcTime } from './UtcTime';

it('renders ISO and warehouse instants in one UTC form, keeping the raw value machine-readable', () => {
  expect(renderToStaticMarkup(<UtcTime value="2026-12-12T11:00:00.000001Z" />))
    .toBe('<time dateTime="2026-12-12T11:00:00.000001Z">2026-12-12 11:00:00.000001 UTC</time>');
  expect(renderToStaticMarkup(<UtcTime value="2026-12-09 11:00:00" />))
    .toBe('<time dateTime="2026-12-09 11:00:00">2026-12-09 11:00:00 UTC</time>');
  expect(renderToStaticMarkup(<UtcTime value="yesterday" />)).toBe('<time dateTime="yesterday">yesterday</time>');
});
