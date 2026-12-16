import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { AlertDialogCancel, AlertDialogFooter, type QueryRegistry } from '@databricks/appkit-ui/react';
import { sql } from '@databricks/appkit-ui/js';
import { CatalogProvider, useCatalog } from '../context/CatalogProvider';
import { useMigrationQuery, type PageParams } from '../hooks/useMigrationQuery';
import { finishScope } from '../lib/finishScope.pure';
import { whatPausesKindLabel } from '../pages/overview/freezeCard.pure';
import { restartDisplay } from '../pages/workstreams/restartEvidence.pure';
import { finishQueryArgs } from './finishQueryArgs';
import { ledgerIdentity, ledgerWorker, OP_LABELS } from './appliedFreeze.pure';
import { WORKLOAD_COPY as copy } from './workloadCopy';
import {
  memberSchemas,
  reviewKey,
  reviewMembers,
  reviewWaves,
  reviewWorkloads,
  scopeName,
  workloadIntent,
  type WorkloadPin,
  type WorkloadReview as Impact,
} from './workloadReview.pure';

type Props = {
  pin: WorkloadPin;
  onSubmit: () => void;
  children: (impact: ReactNode, confirm: () => void) => ReactNode;
};

type Result = 'loading' | 'failed' | 'scope' | Impact;
type ReadProps = { pin: WorkloadPin; children: (result: Result) => ReactNode };
type Resolve = (fresh: Impact | null) => void;
type Catalog = ReturnType<typeof useCatalog>;
const identity = (c: Catalog) => [c.catalog, c.schema, c.user, c.workspaceHost, c.workspaceId];

/** Open executions only. A new provider on each pass prevents AppKit from
 * serving a page subscriber's cached rows during the final confirmation. */
export function WorkloadReview({ pin, children, onSubmit }: Props) {
  const page = useCatalog();
  const location = useLocation();
  const key = JSON.stringify([pin, location.key, ...identity(page), page.refreshToken]);
  const [initial] = useState(key);
  const [retired, setRetired] = useState(false);
  const intent = useRef<ReturnType<typeof workloadIntent> | null>(null);
  const [check, setCheck] = useState<{ previous: string; resolve: Resolve }>();
  const changed = retired || initial !== key;
  if (changed && !retired) setRetired(true);
  useLayoutEffect(() => {
    if (changed) return;
    // A StrictMode effect remount must get a fresh, unconsumed intent.
    const live = workloadIntent();
    intent.current = live;
    return () => {
      live.cancel();
      intent.current = null;
    };
  }, [changed]);

  async function confirm(shown: Impact, previous: string) {
    const submitted = await intent.current?.confirm(
      shown,
      (signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(null), { once: true });
          setCheck({ previous, resolve });
        }),
      onSubmit
    );
    if (submitted === false) setRetired(true);
  }

  if (changed)
    return (
      <Inspect
        message={`${copy.unavailable}. The review changed or could not be confirmed. Inspect before proceeding.`}
      />
    );
  return (
    <CatalogProvider key={check ? 'check' : 'display'}>
      <ReadSnapshot pin={pin} page={page} previous={check?.previous}>
        {(result) =>
          check ? (
            <Recheck result={result} resolve={check.resolve} />
          ) : (
            <Display result={result} confirm={confirm}>
              {children}
            </Display>
          )
        }
      </ReadSnapshot>
    </CatalogProvider>
  );
}

// Resolve a read requested by the confirm click. No effect initiates a job.
function Recheck({ result, resolve }: { result: Result; resolve: Resolve }) {
  useLayoutEffect(() => {
    if (result !== 'loading') resolve(typeof result === 'string' ? null : result);
  }, [result, resolve]);
  return <Progress message="Rechecking the group and workloads before submission…" />;
}

