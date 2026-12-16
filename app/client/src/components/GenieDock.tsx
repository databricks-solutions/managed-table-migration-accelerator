import {
  GenieChat, Badge, Button, Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger,
} from '@databricks/appkit-ui/react';
import { Sparkles, Lock, Info } from 'lucide-react';
import { useCatalog } from '../context/CatalogProvider';
import { SectionHeader } from './SectionHeader';
import { LABEL_COPY, SECTION_COPY } from '../lib/sectionCopy';

/**
 * GenieDock — the header button opens a right-hand drawer on every route.
 * Genie is READ-ONLY: it answers
 * from the control views and cannot trigger a job or change a table — the panel says so.
 *
 * The `genie()` plugin is always registered and looks the space up per request
 * (server/config/genieSpace.ts); `/api/config` reports `genieAvailable` live. This component
 * mounts AppKit's <GenieChat> when a space exists, and otherwise says to run the installer,
 * re-reading the config each time the panel opens so a space created meanwhile comes online.
 *
 * Suggested questions are STATIC client content (per spec) — informational prompts the
 * operator can type; the chat owns its own input, so we don't inject them programmatically.
 */

const SUGGESTED_QUESTIONS = [
  'Which waves are blocked, and why?',
  'How many external tables are left to convert?',
  'What is the next wave to convert?',
  'Which tables have open pre-convert actions?',
];

export function GenieDock() {
  const { genieAvailable, refreshConfig } = useCatalog();

  return (
    <Sheet onOpenChange={(open) => { if (open && !genieAvailable) void refreshConfig(); }}>
      <SheetTrigger asChild>
        <Button type="button" variant="ghost" size="sm" aria-label={LABEL_COPY.askGenie} title={LABEL_COPY.askGenie}>
          <Sparkles className="size-4" aria-hidden />
          <span className="hidden lg:inline">{LABEL_COPY.askGenie}</span>
        </Button>
      </SheetTrigger>
      <SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-md motion-reduce:animate-none!">
        <SheetHeader className="border-b pr-12">
          <SheetTitle className="flex flex-wrap items-center gap-2">
            Genie
            <Badge variant="outline" className="gap-1 text-xs">
              <Lock className="size-3" aria-hidden /> Read-only
            </Badge>
          </SheetTitle>
          <SheetDescription>
            Answers from the control views and shows the SQL it ran. It cannot trigger a job
            or change a table.
          </SheetDescription>
        </SheetHeader>
        <div className="flex min-h-64 flex-1 flex-col">
          {genieAvailable ? <GenieLive /> : <GenieUnavailable />}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function GenieLive() {
  return (
    <>
      <div className="border-b border-border px-4 py-3">
        <SectionHeader copy={SECTION_COPY.shared.genieTry} variant="label" className="text-[10px] tracking-[0.1em]" />
        <div className="mt-2 flex flex-wrap gap-1.5">
          {SUGGESTED_QUESTIONS.map((q) => (
            <span
              key={q}
              className="rounded-full border border-border bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground"
            >
              {q}
            </span>
          ))}
        </div>
      </div>
      <div className="min-h-0 flex-1">
        <GenieChat
          alias="default"
          className="h-full"
          placeholder="Ask about the migration estate…"
        />
      </div>
    </>
  );
}

function GenieUnavailable() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <div className="flex size-10 items-center justify-center rounded-full bg-muted">
        <Info className="size-5 text-muted-foreground" aria-hidden />
      </div>
      <p className="text-sm font-medium text-foreground">Genie isn&rsquo;t set up yet</p>
      <p className="max-w-xs text-xs text-muted-foreground">
        Run the installer first. It creates the Genie space over the control tables. Genie comes
        online here when it finishes, with no redeploy.
      </p>
    </div>
  );
}
