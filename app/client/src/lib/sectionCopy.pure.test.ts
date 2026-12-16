import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { copyViolations, lengthViolations } from './copyRules.pure';
import {
  ACTION_COPY,
  copyEntries,
  DIALOG_COPY,
  dialogProps,
  fillCopy,
  nextStepSubtitle,
  PAGE_COPY,
  pageIntroForPath,
  SECTION_COPY,
  STEP_COPY,
  stepBadge,
  stepTitle,
  WORKSTREAM_COPY,
  type WorkstreamKey,
} from './sectionCopy';
import { NAV_GROUPS } from '../components/nav';
import { TRIGGER_COPY } from '../components/triggerCopy';
import { tableCount, WAVE_REVIEW_COPY as wave } from '../components/waveReviewCopy';
import { WORKLOAD_COPY as workload } from '../components/workloadCopy';
import type { Workstream } from '../hooks/useMigrationQuery';
import { ATTENTION_COPY as attention } from '../pages/blocked/attentionCopy';
import { BATCH_REVIEW_COPY as batch } from '../pages/bulk/batchReviewCopy';
import { CLEANUP_COPY as cleanup } from '../pages/convert/cleanupCopy';
import { rollbackCopy as rollback } from '../pages/convert/rollbackCopy';
import { HOW_HELP, HOW_HINTS, HOW_LABELS, HOW_LINKS, HOW_REVIEWS, HOW_RULES, HOW_SECTIONS } from '../pages/how/howCopy';
import { GUIDED_COPY as guided } from '../pages/overview/guidedCopy';
import { REVIEW_ENTRY as entry } from '../pages/overview/reviewEntryCopy';
import { RUN_COPY as run, RUN_NAMES, RUN_SECTIONS } from '../pages/runs/runCopy';
import { handoffCopy as setup, setupIssues } from '../pages/settings/handoffCopy';
import { INSTALLER_COPY as installer } from '../pages/settings/installerCopy';
import { TABLE_COPY as tables } from '../pages/tables/tableCopy';
import { FINISH_GUIDANCE, ISSUE_COPY, VERIFY_GUIDE } from '../pages/workstreams/issueCopy';

// Compile-time parity: WorkstreamKey and the hook's Workstream union are the same set.
const _forward: Record<Workstream, unknown> = WORKSTREAM_COPY;
const _backward: Record<WorkstreamKey, unknown> = {} as Record<Workstream, unknown>;
void _forward;
void _backward;

const visible = copyEntries().filter((e) => e.kind !== 'technical');
const label = (e: { group: string; key: string; field: string }) => `${e.group}.${e.key}.${e.field}`;

describe('sectionCopy entries', () => {
  it('explains the migration on the setup entry point before asking for permissions', () => {
    expect(PAGE_COPY['/settings'].subtitle).toMatch(/external tables.*Unity Catalog managed tables/);
  });

  it('has a non-empty title and subtitle for every page and section', () => {
    const sections = [
      ...Object.values(PAGE_COPY),
      ...Object.values(SECTION_COPY).flatMap((s) => Object.values(s)),
    ];
    for (const c of sections) {
      expect(c.title.trim()).not.toBe('');
      expect(c.subtitle.trim()).not.toBe('');
    }
  });

  it.each(visible.map((e) => [label(e), e] as const))('%s uses plain words', (_name, e) => {
    expect(copyViolations(e.text)).toEqual([]);
  });

  it.each(visible.map((e) => [label(e), e] as const))('%s stays within its length cap', (_name, e) => {
    expect(lengthViolations(e.text, e.kind as 'title' | 'subtitle' | 'helper' | 'dialog' | 'primer')).toEqual([]);
  });

  it('covers all 14 next-step kinds', () => {
    expect(Object.keys(STEP_COPY).sort()).toEqual(
      [
        'actions',
        'blocked',
        'compat',
        'convert',
        'done',
        'freeze',
        'lease',
        'optimize',
        'prep',
        'reshare',
        'replan',
        'resume',
        'unfreeze',
        'validate',
      ].sort(),
    );
  });

  it('covers all eight workstreams', () => {
    expect(Object.keys(WORKSTREAM_COPY)).toHaveLength(8);
  });

  it('keeps the two refresh buttons identical apart from the label', () => {
    const { label: a, ...restA } = ACTION_COPY.refreshRecommendation;
    const { label: b, ...restB } = ACTION_COPY.refreshNextStep;
    expect(a).toBe('Refresh recommendation');
    expect(b).toBe('Refresh the next step');
    expect(restA).toEqual(restB);
  });

  it('keeps job names in `technical` only', () => {
    for (const d of Object.values(DIALOG_COPY)) {
      expect(`${d.title} ${d.description}`).not.toMatch(/job_/);
    }
  });
});

