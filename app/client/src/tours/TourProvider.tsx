import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { driver, type Driver } from 'driver.js';
import 'driver.js/dist/driver.css';
import { useReducedMotion } from '../hooks/useInView';
import { tourForRoute, type RouteTour } from './tourSteps';
import { visibleTourSteps } from './tourState.pure';

/** Client-only walkthrough. No timers, visit tracking or automatic tour on a new page. */
interface TourApi {
  startTour: (route: string) => void;
  tourFor: (route: string) => RouteTour | null;
}

const TourContext = createContext<TourApi | null>(null);

export function TourProvider({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const reduced = useReducedMotion();
  const active = useRef<Driver | null>(null);

  useLayoutEffect(() => () => {
    active.current?.destroy();
  }, [pathname]);

  const startTour = useCallback(
    (route: string) => {
      const tour = tourForRoute(route);
      if (!tour || tour.steps.length === 0) return;
      active.current?.destroy();
      const steps = visibleTourSteps(tour, (selector) => !!document.querySelector(selector)?.getClientRects().length);
      active.current = driver({
        showProgress: true,
        animate: !reduced,
        smoothScroll: !reduced,
        disableActiveInteraction: true,
        skipMissingElement: true,
        steps: steps.map((s) => ({
          element: s.element,
          popover: { title: s.title, description: s.description },
        })),
        onDestroyed: () => {
          active.current = null;
        },
      });
      active.current.drive();
    },
    [reduced]
  );

  const value = useMemo<TourApi>(() => ({ startTour, tourFor: tourForRoute }), [startTour]);
  return <TourContext.Provider value={value}>{children}</TourContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useTour(): TourApi {
  const ctx = useContext(TourContext);
  if (!ctx) throw new Error('useTour must be used within a TourProvider');
  return ctx;
}
