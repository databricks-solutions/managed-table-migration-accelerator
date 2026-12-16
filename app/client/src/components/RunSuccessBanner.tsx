import { useActiveRuns } from '../context/ActiveRunsProvider';
import { RunNotices } from '../pages/runs/RunInspection';

/** SUCCESS is a Jobs observation. Current inventory belongs on Activity, not in this notice. */
export function RunSuccessBanner() {
  const { successes, dismissSuccess } = useActiveRuns();
  return <RunNotices rows={successes} dismiss={dismissSuccess} />;
}
