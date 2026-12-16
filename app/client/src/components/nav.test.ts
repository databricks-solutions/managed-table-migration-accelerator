import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PAGE_COPY } from '../lib/sectionCopy';
import { NAV_GROUPS, titleForPath } from './nav';

describe('migration navigation', () => {
  it('leads with exactly four destinations, keeping expert and support links separate', () => {
    expect(NAV_GROUPS.map(({ label }) => label)).toEqual(['Primary', 'Advanced', 'Support']);
    expect(NAV_GROUPS[0].items.map(({ path, label }) => [path, label])).toEqual([
      ['/overview', 'Migration'], ['/tables', 'Tables'], ['/blocked', 'Needs attention'], ['/runs', 'Activity'],
    ]);
    expect(NAV_GROUPS[1].items.map(({ path }) => path)).toEqual([
      '/waves', '/convert', '/bulk', '/freeze', '/coverage', '/dashboard', '/runbook', '/workstreams',
    ]);
    expect(NAV_GROUPS[2].items.map(({ path }) => path).sort()).toEqual(['/how-it-works', '/settings']);
  });

  it('keeps all prior deep links and provides a page title for each navigation item', () => {
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    const paths = Array.from(app.matchAll(/path: '([^']+)'/g), ([, path]) => `/${path}`);
    const links = NAV_GROUPS.flatMap(({ items }) => items);
    expect(paths.sort()).toEqual([
      ...links.map(({ path }) => path), '/workstreams/:workstream', '/how-it-works/happy-path',
      '/how-it-works/workstreams', '/how-it-works/waves', '/how-it-works/direct', '/*',
    ].sort());
    expect(app).toMatch(/path: 'tables', element: <TablesPage \/>/);
    expect(app).toContain("pathname: '/overview', search, hash");
    for (const { path, label } of links) {
      expect(label.trim(), path).toBeTruthy();
      expect(titleForPath(path), path).toBe(label);
    }
  });

  it('lists Bulk in Advanced for the four bound bulk jobs, not a guessed role or activity signal', () => {
    const bundle = readFileSync(new URL('../../../resources/app.yml', import.meta.url), 'utf8');
    for (const alias of ['bulk_freeze', 'bulk_convert', 'bulk_validate', 'bulk_unfreeze']) {
      expect(bundle).toMatch(new RegExp(`- name: DATABRICKS_JOB_${alias.toUpperCase()}\\s+value_from: ${alias}\\b`));
      expect(bundle).toMatch(new RegExp(`- name: ${alias}\\s+job:\\s+id: \\$\\{resources.jobs.job_11[a-d]?_${alias}\\.id\\}`));
    }
    expect(NAV_GROUPS.find(({ label }) => label === 'Advanced')?.items.map(({ path }) => path)).toContain('/bulk');
  });

  it('distinguishes detail pages from their parent, including trailing slashes', () => {
    expect(titleForPath('/workstreams/')).toBe(PAGE_COPY['/workstreams'].title);
    expect(titleForPath('/workstreams/streaming')).toBe(PAGE_COPY['/workstreams/:workstream'].title);
    expect(titleForPath('/how-it-works/waves')).toBe(PAGE_COPY['/how-it-works'].title);
    expect(titleForPath('/settings/')).toBe(PAGE_COPY['/settings'].title);
  });
});
