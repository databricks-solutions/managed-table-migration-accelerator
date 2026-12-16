import { createContext, useMemo, useState } from 'react';
import type { UseAnalyticsQueryResult } from '@databricks/appkit-ui/react';
import { useCatalog } from '../context/CatalogProvider';
import { useMigrationQuery } from '../hooks/useMigrationQuery';
import { useNowEveryMinute } from '../hooks/useNowEveryMinute';
import { workloadNotice } from '../pages/workstreams/restartEvidence.pure';

/** Retain observations across a cache-bust for inspection only. Never offer
 * retained rows as a fresh queue for matching to a schema's proposed changes. */
function useObservations<T>(read: UseAnalyticsQueryResult<T[]>, token: string) {
  const data = Array.isArray(read.data) ? read.data : null;
  const live = !read.loading && read.error === null ? data : null;
  const [last, setLast] = useState(() => ({ token, rows: live }));
  if (live && (!last.rows || last.token !== token)) setLast({ token, rows: live });
  const rows = live ?? last.rows ?? data;
  return { live, rows, previous: !live && !!rows?.length };
}

/** One estate read per source in the shell, shared with the inspection route.
 * Never scope these reads to the selected plan, focus, or schema. */
export function useWorkloadNotice() {
  const { workspaceId, workspaceHost, refreshToken } = useCatalog();
  const now = useNowEveryMinute();
  const ledger = useMigrationQuery('freeze_ledger_open', {});
  const queue = useMigrationQuery('action_queue_open', {});
  const estate = useMigrationQuery('migration_next_actions', {});
  const records = useObservations(ledger, refreshToken);
  const actions = useObservations(queue, refreshToken);
  const publication = useObservations(estate, refreshToken);
  const reads = [ledger, queue, estate];
  const loading = reads.some((q) => q.loading);
  const warehouse = reads.some((q) => q.loading && q.warehouseStatus);
  const queryError = reads.some((q) => q.error !== null);
  const failed = queryError || reads.some((q) => !q.loading && !Array.isArray(q.data));
  const notice = useMemo(() => workloadNotice(publication.rows?.length === 1 ? publication.rows[0] : null, {
    ledger: records.rows, actions: actions.rows, workspaceId, workspaceHost, now, loading, failed,
  }), [publication.rows, records.rows, actions.rows, workspaceId, workspaceHost, now, loading, failed]);
  return {
    notice, warehouse, queryError, now, queue: actions.live,
    previous: records.previous || actions.previous || publication.previous,
  };
}

export const WorkloadContext = createContext<ReturnType<typeof useWorkloadNotice> | null>(null);
