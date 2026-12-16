import {
  duplicateLedgerKeys, ledgerIdentity, ledgerWorker, recordedScope, recordedText as text,
} from '../../components/appliedFreeze.pure';
import { isOpenApisResolution, OPEN_APIS_NOT_NEEDED_LABEL } from '../../lib/compatOpenApis.pure';
import { parseAuthorityRow } from '../../lib/convertAuthority.pure';
import { BLOCKER_COPY } from '../../lib/sectionCopy';
import { count, readDecision } from '../overview/remainingWork.pure';
import type { Group } from '../tables/tableLookup.pure';
import { adhocBadgeMeta, adhocState, writerMixDescriptor } from '../waves/writerMix.pure';
import { restartDisplay } from '../workstreams/restartEvidence.pure';
import { actionDestination, WORKSTREAM_ACTION_KINDS } from '../workstreams/workstreamActions.pure';
import { ATTENTION_COPY } from './attentionCopy';

// Only settled blocked_and_review rows are passed to this count, never action or reason totals.
export { distinctTableCount as heldTableCount } from '../workstreams/workstreamActions.pure';

const { guides, labels } = ATTENTION_COPY;
type Guide = keyof typeof guides;
type Section = keyof typeof ATTENTION_COPY.sections;
type Source = 'held' | 'published' | 'wave' | 'member' | 'gate' | 'queue' | 'workload' | 'deferred' | 'authority';
export type Row = Record<string, unknown>;
export type Issue = {
  section: Section; source: Source; key: string; code: string;
  scope: string; table: string | null; schema: boolean; target: string | null;
  owner: string | null; assignee: string | null; operation: string | null;
  title: string; remedy: string; verify: string; routes: string[];
  evidence: string[]; instructions: string[]; manual?: boolean; previous?: boolean;
};

const strings = (...values: unknown[]) => values.map(text).filter((s) => s !== null);
const positive = (v: unknown) => {
  const n = count(v);
  return n !== null && n > 0;
};
const fact = (name: string, value: unknown) => {
  const recorded = text(value);
  return recorded && `${name}: ${recorded}`;
};

/** Keep the source's own identity and granularity. In particular an estate reason
 * isn't necessarily about the selected group, and an action's old pin is evidence only. */
function issue(source: Source, section: Section, code: string, row: Row, guide: Guide, ...routes: string[]): Issue {
  const schema = row.scope === 'SCHEMA';
  const table = schema ? null : text(row.full_name);
  const scope = source === 'published' ? labels.scope
    : recordedScope(row) ?? table ?? text(row.wave_id) ?? text(row.group_key) ?? labels.unknown;
  const identity = text(row.ledger_key) ?? text(row.action_key) ?? text(row.evaluation_id) ?? code;
  const key = JSON.stringify([source, scope, identity, row.plan_run_id, row.wave_id]);
  const target = row.target_kind === 'NONE' ? null : strings(row.target_kind, row.target_id).join(' ') || null;
  return {
    ...guides[guide], source, section, code, scope, table, schema, target, key, routes: [...new Set(routes)],
    owner: text(row.owner), assignee: text(row.assignee), operation: text(row.operation_id),
    evidence: strings(row.eligibility, row.state, row.wave_state, row.status, row.phase, row.source, row.reason,
      row.detail, row.notes, row.updated_at, row.evaluated_at, row.as_of,
      fact(labels.plan, row.plan_run_id), fact(labels.group, row.wave_id), fact(labels.revision, row.state_revision)),
    instructions: strings(row.remediation_statement, row.remediation_sql, row.remediation_api),
  };
}

