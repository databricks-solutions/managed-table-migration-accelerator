import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TOURS, tourForRoute } from './tourSteps';

describe('tour guidance', () => {
  const text = (route: string) => TOURS[route].steps.map((s) => s.description).join(' ');

  it('points to the four destinations and keeps the walkthrough optional', () => {
    expect(text('/overview')).toMatch(/Migration.*Tables.*Needs attention.*Activity.*Advanced/);
    expect(text('/overview')).not.toMatch(/auto.start|first visit|start on overview/i);
  });

  it('starts only from the explicit trigger, never a timer or first-visit effect', () => {
    const shell = readFileSync(new URL('../components/AppShell.tsx', import.meta.url), 'utf8');
    const triggers = readFileSync(new URL('./TourTriggers.tsx', import.meta.url), 'utf8');
    expect(shell).not.toContain('TourAutoStart');
    expect(triggers).not.toMatch(/useEffect|setTimeout|shouldAutoStart/);
    expect(triggers).toMatch(/onClick=\{\(\) => startTour\(pathname\)\}/);
  });

  it('separates status, recommendations and verification', () => {
    expect(text('/overview')).toMatch(/refresh.*read.only.*recomput.*job/i);
    expect(text('/overview')).toMatch(/validation.*restart/i);
    expect(text('/overview')).not.toMatch(/press its button to run|only when your team pins/i);
  });

  it('filters for one wave and reviews it before consent', () => {
    const tour = text('/convert');
    expect(tour).toMatch(/filter.*one wave.*read.only/i);
    expect(tour).toMatch(/serverless.*17\.3 LTS/i);
    expect(tour).toMatch(/compaction.*separate.*VACUUM.*all clients/i);
    expect(tour).toMatch(/120 minutes.*active.*scheduled through conversion/i);
    expect(tour).toMatch(/interrupted.*inspect/i);
    expect(tour).not.toMatch(/explicit wave ids|only action.*changes tables|earn a verdict/i);
  });

  it('does not rank waves, promise rollback or equate a plan with a completed migration', () => {
    expect(text('/waves')).toMatch(/migration.*recommendation/i);
    expect(text('/waves')).toMatch(/rollback.*start before.*14 days.*intent/i);
    expect(text('/waves')).not.toMatch(/lowest.order|safe one|reversible for/i);
    expect(text('/workstreams')).toMatch(/same table|more than one/i);
  });
});

describe('tourForRoute', () => {
  it('returns the tour for a known route and null otherwise', () => {
    expect(tourForRoute('/overview')).toBe(TOURS['/overview']);
    expect(tourForRoute('/overview/')).toBe(TOURS['/overview']);
    expect(tourForRoute('/nope')).toBeNull();
  });
});

describe('TOURS structural contract', () => {
  it('every route has version >= 1 and at least one step', () => {
    for (const [route, tour] of Object.entries(TOURS)) {
      expect(tour.version, route).toBeGreaterThanOrEqual(1);
      expect(tour.steps.length, route).toBeGreaterThan(0);
    }
  });
  it('every step has non-empty title + description, and any element is a data-tour selector', () => {
    for (const [route, tour] of Object.entries(TOURS)) {
      for (const s of tour.steps) {
        expect(s.title.trim().length, route).toBeGreaterThan(0);
        expect(s.description.trim().length, route).toBeGreaterThan(0);
        if (s.element !== undefined) {
          expect(s.element.startsWith('[data-tour='), `${route}: ${s.element}`).toBe(true);
        }
      }
    }
  });
});
