import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// Node guards for the layout contract, not a substitute for a viewport/zoom walkthrough.
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const css = read('index.css');

it.each([
  'pages/overview/FocusMode', 'components/SchemaPicker', 'components/WavePicker', 'components/TablePicker',
])('%s names its search dialog and the command input through the AppKit label', (file) => {
  const source = read(`${file}.tsx`);
  expect(source).toMatch(/<PopoverContent\b[^>]*aria-label=/);
  expect(source).toMatch(/<Command\s+label=/);
  if (file === 'pages/overview/FocusMode') {
    // Unlike the expert pickers this trigger has no external form label.
    expect(source).toMatch(/<Button\b[^>]*aria-label=\{[^}]*FOCUS_COPY\.workOnAnother/);
  }
});

it.each([
  'components/JobTriggerDialog', 'components/ReplanDialog', 'components/ConvertGateDialog', 'pages/bulk/BatchReviewDialog',
  'pages/convert/RollbackCard', 'pages/convert/CleanupCard',
])('%s uses the same bounded, keyboard-accessible review frame', (file) => {
  const source = read(`${file}.tsx`);
  expect(source).toMatch(/<ReviewDialogContent\b/);
  expect(source).toMatch(/<AlertDialogTitle tabIndex=\{-1\}/);
  expect(source).not.toMatch(/tabIndex=\{[1-9]/);
});

it('keeps a shrinkable column, a short-screen scroll fallback and visual order matching Tab', () => {
  expect(css).toMatch(/\.review-dialog\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  expect(css).toMatch(/@media [^{]*max-height:[^{]*\{\s*\.review-dialog\s*\{[^}]*max-content/);
  expect(css).toMatch(/\.review-dialog\s*\{[^}]*overflow-y:\s*auto/);
  expect(css).toMatch(/alert-dialog-footer[^{]*\{[^}]*flex-direction:\s*row[^}]*flex-wrap:\s*wrap/);
  expect(css).toMatch(/\.review-dialog[^{]*button[^{]*\{[^}]*white-space:\s*normal/);
});

it('bounds audit filters and wraps table names without hiding data', () => {
  expect(css).toMatch(/#audit-schema[^{]*\{[^}]*max-width:\s*100%/);
  expect(css).toMatch(/data-page="\/runs"[^{]*table-cell[^{]*\{[^}]*white-space:\s*normal/);
  expect(css).toMatch(/#rb-table[^{]*#cleanup-table[^{]*\.truncate[^{]*\{[^}]*white-space:\s*normal/);
});

it('honors reduced motion in both the shell and portal, including spinners', () => {
  const reduced = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
  expect(reduced).toContain('sidebar');
  expect(reduced).toContain('review-dialog');
  expect(reduced).toMatch(/animation(-duration)?:\s*(none|0\.0*1ms)/);
  expect(reduced).toMatch(/transition(-duration)?:\s*(none|0\.0*1ms)/);
});

// Resolve the actual palette rather than a second set of hardcoded colours.
function luminance(token: string): number {
  const value = css.match(new RegExp(`--${token}:\\s*([^;]+);`))?.[1] ?? '';
  const alias = value.match(/^var\(--([-\w]+)\)$/);
  if (alias) return luminance(alias[1]);
  expect(value).toMatch(/^#[0-9a-f]{6}$/i);
  const [r, g, b] = value.slice(1).match(/../g)!.map((hex) => {
    const v = parseInt(hex, 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

it('distinguishes unchecked approvals and blank confirmation fields from the dialog surface', () => {
  expect(css).toMatch(/\.review-dialog :is\(input, \[role="checkbox"\]\)[^{]*\{[^}]*border-color: var\(--muted-foreground\)/);
  expect((luminance('background') + 0.05) / (luminance('muted-foreground') + 0.05)).toBeGreaterThanOrEqual(3);
});

it('uses a readable destructive fill and secondary step label for normal-sized text', () => {
  expect(read('components/ReplanDialog.tsx')).toMatch(/<Button[^>]+className="review-trigger"/);
  expect(css).toMatch(/\.text-destructive \[data-slot="alert-description"\]\s*\{\s*color: var\(--destructive-foreground\)/);
  expect((luminance('db-white') + 0.05) / (luminance('destructive-foreground') + 0.05)).toBeGreaterThanOrEqual(4.5);
  expect(read('pages/overview/GuidedSummary.tsx')).not.toContain('var(--label-on-dark)');
  expect(css).toMatch(/\.bg-destructive[^{]*\{[^}]*background-color:\s*var\(--destructive-hover\)/);
  expect((luminance('db-white') + 0.05) / (luminance('destructive-hover') + 0.05)).toBeGreaterThanOrEqual(4.5);
  expect((luminance('fg-on-dark-2') + 0.05) / (luminance('surface-deep') + 0.05)).toBeGreaterThanOrEqual(4.5);
});
