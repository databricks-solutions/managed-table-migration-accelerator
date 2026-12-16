import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { sql } from '@databricks/appkit-ui/js';
import {
  Badge,
  Card,
  CardContent,
  Input,
  Label,
} from '@databricks/appkit-ui/react';
import { Loader2, ExternalLink } from 'lucide-react';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { DataSurface } from '../../components/DataSurface';
import { SectionHeader } from '../../components/SectionHeader';
import { PagedTable, type Column } from '../../components/PagedTable';
import { useActiveRuns } from '../../context/ActiveRunsProvider';
import { parseRecentRuns, runHistory, runKey, type RecentRun } from '../../context/activeRuns.pure';
import { useNowEveryMinute } from '../../hooks/useNowEveryMinute';
import { formatAgo, parseTimestampMs } from '../../lib/relativeTime';
import { jobRunUrl } from '../../lib/readiness.pure';
import { useCatalog } from '../../context/CatalogProvider';
import { count } from '../overview/remainingWork.pure';
import { RunInspection } from './RunInspection';
import { RUN_COPY as copy, RUN_SECTIONS } from './runCopy';
import { auditStateLabel } from './auditState.pure';
import {
  filterAuditRows,
  schemaOptionsFor,
  waveOptionsFor,
  withSchema,
  withWave,
  EMPTY_AUDIT_FILTER,
  type AuditFilter,
} from './auditFilters.pure';

/**
 * Runs & history — a purely observational surface: the live active-runs panel plus the audit
 * feed (everything the engine has done, searchable/filterable). It hosts NO mutating triggers.
 * The two irreversible post-convert actions that used to live here — rollback (UNSET MANAGED)
 * and cleanup (day-14 VACUUM) — now live on Convert (expert), next to convert-by-scope, so a
 * read-only history page never fires a destructive job (design-delta M1).
 */
