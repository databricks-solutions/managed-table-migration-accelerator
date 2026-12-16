import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Button, type QueryRegistry, type UseAnalyticsQueryResult } from '@databricks/appkit-ui/react';
import { DataSurface } from '../../components/DataSurface';
import { RederiveAction } from '../../components/RederiveAction';
import { useCatalog } from '../../context/CatalogProvider';
import { useIssueLinkOrigin, useIssueOrigin } from '../../hooks/useIssueOrigin';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { FOCUS_PARAM, focusHref, parseFocus, pickScopedRow } from '../../lib/focus.pure';
import { issueHref } from '../../lib/issueOrigin.pure';
import { ACTION_COPY, FOCUS_COPY, LABEL_COPY, SECTION_COPY } from '../../lib/sectionCopy';
import { readDecision, snapshotMatches, type Decision } from './remainingWork.pure';
import type { OverviewLanding } from './overviewLanding.pure';
import { useOverviewLanding } from './useOverviewLanding';
import { GUIDED_COPY } from './guidedCopy';

type Estate = QueryRegistry['migration_next_actions']['result'][number];
type Scopes = QueryRegistry['migration_next_actions_by_scope']['result'];
type Waves = QueryRegistry['wave_plan_status']['result'];

export type Evidence = {
  landing: OverviewLanding;
  estate: Estate;
  row: Estate;
  decision: Decision;
  plans: QueryRegistry['current_plan']['result'];
  waves: Waves;
  records: QueryRegistry['freeze_ledger_open']['result'];
  focused?: { row: Scopes[number]; rows: Scopes; focus: string };
};

type Props = { children: (evidence: Evidence) => ReactNode };

// The third field suppresses a link if its subject is already the main review.
const issues: Record<string, [label: string, href: string, shownBy?: string]> = {
  RECOVERY: [LABEL_COPY.recovery, '/runs'],
  PENDING_RESTART: [LABEL_COPY.pendingRestart, '/freeze', 'unfreeze'],
  STREAMING: [LABEL_COPY.streamTables, '/workstreams/streaming'],
  HELD: [LABEL_COPY.heldTables, '/blocked'],
  BLOCKED: [LABEL_COPY.blockedTables, '/blocked'],
  ROLLED_BACK: [LABEL_COPY.rolledBack, '/runs'],
  UNPLANNED: [LABEL_COPY.unplanned, '/waves', 'replan'],
  VALIDATION: [LABEL_COPY.validation, '/runs', 'validate'],
  RESHARE: [LABEL_COPY.reshare, '/runbook', 'reshare'],
  COMPAT: [LABEL_COPY.externalReaders, '/workstreams/compat_mode', 'compat'],
  OPTIMIZE: [LABEL_COPY.optimization, '/workstreams/maintenance', 'optimize'],
  ACTIONS: [LABEL_COPY.outstanding, '/runbook'],
  PREP: [LABEL_COPY.prechecks, '/waves', 'prep'],
  AUTHORIZE: [LABEL_COPY.authorization, '/workstreams/ownership', 'lease'],
  FREEZE: [LABEL_COPY.pausing, '/freeze', 'freeze'],
  CONVERT: [LABEL_COPY.conversion, '/waves', 'convert'],
  NOT_ASSESSED: [LABEL_COPY.discovery, '/coverage', 'replan'],
};

