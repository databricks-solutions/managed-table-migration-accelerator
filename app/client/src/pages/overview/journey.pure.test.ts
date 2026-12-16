import { describe, expect, it } from 'vitest';
import { STEP_COPY } from '../../lib/sectionCopy';
import { cardLayout, cardSpine, detailsSummary, displayStage, isConvertStep, journeyNow, journeySteps, mutationBadge, stepPresentation, type CardBlock } from './journey.pure';
import { hasReadinessVerdict } from './readinessVerdict.pure';

const BASE = { discovered: 20, planned: 18, frozenOwed: 0, converted: 0, validated: 0 };

describe('displayStage', () => {
  it('maps permission and restart without changing the job vocabulary', () => {
    expect(displayStage('lease')).toBe('Prepare');
    expect(displayStage('convert')).toBe('Convert');
    expect(displayStage('resume')).toBeNull();
    expect(displayStage('validate')).toBe('Verify');
    expect(displayStage('unfreeze')).toBe('Finish');
    expect(displayStage('done')).toBeNull();
    expect(displayStage('unexpected')).toBeNull();
  });

  it('includes local discovery and planning labels, not job aliases or normalized guesses', () => {
    expect(displayStage('profile')).toBe('Discover');
    expect(displayStage('replan')).toBe('Prepare');
    for (const value of ['profiler', 'lease_ownership', 'CONVERT', ' convert', 'constructor', '']) {
      expect(displayStage(value), value).toBeNull();
    }
  });
});

describe('stepPresentation', () => {
  it('presents conversion facts for review only on convert, never legacy resume', () => {
    expect(isConvertStep('convert')).toBe(true);
    expect(stepPresentation('convert')).toMatchObject({
      recommendedCompute: 'live', reversible: 'live', downtime: 'live', blastRadius: 'live', followUps: 'live',
    });
    expect(isConvertStep('resume')).toBe(false);
    expect(cardLayout('resume').details).not.toContain('convertWaves');
  });

  it('presents prep convert facts as PREVIEW and reversible as N/A (read-only dry-run)', () => {
    const p = stepPresentation('prep');
    expect(p.recommendedCompute).toBe('preview');
    expect(p.blastRadius).toBe('preview');
    expect(p.downtime).toBe('preview');
    expect(p.followUps).toBe('preview');
    expect(p.reversible).toBe('na');
    expect(p.description).toBe(STEP_COPY.prep.description);
  });

  it('presents validate as fully read-only (no convert facts)', () => {
    const p = stepPresentation('validate');
    expect(p.recommendedCompute).toBe('na');
    expect(p.reversible).toBe('na');
    expect(p.downtime).toBe('na');
    expect(p.blastRadius).toBe('na');
    expect(p.followUps).toBe('na');
    expect(p.description).toBe(STEP_COPY.validate.description);
  });

  it('treats freeze/unfreeze as restore-only: reversible metadata, no compute/downtime/blast', () => {
    for (const kind of ['freeze', 'unfreeze']) {
      const p = stepPresentation(kind);
      expect(p.recommendedCompute).toBe('na');
      expect(p.downtime).toBe('na');
      expect(p.blastRadius).toBe('na');
      expect(p.reversible).toBe('preview'); // reversible metadata, not a 14-day convert window
    }
    // unfreeze restores + closes paired actions now; freeze's are still upcoming.
    expect(stepPresentation('unfreeze').followUps).toBe('live');
    expect(stepPresentation('freeze').followUps).toBe('preview');
  });

  it('does not promise automatic reversal of a permissions change', () => {
    const p = stepPresentation('lease');
    expect(p.recommendedCompute).toBe('na');
    expect(p.downtime).toBe('na');
    expect(p.blastRadius).toBe('na');
    expect(p.reversible).toBe('na');
    expect(p.description).toBe(STEP_COPY.lease.description);
  });

  it('presents reshare/compat as post-convert follow-ups with no convert sizing', () => {
    for (const kind of ['reshare', 'compat']) {
      const p = stepPresentation(kind);
      expect(p.recommendedCompute).toBe('na');
      expect(p.reversible).toBe('na');
      expect(p.followUps).toBe('live');
    }
  });

  it('does not promise a reversible change for optimization', () => {
    const p = stepPresentation('optimize');
    expect(p.recommendedCompute).toBe('na');
    expect(p.downtime).toBe('na');
    expect(p.blastRadius).toBe('na');
    expect(p.reversible).toBe('na');
    expect(p.followUps).toBe('live');
    expect(p.description).toBe(STEP_COPY.optimize.description);
  });

  it('defaults unknown/absent kinds to a read-only profile (never live convert facts)', () => {
    for (const kind of [null, undefined, '', 'some_future_kind', 'constructor', 'resume', 'done']) {
      const p = stepPresentation(kind);
      expect(p.recommendedCompute).toBe('na');
      expect(p.reversible).toBe('na');
      expect(p.downtime).toBe('na');
      expect(p.blastRadius).toBe('na');
      expect(p.followUps).toBe('na');
      expect(p.description).not.toMatch(/migration complete|all planned tables|changes no data/i);
    }
  });

  it('gives every known kind a non-empty description', () => {
    for (const kind of [
      'convert', 'resume', 'prep', 'validate', 'freeze', 'lease', 'unfreeze', 'reshare', 'compat', 'optimize', 'actions', 'replan',
    ]) {
      expect(stepPresentation(kind).description.trim().length).toBeGreaterThan(0);
    }
  });

  it('is case-insensitive on kind', () => {
    expect(stepPresentation('CONVERT').recommendedCompute).toBe('live');
    expect(stepPresentation('Prep').recommendedCompute).toBe('preview');
  });
});