const routes = new Map<string, [Guide, ...string[]]>([
  ['HELD', ['held', '/coverage', '/runbook']],
  ['RECOVERY', ['recovery', '/runs', '/convert']],
  ['PENDING_RESTART', ['restore', '/freeze', '/runs']],
  ['STREAMING', ['stream', '/workstreams/streaming', '/freeze']],
  ['BLOCKED', ['blocked', '/runbook', '/waves']],
  ['ROLLED_BACK', ['rolledBack', '/runs', '/freeze']],
  ['VALIDATION', ['validation', '/runs']],
  ['RESHARE', ['sharing', '/waves', '/runbook']],
  ['COMPAT', ['reader', '/workstreams/compat_mode', '/waves']],
  ['OPTIMIZE', ['optimize', '/workstreams/maintenance', '/waves']],
  ['AUTHORIZE', ['permission', '/workstreams/ownership']],
  ['ACTIONS', ['action', '/runbook']],
  ['FREEZE', ['freeze', '/freeze']],
  ['PREP', ['plan', '/waves']], ['CONVERT', ['plan', '/waves']], ['UNPLANNED', ['plan', '/overview']],
  ['NOT_ASSESSED', ['discovery', '/coverage', '/overview']],
  ['STALE_MEMBERSHIP', ['changed', '/waves']],
  ['CONVERTING', ['interrupted', '/runs', '/convert']],
  ['ROLLING_BACK', ['rollback', '/runs', '/convert']],
  ['reviewed_plan_changed', ['changed', '/waves']], ['reviewed_membership_changed', ['changed', '/waves']],
  ['recent_vacuum_activity', ['recent', '/freeze', '/runs']],
  ['vacuum_history_unavailable', ['history', '/runs', '/freeze']],
  ['vacuum_window_unconfirmed', ['window', '/freeze', '/waves']],
  ['maintenance_suspension_unverified', ['pausePending', '/freeze', '/runs']],
  ['path_based_access_blocks_managed', ['path', '/workstreams/path_access']],
  ['path_based_access_must_be_fixed_first', ['path', '/workstreams/path_access']],
  ['path_redirect_requires_name_based_or_opt_in', ['path', '/workstreams/path_access']],
  ['path_redirect_opt_in_required', ['path', '/workstreams/path_access']],
  ['external_writer_blocks_managed', ['writer', '/workstreams/external_writer']],
  ['convert_identity_cannot_read', ['permission', '/workstreams/ownership']],
]);
const noRescan = new Set(['CONVERTED', 'VALIDATED', 'CONVERTED_EXTERNAL', 'CLEANED', 'DROPPED']);
const missingDiscovery = new Set(['required_evidence_unavailable', 'access_evidence_unavailable', 'producer_evidence_unavailable']);

/** A wave receipt can't identify an individual missing producer. Only offer assessment
 * guidance for external members, and always preserve the owner handoff for other states. */
export function discoveryGuidance(members: readonly Row[]) {
  const historical = (row: Row) => noRescan.has(String(row.state));
  const interrupted = (row: Row) => row.operation_id != null || row.state === 'CONVERTING' || row.state === 'ROLLING_BACK';
  return {
    assessment: members.some((m) => !historical(m) && !interrupted(m)),
    owner: members.some(historical),
    operation: members.some(interrupted),
  };
}

function reasonIssue(source: Source, section: Section, code: string, row: Row): Issue {
  if (missingDiscovery.has(code)) {
    const guidance = discoveryGuidance([row]);
    if (guidance.operation) return issue(source, section, code, row, 'unknown', '/runs', '/convert');
    if (guidance.owner) return issue(source, section, code, row, 'historical', '/runs', '/runbook');
    if (!text(row.state)) return issue(source, section, code, row, 'unknown', '/runs', '/coverage');
    return issue(source, section, code, row, 'discovery', '/runs', '/coverage');
  }
  const route = routes.get(code);
  if (route) return issue(source, section, code, row, ...route);
  const copy = Object.hasOwn(BLOCKER_COPY, code) ? BLOCKER_COPY[code] : null;
  if (copy) return { ...issue(source, section, code, row, 'held', '/runbook', '/coverage'),
    title: copy.title, remedy: copy.fix };
  const negative = source === 'gate' && (row.verdict === 'FAIL' || row.verdict === 'NO-GO');
  return issue(source, section, code, row, negative ? 'negative' : 'unknown', '/runs', '/runbook');
}

export function blockerCode(row: { blocker_code?: unknown; blockers?: unknown }): string {
  return text(row.blocker_code)?.trim() ?? text(row.blockers)?.trim().split(/[,;\s]+/).find(Boolean) ?? 'unknown';
}

