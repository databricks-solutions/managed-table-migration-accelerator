import type { RouteTour, TourStep } from './tourSteps';

/** Snapshot the available anchors at the instant the user requests a tour. */
export function visibleTourSteps(tour: RouteTour, visible: (selector: string) => boolean): TourStep[] {
  const toggle = '[data-tour="nav-toggle"]';
  const steps = tour.steps.flatMap((step) => {
    if (!step.element || visible(step.element)) return [step];
    if (step.element === '[data-tour="nav"]' && visible(toggle)) return [{ ...step, element: toggle }];
    return [];
  });
  return steps.length ? steps : [{
    title: 'Tour unavailable',
    description: 'The sections in this tour are not visible. Open the tour again when the page is ready.',
  }];
}
