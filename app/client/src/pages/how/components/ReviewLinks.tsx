import { Link } from 'react-router';
import { HOW_LABELS, HOW_REVIEWS } from '../howCopy';

export function ReviewLinks({ review }: { review: keyof typeof HOW_REVIEWS }) {
  const { label, to, guide } = HOW_REVIEWS[review];
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
      <Link className="font-medium underline" to={to}>{label}</Link>
      <a className="text-muted-foreground underline" href={guide} target="_blank" rel="noreferrer">
        {HOW_LABELS.procedure}<span className="sr-only">: {label}</span>
      </a>
    </div>
  );
}