function Display({
  result,
  children,
  confirm,
}: {
  result: Result;
  children: Props['children'];
  confirm: (shown: Impact, previous: string) => Promise<void>;
}) {
  const { refreshToken } = useCatalog();
  if (result === 'loading') return <Progress message="Checking tables and workload changes…" />;
  if (result === 'failed') return <Inspect message="Cannot verify workload status. A required read failed." />;
  if (result === 'scope')
    return <Inspect message="Cannot verify the complete group. Review the plan and any active operations." />;
  const impact = <Effects review={result} />;
  if (result.kind === 'inspect') return <Inspect message={result.problems.join(' ')}>{impact}</Inspect>;
  return <Fragment key={reviewKey(result)}>{children(impact, () => void confirm(result, refreshToken))}</Fragment>;
}

function ReadSnapshot({ page, previous, ...props }: ReadProps & { page: Catalog; previous?: string }) {
  const read = useCatalog();
  if (
    JSON.stringify(identity(page)) !== JSON.stringify(identity(read)) ||
    !read.refreshToken ||
    read.refreshToken === page.refreshToken ||
    read.refreshToken === previous
  )
    return props.children('failed');
  return props.pin.batch ? <Batch {...props} /> : <Waves {...props} />;
}

type Read = { loading: boolean; data: unknown; error?: unknown; errorCode?: unknown };
function pending(reads: Read[]) {
  if (reads.some((r) => r.error != null || r.errorCode != null || (r.data != null && !Array.isArray(r.data))))
    return 'failed';
  return reads.some((r) => r.loading !== false || r.data == null) ? 'loading' : null;
}

function Batch(props: ReadProps) {
  const groups = useMigrationQuery('wave_parallel_groups', {});
  const wait = pending([groups]);
  return wait || !groups.data ? props.children(wait ?? 'failed') : <Waves {...props} groups={groups.data} />;
}

function Waves({ pin, groups, children }: ReadProps & { groups?: QueryRegistry['wave_parallel_groups']['result'] }) {
  const current = useMigrationQuery('current_plan', {});
  const summaries = useMigrationQuery('wave_plan_status', {});
  const wait = pending([current, summaries]);
  if (wait || !current.data || !summaries.data) return children(wait ?? 'failed');
  const waves = reviewWaves(pin, current.data, summaries.data, groups);
  if (!waves) return children('scope');
  const params = waves.map((w) => ({ wave_id: sql.string(w.wave_id) }));
  return (
    <Reads name="wave_members" params={params}>
      {(rows) => {
        if (typeof rows === 'string') return children(rows);
        const members = reviewMembers(waves, rows);
        return members ? (
          <Workloads pin={pin} members={members}>
            {children}
          </Workloads>
        ) : (
          children('scope')
        );
      }}
    </Reads>
  );
}

function Workloads({ pin, members, children }: ReadProps & { members: Impact['members'] }) {
  const schemas = memberSchemas(members);
  const scope = finishScope({
    planRunId: pin.plan,
    waveId: pin.wave,
    batchId: pin.batch,
    selector: schemas.length === 1 ? schemas[0] : undefined,
  });
  const actions = useMigrationQuery('action_queue_open_for_wave', finishQueryArgs(scope));
  const records = useMigrationQuery('freeze_ledger_open', {});
  const params = schemas.map((s) => {
    const [catalog, schema] = s.split('.');
    return { scope_catalog: sql.string(catalog), scope_schema: sql.string(schema) };
  });
  function finish(plans: unknown[][] | 'failed' | 'loading') {
    const wait = pending([actions, records]);
    if (plans === 'failed' || wait === 'failed') return children('failed');
    if (plans === 'loading' || wait || !actions.data || !records.data) return children('loading');
    return children(reviewWorkloads(pin, members, actions.data, records.data, plans));
  }
  return pin.pause ? (
    <Reads name="freeze_plan_for_scope" params={params}>
      {finish}
    </Reads>
  ) : (
    finish([])
  );
}

