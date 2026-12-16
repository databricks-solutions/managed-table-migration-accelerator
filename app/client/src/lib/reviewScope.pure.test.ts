import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { WaveReviewPanel } from '../components/WaveReviewPanel';
import { readWaveReview, reviewPin, sameWaveReview } from './reviewScope.pure';
import { digest, member, selection, waveFixture, writerWaveFixture } from './reviewWave.testutil';

vi.mock('../pages/overview/HistoricalGates', () => ({ HistoricalGates: () => null }));
vi.mock('../components/WaveConvertRights', () => ({ WaveConvertRights: () => null }));
vi.mock('@databricks/appkit-ui/react', () => ({
  AlertDialogCancel: 'button', AlertDialogFooter: 'footer', Button: 'button',
  Checkbox: ({ id, checked }: { id: string; checked: boolean }) =>
    createElement('input', { id, type: 'checkbox', checked, readOnly: true }),
  Input: 'input', Label: 'label', cn: () => '',
}));

const cases = JSON.parse(readFileSync(new URL('../../../../backend/src/tests/fixtures/hardening_cases.json', import.meta.url), 'utf8')) as
  { id: string; decision: string; reason: string; inputs: Record<string, unknown> }[];
const vector = JSON.parse(readFileSync(new URL('../../../../backend/src/tests/fixtures/reviewed_scope_cases.json', import.meta.url), 'utf8')) as
  { plan_run_id: string; waves: { wave_id: string; bucket: string; scope_digest: string; members: (typeof member)[] }[] };

describe('reviewPin', () => {
  it('requires the exact unmodified selection and a single current summary', () => {
    expect(reviewPin('p', 'w', 'p', 1)).toStrictEqual({ plan_run_id: 'p', wave_id: 'w' });
    for (const bad of [undefined, null, 1, '', ' w', 'w ', 'w\n', 'w 1', 'w,2', 'w;2', '\u0000', '\ud800']) {
      expect(reviewPin('p', bad, 'p', 1)).toBeNull();
      expect(reviewPin(bad, 'w', bad, 1)).toBeNull();
    }
    for (const n of [0, 2]) expect(reviewPin('p', 'w', 'p', n)).toBeNull();
    expect(reviewPin('p', 'w', 'next', 1)).toBeNull();
  });
});