export function blockerIssue(row: Row, scan?: Row): Issue {
  const code = blockerCode(row);
  const held = reasonIssue('held', 'held', code, row);
  const adhoc = adhocState(typeof row.has_adhoc_writer === 'boolean' ? row.has_adhoc_writer : null);
  held.evidence.push(...strings(row.blockers, row.remediation_title, row.remediation_status,
    row.access_notes, row.consumer_runtime_notes, adhocBadgeMeta(adhoc).label, writerMixDescriptor(text(row.writer_classes))));
  if (held.routes.includes('/workstreams/path_access')) {
    const match = scan && scan.full_name === held.table && (scan.state == null || scan.state === row.state)
      && (scan.eligibility == null || scan.eligibility === row.eligibility) ? scan : null;
    held.evidence.push(...strings(fact(labels.scan, match?.path_access_scan_status ?? labels.missing),
      match?.path_access_scan_notes, match?.path_redirect_verdict,
      fact(labels.pathDecision, match?.path_redirect_optin_status), match?.updated_at));
  }
  return held;
}

/** Only read the reasons; never select a wave, propose a job, or rank actions.
 * AppKit can return an already-decoded JSON array for a SQL STRING. */
export function publishedIssues(rows: readonly Row[], plan?: string | null): Issue[] {
  const row = rows.length === 1 ? rows[0] : {};
  const publication = Array.isArray(row.remaining_reasons)
    ? { ...row, remaining_reasons: JSON.stringify(row.remaining_reasons) } : row;
  const decision = readDecision(publication, undefined, plan);
  const previous = decision.disposition === 'UNKNOWN';
  const codes = new Set(decision.reasons);
  if (previous) {
    const changed = plan !== undefined && row.plan_run_id != null && row.plan_run_id !== plan;
    if (changed) codes.add('STALE_MEMBERSHIP');
    else if (!codes.has('STALE_MEMBERSHIP')) codes.add('INCOMPLETE_EVIDENCE');
  }
  return Array.from(codes, (code) => {
    const section = code === 'HELD' ? 'held'
      : ['STALE_MEMBERSHIP', 'BLOCKED', 'ROLLED_BACK', 'RECOVERY', 'VALIDATION'].includes(code) ? 'plan' : 'required';
    const record = reasonIssue('published', section, code, row);
    if (code === 'INCOMPLETE_EVIDENCE') record.routes = ['/overview', '/runs'];
    return { ...record, previous };
  });
}

const actionGuides = new Map<string, Guide>([
  ['FREEZE_COMPACTION', 'freeze'], ['UNFREEZE_COMPACTION', 'restore'],
  ['STOP_WRITER_JOB', 'freeze'], ['RESTART_WRITER_JOB', 'restore'],
  ['STOP_STREAM', 'stream'], ['RESTART_STREAM', 'stream'], ['RESHARE_D2D', 'sharing'],
  ['ENABLE_COMPAT', 'reader'], ['FIX_PATH_ACCESS', 'path'], ['LEASE_OWNERSHIP', 'permission'],
  ['RETIRE_MAINTENANCE_JOB', 'optimize'], ['ENABLE_AUTO_LIQUID', 'optimize'],
  ['ENABLE_PREDICTIVE_OPTIMIZATION', 'optimize'],
]);
const advisoryKinds = new Set<string>([
  ...WORKSTREAM_ACTION_KINDS.maintenance, 'RESTORE_OWNERSHIP', 'UPGRADE_CONSUMER_DBR',
]);

export function actionIssue(row: Row): Issue {
  const kind = text(row.action_kind) ?? 'unknown';
  const destination = actionDestination(kind);
  const deferred = row.status === 'DEFERRED' && (kind === 'ENABLE_COMPAT' || kind === 'RESHARE_D2D');
  const advice = deferred || (row.blocking === false && advisoryKinds.has(kind));
  const manual = destination === '/freeze' && row.scope !== 'SCHEMA'
    && (!text(row.target_id) || !['JOB', 'PIPELINE'].includes(String(row.target_kind)));
  const links = [destination];
  if (WORKSTREAM_ACTION_KINDS.streaming.some((k) => k === kind)) links.push('/workstreams/streaming');
  if (kind === 'STOP_WRITER_JOB' || kind === 'RESTART_WRITER_JOB') links.push('/workstreams/writer_jobs');
  if (kind === 'ENABLE_COMPAT') links.push('/waves');
  if (manual || (!text(row.owner) && !text(row.assignee))) links.push('/runbook');
  const action = issue(deferred ? 'deferred' : 'queue', advice ? 'advisory' : 'required', kind, row,
    deferred ? 'deferred' : actionGuides.get(kind) ?? 'action', ...links);
  action.manual = manual;
  action.evidence.push(...strings(row.action_key, row.title, row.resolution, row.detected_at));
  if (deferred && kind === 'ENABLE_COMPAT' && isOpenApisResolution(text(row.resolution))) {
    action.title = OPEN_APIS_NOT_NEEDED_LABEL;
  } else if (!deferred) action.title = text(row.title) ?? action.title;
  return action;
}