// One component per required parameter set. Mount all siblings in the same
// render, even while earlier queries load. No hook loop or partial fallback.
function Reads<K extends 'wave_members' | 'freeze_plan_for_scope'>({
  name,
  params,
  index = 0,
  children,
}: {
  name: K;
  params: PageParams<K>[];
  index?: number;
  children: (values: QueryRegistry[K]['result'][] | 'failed' | 'loading') => ReactNode;
}): ReactNode {
  const result = useMigrationQuery(name, params[index]);
  function collect(rest: QueryRegistry[K]['result'][] | 'failed' | 'loading') {
    const wait = pending([result]);
    if (wait === 'failed' || rest === 'failed') return children('failed');
    if (wait || rest === 'loading' || !result.data) return children('loading');
    return children([result.data, ...rest]);
  }
  return index + 1 === params.length ? (
    collect([])
  ) : (
    <Reads name={name} params={params} index={index + 1}>
      {collect}
    </Reads>
  );
}

function Progress({ message }: { message: string }) {
  return (
    <>
      <p role="status" className="text-sm">
        {message}
      </p>
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
      </AlertDialogFooter>
    </>
  );
}

function Inspect({ message, children }: { message: string; children?: ReactNode }) {
  return (
    <>
      <div className="min-h-0 space-y-3 overflow-y-auto p-1 text-sm [overflow-wrap:anywhere]">
        <p role="alert">{message}</p>
        <div className="flex flex-wrap gap-3">
          <Link className="underline" to="/freeze">
            {copy.inspectLink}
          </Link>
          <Link className="underline" to="/runs">
            Inspect Activity
          </Link>
          <a
            className="underline"
            target="_blank"
            rel="noreferrer"
            href={`${copy.guide}#recover-an-interrupted-bracket`}
          >
            {copy.guideLink}
          </a>
        </div>
        {children}
      </div>
      <AlertDialogFooter>
        <AlertDialogCancel>Close</AlertDialogCancel>
      </AlertDialogFooter>
    </>
  );
}

// Exact duplicates must still be visible in an inspection, including
// duplicate logical keys and read/write attributions for the same stream.
function keyed<T>(rows: T[], id: (row: T) => string) {
  const counts = new Map<string, number>();
  return rows.map((row) => {
    const name = id(row);
    const occurrence = (counts.get(name) ?? 0) + 1;
    counts.set(name, occurrence);
    return { row, key: `${name}:${occurrence}` };
  });
}

