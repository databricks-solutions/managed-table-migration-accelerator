import { ArrowRight, ExternalLink } from 'lucide-react';
import { Card, CardContent } from '@databricks/appkit-ui/react';
import { PATH_REDIRECT_DOC_URL, PATH_REDIRECT_READ_DBR, PATH_REDIRECT_WRITE_DBR } from './pathAccessProgress.pure';

/**
 * PathAccessSteps — the Locate -> Fix -> Verify teaching rail at the top of the Path-based access
 * workstream. STATIC by design: a live "done" pip would imply a table is cleared, but an unscanned
 * table also has zero locations, so completion is never provable here (see pathAccessProgress.pure).
 * The honest live numbers are the progress line below the rail.
 */
const STEPS: { n: number; title: string; body: string; link?: { href: string; label: string } }[] = [
  {
    n: 1,
    title: 'Locate',
    body: 'Scan accessible code for reads and writes by storage path. Check any gaps with the teams that own the workloads.',
  },
  {
    n: 2,
    title: 'Fix',
    body:
      'Use the table name (catalog.schema.table). The app never edits code. ' +
      `Redirect requires explicit opt-in and verified Databricks consumers only: ${PATH_REDIRECT_READ_DBR}+ for reads, ${PATH_REDIRECT_WRITE_DBR}+ for writes, or confirmed serverless. ` +
      'It adds latency and keeps the old log live. External or unknown consumers are not eligible.',
    link: { href: PATH_REDIRECT_DOC_URL, label: 'About path-based redirect' },
  },
  {
    n: 3,
    title: 'Verify',
    body:
      'Scan again. The scan must read every previously located source without finding the path. Zero matches alone do not prove a fix. ' +
      'External tools cannot be verified this way. Check for path use throughout the 90-day lineage window.',
  },
];

export function PathAccessSteps() {
  return (
    <Card>
      <CardContent className="flex flex-col gap-4 py-4 sm:flex-row sm:items-start">
        {STEPS.map((s, i) => (
          <div key={s.n} className="flex flex-1 items-start gap-3">
            <div className="flex flex-col gap-1">
              <span className="flex items-center gap-2">
                <span className="flex size-6 items-center justify-center rounded-full border border-[var(--brand)] text-xs font-semibold text-[var(--brand)]">
                  {s.n}
                </span>
                <span className="text-sm font-medium text-foreground">{s.title}</span>
              </span>
              <p className="text-xs text-muted-foreground">{s.body}</p>
              {s.link ? (
                <a
                  href={s.link.href}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex w-fit items-center gap-1 text-xs text-[var(--brand)] hover:underline"
                >
                  {s.link.label}
                  <ExternalLink className="h-3 w-3" aria-hidden />
                </a>
              ) : null}
            </div>
            {i < STEPS.length - 1 ? (
              <ArrowRight
                className="mt-1 hidden size-4 shrink-0 text-muted-foreground sm:block"
                aria-hidden
              />
            ) : null}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
