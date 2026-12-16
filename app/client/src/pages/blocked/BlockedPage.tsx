import { useId, useState, type ReactNode } from 'react';
import { sql } from '@databricks/appkit-ui/js';
import { Button, Card, CardContent, Skeleton } from '@databricks/appkit-ui/react';
import { RefreshCw } from 'lucide-react';
import { useCatalog } from '../../context/CatalogProvider';
import { useIssueOrigin } from '../../hooks/useIssueOrigin';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { CopyableName } from '../../components/CopyableName';
import { PagedTable } from '../../components/PagedTable';
import { SectionHeader } from '../../components/SectionHeader';
import { LABEL_COPY, SECTION_COPY } from '../../lib/sectionCopy';
import { readGroups, readMembers, type Group } from '../tables/tableLookup.pure';
import { linkedFirst } from '../workstreams/workstreamActions.pure';
import {
  actionIssue, blockerCode, blockerIssue, discoveryGuidance, heldTableCount, ledgerIssues,
  matchedDetails, memberIssues, permissionIssue, planIssues, publishedIssues, type Issue, type Row,
} from './attention.pure';
import { ATTENTION_COPY } from './attentionCopy';
import { blockedSections, tablesLabel, type BlockedRowLike } from './blockedGroups.pure';
import { Affected, IssueDetail, IssueLinks, IssueList } from './IssueList';

const { sections, labels, messages, guides } = ATTENTION_COPY;
type Read<T extends Row = Row> = {
  data: T[] | null | undefined; loading: boolean; error: string | null; errorCode?: unknown; warehouseStatus?: unknown;
};
type Held = BlockedRowLike & Row;

// Never count cached rows during a refresh or failure. Each read fails independently:
// a missing plan must not hide a workload record or an outstanding action.
function loaded<T extends Row>(q: Read<T>) {
  return q.loading === false && q.error === null && !q.errorCode && Array.isArray(q.data)
    && q.data.every((r) => r && typeof r === 'object' && !Array.isArray(r)) ? q.data : null;
}

function ReadStatus({ query, source }: { query: Read; source: string }) {
  const origin = useIssueOrigin();
  if (loaded(query)) return null;
  if (query.loading) return <div role="status" className="space-y-2 text-muted-foreground">
    {source} · {query.warehouseStatus ? labels.warehouse : labels.loading}
    <Skeleton className="h-8 w-full" />
  </div>;
  return <div role="status" className="space-y-2 rounded-lg border border-[var(--warning-border)] p-3">
    <p><strong>{source}</strong> · {messages.failed}</p>
    <IssueLinks paths={['/settings', '/runs']} origin={origin} />
  </div>;
}

function Panel({ section, actions, children }: { section: keyof typeof sections; actions?: ReactNode; children: ReactNode }) {
  return <section id={`attention-${section}`} aria-label={sections[section].title} className="min-w-0 scroll-mt-20">
    <Card>
      <SectionHeader copy={sections[section]} actions={actions} />
      <CardContent className="min-w-0 space-y-3">{children}</CardContent>
    </Card>
  </section>;
}

