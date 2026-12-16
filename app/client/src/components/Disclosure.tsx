import { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { shouldMount } from './disclosure.pure';

/**
 * Native details controls visibility. Mount immediately unless a secondary panel
 * opts into `lazy`; keep its child mounted after first open so form state survives.
 * Keep warnings and required checks outside optional panels.
 */
export function Disclosure({
  title,
  meta,
  layer,
  icon,
  onDark = false,
  defaultOpen = false,
  lazy = false,
  children,
}: {
  title: string;
  meta?: string | null;
  layer: string;
  icon?: ReactNode;
  onDark?: boolean;
  defaultOpen?: boolean;
  lazy?: boolean;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState(defaultOpen);
  const border = onDark ? 'border-white/10' : 'border-border';
  return (
    <details
      data-layer={layer}
      open={defaultOpen || undefined}
      onToggle={lazy && !opened ? (event) => { if (event.currentTarget.open) setOpened(true); } : undefined}
      className={`group/disclosure disclosure min-w-0 rounded-lg border ${border}`}
    >
      <summary
        className={`flex cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs font-medium motion-safe:transition-colors focus-visible:ring-2 focus-visible:ring-[var(--ring)] [&::-webkit-details-marker]:hidden ${
          onDark
            ? 'text-[var(--fg-on-dark-2)] hover:text-[var(--fg-on-dark)]'
            : 'text-foreground hover:text-foreground/80'
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          {icon}
          <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
          {meta ? (
            <span className={`truncate font-normal group-open/disclosure:hidden ${onDark ? 'text-[var(--label-on-dark)]' : 'text-muted-foreground'}`}>
              {meta}
            </span>
          ) : null}
        </span>
        <ChevronDown className="size-4 shrink-0 motion-safe:transition-transform group-open/disclosure:rotate-180" aria-hidden />
      </summary>
      {shouldMount(lazy, opened) && (
        <div className={`disclosure-body min-w-0 border-t p-3 motion-reduce:animate-none! ${border}`}>{children}</div>
      )}
    </details>
  );
}
