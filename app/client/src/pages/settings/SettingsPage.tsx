import { useEffect, type ReactNode } from 'react';
import { sql } from '@databricks/appkit-ui/js';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Card,
  CardContent,
  Spinner,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import { CircleCheck, CircleX } from 'lucide-react';
import { useCatalog } from '../../context/CatalogProvider';
import { useControlPlaneReadiness } from '../../hooks/useControlPlaneReadiness';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { Disclosure } from '../../components/Disclosure';
import { RederiveAction } from '../../components/RederiveAction';
import { SectionHeader } from '../../components/SectionHeader';
import { ACTION_COPY, SECTION_COPY } from '../../lib/sectionCopy';
import { count } from '../overview/remainingWork.pure';
import { useOverviewLanding } from '../overview/useOverviewLanding';
import { GrantsPanel } from './GrantsPanel';
import { PermissionsPanel } from './PermissionsPanel';
import { SetupHandoff } from './SetupHandoff';
import { checkSnapshot, readIdentities, setupIssue, setupPublication, type ControlReadDiag, type SetupRead } from './handoff.pure';
import { handoffCopy } from './handoffCopy';
import { useSetupDiagnostic } from './setupDiagnostic';
import { useAppGrantsPlan, type AppGrantsPlan } from './useAppGrantsPlan';

export function SettingsPage() {
  const appPlan = useAppGrantsPlan();
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4">
      <SetupChecks appPlan={appPlan} />
      <PermissionsPanel appPlan={appPlan} />
      <div id="app-access" className="scroll-mt-4"><GrantsPanel state={appPlan} /></div>
      <Disclosure title={SECTION_COPY.settings.connection.title} layer="connection">
        <ConnectionCard />
      </Disclosure>
    </div>
  );
}

type ReportProps = {
  appPlan: AppGrantsPlan;
  diag: ControlReadDiag | null;
  reads: Record<string, SetupRead>;
  publication: ReturnType<typeof setupPublication>;
};

/** Share the existing diagnostics between the summary and the expandable rows.
 * Keep the editable admin panels mounted independently of the read lifecycle. */
function SetupChecks({ appPlan }: { appPlan: AppGrantsPlan }) {
  const { refreshToken } = useCatalog();
  const diag = useSetupDiagnostic(refreshToken);
  const { landing, nextQ, discoveryQ, coverageQ } = useOverviewLanding();
  const publication = landing ? setupPublication(nextQ.data?.[0]) : null;
  const reads = {
    migration_next_actions: nextQ,
    estate_discovery: discoveryQ,
    coverage_report: coverageQ,
    blocked_and_review: useMigrationQuery('blocked_and_review', {}),
    freeze_ledger_open: useMigrationQuery('freeze_ledger_open', {}),
    wave_plan_integrity: useMigrationQuery('wave_plan_integrity', {}),
    action_queue_open: useMigrationQuery('action_queue_open', {}),
    burndown_from_audit_log: useMigrationQuery('burndown_from_audit_log', {}),
    consumer_runtime_plan: useMigrationQuery('consumer_runtime_plan', {}),
    coverage_matrix_blind_spots: useMigrationQuery('coverage_matrix_blind_spots', {}),
    estate_rollup_by_size_band: useMigrationQuery('estate_rollup_by_size_band', {}),
    manifest_freshness: useMigrationQuery('manifest_freshness', {}),
    migration_next_actions_by_scope: useMigrationQuery('migration_next_actions_by_scope', {}),
    migration_progress: useMigrationQuery('migration_progress', {}),
    migration_runbook: useMigrationQuery('migration_runbook', {}),
    path_access_locations: useMigrationQuery('path_access_locations', {}),
    stale_manifest: useMigrationQuery('stale_manifest', {}),
    streaming_plan: useMigrationQuery('streaming_plan', {}),
    team_pins: useMigrationQuery('team_pins', {}),
    wave_gate_latest: useMigrationQuery('wave_gate_latest', {}),
    workstream_counts: useMigrationQuery('workstream_counts', {}),
    audit_log_feed: useMigrationQuery('audit_log_feed', { row_limit: sql.int(50) }),
    table_manifest_flagged: useMigrationQuery('table_manifest_flagged', { workstream: 'streaming' }),
  };
  const props = { appPlan, diag, reads, publication };
  return publication?.plan_run_id ? <PlanChecks {...props} /> : <SetupReport {...props} />;
}

/** Every query here raises on zero or mixed plan generations. Never run them
 * as a plan-existence test or downgrade a real execution error to “empty”. */
