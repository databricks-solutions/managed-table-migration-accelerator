import { useState } from 'react';
import { Link } from 'react-router';
import { Button } from '@databricks/appkit-ui/react';
import { CopyableName } from '../../components/CopyableName';
import { issueHref, type IssueOrigin } from '../../lib/issueOrigin.pure';
import { WORKSTREAM_COPY } from '../../lib/sectionCopy';
import type { Group } from '../tables/tableLookup.pure';
import { ATTENTION_COPY } from './attentionCopy';
import type { Issue } from './attention.pure';

const { labels, messages } = ATTENTION_COPY;
const linkNames = new Map([
  ...Object.entries(ATTENTION_COPY.links),
  ...Object.entries(WORKSTREAM_COPY).map(([key, copy]): [string, string] => [`/workstreams/${key}`, copy.title]),
]);

export function IssueLinks({ paths, origin, group }: { paths: string[]; origin: IssueOrigin; group?: Group }) {
  // Carry the actual origin through every hop. A group discovered here can become the
  // return destination only when there was no incoming selection, never from an action pin.
  const from = !origin.plan && !origin.wave && !origin.focus && group && !group.stale
    ? { ...origin, plan: group.plan_run_id, wave: group.wave_id } : origin;
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
      {paths.map((path) => {
        const to = path === '/waves' && group && !group.stale
          ? `/waves?${new URLSearchParams({ plan: group.plan_run_id, wave: group.wave_id })}` : path;
        return <Link key={path} className="font-medium underline underline-offset-4" to={issueHref(to, from)}>
          {linkNames.get(path)}
        </Link>;
      })}
    </div>
  );
}

export function Affected({ item, origin }: { item: Issue; origin: IssueOrigin }) {
  const linked = item.table && item.table === origin.table;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
      {linked && <span className="rounded bg-[var(--info-bg)] px-2 py-1 font-semibold text-[var(--info-foreground)]">
        {labels.highlight}
      </span>}
      {item.schema && <span>{labels.schema}</span>}
      {item.table || item.schema ? <CopyableName value={item.scope} /> : <span>{item.scope}</span>}
      {item.target && <span>{labels.target}: <code>{item.target}</code></span>}
    </div>
  );
}

export function IssueDetail({ item, origin, group }: { item: Issue; origin: IssueOrigin; group?: Group }) {
  const { title, code, remedy, verify, evidence, routes } = item;
  return (
    <div className="min-w-0 space-y-2 text-sm whitespace-normal [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <strong className="font-semibold">{title}</strong>
        {item.manual && <strong>{labels.manual}</strong>}
        <span className="text-xs text-muted-foreground">{labels[item.source]} · <code>{code}</code></span>
        {item.previous && <span className="text-xs font-medium">{labels.previous}</span>}
      </div>
      <p>{remedy}</p>
      {item.manual && <p>{messages.manual}</p>}
      {item.operation && <p>{labels.operation}: <CopyableName value={item.operation} /></p>}
      <IssueLinks paths={routes} origin={item.table ? { ...origin, table: item.table } : origin} group={group} />
      <details>
        <summary className="cursor-pointer text-xs font-medium text-muted-foreground">{labels.details}</summary>
        <dl className="mt-2 grid min-w-0 gap-x-4 gap-y-2 rounded-lg bg-muted/50 p-3 text-xs sm:grid-cols-[auto_minmax(0,1fr)]">
          <dt className="font-medium">{labels.owner}</dt><dd>{item.owner ?? labels.unknown}</dd>
          {item.assignee && <><dt className="font-medium">{labels.assignee}</dt><dd>{item.assignee}</dd></>}
          <dt className="font-medium">{labels.evidence}</dt>
          <dd className="select-text whitespace-pre-wrap">{evidence.join(' · ') || labels.missing}</dd>
          {item.instructions.length > 0 && <>
            <dt className="font-medium">{labels.instructions}</dt>
            <dd className="min-w-0 space-y-2">
              {item.source === 'authority' && <p>{messages.ask}</p>}
              {Array.from(new Set(item.instructions), (value) =>
                <div key={value}><CopyableName className="font-mono whitespace-pre-wrap" value={value} /></div>)}
            </dd>
          </>}
          <dt className="font-medium">{labels.verify}</dt><dd>{verify}</dd>
        </dl>
      </details>
    </div>
  );
}

/** Paginate the records already loaded, keeping a linked table on the first page.
 * Repeated/contradictory records stay visible even when the logical key is identical. */
export function IssueList({ items, origin, group }: { items: Issue[]; origin: IssueOrigin; group?: Group }) {
  const [limit, setLimit] = useState(10);
  if (!items.length) return null;
  // A linked table can have many actions. Keep the complete publication above those details.
  const published = items.filter((i) => i.source === 'published');
  const records = items.filter((i) => i.source !== 'published');
  const rows = origin.table ? [...records.filter((i) => i.table === origin.table),
    ...records.filter((i) => i.table !== origin.table)] : records;
  const seen = new Map<string, number>();
  return (
    <ul className="divide-y rounded-lg border">
      {[...published, ...rows.slice(0, limit)].map((item) => {
        const occurrence = seen.get(item.key) ?? 0;
        seen.set(item.key, occurrence + 1);
        return <li key={`${item.key}:${occurrence}`}
          className="grid min-w-0 items-start gap-2 p-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]">
          <Affected item={item} origin={origin} />
          <IssueDetail item={item} origin={origin} group={group} />
        </li>;
      })}
      {rows.length > limit && <li className="p-2">
        <Button variant="outline" size="sm" onClick={() => setLimit((n) => n + 10)}>
          {labels.more} ({rows.length - limit})
        </Button>
      </li>}
    </ul>
  );
}