describe('conversion review copy', () => {
  it.each([
    ['Conversion entry points', entry],
    ['Wave review', wave],
    ['Batch review', batch],
    ['Job submission', TRIGGER_COPY],
  ] as const)('includes every static string from %s, exempting only job details', (group, copy) => {
    const rows = copyEntries().filter((e) => e.group === group);
    function check(value: unknown, path: string) {
      if (typeof value === 'string') {
        const technical = path.endsWith('.technical') && value.startsWith('Runs job_');
        expect(rows.some((e) => e.text === value && (e.kind === 'technical') === technical), path).toBe(true);
      } else if (value && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) check(child, `${path}.${key}`);
      }
    }
    check(copy, group);
  });

  it.each([1, 3])('reviews the same dynamic labels the dialogs display for count %i', (n) => {
    const rendered = (group: string) => visible.filter((e) => e.group === group)
      .map((e) => fillCopy(e.text, { n, id: 'wave-x', apis: 4, compat: 2 }));
    expect(rendered('Wave review')).toEqual(expect.arrayContaining([
      tableCount(n), wave.open(n), wave.open(), wave.submit(n), wave.type('wave-x'), wave.outstanding(n),
      wave.rail.notAuthorized(), wave.rail.notAuthorized(n), wave.rail.remaining(n), wave.readerDecisions(4, 2),
    ]));
    expect(rendered('Batch review')).toEqual(expect.arrayContaining([
      batch.tables(n), batch.review(n), batch.confirm(n), batch.deferred(n),
    ]));
  });

  it('checks visible disclosures, button labels and warnings under their actual length caps', () => {
    const kind = (group: string, text: string) => visible.find((e) => e.group === group && e.text === text)?.kind;
    expect(kind('Batch review', batch.technical)).toBe('title');
    expect(kind('Conversion entry points', entry.pause.confirm)).toBe('title');
    expect(kind('Conversion entry points', entry.pause.description)).toBe('dialog');
    expect(kind('Wave review', wave.checking)).toBe('helper');
    expect(kind('Wave review', wave.vacuumWarning)).toBe('dialog');
    expect(kind('Job submission', TRIGGER_COPY.uncertain)).toBe('dialog');
  });

  it('distinguishes schema checks from wave reviews and rail prompts from submit buttons', () => {
    expect(entry.group.title).toMatch(/schema.*wave/i);
    const buttons = visible.filter((e) => e.group === 'Wave review' && e.field === 'confirm');
    expect(buttons.map((e) => e.text)).toEqual(['Convert 1 table', 'Convert {n} tables']);
  });

  it('shows the batch reader notice alongside the three maintenance acknowledgements', () => {
    const confirmations = visible.filter((e) => e.group === 'Batch review' && e.key === 'acknowledgements');
    expect(confirmations.map((e) => e.text)).toEqual([
      SECTION_COPY.gate.readersAck.subtitle, batch.recency, batch.compaction, batch.vacuum,
    ]);
  });

  it('keeps independent compaction and cross-client VACUUM confirmations in both reviews', () => {
    for (const [compaction, vacuum, warning] of [
      [wave.acks.compaction.detail, wave.acks.vacuum.detail, wave.vacuumWarning],
      [batch.compaction, batch.vacuum, batch.vacuumNote],
    ]) {
      expect(compaction).toMatch(/compaction is paused.*every reviewed table.*through conversion/);
      expect(vacuum).toMatch(/all clients.*no VACUUM ran.*reviewed table.*lookback.*default 120 minutes.*active or scheduled through conversion/);
      expect(warning).toMatch(/logging.*incomplete.*does not authorize VACUUM/i);
    }
  });
});