function PlanChecks(props: ReportProps) {
  const reads = {
    ...props.reads,
    current_plan: useMigrationQuery('current_plan', {}),
    wave_plan_status: useMigrationQuery('wave_plan_status', {}),
    wave_action_status: useMigrationQuery('wave_action_status', {}),
    wave_convert_windows: useMigrationQuery('wave_convert_windows', {}),
    wave_process_state: useMigrationQuery('wave_process_state', {}),
    comms_feed: useMigrationQuery('comms_feed', {}),
  };
  return <SetupReport {...props} reads={reads} />;
}

function SetupReport({ appPlan, diag, reads, publication }: ReportProps) {
  const { catalog, schema } = useCatalog();
  const { state, ensure } = useControlPlaneReadiness();
  const queries = Object.values(reads);
  const failed = queries.some((q) => q.error !== null);
  useEffect(() => { if (failed) ensure(); }, [failed, ensure]);
  const { plan, busy, error } = appPlan;
  const issue = setupIssue({ control: { catalog, schema }, diag, grants: plan, busy, error, queries, readiness: state })
    ?? checkSnapshot(publication, reads);
  const identities = readIdentities(busy || error !== null ? null : plan);
  const probe = failed && state.status === 'done' ? state.result : null;

  return (
    <>
      <SetupHandoff issue={issue} hasPlan={!!publication?.plan_run_id}
        disposition={publication?.disposition} identities={identities} />
      <Disclosure title={SECTION_COPY.settings.queryHealth.title} layer="setup-diagnostics">
        <div className="min-w-0 space-y-3 text-sm [overflow-wrap:anywhere]">
          <p>{handoffCopy.diagnostic}</p>
          <ControlReadDiagnostic diag={diag} />
          {probe?.error && <p>{probe.target} · {probe.errorCode} {probe.error}</p>}
          <p>{handoffCopy.compatibility}</p>
          <QueryHealth reads={reads} unresolved={issue === 'unresolved'} />
        </div>
      </Disclosure>
    </>
  );
}

function ConnectionCard() {
  const { catalog, schema, dashboardId, genieAvailable } = useCatalog();

  // The app looks the Genie space up per request, so a space the installer created after the
  // app started is live as soon as /api/config reads it (no restart).
  const genie: { label: string; tone: Tone; detail: string } = !genieAvailable
    ? {
        label: 'Unavailable',
        tone: 'muted',
        detail: 'If you use Genie, check the space configuration and app access.',
      }
    : { label: 'Configured', tone: 'success', detail: 'The app found the Genie configuration. Chat access is not tested here.' };

  return (
    <Card>
      <SectionHeader
        copy={SECTION_COPY.settings.connection}
        actions={
          <RederiveAction alias="profiler" copy={ACTION_COPY.rescanEstate} scopeLabel="the whole estate" />
        }
      />
      <CardContent className="divide-y divide-border">
        <ConfigRow label="Catalog">
          <span className="font-mono text-[13px] text-foreground">{catalog}</span>
        </ConfigRow>
        <ConfigRow label="Schema">
          <span className="font-mono text-[13px] text-foreground">{schema}</span>
        </ConfigRow>
        <ConfigRow label="Dashboard">
          {dashboardId ? (
            <span className="font-mono text-[13px] text-foreground">{dashboardId}</span>
          ) : (
            <MutedNote badge="Not set">Check the setup job and dashboard configuration.</MutedNote>
          )}
        </ConfigRow>
        <ConfigRow label="Genie">
          <div className="flex flex-col gap-1">
            <ToneBadge tone={genie.tone}>{genie.label}</ToneBadge>
            <span className="text-xs text-muted-foreground">{genie.detail}</span>
          </div>
        </ConfigRow>
      </CardContent>
    </Card>
  );
}

function QueryHealth({ reads, unresolved }: { reads: ReportProps['reads']; unresolved: boolean }) {
  return (
    <div className="overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-64">Query</TableHead>
            <TableHead className="w-28">Status</TableHead>
            <TableHead>Result</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {Object.entries(reads).map(([query, result]) => (
            <QueryHealthRow key={query} query={query} result={result} unresolved={unresolved} />
          ))}
          {!reads.current_plan && <TableRow>
            <TableCell>Plan-specific reads</TableCell>
            <TableCell><ToneBadge tone="muted">Skipped</ToneBadge></TableCell>
            <TableCell>{unresolved ? 'Plan unresolved. Inspect the recommendation and planner run.'
              : 'These checks require a recommendation with a current plan.'}</TableCell>
          </TableRow>}
          <TableRow>
            <TableCell className="font-mono text-xs">wave_members, convert_authority_for_wave</TableCell>
            <TableCell><ToneBadge tone="muted">Skipped</ToneBadge></TableCell>
            <TableCell>{handoffCopy.skipped}</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </div>
  );
}

