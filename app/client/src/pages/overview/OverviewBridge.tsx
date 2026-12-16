import { useState } from 'react';
import { Link } from 'react-router';
import { Info } from 'lucide-react';
import { GUIDED_COPY } from './guidedCopy';
import type { OverviewLanding } from './overviewLanding.pure';
import { readBridgeDismissed, writeBridgeDismissed, shouldShowBridge } from './overviewBridge.pure';

function optionalStorage() {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Overview → academy first-run bridge (onboarding Layer 3 / spec §7). A dismissible one-line nudge
 * shown ONLY on the two first-run landings (NEVER_PROFILED / PROFILED_UNPLANNED) that links a new
 * admin to the "How it works" academy. Reflect-only (SR13): reads NO new data — it gates purely on
 * the already-computed `landing.kind` plus one localStorage dismiss flag. Never shown on READY or
 * ZERO_DISCOVERY; dismissal persists via `mtm.onboarding.overview-bridge.dismissed`.
 */
export function OverviewBridge({ landing }: { landing: OverviewLanding }) {
  const storage = optionalStorage();
  const [dismissed, setDismissed] = useState(() => readBridgeDismissed(storage));

  if (!shouldShowBridge(landing.kind, dismissed)) return null;

  const dismiss = () => {
    writeBridgeDismissed(storage);
    setDismissed(true);
  };

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm">
      <Info className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="text-muted-foreground">New here?</span>
      <Link to="/how-it-works" className="font-medium underline underline-offset-2">
        {GUIDED_COPY.setupLink}
      </Link>
      <button
        type="button"
        onClick={dismiss}
        className="ml-auto text-xs font-medium text-muted-foreground underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
      >
        Don&apos;t show again
      </button>
    </div>
  );
}
