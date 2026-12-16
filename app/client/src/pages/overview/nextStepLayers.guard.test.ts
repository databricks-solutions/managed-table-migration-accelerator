import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Pair structural guarantees for every action branch with the actual rendered
// publications in GuidedSummary.test. Both the slot and its contents matter.
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel: string) => readFileSync(resolve(SRC, rel), 'utf8');
const between = (src: string, start: string, end: string) => {
  const i = src.indexOf(start);
  expect(i, `${start} not found`).toBeGreaterThanOrEqual(0);
  return src.slice(i, src.indexOf(end, i + start.length));
};

const page = read('pages/overview/OverviewPage.tsx');
const presentation = read('pages/overview/GuidedSummary.tsx');
const summary = between(presentation, 'function GuidedSummary', '\n}\n');
const dispatch = between(page, 'function ResolutionCard', '\n}\n');
const selection = between(page, 'function NextStep', '\n}\n');

// Every branch of the card's step-button dispatch.
const STEP_BUTTONS = [
  '<GuidedConvertCta',
  '<GuidedValidateCta',
  '<GuidedPrepCta',
  '<GuidedFreezeCta',
  '<FinishStepCta',
  '<GuidedLeaseCta',
  '<GuidedRestoreCard',
  '<ReviewInWavesButton',
];

describe('next-step card layers', () => {
  it('has exactly one group rail and no authority in the presentation', () => {
    expect((page + presentation + read('pages/overview/FocusMode.tsx')).match(/<Stepper\b/g)).toHaveLength(1);
    expect(summary).toContain('displayStage(step)');
    expect(summary).toContain('<Stepper variant="group"');
    expect(page).not.toMatch(/journeySteps\(|cardSpine\(|\.directive\b|\.next_next_preview\b/);
    expect(presentation).not.toMatch(/useJobTrigger|useMigrationQuery|JobTriggerDialog|ConvertGateDialog|fetch\(|readDecision|guidedConvertScope|confirm_execute/);
  });

  it('requires the published disposition and exact group before mounting the only summary', () => {
    expect(selection).toContain('switch (remainingView(decision))');
    expect(selection).toMatch(/guidedConvertScope\([\s\S]*if \(!wave\)[\s\S]*<ResolutionCard/);
    expect(selection).not.toMatch(/\.find\(|\.sort\(|waves\[0\]|case 'done'|case 'resume'/);
    expect(page.match(/<GuidedSummary\b/g)).toHaveLength(1);
    expect(dispatch.indexOf('<GuidedSummary')).toBeGreaterThan(dispatch.indexOf('!target'));
    expect(between(page, 'function GuidedLeaseCta', '\n}\n')).toMatch(/useConvertPreflight[\s\S]*authority\.authorize_can_close/);
  });

  it('dispatches every supported review to the visible action slot, never a disclosure', () => {
    for (const btn of STEP_BUTTONS) expect(dispatch).toContain(btn);
    expect(dispatch).toContain('action={action}');
    expect(dispatch).not.toMatch(/<details|<Disclosure|<EvidenceDetails/);
    expect(selection).toContain('<GuidedActionsCta');
    expect(between(page, 'function GuidedFreezeCard', '\n}\n')).not.toMatch(/<details[\s\S]*<JobTriggerDialog/);
  });

  it('places safety, held work and one action before either evidence layer', () => {
    const firstFold = summary.search(/<(details|Disclosure|EvidenceDetails)\b/);
    const action = summary.indexOf('{action}');
    expect(action).toBeGreaterThan(0);
    expect(summary.indexOf('{related}')).toBeGreaterThan(action);
    expect(summary.indexOf('{related}')).toBeLessThan(firstFold);
    for (const marker of ['wave.group_key', 'wave.wave_id', '<Stepper', 'verdict.text', 'copy.approval',
      'copy.switchTime', 'copy.paused', 'copy.maintenance', 'copy.rollback', 'copy.writer', 'copy.stream', '{safety}']) {
      const at = summary.indexOf(marker);
      expect(at, `${marker} missing`).toBeGreaterThanOrEqual(0);
      expect(at, `${marker} must precede the review`).toBeLessThan(action);
    }
    expect(summary).toContain('data-layer="why"');
    expect(summary).toContain('<EvidenceDetails layer="details"');
  });

  it('mounts secondary reads only after opening, with a separate explicit review for scoped controls', () => {
    const evidence = between(presentation, 'function EvidenceDetails', '\n}\n');
    expect(evidence).toMatch(/<Disclosure\b[^>]*\blazy\b/);
    expect(page).toMatch(/<EvidenceDetails layer="metrics"[^>]*>[\s\S]*?<Burndown \/>[\s\S]*?<EffortBands \/>/);
    const review = between(presentation, 'function ReviewEntry', '\n}\n');
    expect(review).toContain('useState(false)');
    expect(review).toContain('{open && children}');
    expect(presentation).not.toMatch(/<(details|Disclosure)\b[^>]*\b(open|defaultOpen)\b/);
    expect(dispatch).toContain('<ReviewEntry');
    expect(between(page, 'function TechnicalDetails', '\n}\n')).not.toMatch(/JobTriggerDialog|ConvertGateDialog|FinishStepCta/);
  });

  // Native toggles are not fired by the Node renderer. Keep the one-way latch
  // separate from visibility: a close must not discard a mounted child's state.
  it('the shared Disclosure is a native details element that starts closed unless asked', () => {
    const src = read('components/Disclosure.tsx');
    expect(src).toContain('<details');
    expect(src.match(/\bopen=\{[^}]*\}/g)).toEqual(['open={defaultOpen || undefined}']);
    expect(src).toContain('defaultOpen = false');
    expect(src).toContain('lazy = false');
    expect(src).toContain('useState(defaultOpen)');
    expect(src).toContain('shouldMount(lazy, opened)');
    expect(src).toMatch(/onToggle=[\s\S]*?currentTarget\.open\) setOpened\(true\)/);
    expect(src.match(/setOpened\([^)]*\)/g)).toEqual(['setOpened(true)']);
    expect(src).toContain('motion-safe:transition-transform');
    expect(src).toContain('motion-reduce:animate-none!');
    expect(src).not.toMatch(/import[^;]*Collapsible|<Collapsible/);
  });
});
