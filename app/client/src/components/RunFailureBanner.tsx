import { useActiveRuns } from '../context/ActiveRunsProvider';
import { RunNotices } from '../pages/runs/RunInspection';

/** A failed task or cancellation may have left effects. Offer inspection only. */
export function RunFailureBanner() {
  const { failures, dismissFailure } = useActiveRuns();
  return <RunNotices rows={failures} dismiss={dismissFailure} />;
}