export function permissionIssue(row: Row): Issue {
  const permission = issue('authority', 'required', text(row.status) ?? 'unknown', row, 'permission', '/workstreams/ownership');
  const verdict = parseAuthorityRow(row);
  if (verdict) {
    permission.evidence.push(...strings(verdict.actor && `${labels.actor}: ${verdict.actor}`, ...verdict.missing));
    permission.instructions.push(...verdict.grant_requests.map((request) => request.ask_text || request.statement));
  } else permission.evidence.push(labels.missing);
  return permission;
}

const workloadGuides: Record<ReturnType<typeof restartDisplay>, Guide> = {
  preview: 'preview', 'pause-pending': 'pausePending', 'restore-pending': 'restore',
  'pause-recorded': 'paused', 'inspect-failure': 'workloadFailure', 'inspect-legacy': 'legacy', unknown: 'unknown',
};

export function ledgerIssues(rows: readonly Row[]): Issue[] {
  const duplicates = duplicateLedgerKeys(rows);
  return rows.map((row) => {
    const consistent = row.dry_run === (row.status === 'PLANNED') && ledgerIdentity(row) && !duplicates.has(row.ledger_key);
    const display = restartDisplay(consistent ? row.status : null);
    const record = issue('workload', display === 'preview' ? 'advisory' : 'required',
      text(row.op_kind) ?? 'unknown', row, workloadGuides[display], '/freeze', '/runs');
    // Only the workload detail page resolves workspace links. Never promote the stage UUID.
    const worker = consistent ? ledgerWorker(row, {}) : null;
    record.evidence.push(...strings(row.ledger_key, row.frozen_at, fact(labels.recordedBy, row.frozen_by),
      row.prior_pause_status, row.trigger_type, fact(labels.workspace, worker?.workspace), fact(labels.worker, worker?.id)));
    return record;
  });
}

/** Historical observations only. Neither a failed preview nor a passing gate is a run verdict. */
export function gateIssue(row: Row): Issue | null {
  if (['PASS', 'GO', 'RESOLVED'].includes(String(row.verdict)) && row.passed !== false) return null;
  const code = text(row.reason) ?? text(row.gate_kind) ?? 'unknown';
  const warning = row.verdict === 'WARN';
  const historical = reasonIssue('gate', warning ? 'advisory' : 'plan', code, row);
  historical.evidence.push(...strings(row.verdict, row.gate_kind, row.evaluation_id,
    fact(labels.recordedBy, row.operator), fact(labels.historicalRun, row.job_run_id)));
  historical.previous = true;
  if (warning) historical.title = text(row.reason) ?? guides.action.title;
  return historical;
}