function ControlReadDiagnostic({ diag }: { diag: ControlReadDiag | null }) {
  if (diag === null) {
    return (
      <Alert>
        <Spinner className="size-4" aria-hidden />
        <AlertTitle>Running read diagnostic…</AlertTitle>
        <AlertDescription>Probing the control table as the service principal.</AlertDescription>
      </Alert>
    );
  }

  if (diag.ok && diag.rows !== 1) {
    return <Alert><AlertTitle>Configuration not confirmed</AlertTitle>
      <AlertDescription>No single configuration row was returned for {diag.target}.</AlertDescription>
    </Alert>;
  }
  if (diag.ok) {
    return (
      <Alert className="border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success-foreground)]">
        <CircleCheck className="size-4" aria-hidden />
        <AlertTitle>Control table readable</AlertTitle>
        <AlertDescription className="text-[var(--success-foreground)]">
          The app service principal read one row from <span className="font-mono">{diag.target}</span>.
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <Alert variant="destructive">
      <CircleX className="size-4" aria-hidden />
      <AlertTitle>
        Read diagnostic{diag.errorCode ? ` — ${diag.errorCode}` : ''}
      </AlertTitle>
      <AlertDescription className="flex flex-col gap-2">
        <span>Could not confirm access to <span className="font-mono">{diag.target}</span>.</span>
        <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2.5 font-mono text-[11px] text-foreground">
          {diag.error}
        </pre>
      </AlertDescription>
    </Alert>
  );
}

function QueryHealthRow({ query, result, unresolved }: { query: string; result: SetupRead; unresolved: boolean }) {
  const { data, loading, error, errorCode } = result;
  const rows = Array.isArray(data) ? data.length : null;
  const integrity = query === 'wave_plan_integrity';
  const mismatches = integrity && rows === 1 ? count(data?.[0]?.inconsistent_rows) : null;
  const single = ['current_plan', 'estate_discovery', 'manifest_freshness', 'workstream_counts'].includes(query);
  const incomplete = rows === null || (single && rows !== 1) || (integrity && mismatches === null)
    || (unresolved && ['current_plan', 'migration_next_actions', 'wave_plan_status'].includes(query));
  return (
    <TableRow>
      <TableCell className="font-mono text-[12px] text-foreground">{query}</TableCell>
      <TableCell>
        {loading ? (
          <Badge variant="secondary" className="gap-1">
            <Spinner className="size-3" aria-hidden />
            Checking
          </Badge>
        ) : error !== null ? (
          <Badge variant="destructive" className="gap-1">
            <CircleX className="size-3" aria-hidden />
            Failed
          </Badge>
        ) : incomplete || mismatches ? (
          <ToneBadge tone="warning">{incomplete ? 'Unconfirmed' : 'Inconsistent'}</ToneBadge>
        ) : rows === 0 ? (
          <ToneBadge tone="muted">No rows</ToneBadge>
        ) : (
          <ToneBadge tone="success">
            <CircleCheck className="size-3" aria-hidden />
            OK
          </ToneBadge>
        )}
      </TableCell>
      <TableCell className="text-sm text-muted-foreground">
        {loading ? (
          '—'
        ) : error !== null ? (
          <span className="break-words text-[var(--destructive-foreground)]">
            {errorCode ? <span className="font-mono">[{errorCode}] </span> : null}
            {error}
          </span>
        ) : incomplete ? (
          'Missing or conflicting evidence. Check the source run.'
        ) : integrity ? (
          mismatches ? `Bucket mismatches: ${mismatches}. Inspect the groups and planner run.`
            : 'No bucket mismatches reported. This check does not verify the whole plan.'
        ) : query === 'consumer_runtime_plan' && rows === 0 ? (
          'No runtime rows returned. Check reader and writer versions with the workload owners.'
        ) : (
          `${rows} ${rows === 1 ? 'row' : 'rows'}`
        )}
      </TableCell>
    </TableRow>
  );
}

// ---- small presentational helpers -------------------------------------------------

type Tone = 'success' | 'warning' | 'muted';

function ConfigRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-baseline sm:gap-4">
      <span className="w-24 shrink-0 text-[9px] font-medium uppercase tracking-[0.12em] text-muted-foreground">
        {label}
      </span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function ToneBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  const cls: Record<Tone, string> = {
    success:
      'border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success-foreground)]',
    warning:
      'border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning-foreground)]',
    muted: 'border-border bg-muted text-muted-foreground',
  };
  return (
    <Badge variant="outline" className={`w-fit gap-1 ${cls[tone]}`}>
      {children}
    </Badge>
  );
}

function MutedNote({ badge, children }: { badge: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <ToneBadge tone="muted">{badge}</ToneBadge>
      <span className="text-xs text-muted-foreground">{children}</span>
    </div>
  );
}
