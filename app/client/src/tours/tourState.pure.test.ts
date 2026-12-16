import { describe, expect, it } from 'vitest';
import { TOURS } from './tourSteps';
import { visibleTourSteps } from './tourState.pure';

describe('explicit tour requests', () => {
  it('points to the mobile toggle when the rail is closed and skips absent controls', () => {
    const toggle = '[data-tour="nav-toggle"]';
    const next = '[data-tour="overview-next"]';
    const visible = visibleTourSteps(TOURS['/overview'], (selector) => [toggle, next].includes(selector));
    expect(visible.map((step) => step.element)).toEqual([toggle, next]);
    expect(visible[0].description).toContain('Advanced');
  });

  it('keeps every original anchor on a fully rendered screen, including repeat visits', () => {
    for (const tour of Object.values(TOURS)) {
      expect(visibleTourSteps(tour, () => true)).toEqual(tour.steps);
    }
  });

  it('explains missing controls instead of highlighting nothing or starting later', () => {
    const steps = visibleTourSteps(TOURS['/workstreams'], () => false);
    expect(steps).toHaveLength(1);
    expect(steps[0].element).toBeUndefined();
    expect(steps[0].title).toContain('unavailable');
    expect(steps[0].description).toContain('Open the tour again');
  });
});
