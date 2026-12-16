import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Inline help lives in private JSX branches. Check it without mounting query or job hooks.
function source(file: string) {
  return readFileSync(new URL(`../${file}.tsx`, import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')
    .replace(/\s+/g, ' ');
}

describe('secondary guidance', () => {
  it.each([
    ['pages/workstreams/CompatModeSteps', /before the window.*open APIs.*only after confirming/i, /converts either way/i],
    ['pages/workstreams/PathAccessSteps', /every previously located source.*zero matches/i, /find the exact file/i],
    ['pages/workstreams/WorkstreamDetailPage', /check that Predictive Optimization.*every table.*shared writer/i,
      /it is on after the convert|rollback restores the layout|one location for all|every table still to convert is authorized/i],
    ['pages/workstreams/WriterJobsCockpit', /schedules are advisory/i, /no table in scope has a classified writer/i],
    ['components/WriterCoveragePanel', /recorded.*not live/i, /writers stopped/i],
    ['components/LocationPlanPanel', /managed root/i, /resolved by the dry-run/i],
    ['components/RederiveAction', /migration records.*not source tables/i, /every screen updates/i],
    ['components/FinishStepCta', /enable.*Predictive Optimization.*eligible.*skip.*records/i, /turns on by itself/i],
    ['components/DataSurface', /startup time varies/i, /up to a minute/i],
    ['pages/dashboard/DashboardPage', /dashboard ID.*setup/i, /dashboard renders here/i],
    ['pages/settings/PermissionsPanel', /installer.*hand back/i, /handed back at the end|every profiled table is converted/i],
    ['pages/settings/SettingsPage', /plan unresolved/i, /fixture gap;|grants are in place|genie chat is live|planning again fixes it/i],
    ['pages/coverage/CoveragePage', /not proof/i, /each run adds a row/i],
  ] as const)('%s distinguishes evidence from guarantees', (file, guidance, guarantee) => {
    const copy = source(file);
    expect(guarantee.test(copy), String(guarantee)).toBe(false);
    expect(guidance.test(copy), String(guidance)).toBe(true);
  });

  it('never infers a missing plan, assessment or problem-free scope from empty lists', () => {
    for (const file of ['workstreams/WorkstreamsPage', 'workstreams/WorkstreamDetailPage', 'convert/ConvertPage', 'blocked/BlockedPage']) {
      expect(/emptyTitle="(Not scanned yet|No plan yet|Nothing blocked|Nothing flagged)/i.test(source(`pages/${file}`)), file).toBe(false);
    }
  });

  it('keeps the ad-hoc write advisory separate from recovery of an interrupted conversion', () => {
    const copy = source('pages/workstreams/WriterJobsCockpit');
    expect(copy.includes('{ADHOC_ADVISORY}')).toBe(true);
    expect(copy.includes('Do not repeat an interrupted conversion')).toBe(true);
  });

  it('explains the fallback location restriction and scope of reader decisions', () => {
    const steps = source('pages/workstreams/CompatModeSteps');
    expect(/read-only.*distinct empty.*another table.*7 days/i.test(steps)).toBe(true);
    expect(/row filters or column masks.*cross-engine ABAC/i.test(steps)).toBe(true);
    const scope = source('pages/workstreams/WorkstreamDetailPage');
    expect(/confirm.*readers of every listed table.*selected schema/i.test(scope)).toBe(true);
  });
});