/** Keep every published obligation visible without ranking or selecting jobs. */
export function PublishedWork({ evidence }: { evidence: Evidence }) {
  const { row, decision, focused, waves } = evidence;
  const origin = useIssueLinkOrigin({ plan: row.plan_run_id, wave: row.next_wave_id, focus: focused?.focus });
  const codes = new Set(decision.reasons);
  const priority = ['RECOVERY', 'PENDING_RESTART'];
  const ordered = [...priority.filter((c) => codes.has(c)), ...[...codes].filter((c) => !priority.includes(c))]
    .filter((code) => issues[code][2] !== row.next_step_kind);
  const deferred = waves.filter((w) => !focused || w.group_key === focused.focus)
    .reduce((n, w) => n + Number(w.deferred_post_convert), 0);
  const copy = SECTION_COPY.overview;
  const review = decision.disposition === 'REVIEW';
  const finished = decision.disposition === 'FINISHED';
  const section = finished ? copy.completed : codes.size === 1 && codes.has('HELD') ? copy.heldReview
    : codes.size === 1 && codes.has('STREAMING') ? copy.streamReview : copy.reviewWork;
  const held = Number(row.estate_ineligible_tables);
  const heldLink = !held ? LABEL_COPY.heldTables : review && codes.size > 1
    ? `${LABEL_COPY.heldTables} (${held})` : GUIDED_COPY.reviewHeld(held);
  if (!review && !finished && !deferred && !ordered.length) return null;
  return (
    <section className={review || finished
      ? 'min-w-0 space-y-3 rounded-xl border bg-card p-5 text-sm text-card-foreground'
      : 'min-w-0 space-y-2 px-1 text-sm'}>
      {(review || finished) && <div role="status" className="space-y-1">
        <h2 className="text-lg font-semibold">
          {finished && focused ? LABEL_COPY.completedScope : section.title}
        </h2>
        {decision.planFinished && held > 0 && <p className="font-medium">
          {GUIDED_COPY.planFinishedHeld(held)}
        </p>}
        <p className="text-muted-foreground">{section.subtitle}</p>
        {review && codes.has('RECOVERY') && <p>{GUIDED_COPY.interrupted}</p>}
        {focused && <p>Applies only to <code>{focused.focus}</code>. Other scopes may still need work.</p>}
      </div>}
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-2">
        {!review && !finished && ordered.length > 0 && <span className="text-muted-foreground">{LABEL_COPY.reviewRemaining}</span>}
        {ordered.map((code, index) => {
          const [label, href] = issues[code];
          return <Link key={code} className={review && index === 0 && row.next_step_kind !== 'actions'
            ? 'rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground'
            : 'font-medium underline underline-offset-4'} to={issueHref(href, origin)}>
            {code === 'HELD' ? heldLink : code === 'RECOVERY' ? <>{label} · {GUIDED_COPY.inspect}</> : label}
          </Link>;
        })}
        {finished && <Link className="underline" to={issueHref('/runs', origin)}>{LABEL_COPY.inspectRuns}</Link>}
      </div>
      {deferred > 0 && <p className="border-t pt-3">
        {`${deferred} deferred · `}<Link className="underline" to={issueHref('/runbook', origin)}>{LABEL_COPY.viewDeferred}</Link>
      </p>}
      {(review || finished) && <p className="break-words text-xs text-muted-foreground">
        {row.plan_run_id && <>Plan <code>{row.plan_run_id}</code> · </>}
        {row.next_wave_id && <>Wave <code>{row.next_wave_id}</code> · </>}
        As of <time>{row.as_of}</time>
      </p>}
    </section>
  );
}

function Unknown({ message, reasons }: { message: string; reasons?: string[] }) {
  const { bumpRefresh } = useCatalog();
  const [search] = useSearchParams();
  const origin = useIssueOrigin();
  const copy = SECTION_COPY.overview.unknown;
  return (
    <section className="space-y-4 rounded-xl border bg-card p-5 text-card-foreground">
      <div role="status" className="space-y-1">
        <h2 className="text-lg font-semibold">{copy.title}</h2>
        <p className="text-sm">{message}</p>
        <p className="text-sm text-muted-foreground">{copy.subtitle}</p>
      </div>
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <Button onClick={bumpRefresh}>{LABEL_COPY.refreshStatus}</Button>
        <Link className="underline" to={issueHref('/runs', origin)}>{LABEL_COPY.inspectRuns}</Link>
        <Link className="underline" to={issueHref('/freeze', origin)}>{LABEL_COPY.pendingRestart}</Link>
        {search.has(FOCUS_PARAM) && <Link className="underline" to={focusHref(null)}>{FOCUS_COPY.backToEstate}</Link>}
      </div>
      {reasons?.includes('RECOVERY') && <p className="text-sm">{GUIDED_COPY.interrupted}{' '}
        <Link className="underline" to={issueHref('/runs', origin)}>{GUIDED_COPY.inspect}</Link>
      </p>}
      {reasons?.length ? <details className="text-xs"><summary>Reported reasons</summary>
        <code className="break-all">{reasons.join(' · ')}</code>
      </details> : null}
      <div className="border-t pt-4">
        <RederiveAction alias="conductor" copy={ACTION_COPY.recompute} scopeLabel="the whole estate" />
      </div>
    </section>
  );
}

/** Even if the transport retains cached data, only a settled, successful read can
 * participate in a decision. Preserve DataSurface's readiness and warehouse states. */
function pending(reads: UseAnalyticsQueryResult<unknown[]>[]) {
  const result = reads.find((q) => q.error !== null) ?? reads.find((q) => q.loading);
  if (!result) return null;
  return <DataSurface result={result} emptyTitle="Check installation and control tables"
    emptyDescription="The required data is not available. Check Connection &amp; policy before running a job.">
    {() => null}
  </DataSurface>;
}