describe('mutationBadge', () => {
  it('labels SET MANAGED steps as mutating (mutates wins regardless of kind)', () => {
    for (const kind of ['convert', 'resume', 'some_future_mutator']) {
      expect(mutationBadge(kind, true)).toEqual({ label: 'Mutates tables', tone: 'mutates' });
    }
  });

  it('names changes to workloads, grants and finish settings without promising reversal', () => {
    for (const kind of ['lease', 'freeze', 'unfreeze', 'optimize', 'LEASE', 'compat', 'reshare']) {
      const b = mutationBadge(kind, false);
      expect(b.tone).toBe('metadata');
      expect(b.label).not.toMatch(/reversible|no data/i);
    }
    expect(mutationBadge('lease', false).label).toMatch(/permission/i);
    expect(mutationBadge('freeze', false).label).toMatch(/workload/i);
  });

  it('distinguishes writing migration records from inspecting an unknown step', () => {
    for (const kind of ['profile', 'prep', 'validate', 'replan']) {
      expect(mutationBadge(kind, false).label).toMatch(/migration records/i);
    }
    for (const kind of ['actions', 'resume', null, undefined, '', 'new_kind']) {
      expect(mutationBadge(kind, false)).toEqual({ label: 'Review only', tone: 'readonly' });
    }
  });
});

describe('cardLayout', () => {
  const KINDS: (string | null)[] = [...Object.keys(STEP_COPY), null, 'something_new'];

  // Today's render rules for the next-step card (OverviewPage ResolutionCard before the layers),
  // restated from stepPresentation: the oracle that no block is dropped or shown twice.
  function todaysBlocks(kind: string | null): Set<CardBlock> {
    const p = stepPresentation(kind);
    const on: [CardBlock, boolean][] = [
      ['scope', true],
      ['job', true],
      ['owners', true],
      ['reversible', p.reversible !== 'na'],
      ['time', p.downtime === 'live'],
      ['maxDowntime', p.downtime === 'live'],
      ['recommendedCompute', p.recommendedCompute === 'live'],
      ['blastRadius', p.blastRadius === 'live'],
      ['tables', ['convert', 'freeze', 'lease'].includes(kind ?? '')],
      ['prepWaves', kind === 'prep'],
      ['convertWaves', isConvertStep(kind)],
      ['upcomingConvert', [p.recommendedCompute, p.downtime, p.blastRadius].includes('preview')],
      ['followUps', p.followUps !== 'na'],
      ['technicalSummary', true],
      ['convertWindow', true],
      // Milestone 6, new on the face: the progress bar (never twice on a freeze step, whose card
      // draws its own) and the Ready line.
      ['spine', cardSpine(kind) !== null && kind !== 'freeze'],
      ['verdict', hasReadinessVerdict(kind)],
    ];
    return new Set(on.filter(([, shown]) => shown).map(([b]) => b));
  }

  it.each(KINDS)('puts every block today\'s card renders for %s in exactly one layer', (kind) => {
    const { face, details } = cardLayout(kind);
    expect(face.filter((b) => details.includes(b))).toEqual([]);
    expect(new Set([...face, ...details])).toEqual(todaysBlocks(kind));
    expect(new Set(face).size + new Set(details).size).toBe(face.length + details.length);
  });

  it('shows max downtime without opening anything exactly on the convert steps', () => {
    for (const kind of KINDS) {
      expect(cardLayout(kind).face.includes('maxDowntime'), String(kind)).toBe(isConvertStep(kind));
    }
  });

  it('keeps the decision facts on the face and the job, owners and sizing in Details', () => {
    expect(cardLayout('convert')).toEqual({
      face: ['spine', 'verdict', 'scope', 'tables', 'reversible', 'maxDowntime'],
      details: ['job', 'owners', 'time', 'recommendedCompute', 'blastRadius', 'convertWaves', 'followUps', 'technicalSummary', 'convertWindow'],
    });
    expect(cardLayout('prep').face).toEqual(['spine', 'scope', 'prepWaves']);
    expect(cardLayout('freeze').face).toEqual(['verdict', 'scope', 'tables', 'reversible']);
    expect(cardLayout('done').face).toEqual(['scope']);
    expect(cardLayout('prep').details).toContain('upcomingConvert');
  });

  it('always has Details, because the job and owners always render', () => {
    for (const kind of KINDS) {
      expect(cardLayout(kind).details.slice(0, 2), String(kind)).toEqual(['job', 'owners']);
    }
  });

  it('names what Details holds, so the closed row says what opening it shows', () => {
    expect(detailsSummary(cardLayout('convert'))).toBe('Job, owners, sizing, waves, follow-ups');
    expect(detailsSummary(cardLayout('prep'))).toBe('Job, owners, sizing, follow-ups');
    expect(detailsSummary(cardLayout('validate'))).toBe('Job, owners');
  });
});

