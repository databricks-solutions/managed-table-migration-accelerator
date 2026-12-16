import { useLocation } from 'react-router';
import { Compass } from 'lucide-react';
import { Button } from '@databricks/appkit-ui/react';
import { useTour } from './TourProvider';

/** Only an explicit request from the header starts the current page's tour. */
export function TakeATourButton() {
  const { pathname } = useLocation();
  const { startTour, tourFor } = useTour();
  if (!tourFor(pathname)) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="gap-1.5 px-2"
      aria-label="Take a tour"
      title="Take a tour"
      data-tour="tour-button"
      onClick={() => startTour(pathname)}
    >
      <Compass className="size-4" aria-hidden />
      <span className="hidden xl:inline">Take a tour</span>
    </Button>
  );
}