describe('one complete reviewed wave', () => {
  const fixture = waveFixture();
  const { report, summaries: [summary], members: [row], scope: [scope], roots: [root] } = fixture;
  const read = (r: Record<string, unknown>) => readWaveReview({ ...fixture, report: { ...report, ...r } });

  it.each(['pilot', 'normal', 'streaming', 'compat', 'share', 'final_large'])('uses one explicit %s wave, never the first sibling', (bucket) => {
    const f = waveFixture(undefined, { ...selection, bucket });
    f.summaries.unshift({ ...f.summaries[0], wave_id: 'other' });
    f.roots.unshift({ ...root, wave_id: 'other' });
    const result = readWaveReview(f);
    expect(result.kind).toBe('ready');
    if (result.kind !== 'ready') throw Error('expected a complete review');
    expect(result.report.scope_digest).toBe(digest);
    expect(result.locations).toEqual([{ ...root, source_root_count: 1 }]);
  });

  it('preserves Unicode, decimal BIGINT strings and null, showing all exclusions', () => {
    const f = waveFixture([
      { ...member, full_name: 'c.s.𐀀', state_revision: '9007199254740993' },
      { ...member, full_name: 'c.s.café', state_revision: null, state: 'VALIDATED' },
      { ...member, full_name: 'c.s.old', state: 'DROPPED' },
    ]);
    f.members.reverse();
    const result = readWaveReview(f);
    expect(result.kind).toBe('ready');
    expect(result.report?.members).toStrictEqual(f.report.members);
    expect(result.report?.actionable_members).toStrictEqual([f.report.members[0]]);
  });

  it.each([
    ['[2026]', [2026]], ['[ 2026 ]', [2026]], ['{"year":2026}', { year: 2026 }],
    ['true', true], ['false', false],
  ] as const)('checks AppKit-decoded %s against the exact reviewed spelling', (part, table_name) => {
    const full_name = `c.s.${part}`;
    const f = waveFixture([{ ...member, full_name }]);
    const decoded = readWaveReview({ ...f, members: [{ ...f.members[0], table_name }] });
    expect(decoded).toMatchObject({ kind: 'ready', members: [{ full_name, table_name: part }] });
    expect(sameWaveReview(decoded, readWaveReview(f))).toBe(true);
  });

  it('never stringifies a malformed or inconsistent detail cell into an identifier', () => {
    for (const [part, table_name] of [
      ['[2026]', [2025]], ['[2026]', ['2026']], ['[2026]', 2026], ['[2026]', null], ['[2026]', undefined],
      ['[2026]', { year: 2026 }], ['2026', [2026]], ['2026', 2026], ['true', false], ['TRUE', true],
      ['[2026] ', [2026]], ['bad.part', 'bad.part'], ['[oops]', []], ['t', 'other'],
    ] as const) {
      const f = waveFixture([{ ...member, full_name: `c.s.${part}` }]);
      expect(readWaveReview({ ...f, members: [{ ...f.members[0], table_name }] }).kind).toBe('inspect');
    }
    const f = waveFixture([{ ...member, full_name: 'c.s.[2026]' }]);
    const swapped = waveFixture([{ ...member, full_name: 'c.s.[ 2026 ]' }]);
    expect(readWaveReview({ ...f, members: [{ ...swapped.members[0], table_name: [2026] }] }).kind).toBe('inspect');
  });

  it('treats the shared interrupted and already migrated vectors as inspection only', () => {
    for (const w of vector.waves) {
      const selected = { wave_id: w.wave_id, bucket: w.bucket, plan_run_id: vector.plan_run_id };
      const f = waveFixture(w.members, selected);
      f.report.scope_digest = f.report.next_step.args.expected_scope_digest = w.scope_digest;
      for (const r of f.members) r.schema = r.full_name.split('.')[1];
      f.roots[0].schema = f.members[0].schema;
      f.summaries[0].group_key = `c.${f.roots[0].schema}`;
      const result = readWaveReview(f);
      expect(result.kind).toBe('inspect');
      expect(result.report?.members).toEqual(w.members);
      if (w.wave_id === 'wave_02') expect(result).toMatchObject({ reason: 'operation' });
    }
  });

  it('replays the hardening refusals and never turns a quiet log into consent', () => {
    const one = (id: string) => cases.find((c) => c.id === id)!;
    const s1 = one('S01').inputs;
    expect(reviewPin(s1.plan_run_id, s1.wave_id, s1.replacement_plan, 1)).toBeNull();
    const s2 = one('S02').inputs;
    expect(row.full_name).toBe(s2.original);
    const c1 = one('C01').inputs.later as { state_revision: number }[];
    const c2 = one('C02').inputs;
    const refusals = [
      { members: [{ ...row, full_name: s2.replacement }] },
      ...c1.map((v) => ({ members: [{ ...row, ...v, state_revision: String(v.state_revision) }] })),
      { members: [{ ...row, ...(c2.seen as object) }, c2.sibling] },
      { scope: [{ ...scope, producer_evidence_ok: one('E01').inputs.reads_ok }] },
      { report: { ...report, blockers: [{ full_name: member.full_name, blocker_code: one('E02').reason, remediation_statement: null }] } },
      { summaries: [{ ...summary, ...one('D01').inputs }] },
    ];
    for (const patch of refusals) expect(readWaveReview({ ...fixture, ...patch }).kind).toBe('inspect');
    expect(one('E02_WINDOW').decision).toBe('ALLOW_WINDOW_ONLY');
    expect(read({ ...one('E02_WINDOW').inputs, next_step: null }).kind).toBe('inspect');
  });

  it('does not accept a missing or stale plan, ambiguous match, partial evidence, claims or an unproven location', () => {
    const patches = [
      { current: [] }, { current: [...fixture.current, ...fixture.current] }, { current: [{ plan_run_id: 'B' }] },
      { summaries: [summary, summary] }, { summaries: [] }, { summaries: [{ ...summary, bucket: 'streaming' }] },
      ...['membership_complete', 'plan_stale', 'claimed', 'dry_run_ok', 'total_tables', 'dropped', 'rolling_back', 'converting']
        .map((k) => ({ summaries: [{ ...summary, [k]: null }] })),
      { summaries: [{ ...summary, claimed: 1 }] }, { summaries: [{ ...summary, plan_stale: true }] },
      { members: [] }, { members: [row, row] }, { scope: [] }, { scope: [scope, scope] },
      ...[{ state_revision: null }, { state_revision: 3 }, { operation_id: undefined }, { operation_id: 'busy' },
        { plan_run_id: 'other' }, { wave_id: 'sibling' }, { wave_member_count: '2' }, { eligibility: 'BLOCKED' },
        { state: 'ROLLING_BACK' }, { full_name: 'c.s.u' }].flatMap((bad) => [
        { members: [{ ...row, ...bad }] }, { scope: [{ ...scope, ...bad }] },
      ]),
      { scope: [{ ...scope, scope_count: '2' }] }, { scope: [{ ...scope, current_plan_run_id: 'other' }] },
      { members: [{ ...row, has_streaming_writer: true }] }, { members: [{ ...row, bucket_would_change: true }] },
      { roots: [] }, { roots: [root, root] }, { roots: [{ ...root, table_count: 2 }] },
      { roots: [{ ...root, schema: 'wrong' }] }, { roots: [{ ...root, managed_location: null }] },
      ...['NOT_CONFIGURED', 'NOT_EVALUATED', 'UNRESOLVED'].map((managed_status) => ({ roots: [{ ...root, managed_status }] })),
    ];
    for (const p of patches) expect(readWaveReview({ ...fixture, ...p }).kind, JSON.stringify(p)).toBe('inspect');
  });

  it('rejects missing capability, inconsistent next steps, legacy resume and malformed members', () => {
    const step = report.next_step;
    const patches = [
      { target: 'wave:other' }, { resolved_as: 'schema' }, { plan_run_id: 'B' }, { wave_id: 'other' },
      { bucket: 'normal' }, { scope_digest: digest.toUpperCase() }, { scope_digest: undefined, review: report },
      { members: [member, member] }, { actionable_members: [] }, { actionable_members: [member, member] },
      { actionable_members: [{ ...member, state_revision: '4' }] }, { members: [] }, { members: null },
      { members: [{ ...member, operation_id: 'worker' }] }, { verdict: 'resume' }, { resume_needed: true },
      { next_step: null }, { next_step: { ...step, tool: 'mtm_validate' } }, { next_step: { ...step, mutating: false } },
      ...[{ expected_plan_run_id: 'B' }, { expected_scope_digest: 'b'.repeat(64) }, { wave_ids: 'w,x' },
        { target_schema: 'c.s' }, { confirm_vacuum_window: true }].map((extra) => ({ next_step: { ...step, args: { ...step.args, ...extra } } })),
      { blockers: null }, { writers: undefined }, { impacts: undefined }, { impacts: { ...report.impacts, external_readers: {} } },
    ];
    for (const p of patches) expect(read(p).kind, JSON.stringify(p)).toBe('inspect');
    for (const state_revision of ['', '-1', '01', '9223372036854775808']) {
      expect(readWaveReview(waveFixture([{ ...member, state_revision }])).kind).toBe('inspect');
    }
  });

  it('retains reasons for inspection even when the server withholds the digest and members', () => {
    for (const verdict of ['BLOCKED', 'NEEDS_FREEZE', 'NEEDS_STREAM_STOP', 'NEEDS_WRITER_STOP', 'NEEDS_PERMISSION',
      'NEEDS_VALIDATE', 'NEEDS_FINISH', 'ALREADY_DONE', 'NEEDS_DRY_RUN', 'MANAGED_LOCATION_MISSING']) {
      expect(read({ verdict, why: 'Inspect evidence', next_step: null, members: undefined, actionable_members: undefined, scope_digest: undefined, bucket: undefined }))
        .toMatchObject({ kind: 'inspect', report: { verdict, why: 'Inspect evidence' } });
    }
    expect(read({ target: 'wave:other' }).report).toBeNull();
  });

  it('requires complete stored permission, separate coverage and consistent reader warnings', () => {
    const { impacts } = report;
    for (const extra of [{ actor: null }, { not_authorized: 1 }, { unverified: 1 }, { total: 0 }, { counts: {} }]) {
      expect(read({ impacts: { ...impacts, authority: { ...impacts.authority, ...extra } } }).kind).toBe('inspect');
    }
    for (const stream of [null, 'UNKNOWN', 'UNVERIFIED', 'NOT_REQUIRED']) {
      const freeze = { ...impacts.freeze, coverage: { ...impacts.freeze.coverage, stream } };
      expect(read({ impacts: { ...impacts, freeze } }).kind).toBe(stream === 'NOT_REQUIRED' ? 'ready' : 'inspect');
    }
    const f = waveFixture();
    f.scope[0].reader_readiness = 'FGAC_REQUIRED';
    expect(readWaveReview(f).kind).toBe('inspect');
    f.report.impacts.external_readers.fgac_required = [member.full_name];
    expect(readWaveReview(f).kind).toBe('ready');
  });

  it('requires coherent state, action and scope facts even on a nominally ready response', () => {
    for (const extra of [
      { flags_outranking: 1 }, { wave_state: 'AWAITING_ACTIONS' }, { wave_state: 'IN_PROGRESS' },
      { open_pre_convert: 1 }, { open_pre_convert_lease_unverified: undefined }, { wave_schema: 'other' },
    ]) {
      expect(readWaveReview({ ...fixture, summaries: [{ ...summary, ...extra }] }).kind, JSON.stringify(extra)).toBe('inspect');
    }
    for (const extra of [{ has_adhoc_writer: true }, { has_path_based_access: true }, { convert_window_ready: true }]) {
      expect(readWaveReview({ ...fixture, scope: [{ ...scope, ...extra }] }).kind).toBe('inspect');
    }
    // open_blocking includes post-convert actions; it isn't a count of open pre-convert gates.
    expect(readWaveReview({ ...fixture, summaries: [{ ...summary, open_blocking: 1, open_post_convert: 1 }] }).kind).toBe('ready');
  });

  it('requires explicit negative path evidence on every actionable member, even when both reads agree', () => {
    for (const has_path_based_access of [null, true, undefined]) {
      expect(readWaveReview({ ...fixture, members: [{ ...row, has_path_based_access }],
        scope: [{ ...scope, has_path_based_access }] }).kind).toBe('inspect');
    }
    const f = waveFixture([member, { ...member, full_name: 'c.s.done', state: 'VALIDATED' }]);
    expect(readWaveReview({ ...f, members: [f.members[0], { ...f.members[1], has_path_based_access: null }],
      scope: [f.scope[0], { ...f.scope[1], has_path_based_access: null }] }).kind).toBe('ready');
  });

  it('keeps prior manifest codes visible and material without treating them as the preflight blocker list', () => {
    const blockers = 'recent_vacuum_activity, prior_check';
    const history = { ...fixture, scope: [{ ...scope, blockers }] };
    const review = readWaveReview(history);
    expect(review.kind).toBe('ready');
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(WaveReviewPanel, { review })));
    expect(html).toContain('Previously recorded');
    expect(html).toContain(blockers);
    expect(html.indexOf(blockers)).toBeLessThan(html.indexOf('ack-vacuum'));
    expect(sameWaveReview(review, readWaveReview(fixture))).toBe(false);
    expect(sameWaveReview(review, readWaveReview({ ...fixture, scope: [{ ...scope, blockers: 'prior_check' }] }))).toBe(false);
    const current = { full_name: member.full_name, blocker_code: 'recent_vacuum_activity', remediation_statement: null };
    for (const patch of [
      { report: { ...report, blockers: [current] } }, { report: { ...report, verdict: 'BLOCKED', next_step: null } },
      { scope: [{ ...scope, blockers, producer_evidence_ok: false }] }, { roots: [{ ...root, managed_location: null }] },
      { scope: [{ ...scope, blockers: undefined }] }, { scope: [{ ...scope, blockers: [blockers] }] },
    ]) expect(readWaveReview({ ...history, ...patch }).kind).toBe('inspect');
  });

  it('respects preflight for nonblocking PRE_CONVERT work such as UPGRADE_CONSUMER_DBR', () => {
    // wave_plan_status counts all pre actions. Only the server sees the action rows.
    const advisory = { ...summary, open_actions: '1', open_pre_convert: '1', open_blocking: '0', wave_state: 'AWAITING_ACTIONS' };
    const f = { ...fixture, members: [{ ...row, has_below_floor_consumer: true }], summaries: [advisory] };
    expect(readWaveReview(f).kind).toBe('ready');
    const started = waveFixture([member, { ...member, full_name: 'c.s.done', state: 'VALIDATED' }]);
    started.summaries[0].open_pre_convert = 1;
    expect(readWaveReview(started).kind).toBe('ready');
    for (const change of [
      { open_pre_convert: 0 }, { open_blocking: 1 }, { open_pre_convert_lease_unverified: 1 },
      { wave_state: 'READY' }, { wave_state: 'IN_PROGRESS' }, { wave_state: 'BLOCKED' },
    ]) expect(readWaveReview({ ...f, summaries: [{ ...advisory, ...change }] }).kind).toBe('inspect');
    expect(readWaveReview({ ...f, report: { ...report, verdict: 'BLOCKED', next_step: null } }).kind).toBe('inspect');
  });

  it('compares tied SQL writer rows and their two projections without depending on row order', () => {
    const initial = readWaveReview(writerWaveFixture());
    expect(initial.kind).toBe('ready');
    const f = writerWaveFixture(['42', '41']);
    expect(sameWaveReview(initial, readWaveReview(f))).toBe(true);
    f.report.writers.will_be_paused.reverse();
    expect(sameWaveReview(initial, readWaveReview(f))).toBe(true);
    f.report.impacts.freeze.will_freeze.writer_jobs.reverse();
    expect(sameWaveReview(initial, readWaveReview(f))).toBe(true);
    expect(f.report.writers.jobs[0].job_id).toBe('42');
  });

  it('ignores ties in workload rows and writer advisories, not a changed workload or follow-up sequence', () => {
    const f = waveFixture(undefined, { ...selection, bucket: 'streaming' });
    const { impacts } = f.report;
    const streams = ['41', '42'].map((target_id) => ({
      full_name: member.full_name, target_kind: 'JOB', target_id, title: 'Stop stream', remediation: null,
    }));
    const suggestions = ['Coordinate with the notebook writer.', 'Coordinate with the user.'];
    const then = ['mtm_validate', 'mtm_unfreeze'];
    const check = () => readWaveReview({
      ...f, summaries: [{ ...f.summaries[0], open_pre_convert: 2, wave_state: 'AWAITING_ACTIONS' }],
      report: { ...f.report, suggestions, then, impacts: { ...impacts, freeze: {
        ...impacts.freeze, will_freeze: { ...impacts.freeze.will_freeze, streams },
      } } },
    });
    const original = check();
    expect(original.kind).toBe('ready');
    streams.reverse();
    suggestions.reverse();
    expect(sameWaveReview(original, check())).toBe(true);
    then.reverse();
    expect(sameWaveReview(original, check())).toBe(false);
    then.reverse();
    streams[0].title = 'Updated instruction';
    expect(sameWaveReview(original, check())).toBe(false);
  });

  it('preserves multiplicity and every job detail across the pause projections and the final read', () => {
    const initial = readWaveReview(writerWaveFixture(['41', '42', '41']));
    expect(initial.kind).toBe('ready');
    const reordered = readWaveReview(writerWaveFixture(['41', '41', '42']));
    expect(sameWaveReview(initial, reordered)).toBe(true);
    for (const ids of [['41', '42'], ['41', '42', '42'], ['41', '43', '41']]) {
      expect(sameWaveReview(initial, readWaveReview(writerWaveFixture(ids)))).toBe(false);
    }
    for (const attr of ['job_id', 'writer_class', 'next_scheduled_write_at', 'full_name'] as const) {
      const f = writerWaveFixture(['41', '42', '41']);
      f.report.impacts.freeze.will_freeze.writer_jobs[0][attr] = '42';
      expect(readWaveReview(f).kind).toBe('inspect');
    }
    const altered = writerWaveFixture(['41', '42', '41']);
    altered.report.writers.jobs[0].remediation = 'Different remediation';
    expect(readWaveReview(altered).kind).toBe('ready');
    expect(sameWaveReview(initial, readWaveReview(altered))).toBe(false);
    altered.report.writers.jobs[0].reason = 'Changed advice';
    expect(readWaveReview(altered).kind).toBe('inspect');
  });

  it('uses each actual schema root, never a mismatched root, even in inspection', () => {
    const f = waveFixture([member, { ...member, full_name: 'c.second.t' }], { ...selection, bucket: 'normal' });
    f.summaries[0].schema_count = 2;
    f.summaries[0].group_key = 'c';
    f.summaries[0].wave_schema = 'second';
    f.members[1].schema = 'second';
    f.roots = [root, { ...root, schema: 'second', managed_location: 'another-root' }];
    expect(readWaveReview(f).kind).toBe('ready');
    const blocked = readWaveReview({ ...f, report: { ...f.report, verdict: 'NEEDS_FREEZE', next_step: null } });
    expect(blocked.kind).toBe('inspect');
    expect(blocked.locations.map((r) => r.schema)).toEqual(['s', 'second']);
    f.roots[1].schema = 'other';
    expect(readWaveReview(f)).toMatchObject({ kind: 'inspect', locations: [] });
  });

  it('compares substance including cautions and roots, not observation time', () => {
    const reviewed = readWaveReview(fixture);
    expect(sameWaveReview(reviewed, read({ evaluated_at: 'later' }))).toBe(true);
    const reordered = Object.fromEntries(Object.entries(report.next_step).reverse());
    expect(sameWaveReview(reviewed, read({ next_step: reordered }))).toBe(true);
    for (const other of [
      read({ suggestions: ['Different warning'] }), read({ do_not: ['Another caution'] }),
      read({ why: 'Changed advice' }), read({ writers: { ...report.writers, has_adhoc_writer: true } }),
      readWaveReview({ ...fixture, roots: [{ ...root, managed_location: 'new-root' }] }),
      readWaveReview(waveFixture([{ ...member, state_revision: '4' }])),
      readWaveReview(waveFixture([{ ...member, full_name: 'c.s.u' }])),
      readWaveReview({ ...fixture, members: [] }),
    ]) expect(sameWaveReview(reviewed, other)).toBe(false);
  });
});