/** All top-level reads are estate-wide. Display context never binds a query or a launch. */
export function BlockedPage() {
  const origin = useIssueOrigin();
  const { bumpRefresh } = useCatalog();
  const [flat, setFlat] = useState(false);
  const heldQ = useMigrationQuery('blocked_and_review', {});
  const wavesQ = useMigrationQuery('wave_plan_status', {});
  const publicationQ = useMigrationQuery('migration_next_actions', {});
  const queueQ = useMigrationQuery('action_queue_open', {});
  const ledgerQ = useMigrationQuery('freeze_ledger_open', {});
  const gatesQ = useMigrationQuery('wave_gate_latest', {});
  const deferredQ = useMigrationQuery('action_queue_deferred_for_wave', {
    plan_run_id: sql.string(''), wave_id: sql.string(''), batch_id: sql.string(''),
  });
  const authorityQ = useMigrationQuery('convert_authority_for_plan', {
    plan_run_id: sql.string(''), wave_id: sql.string(''), batch_id: sql.string(''), blocked_only: sql.string('true'),
  });
  const held = loaded(heldQ);
  const waves = loaded(wavesQ);
  const groups = readGroups(waves);
  const publications = loaded(publicationQ);
  const published = publications ? publishedIssues(publications, groups?.[0]?.plan_run_id) : [];
  const previous = published.some((item) => item.previous);
  const { problems, separate, advisories } = planIssues(groups ?? [], waves ?? [], loaded(gatesQ) ?? []);
  const actions = loaded(queueQ)?.map((row) => ({ ...actionIssue(row), previous })) ?? [];
  const ledger = ledgerIssues(loaded(ledgerQ) ?? []);
  const permissions = loaded(authorityQ)?.map(permissionIssue) ?? [];
  const deferred = loaded(deferredQ)?.map(actionIssue) ?? [];
  const observations = [...published, ...ledger, ...actions, ...deferred, ...permissions, ...separate, ...advisories];
  const plan = observations.filter((i) => i.section === 'plan');
  const required = observations.filter((i) => i.section === 'required');
  const advice = observations.filter((i) => i.section === 'advisory');

  return (
    <div className="min-w-0 space-y-5 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav aria-label={labels.jump} className="flex flex-wrap gap-x-4 gap-y-2">
          {Object.entries(sections).map(([id, copy]) => <a key={id} className="font-medium underline underline-offset-4"
            href={`#attention-${id}`}>{copy.title}</a>)}
        </nav>
        <Button variant="outline" size="sm" onClick={bumpRefresh}>
          <RefreshCw className="size-4" aria-hidden />{labels.refresh}
        </Button>
      </div>
      <p className="text-muted-foreground">{messages.scope} {messages.stale}</p>
      <ReadStatus query={publicationQ} source={labels.published} />
      <Panel section="held" actions={held?.length ? (
        <Button variant="outline" size="sm" aria-pressed={flat} onClick={() => setFlat(!flat)}>
          {flat ? LABEL_COPY.groupByReason : LABEL_COPY.showAsTable}
        </Button>
      ) : null}>
        <ReadStatus query={heldQ} source={labels.held} />
        <IssueList items={published.filter((i) => i.section === 'held')} origin={origin} />
        {held && (held.length ? <AssessmentHolds rows={held} flat={flat} previous={previous} /> : <p>{messages.heldEmpty}</p>)}
        <p className="text-xs text-muted-foreground">{messages.scopeReview}</p>
        <IssueLinks paths={['/coverage', '/waves']} origin={origin} />
      </Panel>
      <Panel section="plan">
        <ReadStatus query={wavesQ} source={labels.wave} />
        <ReadStatus query={gatesQ} source={labels.gate} />
        <IssueList items={plan} origin={origin} />
        {waves && !groups && <p role="status">{messages.membersFailed}</p>}
        {groups?.length === 0 && <p>{messages.noPlan}</p>}
        {!!groups?.length && !problems.length && !plan.length && loaded(gatesQ) && publications && <p>{messages.planEmpty}</p>}
        {problems.map(({ group, items }) => <GroupIssues key={JSON.stringify([group.plan_run_id, group.wave_id])}
          group={group} items={items} />)}
        <IssueLinks paths={['/waves', '/runs']} origin={origin} />
      </Panel>
      <Panel section="required">
        <ReadStatus query={ledgerQ} source={labels.workload} />
        <ReadStatus query={queueQ} source={labels.queue} />
        <ReadStatus query={authorityQ} source={labels.authority} />
        {!required.length && publications && loaded(queueQ) && loaded(ledgerQ) && loaded(authorityQ)
          && <p>{messages.requiredEmpty}</p>}
        <IssueList items={required} origin={origin} />
        <IssueLinks paths={['/freeze', '/runbook']} origin={origin} />
      </Panel>
      <Panel section="advisory">
        <ReadStatus query={deferredQ} source={labels.deferred} />
        {!advice.length && loaded(deferredQ) && loaded(queueQ) && loaded(ledgerQ) && groups && loaded(gatesQ)
          && <p>{messages.advisoryEmpty}</p>}
        <IssueList items={advice} origin={origin} />
        <IssueLinks paths={['/workstreams', '/runbook']} origin={origin} />
      </Panel>
    </div>
  );
}

type HeldProps = { rows: Held[]; flat: boolean; previous?: boolean };

function AssessmentHolds(props: HeldProps) {
  if (props.rows.some((r) => blockerCode(r).startsWith('path_'))) return <PathHolds {...props} />;
  return <HeldTables {...props} />;
}

function PathHolds(props: HeldProps) {
  const q = useMigrationQuery('table_manifest_flagged', { workstream: 'path_access' });
  return <>
    <ReadStatus query={q} source={labels.path} />
    <HeldTables {...props} scans={new Map(loaded(q)?.map((row) => [row.full_name, row]))} />
  </>;
}