describe('workload inspection copy', () => {
  const rows = visible.filter((e) => e.group === 'Workload inspection');

  it('includes every visible workload field, including guidance and link labels', () => {
    const { guide, ...copy } = workload;
    expect(guide).toMatch(/\/07-freeze-bracket$/);
    const texts = Object.values(copy).flatMap((v) => typeof v === 'string' ? [v] : Object.values(v));
    expect(rows.map((e) => e.text).sort()).toEqual(texts.sort());
    expect(pageIntroForPath('/freeze')).toEqual(workload.page);
    expect(fillCopy(workload.plan.subtitle, { scope: 'main.sales' })).toContain('main.sales');
  });

  it('reports observations and pending work without certifying a restart', () => {
    expect(Object.fromEntries(rows.filter((e) => e.key === 'status').map((e) => [e.field, e.text]))).toEqual({
      preview: 'Preview only',
      'pause-pending': 'Pause pending',
      'pause-recorded': 'Pause recorded',
      'restore-pending': 'Restore pending',
      'inspect-failure': 'Inspect failure',
      'inspect-legacy': 'Inspect legacy pause',
      unknown: 'Unknown — inspect',
    });
    expect(workload.unavailable).toBe('Cannot verify workload status');
    expect(workload.restart).toBe('Restart not verified — inspect the run');
    expect(workload.verify).toMatch(/schedule does not prove a run started.*reader.*writer.*checkpoint.*never.*full refresh/i);
    expect(workload.pending).toMatch(/do not repeat.*original worker.*stopped.*never expire/i);
  });

  it('does not offer a bypass, automatic restart, live status or exact restoration', () => {
    const unsupported = [
      /safe to skip|skip it if|safe times to convert|safe to convert at the same time/i,
      /convert without (pausing|clearing)|(?:pause|convert) anyway|nothing here needs pausing/i,
      /paused right now|currently idle|freeze applied|nothing is paused|predictive optimization is already on/i,
      /restarts? (?:on its own|after (?:the |it)|automatically|as before)|then restarts the streams/i,
      /as they (?:ran|were) before|streams restarted|auto-restored|exact restor(?:e|ation)/i,
    ];
    expect(visible.filter((e) => unsupported.some((claim) => claim.test(e.text))).map(label)).toEqual([]);
  });

  it('keeps pause, verification, forward maintenance and rollback responsibilities separate', () => {
    expect(STEP_COPY.freeze.description).toMatch(/separate/i);
    expect(STEP_COPY.unfreeze.description).toMatch(/verif/i);
    expect(DIALOG_COPY.bulkPause.description).toMatch(/shared.*separate/i);
    for (const dialog of [DIALOG_COPY.bulkRestart, DIALOG_COPY.finishRestart, entry.restart]) {
      expect(dialog.description).toMatch(/maintenance may stay paused/i);
      expect(dialog.description).toMatch(/verif/i);
    }
    expect(workload.forward).toMatch(/previously enabled.*maintenance-only.*paused.*retirement/i);
    expect(workload.forward).toMatch(/only.*all dependent tables.*migrated.*Predictive Optimization.*never retire a shared writer or stream/i);
    expect(workload.schedule).toMatch(/Keep previously paused.*VACUUM.*14-day rollback window/);
    expect(workload.rollback).toMatch(/Only rollback.*fresh restart after rollback/);
    expect(workload.maintenance).toMatch(/preview.*in Jobs.*independently.*human/i);
  });
});