describe('journeyNow', () => {
  it('names the highlighted stage and its place, for the closed journey row', () => {
    expect(journeyNow(journeySteps({ ...BASE, kind: 'convert' }))).toBe('Now at: Convert · 3 of 5');
    expect(journeyNow(journeySteps({ ...BASE, kind: 'prep' }))).toBe('Now at: Prepare · 2 of 5');
  });

  it('says nothing rather than guess when no stage is highlighted', () => {
    expect(journeyNow([{ id: 'a', label: 'A', status: 'done' }])).toBeNull();
    expect(journeyNow([])).toBeNull();
  });
});

describe('one group rail', () => {
  const ACTIVE: Record<string, string> = {
    prep: 'Prepare', freeze: 'Prepare', lease: 'Prepare',
    convert: 'Convert', validate: 'Verify',
    unfreeze: 'Finish', reshare: 'Finish', compat: 'Finish', optimize: 'Finish',
  };
  const NO_BAR = ['done', 'resume', 'replan', 'blocked', 'actions'];

  it('maps every step kind to a bar or explicitly to none', () => {
    expect(Object.keys(STEP_COPY).sort()).toEqual([...Object.keys(ACTIVE), ...NO_BAR].sort());
  });

  it.each(Object.entries(ACTIVE))('names %s within %s without claiming earlier jobs ran', (kind, active) => {
    expect(displayStage(kind)).toBe(active);
    const steps = cardSpine(kind)!;
    expect(steps.map((s) => s.label)).toEqual(['Discover', 'Prepare', 'Convert', 'Verify', 'Finish']);
    expect(steps.filter((s) => s.status === 'active')).toMatchObject([
      { label: active, sublabel: STEP_COPY[kind].title },
    ]);
    expect(steps.some((s) => s.status === 'done')).toBe(false);
    expect(journeySteps({ ...BASE, kind, frozenOwed: 337, waveState: 'DONE' })).toEqual(steps);
  });

  it.each([...NO_BAR, 'profile', 'CONVERT', 'something_new', null, undefined])('does not infer a group stage for %s', (kind) => {
    expect(cardSpine(kind)).toBeNull();
    for (const waveState of ['AWAITING_ACTIONS', 'DONE', 'IN_PROGRESS']) {
      expect(journeySteps({ ...BASE, kind, waveState, converted: 18, validated: 18 })).toEqual([]);
    }
  });
});


describe('cardLayout on finish steps', () => {
  it('hides the tables-to-convert count, which is 0 once a wave is converted', () => {
    for (const kind of ['unfreeze', 'reshare', 'compat', 'optimize']) {
      expect(cardLayout(kind).face, kind).not.toContain('tables');
    }
    expect(cardLayout('convert').face).toContain('tables');
    expect(cardLayout('validate').face).not.toContain('tables');
  });
});
