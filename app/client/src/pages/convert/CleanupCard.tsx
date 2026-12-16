import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router';
import {
  AlertDialog, AlertDialogDescription, AlertDialogHeader, AlertDialogTitle,
  AlertDialogTrigger, Button, Card, CardContent, Label,
} from '@databricks/appkit-ui/react';
import { ReviewDialogContent } from '../../components/JobTriggerDialog';
import { SectionHeader } from '../../components/SectionHeader';
import { TablePicker } from '../../components/TablePicker';
import { cleanupOption, pickerUtc } from '../../components/maintenance.pure';
import { TRIGGER_COPY } from '../../components/triggerCopy';
import { useActiveRuns } from '../../context/ActiveRunsProvider';
import { useCatalog } from '../../context/CatalogProvider';
import { useJobTrigger, type TriggerPhase } from '../../hooks/useJobTrigger';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { jobRunUrl } from '../../lib/readiness.pure';
import { CleanupBoundary, CleanupReview } from './CleanupReview';
import { CLEANUP_COPY as copy } from './cleanupCopy';
import { watchCleanupFocus } from './cleanupFocus';
import { readCleanupCandidates, type CleanupCandidate, type CleanupTrigger } from './cleanupReview.pure';

export function CleanupCard() {
  const { catalog, schema, user, workspaceHost, workspaceId, refreshToken } = useCatalog();
  const location = useLocation();
  const { phase, trigger, reset } = useJobTrigger();
  const { runs, isActive } = useActiveRuns();
  const blocked = runs.length > 0 || isActive('cleanup');
  const [revision, setRevision] = useState(0);
  const [table, setTable] = useState('');
  const refresh = useCallback(() => setRevision((v) => v + 1), []);
  const key = JSON.stringify([location.key, catalog, schema, user, workspaceHost, workspaceId, refreshToken, revision, blocked]);

  const submit: CleanupTrigger = (alias, params) => {
    setTable(params.full_name);
    return trigger(alias, params);
  };

  const picker = <Picker key={key} blocked={blocked} trigger={submit} refresh={refresh} />;
  return (
    <Card>
      <SectionHeader copy={copy.section} />
      <CardContent className="flex min-w-0 max-w-2xl flex-col gap-3 text-sm [overflow-wrap:anywhere] [&_.min-h-screen]:min-h-0">
        <p>{copy.bounds} {copy.gap}</p>
        {phase.status === 'idle' ? <>
          {revision ? <CleanupBoundary key={key}>{picker}</CleanupBoundary> : picker}
          <Button type="button" variant="outline" className="review-trigger self-start" onClick={refresh}>{copy.refresh}</Button>
        </> : (
          <Submission phase={phase} table={table} onRefresh={() => { refresh(); reset(); }} />
        )}
      </CardContent>
    </Card>
  );
}

function Picker({ blocked, trigger, refresh }: { blocked: boolean; trigger: CleanupTrigger; refresh: () => void }) {
  const query = useMigrationQuery('cleanup_candidates', {});
  const { data, loading, error, errorCode } = query;
  const read = useMemo(() => readCleanupCandidates({ data, loading, error, errorCode }), [data, loading, error, errorCode]);
  const [picked, select] = useState<CleanupCandidate | null>(null);
  const [open, setOpen] = useState(false);
  // The query only projects already-past deadlines. There is no future boundary
  // to schedule here. Re-read on return without invalidating other page reviews.
  useLayoutEffect(() => open ? undefined : watchCleanupFocus(() => {}, refresh), [open, refresh]);

  const rows = Array.isArray(read) ? read : [];
  const current = picked && rows.find((row) => row.full_name === picked.full_name);
  const selected = current && JSON.stringify(current) === JSON.stringify(picked) ? picked : null;
  if (picked && !selected) {
    select(null);
    setOpen(false);
  }
  return <>
    <Label htmlFor="cleanup-table">{copy.table}</Label>
    <TablePicker id="cleanup-table" value={selected?.full_name ?? ''} options={rows.map(cleanupOption)}
      loading={read === 'loading'} error={read === 'failed'} placeholder={copy.search} emptyLabel={copy.empty}
      onSelect={(option) => select(rows.find((row) => row.full_name === option?.full_name) ?? null)} />
    {read === 'failed' && <p role="alert">{copy.unavailable}</p>}
    {blocked && <p role="status">{TRIGGER_COPY.active} <Link to="/runs" className="underline">{TRIGGER_COPY.inspect}</Link></p>}
    {selected?.disposition === 'SKIP_PO' && <p role="status">
      {copy.skipped} {copy.checked}: {pickerUtc(selected.evaluated_at)}
    </p>}
    {selected?.disposition === 'ELIGIBLE' && !blocked && (
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogTrigger asChild><Button type="button" className="review-trigger self-start">{copy.review}</Button></AlertDialogTrigger>
        {open && <ReviewDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle tabIndex={-1}>{copy.title}</AlertDialogTitle>
            <AlertDialogDescription>{copy.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <CleanupReview key={JSON.stringify(selected)} selected={selected} trigger={trigger} />
        </ReviewDialogContent>}
      </AlertDialog>
    )}
  </>;
}

function Submission({ phase, table, onRefresh }: {
  phase: Exclude<TriggerPhase, { status: 'idle' }>; table: string; onRefresh: () => void;
}) {
  const { workspaceHost } = useCatalog();
  if (phase.status === 'submitting') return <p role="status">{copy.submitting}</p>;
  const uncertain = phase.status === 'error' && phase.message.startsWith(TRIGGER_COPY.uncertain);
  const runId = phase.status === 'error' ? undefined : phase.runId;
  const link = phase.status === 'error' ? undefined : phase.runPageUrl ?? jobRunUrl(workspaceHost, runId);
  return <>
    <div role="status" className="space-y-2">
      <p className="break-all font-mono">{table}</p>
      <p>{phase.status === 'success' ? `${TRIGGER_COPY.submitted}. ${TRIGGER_COPY.unverified}` : phase.message}</p>
      {runId && <p>{link ? <a href={link} target="_blank" rel="noreferrer" className="underline">
        {copy.run} {runId}
      </a> : <code>{runId}</code>}</p>}
      <p>{copy.inspect} <Link to="/runs" className="underline">{TRIGGER_COPY.inspect}</Link></p>
    </div>
    {!uncertain && <Button type="button" variant="outline" className="review-trigger self-start" onClick={onRefresh}>{copy.refresh}</Button>}
  </>;
}
