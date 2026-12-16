import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps navigation directions in pages, components and tips free of retired labels', () => {
  const root = new URL('../', import.meta.url);
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map(path => path.replaceAll('\\', '/'))
    .filter(path => /^(?:pages|components)\/.*\.tsx?$|^lib\/fieldHints\.ts$/.test(path) && !path.includes('.test.'));
  expect(files).toContain('pages/how/HowItWorksPage.tsx');
  expect(files).toContain('lib/fieldHints.ts');

  // Match navigation directions, not Overview identifiers or general descriptions of an overview.
  const retired = [
    /\b(?:on|in|Check) Overview\b/,
    /\b(?:Blocked (?:&|and) review|Runs (?:&|and) history|Paused (?:&|and) stopped)\b/,
    /\b(?:Check Settings|installation in Settings|Bulk Convert)\b|schema check in Convert\.|>Settings</,
  ];
  const stale = files.filter(path => {
    const text = readFileSync(new URL(path, root), 'utf8')
      .replace(/\/\*[\s\S]*?\*\/|(?:^|\s)\/\/.*$/gm, '')
      .replaceAll('&amp;', '&');
    return retired.some(pattern => pattern.test(text));
  });
  expect(stale).toEqual([]);
});
