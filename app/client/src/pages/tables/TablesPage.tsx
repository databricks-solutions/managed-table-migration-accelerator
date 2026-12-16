import { useId, useState } from 'react';
import { Link } from 'react-router';
import { sql } from '@databricks/appkit-ui/js';
import { Button, Card, CardContent, Input, Skeleton } from '@databricks/appkit-ui/react';
import { IssueHighlight } from '../../components/IssueReturn';
import { SectionHeader } from '../../components/SectionHeader';
import { useIssueOrigin } from '../../hooks/useIssueOrigin';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { issueHref } from '../../lib/issueOrigin.pure';
import { BLOCKER_COPY, fillCopy, tableCount } from '../../lib/sectionCopy';
import { rollbackSelector } from '../convert/recoveryReview.pure';
import { TABLE_COPY } from './tableCopy';
import { lookupParams, readGroups, readLookup, readMembers, type Group } from './tableLookup.pure';

const { labels, hints, messages } = TABLE_COPY;
const link = 'underline underline-offset-4';
const name = 'select-text font-mono [overflow-wrap:anywhere]';
type Groups = { groups: Group[] | null };

// Keep failures local. The shared stale-schema surface offers a job launch, and
// a missing installation must never render as a successful zero-row lookup.
function settled(q: { loading: boolean; error: string | null; errorCode?: unknown; data: unknown }) {
  return q.loading === false && q.error === null && !q.errorCode ? q.data : null;
}

function Loading({ warehouse, inStatus = false }: { warehouse: unknown; inStatus?: boolean }) {
  return <div className="space-y-2 text-sm" role={inStatus ? undefined : 'status'}>
    {warehouse ? hints.warehouse : hints.loading}
    <Skeleton className="h-8 w-full" />
  </div>;
}

