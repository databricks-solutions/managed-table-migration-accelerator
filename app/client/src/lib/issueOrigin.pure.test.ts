import { expect, it } from 'vitest';
import { issueHref, issueReturnHref, parseIssueOrigin, type IssueOrigin } from './issueOrigin.pure';

const origin: IssueOrigin = { plan: 'p+1', wave: 'w&2', focus: 'c.a b', table: 'c.a b.t#1' };
const current = [{ plan_run_id: 'p+1' }];
const group = { ...current[0], wave_id: 'w&2', membership_complete: true, plan_stale: false };

it('round-trips exact context without borrowing live view filters or accepting launch parameters', () => {
  const to = '/workstreams/streaming?plan=other&wave=other&confirm_execute=true&fromWave=old#details';
  const href = issueHref(to, origin);
  expect(href).toBe('/workstreams/streaming?plan=other&wave=other&fromPlan=p%2B1&fromWave=w%262&fromFocus=c.a+b&table=c.a+b.t%231#details');
  expect(parseIssueOrigin(new URL(href, 'https://example.org').searchParams)).toStrictEqual(origin);
  expect(parseIssueOrigin(new URLSearchParams('plan=p&wave=w&focus=c.s&target_full_name=c.s.t'))).toStrictEqual({});
  expect(issueHref('/freeze?scope=c.s', { focus: 'another.scope' })).toBe('/freeze?scope=c.s&fromFocus=another.scope');
  expect(issueHref('/settings#permissions', { table: 'c.s.t' })).toBe('/settings?table=c.s.t#permissions');
  expect(issueHref('/runbook?scope=c.s', {})).toBe('/runbook?scope=c.s');
});

it('only accepts the internal issue destinations, including the eight known details', () => {
  for (const path of ['/blocked', '/freeze', '/runs', '/runbook', '/convert', '/waves', '/workstreams',
    '/overview', '/coverage', '/settings', '/tables', ...['streaming', 'external_writer', 'path_access',
      'compat_mode', 'below_floor', 'writer_jobs', 'ownership', 'maintenance'].map((key) => `/workstreams/${key}`)]) {
    expect(issueHref(path, { table: 'c.s.t' })).toBe(`${path}?table=c.s.t`);
  }
  for (const path of ['https://example.org', '//example.org', '/\\example.org', 'javascript:void(0)',
    '/workstreams/unknown', '/workstreams/../waves', '/workstreams/streaming/more', '/jobs', '/blocked%2F..']) {
    expect(issueHref(path, origin)).toBe('/overview');
  }
  expect(issueHref('/runs?returnTo=https://example.org&target_schema=c.s&confirm=true', {})).toBe('/runs');
});

it('ignores duplicated or inexact context rather than silently trimming or choosing the first value', () => {
  const search = new URLSearchParams('fromPlan=p&fromPlan=other&fromWave=+w&fromFocus=c.s&fromFocus=c.s&table=c.s.*');
  expect(parseIssueOrigin(search)).toStrictEqual({});
  for (const table of ['c.s.', 'c..t', 'c.s', ' c.s.t', 'c.s.t\n', 'c.s.t.u']) {
    expect(issueHref('/blocked', { table })).toBe('/blocked');
  }
  expect(issueHref('/blocked', { table: 'c.s.t&confirm=true' })).toBe('/blocked?table=c.s.t%26confirm%3Dtrue');
});

it('returns to one complete current group, preserving focus but never applying the highlighted table as a filter', () => {
  expect(issueReturnHref(origin, current, [group])).toBe('/waves?plan=p%2B1&wave=w%262&focus=c.a+b');
  expect(issueReturnHref({ plan: 'p+1', wave: 'w&2' }, current, [group])).toBe('/waves?plan=p%2B1&wave=w%262');
  for (const plans of [[], [...current, ...current], [{ plan_run_id: 'replacement' }]]) {
    expect(issueReturnHref(origin, plans, [group])).toBeNull();
  }
  for (const rows of [[], [group, group], [group, { ...group, plan_run_id: 'other', wave_id: 'different' }],
    [{ ...group, wave_id: 'other' }], [{ ...group, plan_run_id: 'other' }], [{ ...group, plan_stale: true }],
    [{ ...group, membership_complete: false }], [{ ...group, membership_complete: undefined }]]) {
    expect(issueReturnHref(origin, current, rows)).toBeNull();
  }
});
