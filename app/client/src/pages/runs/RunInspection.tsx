import { AlertTriangle, ExternalLink, Info, X } from 'lucide-react';
import { Link } from 'react-router';
import { useCatalog } from '../../context/CatalogProvider';
import { isFailedResultState, runKey, type ActiveRun, type RecentRun } from '../../context/activeRuns.pure';
import { useNowEveryMinute } from '../../hooks/useNowEveryMinute';
import { jobRunUrl } from '../../lib/readiness.pure';
import { formatAgo } from '../../lib/relativeTime';
import { exactRunInstruction, inspectionGuidance, runDisplay, runName } from './runReceipt.pure';
import { RUN_COPY as copy } from './runCopy';

const link = 'font-medium underline underline-offset-2';

/** The same four facts for a trigger observation, a terminal banner and a history row. */
export function RunInspection({ run, stale = false }: { run: ActiveRun | RecentRun; stale?: boolean }) {
  const { workspaceHost } = useCatalog();
  const terminal = 'result_state' in run;
  const status = terminal ? run.result_state : run.state;
  const facts = runDisplay({ jobs: stale ? null : status });
  const instruction = exactRunInstruction(run);
  const url = instruction ? run.run_page_url ?? jobRunUrl(workspaceHost, String(run.run_id)) : null;
  const warning = terminal && (isFailedResultState(status) || facts.jobs === copy.cancelled);
  return (
    <div className="flex min-w-0 flex-col gap-1 text-sm whitespace-normal [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <strong>{runName(run)}</strong>
        <code className="text-xs">{run.alias} · run {run.run_id}</code>
        <span>{copy.jobs}: <strong>{facts.jobs}</strong></span>
        {!stale && status && status !== 'SUCCESS' && <code className="text-xs">{status}</code>}
      </div>
      {warning && <p className="font-medium">{copy.changed}</p>}
      <div>
        {copy.operation}: {copy.unverified} ·{' '}
        {url ? (
          <a href={url} target="_blank" rel="noreferrer" className={link}>
            {copy.inspect} <ExternalLink className="inline size-3" aria-hidden />
          </a>
        ) : copy.missingLink}
      </div>
      <div className="flex flex-wrap gap-x-4 text-xs">
        <span>{copy.validation}: {copy.checksUnknown}</span>
        <span>{copy.restoration}: {copy.restartUnknown}</span>
      </div>
      <details className="text-xs">
        <summary className="cursor-pointer font-medium">{copy.verify}</summary>
        <div className="mt-1 flex flex-col items-start gap-1">
          <p>{copy.inspectOnly} {inspectionGuidance(run.alias)}</p>
          <a className={link} href={copy.guide} target="_blank" rel="noreferrer">{copy.verify}</a>
          <Link className={link} to="/freeze">{copy.workloads}</Link>
          {instruction && <>
            <a className={link} href={copy.mcpGuide} target="_blank" rel="noreferrer">{copy.mcp}</a>
            <p>{copy.mcpHelp}</p>
            <code>{instruction}</code>
          </>}
        </div>
      </details>
    </div>
  );
}

export function RunNotices({ rows, dismiss }: {
  rows: RecentRun[];
  dismiss: (id: number, alias: string) => void;
}) {
  const now = useNowEveryMinute();
  if (!rows.length) return null;
  return (
    <div className="mb-4 flex flex-col gap-2">
      {[...rows].reverse().map((run) => {
        const failed = isFailedResultState(run.result_state);
        const Icon = failed ? AlertTriangle : Info;
        const tone = failed
          ? 'border-[var(--destructive-border)] bg-[var(--destructive-bg)] text-[var(--destructive-foreground)]'
          : 'border-[var(--info-border)] bg-[var(--info-bg)] text-[var(--info-foreground)]';
        return (
          <div key={runKey(run)} role={failed ? 'alert' : 'status'}
            className={`flex items-start gap-2 rounded-lg border px-3 py-2 ${tone}`}>
            <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
            <div className="min-w-0 flex-1">
              <RunInspection run={run} />
              <p className="text-xs [overflow-wrap:anywhere]">
                {[run.scope, run.end_time ? formatAgo(run.end_time, now) : null, failed && run.state_message]
                  .filter(Boolean).join(' · ')}
              </p>
            </div>
            <button type="button" aria-label={`Dismiss ${run.alias} ${run.run_id}`} className="rounded p-1 hover:bg-black/5"
              onClick={() => dismiss(run.run_id, run.alias)}>
              <X className="size-4" aria-hidden />
            </button>
          </div>
        );
      })}
    </div>
  );
}