// AppKit's warehouse connector JSON-parses STRING cells beginning with '['.
// Restore the SQL text shape before the same strict validation for both transports.
function publicationText<T extends Estate>(row: T): T {
  return Array.isArray(row.remaining_reasons)
    ? { ...row, remaining_reasons: JSON.stringify(row.remaining_reasons) } : row;
}

export function OverviewEvidence({ children }: Props) {
  const { landing, nextQ, discoveryQ, coverageQ } = useOverviewLanding();
  const [search] = useSearchParams();
  const focus = parseFocus(search);
  const wait = pending([nextQ, discoveryQ, coverageQ]);
  if (wait) return wait;
  if (!landing) return <Unknown message="The assessment and recommendation are missing or disagree." />;
  const raw = nextQ.data?.[0];
  if (!raw) {
    const message = landing.kind === 'PROFILED_UNPLANNED'
      ? `The inventory contains ${landing.tables} table${landing.tables === 1 ? '' : 's'}. No current recommendation is available.`
      : landing.kind === 'ZERO_DISCOVERY'
        ? `The scan found no tables in ${landing.scopeLabel}. No current recommendation is available.`
        : 'No assessment or current recommendation is available. Check the installation in Connection & policy.';
    const assessed = landing.kind === 'PROFILED_UNPLANNED' || landing.kind === 'ZERO_DISCOVERY';
    return <Unknown message={assessed ? `${message} ${GUIDED_COPY.afterScan} ${GUIDED_COPY.missingAdvice}` : message} />;
  }
  if (search.has(FOCUS_PARAM) && (!focus || search.getAll(FOCUS_PARAM).length !== 1 || search.get(FOCUS_PARAM) !== focus)) {
    return <Unknown message="Choose one exact scope to inspect." />;
  }
  const estate = publicationText(raw);
  const decision = readDecision(estate);
  if (decision.disposition === 'UNKNOWN') {
    return <Unknown message="The published recommendation is incomplete or inconsistent." reasons={decision.reasons} />;
  }
  const context = { estate, landing, row: estate, decision, waves: [], plans: [], records: [] };
  const validate = (evidence: Evidence) => <CheckSnapshot evidence={evidence} focus={focus}>{children}</CheckSnapshot>;
  return estate.plan_run_id === null ? validate(context) : <CheckPlan evidence={context}>{validate}</CheckPlan>;
}

function CheckPlan({ evidence, children }: Props & { evidence: Evidence }) {
  const current = useMigrationQuery('current_plan', {});
  const status = useMigrationQuery('wave_plan_status', {});
  const wait = pending([current, status]);
  if (wait) return wait;
  if (current.data?.length !== 1 || current.data[0]?.plan_run_id !== evidence.estate.plan_run_id
    || !Array.isArray(status.data) || !status.data.length) {
    return <Unknown message="The current plan could not be matched to the recommendation." />;
  }
  return children({ ...evidence, plans: current.data, waves: status.data });
}

function CheckSnapshot({ evidence, focus, children }: Props & { evidence: Evidence; focus: string | null }) {
  const held = useMigrationQuery('blocked_and_review', {});
  const ledger = useMigrationQuery('freeze_ledger_open', {});
  const wait = pending([held, ledger]);
  if (wait) return wait;
  const { estate, waves } = evidence;
  if (!held.data || !ledger.data) return <Unknown message="Held tables or workload records are unavailable." />;
  const proof = { plans: evidence.plans, waves, held: held.data, ledger: ledger.data };
  if (!snapshotMatches(estate, proof)) {
    return <Unknown message="Plan membership, table status or workload records disagree with the recommendation."
      reasons={evidence.decision.reasons} />;
  }
  const checked = { ...evidence, records: ledger.data };
  if (!focus) return children(checked);
  return <CheckFocus evidence={checked} focus={focus}>
    {(result) => snapshotMatches(result.row, proof) ? children(result)
      : <Unknown message="The focused recommendation no longer matches the current evidence." />}
  </CheckFocus>;
}

function CheckFocus({ evidence, focus, children }: Props & { evidence: Evidence; focus: string }) {
  const scoped = useMigrationQuery('migration_next_actions_by_scope', {});
  const wait = pending([scoped]);
  if (wait) return wait;
  const rows = Array.isArray(scoped.data) ? scoped.data : [];
  const match = pickScopedRow(rows, focus);
  const row = match && publicationText(match);
  const decision = readDecision(evidence.estate, row);
  if (!row || decision.disposition === 'UNKNOWN') {
    return <Unknown message={`No unique, current recommendation matches ${focus}.`} reasons={decision.reasons} />;
  }
  return children({ ...evidence, row, decision, focused: { row, rows, focus } });
}
