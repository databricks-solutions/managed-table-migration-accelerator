import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { overviewLandingState } from './overviewLanding.pure';

/** Keep the original results for DataSurface; cached rows during loading or failure are not evidence. */
export function useOverviewLanding() {
  const nextQ = useMigrationQuery('migration_next_actions', {});
  const discoveryQ = useMigrationQuery('estate_discovery', {});
  const coverageQ = useMigrationQuery('coverage_report', {});

  const reads = [nextQ, discoveryQ, coverageQ];
  const loading = reads.some((q) => q.loading);
  const landing = reads.every((q) => q.loading === false && q.error === null)
    ? overviewLandingState({ next: nextQ.data, discovery: discoveryQ.data, coverage: coverageQ.data })
    : null;
  return { landing, loading, nextQ, discoveryQ, coverageQ };
}