export function HeldTables({ rows, flat, previous, scans }: HeldProps & { scans?: Map<string, Row> }) {
  const origin = useIssueOrigin();
  const sorted = linkedFirst(rows, origin.table);
  const project = (r: Held) => ({ ...blockerIssue(r, r.full_name ? scans?.get(r.full_name) : undefined), previous });
  const copy = SECTION_COPY.blocked;
  const sectionCopy = { BLOCKED: copy.blockedSection, NEEDS_REVIEW: copy.reviewSection };
  return <>
    <p role="status" className="font-medium tabular-nums">{tablesLabel(heldTableCount(rows))}</p>
    {rows.some((r) => typeof r.full_name !== 'string' || !r.full_name.trim()) && <p>{messages.missingName}</p>}
    {flat ? <PagedTable
      key={origin.table}
      rows={sorted.map(project)}
      getRowKey={(r, i) => `${r.key}:${i}`}
      columns={[
        { key: 'scope', header: labels.affected, className: 'align-top whitespace-normal',
          render: (item) => <Affected item={item} origin={origin} /> },
        { key: 'issue', header: labels.why, className: 'align-top whitespace-normal',
          render: (item) => <IssueDetail item={item} origin={origin} /> },
      ]}
      renderCard={(item) => <div className="space-y-2 rounded-lg border p-3">
        <Affected item={item} origin={origin} /><IssueDetail item={item} origin={origin} />
      </div>}
    /> : blockedSections(sorted).map((section) => (
      <section key={section.eligibility} data-section={section.eligibility} className="space-y-2">
        <h3 className="font-medium">
          {sectionCopy[section.eligibility].title} · {tablesLabel(section.tables)}
        </h3>
        {section.groups.length === 0 && <p className="text-xs text-muted-foreground">
          {section.eligibility === 'BLOCKED' ? copy.noneBlocked.subtitle : copy.noneReview.subtitle}
        </p>}
        {section.groups.map((group) => (
          <details key={group.code} data-layer={`blocked-${group.code}`} className="rounded-lg border"
            open={group.autoOpen || group.rows.some((r) => r.full_name === origin.table) || undefined}>
            <summary className="cursor-pointer px-3 py-2 font-medium">
              {group.title} · {tablesLabel(group.tables)}
            </summary>
            <div className="px-3 pb-3">
              <IssueList items={group.rows.map(project)} origin={origin} />
            </div>
          </details>
        ))}
      </section>
    ))}
  </>;
}

function GroupIssues({ group, items }: { group: Group; items: Issue[] }) {
  const origin = useIssueOrigin();
  const [open, setOpen] = useState(false);
  const id = useId();
  return <section className="space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">{group.group_key} · <code>{group.wave_id}</code> · {tablesLabel(group.size)}</h3>
      {!group.stale && <Button variant="outline" size="sm" aria-expanded={open} aria-controls={id}
        onClick={() => setOpen(!open)}>
        {open ? labels.collapse : labels.expand}<span className="sr-only"> {group.wave_id}</span>
      </Button>}
    </div>
    <IssueList items={items} origin={origin} group={group} />
    <div id={id} hidden={!open}>{open && !group.stale && <MemberIssues group={group} />}</div>
  </section>;
}

/** These markers come exclusively from a successfully read, expanded group.
 * A missing detail read cannot erase the original operation owner. */
export function MemberIssues({ group }: { group: Group }) {
  const origin = useIssueOrigin();
  const q = useMigrationQuery('wave_members', { wave_id: sql.string(group.wave_id) });
  const detailsQ = useMigrationQuery('preflight_scope', {
    target_wave_id: sql.string(group.wave_id), target_catalog: sql.string(''),
    target_schema: sql.string(''), target_full_name: sql.string(''),
  });
  const raw = loaded(q);
  const members = readMembers(group, raw);
  if (!raw) return <ReadStatus query={q} source={labels.member} />;
  if (!members) return <p role="status">{messages.membersFailed}</p>;
  const details = matchedDetails(group, raw, loaded(detailsQ));
  const issues = raw.flatMap((row) => memberIssues(row, details?.get(row.full_name)));
  const incomplete = details && [...details.values()].some((r) => r.producer_evidence_ok !== true);
  const guidance = incomplete && discoveryGuidance(members);
  const advice = issues.filter((item) => item.section === 'advisory');
  return <div className="space-y-3 rounded-lg bg-muted/30 p-3">
    <ReadStatus query={detailsQ} source={labels.evidence} />
    {!details && loaded(detailsQ) && <p role="status">{messages.membersFailed}</p>}
    {guidance && <div className="space-y-2">
      <strong>{guides.unknown.title}</strong>
      <p>{messages.partial}</p>
      {guidance.assessment && <p>{guides.discovery.remedy} {guides.discovery.verify}</p>}
      {guidance.owner && <p>{guides.historical.remedy} {guides.historical.verify}</p>}
      {guidance.operation && <p>{guides.recovery.remedy} {guides.recovery.verify}</p>}
      <IssueLinks paths={['/runs', ...guidance.assessment ? ['/coverage'] : [],
        ...guidance.owner ? ['/runbook'] : [], ...guidance.operation ? ['/convert'] : []]} origin={origin} group={group} />
    </div>}
    <IssueList items={issues.filter((item) => item.section === 'plan')} origin={origin} group={group} />
    {advice.length > 0 && <>
      <h4 className="font-medium">{labels.advice}</h4>
      <IssueList items={advice} origin={origin} group={group} />
    </>}
    {details && !incomplete && !issues.length && <p>{messages.inspected}</p>}
    <details>
      <summary className="cursor-pointer">{labels.member} · {tablesLabel(members.length)}</summary>
      <ul className="mt-2 divide-y">
        {linkedFirst(members, origin.table).map((member) => <li key={member.full_name} className="py-2">
          {member.full_name === origin.table && <strong>{labels.highlight} · </strong>}
          <CopyableName value={member.full_name} /> · {member.state}
        </li>)}
      </ul>
    </details>
  </div>;
}