export function RunsPage() {
  const q = useMigrationQuery('audit_log_feed', { row_limit: sql.int(200) });
  type Row = NonNullable<typeof q.data>[number];
  const now = useNowEveryMinute();
  const { workspaceHost } = useCatalog();
  const [filter, setFilter] = useState<AuditFilter>(EMPTY_AUDIT_FILTER);

  const columns: Column<Row>[] = [
    {
      key: 'start_time',
      header: 'When',
      className: 'whitespace-nowrap text-[11px] text-muted-foreground',
      // Relative age reads faster than a raw timestamp in a scrollable feed; the exact
      // instant stays on hover for anyone who needs it.
      render: (r) => (
        <span title={r.start_time || undefined}>{formatAgo(parseTimestampMs(r.start_time), now)}</span>
      ),
    },
    {
      key: 'full_name',
      header: 'Table',
      className: 'font-mono text-[12px]',
      render: (r) => r.full_name,
      copyValue: (r) => r.full_name,
    },
    { key: 'action', header: 'Action', render: (r) => <span className="text-sm">{r.action}</span> },
    {
      key: 'phase',
      header: 'Phase',
      className: 'text-sm text-muted-foreground',
      render: (r) => r.phase,
    },
    {
      key: 'wave_id',
      header: 'Wave',
      className: 'whitespace-nowrap font-mono text-[11px] text-muted-foreground',
      render: (r) => r.wave_id || <span className="text-muted-foreground/60">—</span>,
      copyValue: (r) => r.wave_id,
    },
    {
      key: 'transition',
      header: 'State',
      render: (r) => {
        // auditStateLabel: a cell can arrive as an object (AppKit parses JSON-looking strings).
        const from = auditStateLabel(r.from_state);
        const to = auditStateLabel(r.to_state);
        return (
          <span className="flex items-center gap-1 text-xs">
            {from ? <Badge variant="outline" title={from.title ?? undefined}>{from.label}</Badge> : null}
            <span className="text-muted-foreground">→</span>
            {to ? <Badge variant="secondary" title={to.title ?? undefined}>{to.label}</Badge> : null}
          </span>
        );
      },
    },
    {
      key: 'detail',
      header: 'Detail',
      render: (r) =>
        r.error_message ? (
          <span className="text-xs text-[var(--destructive-foreground)]">{r.error_message}</span>
        ) : (
          <span className="text-xs text-muted-foreground">{r.operator}</span>
        ),
    },
    {
      key: 'run',
      header: 'Run',
      className: 'whitespace-nowrap',
      render: (r) => {
        const url = jobRunUrl(workspaceHost, r.job_run_id);
        if (url) {
          return (
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-0.5 text-xs font-medium underline underline-offset-2"
            >
              view run
              <ExternalLink className="size-3" aria-hidden />
            </a>
          );
        }
        return r.job_run_id ? (
          <span className="font-mono text-[11px] text-muted-foreground">{r.job_run_id}</span>
        ) : (
          <span className="text-muted-foreground/60">—</span>
        );
      },
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <ActiveRunsPanel />
      <AllJobRunsPanel />
      <CurrentTableState />
      <StageRunsPanel />

      <Card>
        <SectionHeader copy={RUN_SECTIONS.history} />
        <CardContent>
          <DataSurface
            result={q}
            emptyTitle={copy.auditEmpty}
            emptyDescription={copy.auditGap}
          >
            {(rows) => <AuditFeed rows={rows} columns={columns} filter={filter} setFilter={setFilter} />}
          </DataSurface>
        </CardContent>
      </Card>
    </div>
  );
}

/**
 * The audit feed's filter bar + table. Filter options are derived from the LOADED rows (not
 * all waves ever), so every schema/wave in the dropdown is guaranteed to have events — the
 * operator never picks a filter that yields nothing. Filtering is pure (`filterAuditRows`).
 */
function AuditFeed<Row extends { audit_id: string; full_name: string; wave_id: string; job_run_id: string }>({
  rows,
  columns,
  filter,
  setFilter,
}: {
  rows: Row[];
  columns: Column<Row>[];
  filter: AuditFilter;
  setFilter: (f: AuditFilter) => void;
}) {
  // Bidirectional cascade: each dropdown is narrowed to the rows of the OTHER current
  // selection, so the schema+wave pair can never resolve to an empty result. Broaden by
  // choosing "All …" on either side.
  const schemaOptions = useMemo(() => schemaOptionsFor(rows, filter.wave), [rows, filter.wave]);
  const waveOptions = useMemo(() => waveOptionsFor(rows, filter.schema), [rows, filter.schema]);
  const filtered = useMemo(() => filterAuditRows(rows, filter), [rows, filter]);
  const filtering = filter.search.trim() !== '' || filter.schema !== '' || filter.wave !== '';

  const selectClass =
    'h-9 rounded-md border border-input bg-background px-2 text-sm text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-52 flex-1 flex-col gap-1.5">
          <Label htmlFor="audit-search">Search</Label>
          <Input
            id="audit-search"
            value={filter.search}
            placeholder="table, action, operator, error…"
            onChange={(e) => setFilter({ ...filter, search: e.target.value })}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="audit-schema">Schema</Label>
          <select
            id="audit-schema"
            className={selectClass}
            value={filter.schema}
            onChange={(e) => setFilter(withSchema(filter, e.target.value, rows))}
          >
            <option value="">All schemas</option>
            {schemaOptions.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="audit-wave">Wave</Label>
          <select
            id="audit-wave"
            className={selectClass}
            value={filter.wave}
            onChange={(e) => setFilter(withWave(filter, e.target.value, rows))}
          >
            <option value="">All waves</option>
            {waveOptions.map((w) => (
              <option key={w} value={w}>
                {w}
              </option>
            ))}
          </select>
        </div>
        {filtering ? (
          <button
            type="button"
            className="h-9 text-sm font-medium text-muted-foreground underline underline-offset-2"
            onClick={() => setFilter(EMPTY_AUDIT_FILTER)}
          >
            clear
          </button>
        ) : null}
      </div>
      <PagedTable
        rows={filtered}
        columns={columns}
        pageSize={25}
        getRowKey={(r) => r.audit_id}
        caption={
          filtering
            ? `${filtered.length} of ${rows.length} audit event${rows.length === 1 ? '' : 's'} (filtered)`
            : `${rows.length} audit event${rows.length === 1 ? '' : 's'}`
        }
      />
    </div>
  );
}

/** The estate inventory is never attributed to a specific job or attempt. */
function CurrentTableState() {
  const q = useMigrationQuery('estate_discovery', {});
  const row = !q.loading && !q.error && q.data?.length === 1 ? q.data[0] : null;
  const tables = count(row?.tables_discovered);
  const schemas = count(row?.schemas_discovered);
  return (
    <Card>
      <SectionHeader copy={RUN_SECTIONS.current} />
      <CardContent className="flex flex-col gap-2 text-sm">
        <p className="font-medium">
          {tables !== null && schemas !== null && tables >= schemas && (tables === 0 || schemas > 0)
            ? `${tables} ${tables === 1 ? 'table' : 'tables'} · ${schemas} ${schemas === 1 ? 'schema' : 'schemas'}`
            : q.loading ? '…' : copy.inventoryUnknown}
        </p>
        <p>{copy.checks} {copy.evidence}</p>
        <p>{copy.restore} {copy.pending}</p>
        <div className="flex flex-wrap gap-3">
          <Link className="underline" to="/freeze">{copy.workloads}</Link>
          <Link className="underline" to="/overview">{copy.remaining}</Link>
        </div>
      </CardContent>
    </Card>
  );
}

function ActiveRunsPanel() {
  const { runs, pollStatus, uncertainSubmissions, dismissUncertain } = useActiveRuns();
  const now = useNowEveryMinute();

  return (
    <Card>
      <SectionHeader copy={RUN_SECTIONS.active} />
      <CardContent className="flex flex-col gap-2">
        {uncertainSubmissions.length > 0 ? (
          <div className="space-y-2 text-sm">
            <p role="status"><strong>{copy.uncertain}</strong> · {copy.uncertainHelp} {copy.inspectOnly}</p>
            <ul className="space-y-2">
              {uncertainSubmissions.map(({ alias, requestId }) => (
                <li key={requestId} className="flex flex-wrap items-baseline justify-between gap-2">
                  <code className="min-w-0 text-xs [overflow-wrap:anywhere]">Job: {alias} · Request ID: {requestId}</code>
                  <button type="button" className="text-xs underline" aria-label={`Dismiss ${alias} request ${requestId}`}
                    onClick={() => dismissUncertain(requestId)}>Dismiss</button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            <strong>{copy.uncertain}?</strong> {copy.uncertainHelp}
          </p>
        )}
        {pollStatus === 'unavailable' && <p role="status">{copy.stale}</p>}
        {pollStatus === 'loading' && <p role="status">{copy.checking}</p>}
        {!runs.length && pollStatus === 'ready' && <p className="text-sm">{copy.empty}</p>}
        {runs.length > 0 && (
          <ul className="flex flex-col divide-y divide-border">
            {runs.map((r) => (
              <li key={runKey(r)} className="flex flex-wrap items-start justify-between gap-3 py-2.5">
                <RunInspection run={r} stale={pollStatus === 'unavailable'} />
                {!!r.start_time && <span className="text-xs text-muted-foreground">
                  started {formatAgo(r.start_time, now)}
                </span>}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** Friendly labels for the stage-run ledger's `stage` vocabulary (stage_ledger.STAGE_*). */
const STAGE_LABELS: Record<string, string> = {
  CONVERT: 'Convert',
  BULK_CONVERT: 'Bulk convert',
  CAMPAIGN: 'Campaign (prep)',
};

/** History is capped. Retain this tab's parents even while loading or when the read fails. */
function AllJobRunsPanel() {
  const [history, setHistory] = useState<{ key: string; rows: RecentRun[] | null } | null>(null);
  const { refreshToken } = useCatalog();
  const { runs: activeRuns, tracked } = useActiveRuns();
  const now = useNowEveryMinute();
  const key = JSON.stringify([refreshToken, activeRuns.map(runKey).sort()]);
  const loaded = history?.key === key ? history.rows : undefined;
  const runs = runHistory(tracked, activeRuns, loaded ?? []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/jobs/history?per_alias=10&limit=100', {
          headers: { accept: 'application/json' },
        });
        const rows = res.ok ? parseRecentRuns(await res.json()) : null;
        if (!cancelled) setHistory({ key, rows });
      } catch {
        if (!cancelled) setHistory({ key, rows: null });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [key]);

  const columns: Column<RecentRun>[] = [
    {
      key: 'end_time',
      header: 'When',
      className: 'whitespace-nowrap text-[11px] text-muted-foreground',
      render: (r) => (
        <span>{r.end_time ? formatAgo(r.end_time, now) : <span className="text-muted-foreground/60">—</span>}</span>
      ),
    },
    {
      key: 'scope',
      header: 'Scope',
      className: 'font-mono text-[11px] text-muted-foreground',
      render: (r) => r.scope || <span className="text-muted-foreground/60">—</span>,
    },
    {
      key: 'run',
      header: 'Run',
      render: (r) => (
        <>
          <RunInspection run={r} />
          {r.state_message && r.result_state !== 'SUCCESS' && (
            <span className="text-xs whitespace-normal text-muted-foreground">{r.state_message}</span>
          )}
        </>
      ),
    },
  ];

  return (
    <Card>
      <SectionHeader copy={RUN_SECTIONS.allJobs} />
      <CardContent>
        {loaded === null && <p className="text-sm" role="status">{copy.historyUnavailable}</p>}
        {loaded === undefined && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden /> Loading job history…
          </p>
        )}
        {loaded && !runs.length && <p className="text-sm text-muted-foreground">{copy.historyEmpty}</p>}
        {runs.length > 0 && (
          <PagedTable
            rows={runs}
            columns={columns}
            pageSize={15}
            getRowKey={runKey}
            caption={`${runs.length} job run${runs.length === 1 ? '' : 's'}`}
          />
        )}
      </CardContent>
    </Card>
  );
}

/** Historical stage tallies lack task/repair identity. They never certify a parent or a no-op. */
function StageRunsPanel() {
  const q = useMigrationQuery('stage_run_ledger', { row_limit: sql.int(100) });
  type Row = NonNullable<typeof q.data>[number];
  const now = useNowEveryMinute();
  const { workspaceHost } = useCatalog();

  const columns: Column<Row>[] = [
    {
      key: 'started_at',
      header: 'When',
      className: 'whitespace-nowrap text-[11px] text-muted-foreground',
      render: (r) => (
        <span title={r.started_at || undefined}>{formatAgo(parseTimestampMs(r.started_at), now)}</span>
      ),
    },
    {
      key: 'stage',
      header: 'Stage',
      render: (r) => <span className="text-sm">{STAGE_LABELS[r.stage] ?? r.stage}</span>,
    },
    {
      key: 'scope',
      header: 'Scope',
      className: 'font-mono text-[11px] text-muted-foreground',
      render: (r) => r.selector || r.wave_id || <span className="text-muted-foreground/60">—</span>,
    },
    {
      key: 'result',
      header: copy.stageCounts,
      render: (r) => (
        <span className="flex flex-wrap items-center gap-1.5 text-xs">
          {r.status === 'FAILED' && <Badge variant="destructive">{copy.failed}</Badge>}
          <span className="text-muted-foreground">{stageOutcomeSummary(r)}</span>
        </span>
      ),
    },
    {
      key: 'run',
      header: 'Run',
      className: 'whitespace-nowrap',
      render: (r) => {
        const url = jobRunUrl(workspaceHost, r.job_run_id);
        return url ? (
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-0.5 text-xs font-medium underline underline-offset-2"
          >
            view run
            <ExternalLink className="size-3" aria-hidden />
          </a>
        ) : (
          <span className="text-muted-foreground/60">—</span>
        );
      },
    },
  ];

  return (
    <Card>
      <SectionHeader copy={RUN_SECTIONS.stageRuns} />
      <CardContent>
        <DataSurface
          result={q}
          emptyTitle={copy.stageEmpty}
          emptyDescription={copy.stageGap}
        >
          {(rows) => (
            <PagedTable
              rows={rows}
              columns={columns}
              pageSize={15}
              getRowKey={(r) => r.ledger_id}
              caption={`${rows.length} stage record${rows.length === 1 ? '' : 's'}`}
            />
          )}
        </DataSurface>
      </CardContent>
    </Card>
  );
}

/** Do not interpret zero, missing or malformed counts as a certified no-op. */
function stageOutcomeSummary(r: {
  tables_converted: number;
  tables_failed: number;
  tables_skipped: number;
  tables_reconciled: number;
}): string {
  const parts: string[] = [];
  if (count(r.tables_converted)) parts.push(`${r.tables_converted} converted`);
  if (count(r.tables_failed)) parts.push(`${r.tables_failed} failed`);
  if (count(r.tables_reconciled)) parts.push(`${r.tables_reconciled} reconciled`);
  if (count(r.tables_skipped)) parts.push(`${r.tables_skipped} skipped`);
  return parts.length > 0 ? parts.join(' · ') : copy.stageUnknown;
}