export function TablesPage() {
  const origin = useIssueOrigin();
  const q = useMigrationQuery('wave_plan_status', {});
  const groups = readGroups(settled(q));
  return (
    <div className="flex min-w-0 flex-col gap-6 text-sm [overflow-wrap:anywhere]">
      <Finder groups={groups} />
      <Card>
        <SectionHeader copy={TABLE_COPY.groups} actions={<Link className={link} to={issueHref('/blocked', origin)}>{labels.held}</Link>} />
        <CardContent>
          {q.loading ? <Loading warehouse={q.warehouseStatus} /> : !groups || !groups.length ? (
            <p role="status">{groups ? hints.empty : messages.groupsFailed}{' '}
              <Link className={link} to={issueHref('/overview', origin)}>{labels.overview}</Link>
            </p>
          ) : (
            <ul className="divide-y rounded-lg border">
              {groups.map((g) => <GroupItem key={JSON.stringify([g.plan_run_id, g.wave_id])} group={g} />)}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Finder({ groups }: Groups) {
  const [draft, setDraft] = useState('');
  const [submitted, setSubmitted] = useState<{ value: string; attempt: number } | null>(null);
  const invalid = !!submitted && !lookupParams(submitted.value);
  return (
    <Card>
      <CardContent className="space-y-3">
        <form className="space-y-2" onSubmit={(event) => {
          event.preventDefault();
          setSubmitted({ value: draft, attempt: (submitted?.attempt ?? 0) + 1 });
        }}>
          <label className="block text-base font-semibold" htmlFor="table-lookup">{hints.name}</label>
          <p id="table-help" className="text-muted-foreground">{hints.help}</p>
          <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
            <Input id="table-lookup" className="min-w-0 font-mono sm:flex-1" autoComplete="off" spellCheck={false}
              placeholder={hints.format} aria-invalid={invalid} aria-describedby={invalid ? 'table-error table-help' : 'table-help'}
              value={draft} onChange={(event) => {
                setDraft(event.currentTarget.value);
                setSubmitted(null);
              }} />
            <Button type="submit">{labels.find}</Button>
          </div>
        </form>
        <div role="status" aria-atomic="true">
          {submitted && <SubmittedLookup key={submitted.attempt} submitted={submitted.value} groups={groups} />}
        </div>
      </CardContent>
    </Card>
  );
}

/** Editing unmounts the query. Neither the URL nor a keystroke can submit a name. */
export function SubmittedLookup({ submitted, groups }: Groups & { submitted: string }) {
  const params = lookupParams(submitted);
  if (!params) return <p id="table-error">{hints.invalid}</p>;
  return <LookupResult key={params.target_full_name} params={params} groups={groups} />;
}

function LookupResult({ params, groups }: Groups & { params: NonNullable<ReturnType<typeof lookupParams>> }) {
  const saved = useIssueOrigin();
  const q = useMigrationQuery('preflight_scope', {
    target_full_name: sql.string(params.target_full_name),
    target_catalog: sql.string(params.target_catalog),
    target_schema: sql.string(params.target_schema),
    target_wave_id: sql.string(params.target_wave_id),
  });
  if (q.loading) return <Loading warehouse={q.warehouseStatus} inStatus />;
  const result = readLookup(params.target_full_name, settled(q), groups);
  if (result.kind !== 'found') {
    return <p>{messages[result.kind]}{' '}
      {result.kind === 'unavailable' ? <Link className={link} to={issueHref('/settings', saved)}>{labels.settings}</Link>
        : <Link className={link} to={issueHref('/overview', saved)}>{labels.overview}</Link>}
    </p>;
  }

  const { row, group, unplanned } = result;
  const origin = { plan: group?.plan_run_id, wave: group?.wave_id, table: row.full_name };
  const held = row.state !== 'DROPPED' && row.state !== 'CONVERTED_EXTERNAL'
    && (row.eligibility === 'BLOCKED' || row.eligibility === 'NEEDS_REVIEW');
  const issues = row.blockers?.split(',').map((code) => code.trim()).filter(Boolean) ?? [];
  const historical = (row.state === 'CONVERTED' || row.state === 'VALIDATED') && row.operation_id === null
    && rollbackSelector({ full_name: row.full_name });
  return (
    <div className="space-y-2 border-t pt-3">
      <p className={name}>{row.full_name}</p>
      <TableState row={row} />
      {held && <p>{hints.held}</p>}
      {issues.length ? <p>{labels.issues}: {issues.map((code) => {
        const title = BLOCKER_COPY[code]?.title;
        return title ? `${title} (${code})` : code;
      }).join(', ')}</p> : <p>{hints.noIssues}</p>}
      {group ? <>
        <p>{labels.group}: <span className={name}>{group.wave_id}</span> · {tableCount(group.size)}</p>
        {group.size > 1 && <p>{group.size === 2 ? hints.sibling : fillCopy(hints.siblings, { n: group.size - 1 })}</p>}
        {row.producer_evidence_ok !== true && <p>{hints.incomplete}</p>}
      </> : <p>{unplanned ? hints.unplanned : hints.stale}</p>}
      {!unplanned && group?.size !== 1 && <p>{messages.scope}</p>}
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {group && <GroupLink group={group} table={row.full_name} />}
        {!group && !unplanned && <Link className={link} to="/waves">{labels.plan}</Link>}
        {held && <Link className={link} to={issueHref('/blocked', origin)}>{labels.attention}</Link>}
        {!held && (issues.length > 0 || row.state === 'BLOCKED') && <Link className={link} to={issueHref('/runbook', origin)}>{labels.runbook}</Link>}
        <Link className={link} to={issueHref('/runs', origin)}>{labels.activity}</Link>
      </div>
      {historical && <p><Link className={link} to={issueHref('/convert', origin)}>
        {labels.rollback}</Link>{' '}{messages.historical}</p>}
    </div>
  );
}

function TableState({ row }: { row: { state: string; eligibility: string | null; operation_id: string | null } }) {
  return <>
    <p>{labels.state}: {row.state} · {labels.assessment}: {row.eligibility ?? labels.unknown}</p>
    {row.state === 'DROPPED' && <p>{hints.dropped}</p>}
    {row.state === 'CONVERTED_EXTERNAL' && <p>{hints.outside}</p>}
    {row.state === 'VALIDATED' && <p>{messages.validated}</p>}
    {(row.operation_id !== null || row.state === 'CONVERTING' || row.state === 'ROLLING_BACK') && <p>{messages.pending}</p>}
  </>;
}

function GroupLink({ group, table }: { group: Group; table?: string }) {
  const query = new URLSearchParams({ plan: group.plan_run_id, wave: group.wave_id });
  return <Link className={link} to={issueHref(`/waves?${query}`, { table })}>{labels.review} {group.wave_id}</Link>;
}

function GroupItem({ group }: { group: Group }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li className="min-w-0 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className={name}>{group.group_key} · {group.wave_id}</p>
          <p className="text-muted-foreground">{group.bucket} · {tableCount(group.size)}
            {group.dropped > 0 && ` · ${fillCopy(hints.countDropped, { n: group.dropped })}`}
          </p>
        </div>
        {group.stale ? <p>{hints.stale} <Link className={link} to="/waves">{labels.plan}</Link></p> : (
          <button type="button" className="rounded-md border px-3 py-2 hover:bg-muted focus-visible:ring-2"
            aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
            {open ? labels.collapse : labels.expand}<span className="sr-only"> {group.wave_id}</span>
          </button>
        )}
      </div>
      <div id={id} hidden={!open}>
        {open && !group.stale && <ExpandedMembers group={group} />}
      </div>
    </li>
  );
}

export function ExpandedMembers({ group }: { group: Group }) {
  const { table } = useIssueOrigin();
  const q = useMigrationQuery('wave_members', { wave_id: sql.string(group.wave_id) });
  if (q.loading) return <Loading warehouse={q.warehouseStatus} />;
  const members = readMembers(group, settled(q));
  if (!members) return <p role="status">{messages.membersFailed}{' '}
    <Link className={link} to="/waves">{labels.plan}</Link></p>;
  const highlight = members.some((row) => row.full_name === table) ? table : undefined;
  const origin = { plan: group.plan_run_id, wave: group.wave_id, table: highlight };
  return (
    <div className="mt-3 min-w-0 space-y-2 [overflow-wrap:anywhere]">
      <p role="status" className="sr-only">{tableCount(members.length)} · {group.wave_id}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        <GroupLink group={group} table={highlight} />
        <Link className={link} to={issueHref('/runs', origin)}>{labels.activity}</Link>
      </div>
      <ul className="divide-y rounded-md bg-muted/40">
        {members.map((row) => (
          <li key={row.full_name} className="grid min-w-0 grid-cols-1 gap-1 p-3 lg:grid-cols-2">
            <span className={name}>{row.full_name === highlight ? <IssueHighlight>{row.full_name}</IssueHighlight> : row.full_name}</span>
            <div><TableState row={row} /></div>
          </li>
        ))}
      </ul>
    </div>
  );
}