export function waveIssues(row: Row): Issue[] {
  const issues: Issue[] = [];
  const add = (code: string) => issues.push(reasonIssue('wave', 'plan', code, row));
  if (row.plan_stale === true) add('STALE_MEMBERSHIP');
  if (positive(row.converting)) add('CONVERTING');
  if (positive(row.rolling_back)) add('ROLLING_BACK');
  if (positive(row.claimed) && !positive(row.converting) && !positive(row.rolling_back)) add('RECOVERY');
  if (positive(row.blocked) || row.wave_state === 'BLOCKED') add('BLOCKED');
  if (positive(row.rolled_back) || row.wave_state === 'ROLLED_BACK') add('ROLLED_BACK');
  if (positive(row.converted)) add('VALIDATION');
  // open_actions also counts non-blocking recommendations for already-finished groups.
  if (positive(row.open_blocking) || positive(row.open_post_convert_holding)
    || (row.wave_state === 'AWAITING_ACTIONS' && row.optimize_pending !== true)) add('ACTIONS');
  if (row.optimize_pending === true) add('OPTIMIZE');
  const known = ['PLANNED', 'READY', 'IN_PROGRESS', 'BLOCKED', 'ROLLED_BACK', 'AWAITING_ACTIONS', 'DONE'];
  if (row.membership_complete !== true || typeof row.plan_stale !== 'boolean' || !known.includes(String(row.wave_state))
    || ['converting', 'rolling_back', 'claimed', 'blocked', 'rolled_back', 'converted'].some((key) => count(row[key]) === null)) {
    add('INCOMPLETE_EVIDENCE');
  }
  if (row.wave_writer_verdict === 'WARN_WINDOW' || row.wave_writer_verdict === 'MUST_STOP') {
    issues.push(issue('wave', 'advisory', row.wave_writer_verdict, row, 'schedule', '/workstreams/writer_jobs'));
  }
  return issues;
}

/** A matching historical check can surface a group for inspection, never an individual
 * affected member. Keep schema checks and unmatched observations separate from the roster. */
export function planIssues(groups: readonly Group[], waves: readonly Row[], checks: readonly Row[]) {
  const summaries = groups.map((group, index) => ({ group, issues: waveIssues(waves[index]) }));
  const byWave = new Map(summaries.map((summary) => [summary.group.wave_id, summary]));
  const separate: Issue[] = [];
  for (const row of checks) {
    const check = gateIssue(row);
    if (!check) continue;
    const summary = typeof row.wave_id === 'string' && byWave.get(row.wave_id);
    if (summary && row.plan_run_id === summary.group.plan_run_id) summary.issues.push(check);
    else separate.push(check);
  }
  const problems = summaries.map(({ group, issues }) => ({ group, items: issues.filter((i) => i.section === 'plan') }))
    .filter(({ items }) => items.length > 0);
  const advisories = summaries.flatMap(({ issues }) => issues.filter((i) => i.section === 'advisory'));
  return { problems, separate, advisories };
}

/** The producer flag applies to the entire wave, not a specific member or a specific check. */
export function matchedDetails(group: Group, members: readonly Row[], details: readonly Row[] | null) {
  if (!details || details.length !== group.size || members.length !== group.size || !group.size) return null;
  const byName = new Map(details.map((row) => [row.full_name, row]));
  if (byName.size !== group.size) return null;
  for (const member of members) {
    const row = byName.get(member.full_name);
    if (!row || row.plan_run_id !== group.plan_run_id || row.current_plan_run_id !== group.plan_run_id
      || row.wave_id !== group.wave_id || row.bucket !== group.bucket || count(row.scope_count) !== group.size
      || count(row.wave_member_count) !== group.size || row.state_revision !== member.state_revision
      || (row.state_revision !== null && (typeof row.state_revision !== 'string' || !/^\d+$/.test(row.state_revision)))
      || row.operation_id !== member.operation_id || row.state !== member.state || row.eligibility !== member.eligibility) return null;
  }
  return byName;
}

export function memberIssues(row: Row, detail?: Row): Issue[] {
  const issues: Issue[] = [];
  const add = (code: string) => issues.push(reasonIssue('member', 'plan', code, row));
  if (row.state === 'CONVERTING' || row.state === 'ROLLING_BACK') add(row.state);
  else if (row.operation_id != null) add('RECOVERY');
  if (row.state === 'CONVERTED') add('VALIDATION');
  if (row.state === 'ROLLED_BACK') add('ROLLED_BACK');
  const codes = text(detail?.blockers)?.split(',').map((s) => s.trim()).filter(Boolean) ?? [];
  if (row.state === 'BLOCKED' && !codes.length) add('BLOCKED');
  for (const code of new Set(codes)) add(code);
  const reader = detail?.reader_readiness;
  if (reader === 'UNDECIDED' || reader === 'FGAC_REQUIRED') {
    issues.push(issue('member', 'advisory', reader, row,
      reader === 'FGAC_REQUIRED' ? 'restrictedReader' : 'reader', '/workstreams/compat_mode'));
  }
  if (detail && detail.producer_evidence_ok !== true) {
    for (const item of issues) item.previous = true;
  }
  return issues;
}
