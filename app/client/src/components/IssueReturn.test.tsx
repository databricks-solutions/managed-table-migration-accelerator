import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, it, vi } from 'vitest';
import { IssueReturn } from './IssueReturn';

const query = vi.hoisted(() => vi.fn());
vi.mock('../hooks/useMigrationQuery', () => ({ useMigrationQuery: query }));

const plan = { plan_run_id: 'p' };
const group = { ...plan, wave_id: 'w', membership_complete: true, plan_stale: false };
const linked = '/workstreams/streaming?plan=new&wave=live&fromPlan=p&fromWave=w&fromFocus=c.s&table=c.s.t';
const render = (url: string) => renderToStaticMarkup(<MemoryRouter initialEntries={[url]}><IssueReturn /></MemoryRouter>);
const ok = (data: unknown) => ({ data, loading: false, error: null });
beforeEach(() => {
  query.mockReset().mockImplementation((key: string) => ok(key === 'current_plan' ? [plan] : [group]));
});

it('does not mount extra reads for ordinary navigation, live filters, a table or a focus alone', () => {
  expect(render('/waves?plan=p&wave=w&focus=c.s')).toBe('');
  expect(render('/bulk?fromPlan=p&fromWave=w')).toBe('');
  expect(render('/runbook?fromFocus=c.s')).toContain('href="/overview?focus=c.s"');
  const table = render('/convert?table=c.s.t');
  expect(table).toMatch(/<mark[^>]*>c\.s\.t<\/mark>/);
  expect(table).toContain('does not change the scope of a job');
  expect(render('/runs?wave=w&fromPlan=p')).not.toContain('/waves?');
  expect(render('/runs?plan=p&fromWave=w')).not.toContain('/waves?');
  expect(query).not.toHaveBeenCalled();
});

it('displays the exact target and a checked return, independent of the live streaming selection', () => {
  const html = render(linked);
  expect(query.mock.calls).toStrictEqual([['current_plan', {}], ['wave_plan_status', {}]]);
  expect(html).toMatch(/<mark[^>]*>c\.s\.t<\/mark>/);
  expect(html).toContain('href="/waves?plan=p&amp;wave=w&amp;focus=c.s"');
  expect(html).toContain('Return to this group');
  expect(html).not.toMatch(/<button|<form|confirm|new|live/);
});

it('explains when a newer plan reuses the same group identifier', () => {
  query.mockReturnValueOnce(ok([{ plan_run_id: 'new' }])).mockReturnValueOnce(ok([{ ...group, plan_run_id: 'new' }]));
  const html = render(linked);
  expect(html).toContain('The plan changed');
  expect(html).toContain('href="/overview"');
  expect(html).not.toContain('/waves?');
});

it('does not claim a plan change on unavailable evidence or use retained data during refresh', () => {
  for (const [plans, waves] of [
    [ok([plan]), ok([{ ...group, membership_complete: false }])],
    [ok([plan]), { ...ok([group]), errorCode: 'SCHEMA_STALE' }],
    [ok([plan]), { ...ok([group]), loading: undefined }],
    [{ ...ok([plan]), error: 'denied' }, ok([group])],
  ]) {
    query.mockReturnValueOnce(plans).mockReturnValueOnce(waves);
    const html = render(`${linked}&returnTo=//example.org`);
    expect(html).toMatch(/cannot verify/i);
    expect(html).not.toContain('The plan changed');
    expect(html).toContain('href="/overview"');
    expect(html).toContain('current recommendation');
    expect(html).not.toMatch(/\/waves\?|example.org/);
  }
  query.mockReturnValueOnce(ok([plan])).mockReturnValueOnce({ ...ok([group]), loading: true });
  const pending = render(linked);
  expect(pending).toContain('Checking');
  expect(pending).not.toContain('/waves?');
});