function Effects({ review }: { review: Impact }) {
  const workspace = useCatalog();
  const { pin, members, plans, actions, records } = review;
  const candidates = plans.filter((p) => !p.contextOnly);
  const ops = new Set(candidates.map((p) => p.op_kind));
  const cancel = ops.has('PAUSE_WRITER_JOB') || ops.has('STOP_STREAM_JOB');
  const po = new Set(
    candidates.filter((p) => p.op_kind === 'DISABLE_PO').map((p) => `${p.scope_catalog}.${p.scope_schema}`)
  );
  const obligations = pin.pause
    ? actions.filter((a) => a.phase === 'PRE_CONVERT')
    : records.filter((r) => r.status === 'FROZEN' && !r.dry_run);
  return (
    <section className="space-y-3 text-sm [overflow-wrap:anywhere]">
      <p role="status" className="font-semibold">
        {members.length} {members.length === 1 ? 'table' : 'tables'} in this review
      </p>
      {review.kind === 'ready' && !!obligations.length && (
        <p>
          {pin.pause ? 'Open pause requests' : 'Recorded pause obligations'}: jobs{' '}
          {obligations.filter((r) => r.target_kind === 'JOB').length}
          {' · '}pipelines {obligations.filter((r) => r.target_kind === 'PIPELINE').length}
          {' · '}schema settings {obligations.filter((r) => r.scope === 'SCHEMA').length}
        </p>
      )}
      <p>
        Shared jobs, pipelines and schema settings can affect other tables. These are separate records, not a count of
        unique workloads. The job checks workspace and shared ownership.
      </p>
      {pin.pause ? (
        <>
          {(cancel || ops.has('PAUSE_JOB')) && (
            <p>
              Pause schedules, triggers and continuous launches. Manual launches are still possible.
              {cancel &&
                ' Writer and streaming jobs cancel active runs. Restoring settings does not resume those runs.'}
              {ops.has('PAUSE_JOB') && ' Maintenance-only runs must finish.'}
            </p>
          )}
          {ops.has('STOP_PIPELINE') && <p>Running pipelines stop. Restart and verification are separate.</p>}
          {[...po].map((s) => (
            <p key={s}>
              Disable Predictive Optimization if enabled across the entire schema <code>{s}</code>.
            </p>
          ))}
          {ops.has('PAUSE_JOB') && <p>{copy.maintenance}</p>}
          <ul className="divide-y">
            {keyed(plans, JSON.stringify).map(({ row: p, key }) => (
              <li key={key} className="py-1">
                {whatPausesKindLabel(p.entity_kind, p.operation_classes)} {p.entity_id} · {p.full_name}
                {!p.op_kind && ' · manual or unidentified workload'}
                {p.entity_name && p.entity_name !== p.entity_id ? ` · ${p.entity_name}` : ''}
                {p.next_scheduled_run_at ? ` · next scheduled ${p.next_scheduled_run_at}` : ''}
                {p.safety_class === 'DOWNTIME_UNTIL_UNFREEZE' && ' · unavailable until restored'}
                {p.contextOnly
                  ? ' · shared schema context'
                  : !p.has_open_freeze_action &&
                    p.op_kind &&
                    ' · no open pause request; the job checks earlier changes before reopening'}
              </li>
            ))}
          </ul>
          <p>{copy.downtime}</p>
        </>
      ) : (
        <>
          <p>
            {copy.shared} Restore schema settings first. Previously paused schedules stay paused. Restoring launch
            settings does not resume cancelled runs. {copy.forward}
          </p>
          <p>{copy.verify} Check that triggers cannot run VACUUM inside the 14-day rollback window.</p>
        </>
      )}
      {!!records.length && (
        <div>
          <h3 className="font-semibold">{copy.records.title}</h3>
          <ul className="divide-y">
            {keyed(records, (r) => r.ledger_key).map(({ row: r, key }) => {
              const worker = ledgerWorker(r, workspace);
              const valid = r.dry_run === (r.status === 'PLANNED') && ledgerIdentity(r);
              return (
                <li key={key} className="py-1">
                  {copy.status[valid ? restartDisplay(r.status) : 'unknown']}
                  {' · '}
                  {OP_LABELS[r.op_kind] ?? r.op_kind} {r.target_id} · {scopeName(r)}
                  {r.prior_pause_status === 'PAUSED' && ' · already paused'}
                  {r.prior_pause_status === 'UNPAUSED' && ' · previously unpaused'}
                  {r.prior_po_enabled != null && ` · previously ${r.prior_po_enabled ? 'enabled' : 'disabled'}`}
                  {r.updated_at && ` · recorded ${r.updated_at}`}
                  {worker?.url && (
                    <>
                      {' '}
                      ·{' '}
                      <a className="underline" href={worker.url} target="_blank" rel="noreferrer">
                        Inspect run {worker.id}
                      </a>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
          {records.some((r) => r.status === 'FREEZE_PENDING' || r.status === 'RESTORE_PENDING') && (
            <p>{copy.pending}</p>
          )}
          <p>{copy.limits}</p>
        </div>
      )}
      {!!actions.length && (
        <div>
          <h3 className="font-semibold">{copy.queue.title}</h3>
          <ul>
            {keyed(actions, (a) => a.action_key).map(({ row: a, key }) => (
              <li key={key}>
                {a.title || a.action_kind} · {scopeName(a)} ·{' '}
                {a.scope === 'SCHEMA'
                  ? 'Schema-wide Predictive Optimization'
                  : !a.target_id
                    ? 'Manual or unattributed'
                    : `${a.target_kind} ${a.target_id}`}{' '}
                · {a.status}
              </li>
            ))}
          </ul>
        </div>
      )}
      <details>
        <summary className="cursor-pointer font-medium">
          {pin.pause ? 'Tables and estimates' : 'Tables in this group'}
        </summary>
        {members.map((m) => (
          <p key={m.full_name}>
            {String(m.wave_id)} · {m.full_name} · {String(m.state)}
            {pin.pause &&
              ` · copy (min): ${m.est_data_copy_minutes ?? 'unknown'} · switch (min): ${m.est_downtime_minutes ?? 'unknown'}`}
          </p>
        ))}
      </details>
    </section>
  );
}
