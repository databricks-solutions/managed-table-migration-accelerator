import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import { DirectPathPage } from './DirectPathPage';
import { HappyPathPage } from './HappyPathPage';
import { HowItWorksPage } from './HowItWorksPage';
import { WavesConceptPage } from './WavesConceptPage';
import { WorkstreamsConceptPage } from './WorkstreamsConceptPage';
import { STEP_COUNT } from './estateMap.pure';
import { HOW_HINTS, HOW_LABELS, HOW_LINKS, HOW_REVIEWS, HOW_RULES, HOW_SECTIONS } from './howCopy';
import { copyViolations, lengthViolations } from '../../lib/copyRules.pure';

vi.mock('@databricks/appkit-ui/react', () => ({ cn: () => '' }));
vi.mock('../../components/InfoHint', () => ({ InfoHint: ({ text }: { text: string }) => <span>{text}</span> }));

function render(Page: () => React.ReactNode) {
  return renderToStaticMarkup(<MemoryRouter><Page /></MemoryRouter>);
}

it('keeps academy headings within the shared copy rules', () => {
  const sections = Object.values(HOW_SECTIONS);
  const headings = [
    ...Object.values(HOW_LABELS),
    ...sections.map(s => s.title),
    ...HOW_RULES.map(s => s.title),
    ...Object.values(HOW_REVIEWS).map(r => r.label),
  ];
  for (const title of headings) {
    expect([...copyViolations(title), ...lengthViolations(title, 'title')], title).toEqual([]);
  }
  for (const { subtitle } of sections) {
    expect([...copyViolations(subtitle), ...lengthViolations(subtitle, 'subtitle')], subtitle).toEqual([]);
  }
  for (const hint of [...Object.values(HOW_HINTS), ...Object.values(HOW_LINKS).map(l => l.description)]) {
    expect([...copyViolations(hint), ...lengthViolations(hint, 'helper')], hint).toEqual([]);
  }
});

it('keeps Direct Path educational with preparation examples and separate review destinations', () => {
  const html = render(DirectPathPage);
  expect(html.includes('Advanced → Bulk convert')).toBe(true);
  expect(html).toMatch(/databricks bundle run job_(03_dry_run|10_campaign|08_conductor)/);
  expect(html).not.toMatch(/databricks bundle run job_(04|06|07|11)_|confirm_\w+=true|ready to run/i);
  for (const path of ['/convert', '/runs', '/freeze', '/bulk']) expect(html).toContain(`href="${path}"`);
  for (const section of ['#review-the-conversion-scope', '#recover-an-interrupted-operation',
    '#cleanup-07_post_convert_cleanup', '#verify-a-run']) expect(html).toContain(section);
  for (const phrase of ['original plan ID and wave ID', 'must use Jobs', 'recover_operation_id', 'no digest']) {
    expect(html.includes(phrase), phrase).toBe(true);
  }
});

it('aligns the map with its narrative and keeps the two recovery bounds separate', () => {
  const hub = render(HowItWorksPage);
  for (const link of [HOW_LINKS.overview, HOW_LINKS.tables, HOW_LINKS.held, HOW_LINKS.runs]) {
    expect(hub.includes(link.label), link.label).toBe(true);
  }
  expect(hub.match(/data-index=/g)).toHaveLength(STEP_COUNT);
  for (const html of [hub, render(HappyPathPage)]) {
    for (const phrase of ['Check readiness', 'Review conversion', 'Verify results', 'Restart and verify',
      '336 hours', 'UTC', 'original plan', 'wave ID', 'VACUUM', '120 minutes', 'checkpoint']) {
      expect(html.includes(phrase), phrase).toBe(true);
    }
    expect(html).toContain('href="/runs"');
  }
});

it('keeps examples, scope selection and issue inspection distinct from approval', () => {
  const waves = render(WavesConceptPage);
  const tracks = render(WorkstreamsConceptPage);
  expect(waves).toContain('PAUSE_WRITER_JOB');
  expect(waves).toContain('historical');
  expect(tracks).toContain('/workstreams/ownership');
  expect(tracks).toContain('/workstreams/maintenance');
  expect(tracks).toContain('spark.table');
  for (const Page of [HowItWorksPage, HappyPathPage, WavesConceptPage, WorkstreamsConceptPage, DirectPathPage]) {
    const text = render(Page).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    expect(/resume a started|always available|restore[sd]? exactly|after ~?14 days|already on after|ownership changes|confirm_replan|optional and skippable|right now|clears on its own|nothing changes yet|never hold the main path/i.test(text), Page.name).toBe(false);
  }
});
