import { Badge } from '@databricks/appkit-ui/react';
import { Loader2, ExternalLink } from 'lucide-react';
import { Link, useMatch } from 'react-router';
import { useActiveRuns } from '../context/ActiveRunsProvider';
import { useCatalog } from '../context/CatalogProvider';
import { useNowEveryMinute } from '../hooks/useNowEveryMinute';
import { jobRunUrl } from '../lib/readiness.pure';
import { formatAgo } from '../lib/relativeTime';
import { jobsLabel, runName } from '../pages/runs/runReceipt.pure';
import { RUN_COPY as copy } from '../pages/runs/runCopy';
import { TRIGGER_COPY } from './triggerCopy';

/** Only a link in the header: the dialog already shows the full inline notice. */
export function RunPill() {
  const { uncertainSubmissions } = useActiveRuns();
  const onActivity = useMatch('/runs');
  return <>
    {!onActivity && uncertainSubmissions.length > 0 && (
      <Link className="text-xs font-medium underline" to="/runs">
        {copy.uncertain} ({uncertainSubmissions.length}) · {TRIGGER_COPY.inspect}
      </Link>
    )}
    <ActiveRunPill />
  </>;
}

function ActiveRunPill() {
  const { runs, pollStatus } = useActiveRuns();
  const { workspaceHost } = useCatalog();
  const now = useNowEveryMinute();
  const stale = pollStatus === 'unavailable';
  if (runs.length === 0) return stale ? <Link className="text-xs underline" to="/runs">{copy.unavailable}</Link> : null;

  const first = runs[0];
  const label = jobsLabel(stale ? null : first.state);
  const url = first.run_page_url ?? jobRunUrl(workspaceHost, String(first.run_id));
  const extra = runs.length - 1;
  const elapsed = !stale && first.start_time ? formatAgo(first.start_time, now) : null;

  return (
    <Badge
      role="status"
      variant="outline"
      className="gap-1.5 border-[var(--info-border)] bg-[var(--info-bg)] font-normal text-[var(--info-foreground)]"
    >
      {!stale && <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden />}
      <span>{label}</span>
      <span className="hidden lg:inline">{runName(first)} · {first.run_id}</span>
      {elapsed ? <span className="hidden xl:inline">· {elapsed}</span> : null}
      {extra > 0 ? <Link className="underline" to="/runs">+{extra} more</Link> : null}
      {url ? (
        <a
          href={url}
          aria-label={`${copy.inspect}: ${first.alias} ${first.run_id}`}
          target="_blank"
          rel="noreferrer"
          className="ml-0.5 inline-flex items-center gap-0.5 font-medium underline underline-offset-2"
        >
          <span className="hidden md:inline">{copy.inspect}</span>
          <ExternalLink className="size-3" aria-hidden />
        </a>
      ) : <Link className="underline" to="/runs">{first.run_id}</Link>}
    </Badge>
  );
}
