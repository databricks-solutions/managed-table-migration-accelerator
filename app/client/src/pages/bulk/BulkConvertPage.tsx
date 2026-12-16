import { useState } from 'react';
import { Link } from 'react-router';
import {
  Badge,
  Card,
  CardContent,
} from '@databricks/appkit-ui/react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { DataSurface } from '../../components/DataSurface';
import { SectionHeader } from '../../components/SectionHeader';
import { SECTION_COPY, fillCopy } from '../../lib/sectionCopy';
import { batchReadiness, orderBatchesForRecommendation, recommendedBatch } from './bulkBatches.pure';
import { BatchCard, type BatchMemberRow } from './BatchCard';
import { BATCH_REVIEW_COPY } from './batchReviewCopy';

// The planner clamps parallel_degree to this cap (backend DEFAULT_BULK_MAX_PARALLEL). Shown in
// each card's "degree d (cap N)" description so the operator sees the ceiling, not just the fill.
const BULK_MAX_PARALLEL = 4;

/** One unfiltered publication supplies the memberships, freeze obligations and recommendation. */
export function BulkConvertPage() {
  const planQ = useMigrationQuery('current_plan', {});
  const planRunId = !planQ.loading && planQ.error === null && planQ.data?.length === 1
    ? planQ.data[0]?.plan_run_id : null;
  const groupsQ = useMigrationQuery('wave_parallel_groups', {});

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <SectionHeader
          copy={SECTION_COPY.bulk.batches}
          subtitle={fillCopy(SECTION_COPY.bulk.batches.subtitle, { max: BULK_MAX_PARALLEL })}
        >
          {planRunId ? (
            <span className="font-mono text-[11px] text-muted-foreground">plan {planRunId}</span>
          ) : null}
        </SectionHeader>
        <CardContent>
          {!planRunId ? (
            <DataSurface result={planQ} emptyTitle={BATCH_REVIEW_COPY.unavailable}>
              {() => <Unavailable />}
            </DataSurface>
          ) : (
            <DataSurface result={groupsQ} emptyTitle={BATCH_REVIEW_COPY.unavailable}>
              {(rows) => <PublishedBatches rows={rows} planRunId={planRunId} />}
            </DataSurface>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function PublishedBatches({ rows, planRunId }: { rows: BatchMemberRow[]; planRunId: string }) {
  // Never turn a mixed or clipped read into an apparently complete publication by filtering it.
  if (rows.some((r) => r?.plan_run_id !== planRunId || Number(r.group_count) !== rows.length
    || Number(r.plan_wave_count) !== rows.length || r.batch_decision_version !== 'bulk-v1')) return <Unavailable />;
  const rollups = batchReadiness(rows, rows);
  if (rollups.some((r) => !r.as_of)) return <Unavailable />;
  const ordered = orderBatchesForRecommendation(rollups);
  const recommendedBatchId = recommendedBatch(rollups)?.batch_id ?? null;
  const membersByBatch = new Map<string, BatchMemberRow[]>();
  for (const row of rows) {
    // An isolated streaming validation or restart still needs its member here.
    const list = membersByBatch.get(row.batch_id);
    if (list) list.push(row);
    else membersByBatch.set(row.batch_id, [row]);
  }
  return (
    <div className="flex flex-col gap-4">
      {ordered.length === 0 && (
        <div className="rounded-lg border border-border bg-muted/40 p-4 text-sm text-muted-foreground">
          No parallel-safe batches in this plan. Review individual waves on{' '}
          <Link to="/waves" className="font-medium underline underline-offset-2">Waves</Link>.
        </div>
      )}
      {ordered.map((rollup) => (
        <BatchCard
          key={JSON.stringify([planRunId, rollup.batch_id])}
          rollup={rollup}
          recommendedBatch={rollup.batch_id === recommendedBatchId}
          members={membersByBatch.get(rollup.batch_id) ?? []}
          planRunId={planRunId}
          bulkMaxParallel={BULK_MAX_PARALLEL}
        />
      ))}
      <SerialWaves rows={rows.filter((r) => r.blocked_from_parallel)} />
    </div>
  );
}

function Unavailable() {
  return (
    <p role="status">
      {BATCH_REVIEW_COPY.unavailable} <Link className="underline" to="/waves">Review plan</Link>
    </p>
  );
}

/** The collapsed "Serial waves" section — waves the planner kept out of any parallel batch,
 *  each with its `conflict_reason`. Streaming waves surface here (never in a parallel batch). */
function SerialWaves({ rows }: { rows: BatchMemberRow[] }) {
  const [open, setOpen] = useState(false);
  if (rows.length === 0) return null;

  return (
    <div className="rounded-lg border border-border">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-3 px-4 py-3 text-left"
      >
        {open ? (
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        ) : (
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <span className="text-sm font-medium text-foreground">Serial waves</span>
        <span className="text-xs text-muted-foreground">(run one at a time)</span>
        <span className="ml-auto text-sm tabular-nums text-muted-foreground">
          {rows.length} wave{rows.length === 1 ? '' : 's'}
        </span>
      </button>
      {open ? (
        <div className="flex flex-col gap-2 border-t border-border p-4">
          {rows.map((r) => (
            <div key={r.wave_id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-mono text-[12px] text-foreground">{r.group_key || r.wave_id}</span>
              {r.conflict_reason ? (
                <Badge variant="outline" className="text-[11px]">
                  {r.conflict_reason}
                </Badge>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
