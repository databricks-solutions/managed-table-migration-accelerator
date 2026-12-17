import { utcLabel } from '../pages/convert/recoveryReview.pure';

/** One display form for warehouse instants: `YYYY-MM-DD HH:MM:SS[.fraction] UTC`, with only the
 * digits the value carried. The raw value stays machine-readable in `dateTime`; an unparseable
 * value is shown verbatim rather than hidden. */
export function UtcTime({ value }: { value: string }) {
  return <time dateTime={value}>{utcLabel(value) ?? value}</time>;
}
