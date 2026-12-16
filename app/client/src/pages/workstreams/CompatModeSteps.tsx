import { ArrowRight, ExternalLink, Search, TriangleAlert } from 'lucide-react';
import { Card, CardContent } from '@databricks/appkit-ui/react';
import { SECTION_COPY } from '../../lib/sectionCopy';
import {
  COMPAT_MODE_DOC_URL,
  CREDENTIAL_VENDING_DOC_URL,
  CROSS_ENGINE_ABAC_DOC_URL,
  EXTERNAL_ACCESS_ADMIN_DOC_URL,
  ICEBERG_REST_DOC_URL,
  OPEN_APIS_DOC_URL,
  UNITY_REST_DOC_URL,
} from '../../lib/compatOpenApis.pure';

/**
 * CompatModeSteps — the Find -> open APIs -> Compatibility Mode teaching rail at the top of the
 * External readers workstream. STATIC by design: a live "done" pip would imply a table is
 * settled, but the app has no per-table reflection of either path (see compatProgress.pure), so
 * completion is never provable here. The honest live numbers are the progress line below the rail.
 * Prepare readers before conversion. The fallback applies only to eligible managed tables.
 */
type Link = { href: string; label: string };
const STEPS: { mark: string | null; title: string; body: string; links: Link[] }[] = [
  {
    mark: null,
    title: 'Find the tables',
    body: 'Check these signals with external reader teams before the window. Reads by storage path stop at conversion. Reader advice is not approval to convert.',
    links: [],
  },
  {
    mark: '1',
    title: 'Preferred: UC open APIs',
    body: 'Move readers before the window: Unity REST for Delta, Iceberg REST for Iceberg. Ask a metastore admin to enable external data access and arrange EXTERNAL USE SCHEMA for each reader (not included in ALL PRIVILEGES). Credential vending does not cover OpenSharing. Mark Compatibility Mode not needed only after confirming all readers use the open APIs.',
    links: [
      { href: OPEN_APIS_DOC_URL, label: 'UC open APIs overview' },
      { href: UNITY_REST_DOC_URL, label: 'Unity REST (Delta clients)' },
      { href: ICEBERG_REST_DOC_URL, label: 'Iceberg REST (Iceberg clients)' },
      { href: EXTERNAL_ACCESS_ADMIN_DOC_URL, label: 'Enable external data access' },
      { href: CREDENTIAL_VENDING_DOC_URL, label: 'Credential vending limits' },
      { href: CROSS_ENGINE_ABAC_DOC_URL, label: 'Cross-engine ABAC (row filters, column masks)' },
    ],
  },
  {
    mark: '2',
    title: 'Fallback: Compatibility Mode',
    body: 'Only for readers that cannot use open APIs. After conversion, eligible managed tables can provide a read-only copy. Choose a distinct empty path under a registered external location. The job refuses a path shared by more than one table. The path must not have served another table in Compatibility Mode in the last 7 days. Check CREATE EXTERNAL TABLE permission there. Neither Compatibility Mode nor credential vending serves row filters or column masks. For those tables, review cross-engine ABAC after conversion.',
    links: [{ href: COMPAT_MODE_DOC_URL, label: 'About Compatibility Mode' }],
  },
];

export function CompatModeSteps() {
  const before = SECTION_COPY.workstreams.compatBeforeConvert;
  return (
    <Card>
      <div className="mx-4 mt-4 flex items-start gap-2 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-xs text-[var(--warning-foreground)]">
        <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span className="flex flex-col gap-0.5">
          <span className="font-semibold">{before.title}</span>
          <span>
            {before.subtitle} {before.detail}
          </span>
        </span>
      </div>
      <CardContent className="flex flex-col gap-4 py-4 sm:flex-row sm:items-start">
        {STEPS.map((s, i) => (
          <div key={s.title} className="flex flex-1 items-start gap-3">
            <div className="flex flex-col gap-1">
              <span className="flex items-center gap-2">
                <span className="flex size-6 items-center justify-center rounded-full border border-[var(--brand)] text-xs font-semibold text-[var(--brand)]">
                  {s.mark ?? <Search className="size-3" aria-hidden />}
                </span>
                <span className="text-sm font-medium text-foreground">{s.title}</span>
              </span>
              <p className="text-xs text-muted-foreground">{s.body}</p>
              {s.links.map((l) => (
                <a
                  key={l.href}
                  href={l.href}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex w-fit items-center gap-1 text-xs text-[var(--brand)] hover:underline"
                >
                  {l.label}
                  <ExternalLink className="h-3 w-3" aria-hidden />
                </a>
              ))}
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