describe('run and recovery copy', () => {
  it('keeps the shared registry independent of UI modules, including type imports', () => {
    const source = readFileSync(new URL('./sectionCopy.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/(?:from\s*|import\s*\(?\s*)['"][^'"]*(?:pages|components)\//);
  });

  it.each([
    ['Runs', { ...RUN_SECTIONS, ...run, names: RUN_NAMES }],
    ['Rollback review', rollback],
    ['Cleanup review', cleanup],
  ] as const)('reviews every visible field in %s, including lists and acknowledgements', (group, copy) => {
    const rows = visible.filter((e) => e.group === group);
    const reviewed = rows.map(({ text, field }) => fillCopy(text, { status: field }));
    function check(item: unknown, path: string) {
      if (typeof item === 'string') {
        if (!item.startsWith('https://')) expect(reviewed, path).toContain(item);
      } else if (item && typeof item === 'object') {
        for (const [key, child] of Object.entries(item)) check(child, `${path}.${key}`);
      }
    }
    check(copy, group);
  });

  it('preserves the four facts, neutral Jobs labels and submission warning', () => {
    expect(SECTION_COPY.runs).toEqual(RUN_SECTIONS);
    expect([run.jobs, run.operation, run.validation, run.restoration]).toEqual([
      'Jobs status', 'Operation outcome', 'Data validation', 'Workload restoration',
    ]);
    expect([run.submitted, run.running, run.finished, run.failed, run.cancelled, run.uncertain]).toEqual([
      'Submitted', 'Running', 'Job finished', 'Failed', 'Cancelled', 'Submission uncertain',
    ]);
    expect(`${run.unverified} · ${run.inspect}`).toBe('Operation not verified here · Inspect run');
    expect(run.checksUnknown).toBe('Checks not verified for this run');
    expect(run.restartUnknown).toBe('Restart not verified');
    expect(TRIGGER_COPY.unverified).toMatch(/Submission does not confirm the outcome.*Inspect the run/);
    expect(visible).toContainEqual(expect.objectContaining({
      group: 'Job submission', field: 'unverified', kind: 'dialog', text: TRIGGER_COPY.unverified,
    }));
  });

  it('distinguishes historical review, operator recovery and irreversible cleanup', () => {
    for (const timing of [rollback.timing, cleanup.bounds]) {
      expect(timing).toMatch(/strictly before.*intent start.*336 hours.*strictly after.*success end.*336 hours/i);
    }
    expect(rollback.inspection.join(' ')).toMatch(/original worker.*Jobs only.*recover_operation_id.*RECOVERY_PENDING means inspect, not retry/);
    expect(rollback.effects).toHaveLength(3);
    expect(cleanup.skipped).toMatch(/No (?:manual )?VACUUM.*does not prove files were removed/);
    expect(cleanup.identity).toContain('no cycle digest');
    expect(cleanup.approve).toBe('I approve irreversible VACUUM for this table only.');
    expect(cleanup.confirm).toBe('Run VACUUM on 1 table');
    expect(visible.find((e) => e.text === cleanup.approve)?.kind).toBe('dialog');
    expect(visible.find((e) => e.text === cleanup.confirm)?.kind).toBe('title');
  });

  it('removes blanket undo, automatic cleanup and run-result claims from legacy entries', () => {
    const claims = [
      /undo it for 14 days|within 14 days|after 14 days|once the 14 days have passed/i,
      /cleanup removes (?:them|those grants)/i,
      /cleaned on their own|a convert or rollback aimed at the old plan|turns on by itself/i,
      /marks (?:them|the ones) checked|runs that had nothing to do|continues a convert that stopped/i,
    ];
    expect(visible.filter((e) => claims.some((re) => re.test(e.text))).map(label)).toEqual([]);
    const runs = visible.filter((e) => e.group === 'Runs');
    expect(runs.map((e) => e.text).join(' ')).not.toMatch(/succeeded|no changes|restart verified|data checks passed/i);
  });

  it('keeps the 14 days limit without promising a full window after completion', () => {
    for (const step of [STEP_COPY.convert, STEP_COPY.resume]) {
      expect(step.description).toMatch(/before.*14 days.*intent/i);
    }
    expect(STEP_COPY.resume.description).toMatch(/inspect.*do not repeat/i);
  });
});

describe('guided review and learning copy', () => {
  it.each([
    ['Guided overview', guided],
    ['How', { HOW_SECTIONS, HOW_LABELS, HOW_HINTS, HOW_LINKS, HOW_HELP, HOW_RULES, HOW_REVIEWS }],
  ] as const)('reviews all visible %s fields without technical exemptions', (group, copy) => {
    const rows = copyEntries().filter((e) => e.group === group);
    function check(item: unknown, path: string) {
      if (typeof item === 'string') {
        if (!/\.(to|guide)$/.test(path)) expect(rows.some((r) => r.text === item), path).toBe(true);
      } else if (item && typeof item === 'object') {
        for (const [key, child] of Object.entries(item)) check(child, `${path}.${key}`);
      }
    }
    check(copy, group);
    for (const row of rows) expect(row.kind, label(row)).not.toBe('technical');
  });

  it.each([1, 11])('reviews singular and plural guided prompts for count %i', (n) => {
    const rendered = visible.filter((e) => e.group === 'Guided overview')
      .map((e) => fillCopy(e.text, { n, migrated: 1, title: 'Review', actor: 'Alex' }));
    expect(rendered).toEqual(expect.arrayContaining([
      guided.tables(n), guided.planned(1, n), guided.reviewHeld(n), guided.planFinishedHeld(n),
      guided.next('Review'), guided.reviewCount(n), guided.pauseCount(n), guided.sharedScope(n), guided.grants('Alex'),
    ]));
    expect(guided.planned(2, 121)).toBe('2 of 121 planned tables migrated');
    expect(guided.reviewHeld(11)).toBe('Review 11 held tables');
    expect(guided.next(guided.reviewCount(1))).toBe('Next: Review 1 table in ');
  });

  it('uses the same action terms without turning a legacy step into permission or completion', () => {
    for (const [key, title] of Object.entries({
      prep: 'Check readiness', freeze: 'Pause affected workloads', lease: 'Grant missing permissions',
      convert: 'Review conversion', validate: 'Verify results', unfreeze: 'Restart and verify',
    })) {
      expect(STEP_COPY[key].title).toBe(title);
      expect(guided.steps[key as keyof typeof guided.steps].title).toBe(title);
    }
    expect(STEP_COPY.optimize.title).toBe('Review optimization');
    expect(STEP_COPY.done.description).toMatch(/remaining|outstanding/i);
    expect(STEP_COPY.resume.title).toMatch(/inspect/i);
    expect(guided.writer).toMatch(/suggests|estimate/i);
    expect(guided.restore).toContain('does not prove');
    expect(SECTION_COPY.waves.board.title).toBe('Available groups');
  });

  it('keeps evidence limits and both optimization choices explicit', () => {
    for (const text of [guided.assessHelp, HOW_HELP.assessment, DIALOG_COPY.runProfiler.description,
      ACTION_COPY.rescanEstate.explanation, ACTION_COPY.reprofileSchema.explanation]) {
      expect(text).toMatch(/migration records.*source tables/i);
    }
    for (const c of [SECTION_COPY.overview.whereDataMoves, SECTION_COPY.shared.waveDataMoves]) {
      expect(c.subtitle).toMatch(/roots.*not.*table paths/i);
    }
    expect(DIALOG_COPY.grantWaveRights.description).toMatch(/separate/i);
    expect(DIALOG_COPY.finishOptimize.description).toMatch(/Predictive Optimization.*eligible/i);
    expect(DIALOG_COPY.skipClustering.description).toMatch(/without enabling|does not enable/i);
    expect(guided.skip).toMatch(/without enabling either.*runbook/);
    expect(HOW_HELP.maintenance).toMatch(/compaction.*VACUUM.*all clients.*120 minutes.*active or scheduled.*incomplete.*does not authorize VACUUM/i);
    expect(HOW_HELP.maintenance).toMatch(/other workspaces.*external tools/i);
    expect(HOW_HELP.deadlines).toMatch(/UTC.*before.*intent start.*336 hours.*after.*success end.*336 hours.*neither/i);
    expect(HOW_HELP.recovery).toMatch(/original worker.*Jobs.*recover_operation_id.*no digest.*same table and operation/i);
    expect(HOW_HELP.grants).toMatch(/separate approval in Jobs.*installer.*handback/i);
    expect(SECTION_COPY.workstreams.compatBeforeConvert.detail).toMatch(/verify reader access/i);
    expect(WORKSTREAM_COPY.below_floor.detail).toMatch(/15\.4 LTS.*16\.4 LTS/);
    expect(SECTION_COPY.gate.readersAck.subtitle).toBe('I told the reader teams. Their path-based reads stop at the convert.');
  });

  it('rejects obsolete switches, automatic handback, guarantees and command shortcuts', () => {
    const unsafe = [
      /owner\s+to\b|handed back at the end|they convert either way|keep working|clears on its own/i,
      /your tables are now|migration complete|all planned tables are converted|nothing left in this schema/i,
      /convert a scope|convert scope…|convert its ready tables|ready to run|safe to follow|bad choices are caught/i,
      /changes no tables|runs nothing|scans every catalog|where it lands|its new managed location/i,
      /17\.[02]\b|allow_unreviewed|confirm_(?:convert|compaction_paused|vacuum_window)=true|bucket=streaming|include_streaming|require_\w+=false/i,
    ];
    expect(copyEntries().filter((e) => unsafe.some((re) => re.test(e.text))).map(label)).toEqual([]);
  });
});

describe('fillCopy', () => {
  it('fills placeholders', () => {
    expect(fillCopy('{n} tables', { n: 3 })).toBe('3 tables');
    expect(fillCopy('Converts {scope}.', { scope: 'main.sales' })).toBe('Converts main.sales.');
  });

  it('throws on a missing value', () => {
    expect(() => fillCopy('{n} tables in {scope}', { n: 3 })).toThrow(/scope/);
  });
});

describe('nextStepSubtitle', () => {
  it('returns the done variant', () => {
    expect(nextStepSubtitle('done')).toBe(SECTION_COPY.overview.nextStepDone.subtitle);
  });

  it('returns the blocked variant', () => {
    expect(nextStepSubtitle('BLOCKED')).toBe(SECTION_COPY.overview.nextStepBlocked.subtitle);
  });

  it('asks the user to press the button for any other step', () => {
    expect(nextStepSubtitle('validate')).toMatch(/Press the button to continue\.$/);
    expect(nextStepSubtitle(null)).toMatch(/Press the button to continue\.$/);
  });
});

describe('stepTitle and stepBadge', () => {
  it('uses the app title for a known kind', () => {
    expect(stepTitle('prep', 'Prep (dry-run + gate)')).toBe('Check readiness');
    expect(stepTitle('reshare', 'Re-share Delta shares (D2D)')).toBe('Share the converted tables again');
  });

  it('falls back for an unknown kind', () => {
    expect(stepTitle('unknown_kind', 'X')).toBe('X');
    expect(stepBadge('unknown_kind')).toBe('unknown_kind');
  });
});

describe('setup review copy', () => {
  const rows = visible.filter((e) => e.group === 'Setup handoff');

  it('reviews every visible setup field and diagnostic, excluding only link targets and routing states', () => {
    const { workspace, cli, upgrade, ...copy } = setup;
    expect(workspace).toMatch(/\/00-installation#install-from-the-workspace-recommended-no-local-cli$/);
    expect(cli).toMatch(/\/00-installation#install-with-the-cli$/);
    expect(upgrade).toMatch(/\/08-conversion-and-validation#upgrading-an-existing-control-plane$/);
    const expected = [...Object.values(copy), ...Object.values(setupIssues).map(([, text]) => text)];
    expect(rows).toHaveLength(expected.length);
    expect(rows.map((r) => r.text).sort()).toEqual(expected.sort());
    for (const text of [setup.title, setup.continue, setup.assessment, setup.access, setup.version, setup.status, setup.install]) {
      expect(rows.find((r) => r.text === text)?.kind, text).toBe('title');
    }
  });

  it('preserves diagnostic routing without claiming that read checks certify deployed jobs', () => {
    expect(Object.fromEntries(Object.entries(setupIssues).map(([key, [state]]) => [key, state]))).toEqual({
      checking: 'checking', starting: 'checking', warehouse: 'unknown', denied: 'gap', 'missing-access': 'gap',
      column: 'incompatible', object: 'incompatible', namespace: 'incompatible', 'mixed-jobs': 'incompatible',
      incomplete: 'unknown', unresolved: 'unknown',
    });
    expect(SECTION_COPY.settings.queryHealth.subtitle).toMatch(/selected.*reads/i);
    expect(setup.versions).toMatch(/cannot verify job versions.*older jobs.*review parameters.*deployment owner/i);
    expect(setup.compatibility).toMatch(/bindings.*task wiring.*not just tags/i);
    expect(setup.compatibility).toContain('mtm_review: scope-v1');
    expect(setup.compatibility).toContain('mtm_recovery: cycle-v1');
    expect(setup.compatibility).toMatch(/cleanup.*only on submission.*Never submit a job to test compatibility/i);
  });

  it('separates permission scope, assessment filters, pilot and reviewed conversion', () => {
    expect(setup.setup).toMatch(/workspace.*backend\/notebooks\/install\.py.*action=check.*plan_id/i);
    expect(setup.timing).toMatch(/data_mode=real.*profiles.*plans.*30–45.*infrastructure/);
    expect(setup.scopes).toMatch(/blank.*stored scopes.*all grantable.*visible external tables.*does not filter/i);
    expect(setup.filters).toMatch(/data_mode=none.*catalog_filter.*schema_filter.*other schemas/);
    expect(setup.pilot).toMatch(/one small.*reviewed wave or complete batch.*conversion target/);
  });

  it('reviews the installer panel and distinguishes the grant and hand-back plans', () => {
    const { handback, ...copy } = installer;
    const entries = visible.filter((e) => e.group === 'Installer permissions');
    const expected = [...Object.values(copy), handback.title, handback.subtitle];
    expect(entries).toHaveLength(expected.length);
    expect(entries.map((r) => r.text).sort()).toEqual(expected.sort());
    for (const text of [installer.request, installer.noChecks, installer.copySql, handback.title]) {
      expect(entries.find((r) => r.text === text)?.kind, text).toBe('title');
    }
    expect(installer.planBlocked).toContain('Do not request or confirm grants');
    expect(handback.subtitle).toMatch(/cleanup does not revoke installer grants.*separate.*approval/i);
    expect(SECTION_COPY.settings.permissionsUnchecked.subtitle).toMatch(/unverified.*not.*missing/i);
    expect(DIALOG_COPY.grantPermissions.description).toMatch(/as you.*checked/i);
    expect(DIALOG_COPY.handBackRights.description).toMatch(/installer grants only.*rollback/i);
    expect(DIALOG_COPY.handBackRights.technical).toContain('handback.plan_id');
  });
});

describe('issue review copy', () => {
  it('reviews every heading, link, label, message and verification step without exemptions', () => {
    const rows = copyEntries().filter((e) => e.group === 'Needs attention');
    const expected = [
      ...Object.values(attention.sections).flatMap((section) => Object.values(section)),
      ...Object.values(attention.links), ...Object.values(attention.labels), ...Object.values(attention.messages),
      ...Object.values(attention.guides).flatMap((guide) => Object.values(guide)),
    ];
    expect(rows).toHaveLength(expected.length);
    expect(rows.map((r) => r.text).sort()).toEqual(expected.sort());
    for (const row of rows) {
      const kind = row.key === 'messages' ? 'dialog'
        : ['subtitle', 'remedy', 'verify'].includes(row.field) && row.key !== 'labels' ? 'subtitle' : 'title';
      expect(row.kind, label(row)).toBe(kind);
    }
  });

  it('covers all eight verification guides, finish guidance and manual handoffs', () => {
    const rows = visible.filter((e) => e.group === 'Issue handoffs');
    const { contacts, ...fields } = ISSUE_COPY;
    const expected = [...Object.values(contacts), ...Object.values(fields),
      ...Object.values(VERIFY_GUIDE), ...FINISH_GUIDANCE.values()];
    expect(rows).toHaveLength(expected.length);
    expect(rows.map((r) => r.text).sort()).toEqual(expected.sort());
    expect(Object.keys(VERIFY_GUIDE).sort()).toEqual(Object.keys(WORKSTREAM_COPY).sort());
    expect([...FINISH_GUIDANCE.keys()].sort()).toEqual([
      'ENABLE_AUTO_LIQUID', 'ENABLE_COMPAT', 'ENABLE_PREDICTIVE_OPTIMIZATION',
      'RESHARE_D2D', 'RESTORE_OWNERSHIP', 'RETIRE_MAINTENANCE_JOB',
    ]);
    for (const text of [ISSUE_COPY.refresh, ISSUE_COPY.reasons, contacts.title]) {
      expect(rows.find((r) => r.text === text)?.kind).toBe('title');
    }
  });

  it('separates assessment holds, plan issues, obligations and advice', () => {
    expect(PAGE_COPY['/blocked'].subtitle).toMatch(/holds.*plan.*follow-up.*advis/i);
    expect(Object.values(attention.sections).map((s) => s.title)).toEqual([
      'Held before planning', 'Problems in the plan', 'Required follow-up', 'Advisories and deferred decisions',
    ]);
    expect(attention.sections.held.subtitle).toMatch(/each table once/);
    expect(attention.messages.scope).toMatch(/highlight does not narrow.*scan or grant/i);
    expect(attention.labels.previous).toBe('Previous evidence');
    expect(ISSUE_COPY.deferred).toMatch(/not completed/i);
    expect(VERIFY_GUIDE.ownership).toMatch(/schema-wide.*planned tables.*held.*ownership never changes/i);
    expect(VERIFY_GUIDE.external_writer).toMatch(/can block conversion.*unknown writer/i);
    expect(FINISH_GUIDANCE.get('RESTORE_OWNERSHIP')).toMatch(/separate approval in Jobs.*installer hand-back/i);
    expect(WORKSTREAM_COPY.below_floor.title).toBe('Older runtime');
  });

  it('keeps recovery, validation and three VACUUM remedies distinct', () => {
    const { guides } = attention;
    expect(guides.interrupted.verify).toMatch(/worker ended.*do not repeat conversion/i);
    expect(guides.rollback.remedy).toMatch(/historical.*do not repeat rollback/i);
    expect(guides.validation.title).toBe('Validation not confirmed');
    expect(guides.validation.remedy).toMatch(/Validation unsuccessful\?.*Activity/);
    expect(guides.restore.verify).toMatch(/schedule does not prove/i);
    expect(guides.recent.remedy).toMatch(/wait.*lookback/i);
    expect(guides.history.remedy).toMatch(/repair.*history/i);
    expect(guides.window.remedy).toMatch(/every client.*active and scheduled/i);
    expect(guides.window.verify).toMatch(/quiet history cannot prove/i);
    expect(guides.path.verify).toMatch(/zero matches alone do not prove/i);
    expect(guides.reader.remedy).toMatch(/open APIs first.*read-only.*after conversion/i);
  });
});

describe('table lookup and navigation copy', () => {
  it('matches every navigation destination and keeps the learning links aligned', () => {
    const links = NAV_GROUPS.flatMap((group) => group.items);
    for (const { path, label } of links) expect(PAGE_COPY[path]?.title, path).toBe(label);
    for (const { to, label } of Object.values(HOW_LINKS)) {
      expect(links.find((item) => item.path === to)?.label, to).toBe(label);
    }
    expect(visible.filter((e) =>
      /\b(?:Overview|Blocked (?:&|and) review|Runs (?:&|and) history|Paused (?:&|and) stopped)\b/.test(e.text),
    ).map(label)).toEqual([]);
  });

  it('reviews every table label, hint and result message under the correct cap', () => {
    const rows = copyEntries().filter((e) => e.group === 'Tables');
    const expected = Object.entries(tables).flatMap(([key, fields]) =>
      Object.entries(fields).map(([field, text]) => ({
        group: 'Tables', key, field, text,
        kind: key === 'groups' ? field : key === 'labels' ? 'title' : key === 'hints' ? 'helper' : 'dialog',
      })),
    );
    expect(rows).toEqual(expected);
    expect(tables.hints.name).toBe('Find a table by full name');
    expect(tables.hints.format).toBe('catalog.schema.table');
    expect(tables.hints.help).toMatch(/exact.*no wildcards/i);
    expect(tables.hints.sibling).toContain('1 other table.');
    expect(fillCopy(tables.hints.siblings, { n: 3 })).toContain('3 other tables.');
    expect(fillCopy(tables.hints.countDropped, { n: 2 })).toBe('2 dropped');
  });

  it('distinguishes exact lookup from approval, group review and historical evidence', () => {
    expect(PAGE_COPY['/tables']?.subtitle).toMatch(/exact.*planned groups/i);
    expect(tables.messages.scope).toMatch(/one table.*conversion may affect other tables/i);
    expect(tables.hints.noIssues).toMatch(/does not establish readiness/i);
    expect(tables.messages.validated).toMatch(/does not verify.*restarted/i);
    expect(tables.messages.historical).toMatch(/name only.*historical impact separately/i);
    expect(tables.messages.pending).toContain('Inspect Activity');
    expect(tables.messages.unavailable).toMatch(/unavailable.*browsing/i);
    expect(tables.messages.missing).toMatch(/not found in the migration records/i);
    expect(tables.messages.ambiguous).toMatch(/ambiguous/i);
  });
});

describe('pageIntroForPath', () => {
  it('returns nothing for How it works', () => {
    expect(pageIntroForPath('/how-it-works')).toBeNull();
    expect(pageIntroForPath('/how-it-works/waves')).toBeNull();
  });

  it('returns the detail entry for a workstream page', () => {
    expect(pageIntroForPath('/workstreams/path_access')).toBe(PAGE_COPY['/workstreams/:workstream']);
  });

  it.each([
    ['/overview', 'Migration'], ['/tables', 'Tables'], ['/blocked', 'Needs attention'], ['/runs', 'Activity'],
  ])('returns the primary title for %s', (path, title) => {
    expect(pageIntroForPath(path)?.title).toBe(title);
  });

  it('returns null for an unknown route', () => {
    expect(pageIntroForPath('/nope')).toBeNull();
  });
});

describe('dialogProps', () => {
  it('fills placeholders in every field and defaults the trigger to the title', () => {
    const p = dialogProps(
      { title: 'Check {scope}', description: 'Checks {scope}.', confirm: 'Check', technical: 'Runs x on {scope}' },
      { scope: 'main.sales' },
    );
    expect(p).toEqual({
      triggerLabel: 'Check main.sales',
      title: 'Check main.sales',
      description: 'Checks main.sales.',
      confirmLabel: 'Check',
      technical: 'Runs x on main.sales',
    });
  });
});
