import { duplicateLedgerKeys, ledgerIdentity } from '../../components/appliedFreeze.pure';
import { scopedWorkloadRows } from '../overview/freezeCard.pure';
import { restartDisplay } from './restartEvidence.pure';
import { WORKSTREAM_ACTION_KINDS } from './workstreamActions.pure';

type Member = { catalog: string; schema: string; full_name: string };
type Scoped = { catalog: string; schema: string; full_name: string | null; scope: string };
type Stream = { full_name: string; job_or_pipeline_id: string | null; type: string };
const bracketActions = new Set<string>([
  ...WORKSTREAM_ACTION_KINDS.streaming, 'STOP_WRITER_JOB', 'RESTART_WRITER_JOB',
  'FREEZE_COMPACTION', 'UNFREEZE_COMPACTION',
]);

/** The caller verifies current membership with memberScopes. Action and ledger pins can
 * predate a replan or be absent. Keep every scoped obligation, never dedupe on a local ID. */
export function streamingWorkloads<
  S extends Stream,
  A extends Scoped & { action_kind: string },
  L extends Scoped & { status: unknown; dry_run: boolean | null; ledger_key: string },
>(members: readonly Member[], streams: readonly S[], actions: readonly A[], ledger: readonly L[]) {
  const names = new Set(members.map((m) => m.full_name));
  const schemas = new Set(members.map((m) => `${m.catalog}.${m.schema}`));
  const queue = scopedWorkloadRows(actions, names, schemas);
  const records = scopedWorkloadRows(ledger, names, schemas);
  if (!queue || !records || streams.some((s) => !s?.full_name)) return null;
  const duplicates = duplicateLedgerKeys(records);

  return {
    streams: streams.filter((s) => names.has(s.full_name)).map((s) => ({
      ...s,
      manual: typeof s.job_or_pipeline_id !== 'string' || !s.job_or_pipeline_id.trim()
        || !['DLT', 'STRUCTURED_STREAMING'].includes(s.type),
    })),
    actions: queue.filter((a) => bracketActions.has(a.action_kind)),
    ledger: records.map((row) => {
      const consistent = row.dry_run === (row.status === 'PLANNED') &&
        ledgerIdentity(row) && !duplicates.has(row.ledger_key);
      return { ...row, display: restartDisplay(consistent ? row.status : null) } as const;
    }),
  };
}
