import { TriangleAlert } from 'lucide-react';
import { BLOCKER_COPY } from '../lib/sectionCopy';
import {
  MIGRATION_MODES,
  MODE_COPY,
  type InPlaceRefusal,
  type MigrationMode,
} from '../lib/migrationMode.pure';

/**
 * Convert mode choice (copy the data vs convert in place). Rendered only when the workspace is
 * enrolled in the in-place preview. In place lists the tables the job would refuse; the caller
 * disables Convert while that list is non-empty (the job refuses the whole wave anyway).
 */
export function MigrationModeChoice({
  mode,
  onChange,
  refusals,
  disabled,
}: {
  mode: MigrationMode;
  onChange: (mode: MigrationMode) => void;
  refusals: readonly InPlaceRefusal[];
  disabled?: boolean;
}) {
  const shown = refusals.slice(0, 10);
  return (
    <fieldset className="rounded-lg border border-border p-3" title={MODE_COPY.technical}>
      <legend className="px-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
        {MODE_COPY.legend}
      </legend>
      <div role="radiogroup" aria-label={MODE_COPY.legend} className="flex flex-col gap-2">
        {MIGRATION_MODES.map((m) => (
          <label key={m} className="flex items-start gap-2 text-xs">
            <input
              type="radio"
              name="migration-mode"
              value={m}
              checked={mode === m}
              disabled={disabled}
              onChange={() => onChange(m)}
              className="mt-0.5"
            />
            <span className="flex flex-col">
              <span className="font-medium text-foreground">{MODE_COPY.options[m].label}</span>
              <span className="text-muted-foreground">{MODE_COPY.options[m].detail}</span>
            </span>
          </label>
        ))}
      </div>
      {mode === 'IN_PLACE' ? (
        <p className="mt-2 text-xs text-muted-foreground">{MODE_COPY.inPlaceNote}</p>
      ) : null}
      {mode === 'IN_PLACE' && refusals.length ? (
        <div className="mt-2 rounded-md border border-[var(--warning-border)] bg-[var(--warning-bg)] p-2 text-xs text-[var(--warning-foreground)]">
          <div className="flex items-center gap-1.5 font-medium">
            <TriangleAlert className="size-3.5" aria-hidden />
            {MODE_COPY.refusedLead}
          </div>
          <ul className="mt-1 flex flex-col gap-0.5">
            {shown.map((r) => (
              <li key={r.fullName}>
                <span className="font-mono">{r.fullName}</span>
                {': '}
                {r.blockers.map((b) => BLOCKER_COPY[b]?.title ?? b).join(', ')}
              </li>
            ))}
            {refusals.length > shown.length ? (
              <li className="opacity-80">+{refusals.length - shown.length} more</li>
            ) : null}
          </ul>
        </div>
      ) : null}
    </fieldset>
  );
}
