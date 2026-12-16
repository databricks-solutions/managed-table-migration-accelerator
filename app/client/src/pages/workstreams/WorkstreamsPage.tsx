import { Link } from 'react-router';
import { Card, CardContent } from '@databricks/appkit-ui/react';
import { ArrowRight } from 'lucide-react';
import { useMigrationQuery, type Workstream } from '../../hooks/useMigrationQuery';
import { DataSurface } from '../../components/DataSurface';
import { Primer } from '../../components/Primer';
import { SectionHeader } from '../../components/SectionHeader';
import { PRIMER_COPY, SECTION_COPY, WORKSTREAM_COPY } from '../../lib/sectionCopy';
import { useIssueOrigin } from '../../hooks/useIssueOrigin';
import { issueHref } from '../../lib/issueOrigin.pure';
import { count } from '../overview/remainingWork.pure';

/** The eight workstreams, in the design's order. Keys match workstream_counts columns AND
 *  the :workstream route param the detail page filters table_manifest_flagged by. Titles and
 *  subtitles come from WORKSTREAM_COPY. */
const WORKSTREAM_ORDER: Workstream[] = [
  'streaming',
  'external_writer',
  'path_access',
  'compat_mode',
  'below_floor',
  'writer_jobs',
  'ownership',
  'maintenance',
];

/** The aggregate counts flags, permission checks and action rows, not a partition of the estate. */
export function WorkstreamsPage() {
  const q = useMigrationQuery('workstream_counts', {});
  const origin = useIssueOrigin();

  return (
    <div className="flex flex-col gap-6">
      <Primer
        id="workstreams"
        title={PRIMER_COPY.workstreams.title}
        toggleLabel={PRIMER_COPY.workstreams.toggle}
        learnMoreHref="/how-it-works/workstreams"
      >
        {PRIMER_COPY.workstreams.body}
      </Primer>
      <Card>
        <SectionHeader copy={SECTION_COPY.workstreams.grid} />
        <CardContent className="space-y-3">
          <p className="text-sm">
            Estate-wide counts overlap. Maintenance counts recommendations, not tables. A zero does not verify coverage.
            {' '}<Link to={issueHref('/blocked', origin)} className="underline">Review remaining reasons</Link>
            {' · '}<Link to={issueHref('/runbook', origin)} className="underline">Review manual steps</Link>
          </p>
          <DataSurface
            result={q}
            emptyTitle="No workstream counts available"
            emptyDescription="Check the assessment scope and profiler run. The source scan looks for path access only."
          >
            {(rows) => {
              const counts = rows.length === 1 ? rows[0] : null;
              return (
                <div className="grid gap-3 sm:grid-cols-2" data-tour="workstreams-grid">
                  {WORKSTREAM_ORDER.map((key) => (
                    <Link
                      key={key}
                      to={issueHref(`/workstreams/${key}`, origin)}
                      className="group flex flex-col gap-2 rounded-lg border border-border bg-card p-4 transition-colors hover:border-[var(--brand)]"
                    >
                      <div className="flex items-baseline justify-between gap-3">
                        <span className="text-sm font-medium text-foreground">{WORKSTREAM_COPY[key].title}</span>
                        <span className="font-mono text-lg font-semibold tabular-nums text-foreground">
                          {count(counts?.[key]) ?? 'Unknown'}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">{WORKSTREAM_COPY[key].subtitle}</p>
                      <span className="mt-1 flex items-center gap-1 text-xs font-medium text-[var(--brand)]">
                        Open workstream
                        <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden />
                      </span>
                    </Link>
                  ))}
                </div>
              );
            }}
          </DataSurface>
        </CardContent>
      </Card>
    </div>
  );
}
