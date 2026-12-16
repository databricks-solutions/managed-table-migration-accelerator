import { jobRunUrl } from '../lib/readiness.pure';

/** Display only. The SQL projection checks freeze proof, but does not expose
 * physical claims, current suspension or verification of a later restart. */
export type FreezeLedgerRow = Record<string, unknown>;
export type Workspace = { workspaceId?: string | null; workspaceHost?: string | null };
export const STALE_PAUSE_MS = 72 * 3_600_000;

export function recordedText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

export function recordedScope(row: FreezeLedgerRow): string | null {
  const catalog = recordedText(row.catalog);
  const schema = recordedText(row.schema);
  if (!catalog || !schema || catalog.includes('.') || schema.includes('.')) return null;
  const prefix = `${catalog}.${schema}`;
  if (row.scope === 'SCHEMA' && row.full_name === null) return prefix;
  const table = recordedText(row.full_name);
  return row.scope === 'TABLE' && table?.startsWith(`${prefix}.`) && table.split('.').length === 3
    && table.slice(prefix.length + 1).trim() ? table : null;
}

const pauseTypes = [
  { op: 'DISABLE_PO', entity: 'PO', action: 'FREEZE_COMPACTION', target: 'NONE' },
  { op: 'PAUSE_JOB', entity: 'COMPACTION_JOB', action: 'FREEZE_COMPACTION', target: 'JOB' },
  { op: 'PAUSE_WRITER_JOB', entity: 'WRITER_JOB', action: 'STOP_WRITER_JOB', target: 'JOB' },
  { op: 'STOP_STREAM_JOB', entity: 'STREAM', action: 'STOP_STREAM', target: 'JOB' },
  { op: 'STOP_PIPELINE', entity: 'PIPELINE', action: 'STOP_STREAM', target: 'PIPELINE' },
] as const;

/** Reject contradictory identities without trying to reconstruct physical ownership. */
export function ledgerIdentity(row: FreezeLedgerRow): boolean {
  const scope = recordedScope(row);
  const type = pauseTypes.find((t) => t.op === row.op_kind && t.target === row.target_kind);
  if (!type || !scope || !((row.plan_run_id === null && row.wave_id === null)
    || (recordedText(row.plan_run_id) && recordedText(row.wave_id)))) return false;
  const target = recordedText(row.target_id);
  const suffix = `|${scope}|${target ?? '-'}`;
  if (row.ledger_key !== type.op + suffix || (row.action_key != null && row.action_key !== type.action + suffix)) return false;
  if (type.target === 'NONE') return row.scope === 'SCHEMA' && row.target_id === null;
  return row.scope === 'TABLE' && !!target && target.trim() === target
    && (type.target === 'PIPELINE' || validId(target));
}

export function duplicateLedgerKeys(rows: readonly FreezeLedgerRow[]) {
  const seen = new Set<unknown>();
  const duplicates = new Set<unknown>();
  for (const { ledger_key } of rows) {
    if (seen.has(ledger_key)) duplicates.add(ledger_key);
    seen.add(ledger_key);
  }
  return duplicates;
}

/** The schema browser has no wave roster or execution pin. Cross-check its
 * open-action markers against logical keys only. A match is not a launch review. */
export function schemaPauseMismatch(plan: readonly Record<string, unknown>[], queue: readonly Record<string, unknown>[]) {
  const open = new Map<string, unknown>();
  for (const action of queue) {
    const type = pauseTypes.find((t) => t.action === action.action_kind);
    if (!type) continue;
    const scope = recordedScope(action);
    const key = `${type.action}|${scope}|${recordedText(action.target_id) ?? '-'}`;
    if (!scope || action.action_key !== key || open.has(key)
      || (action.phase != null && action.phase !== 'PRE_CONVERT')) return true;
    open.set(key, action.target_kind);
  }
  const matched = new Set<string>();
  for (const row of plan) {
    const type = pauseTypes.find((t) => t.op === row.op_kind && t.entity === row.entity_kind);
    if (!type) {
      if (row.has_open_freeze_action !== false) return true;
      continue;
    }
    const schemaWide = type.target === 'NONE';
    const scope = recordedScope({
      catalog: row.scope_catalog, schema: row.scope_schema,
      scope: schemaWide ? 'SCHEMA' : 'TABLE', full_name: schemaWide ? null : row.full_name,
    });
    const target = schemaWide ? '-' : recordedText(row.entity_id);
    if (!scope || !target || (type.target === 'JOB' && !validId(target))) return true;
    const key = `${type.action}|${scope}|${target}`;
    if (open.has(key) !== row.has_open_freeze_action) return true;
    if (open.has(key)) {
      if (open.get(key) !== type.target) return true;
      matched.add(key);
    }
  }
  return matched.size !== open.size;
}

/** Only the Jobs worker IDs in the matching evidence belong in Jobs URLs.
 * freeze_run_id is a stage UUID. prior_run_id refers to the affected workload. */
export function ledgerWorker(row: FreezeLedgerRow, { workspaceHost, workspaceId }: Workspace) {
  const restoring = row.status === 'RESTORE_PENDING';
  if (!restoring && row.status !== 'FREEZE_PENDING' && row.status !== 'FROZEN') return null;
  if (row.dry_run !== false || !ledgerIdentity(row)) return null;
  let evidence = row.evidence;
  if (typeof evidence === 'string') {
    try { evidence = JSON.parse(evidence); } catch { return null; }
  }
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
  const fields = evidence as Record<string, unknown>;
  const id = restoring ? fields.restore_job_run_id : fields.freeze_job_run_id;
  const workspace = fields.workspace_id;
  if (fields.ledger_key !== row.ledger_key || !validId(workspace) || !validId(id)
    || (!restoring && fields.restore_job_run_id != null)) return null;
  const url = workspace === workspaceId ? jobRunUrl(workspaceHost, id) : null;
  return { id, workspace, restoring, url: url ? `${url}?o=${workspace}` : null };
}

export const OP_LABELS: Record<string, string> = {
  PAUSE_JOB: 'Maintenance job (OPTIMIZE/VACUUM)',
  DISABLE_PO: 'Schema-wide Predictive Optimization',
  STOP_PIPELINE: 'Streaming pipeline',
  STOP_STREAM_JOB: 'Streaming job',
  PAUSE_WRITER_JOB: 'Writer job',
};

/**
 * Parse a freeze_ledger `frozen_at` value into epoch millis, timezone-safe.
 *
 * AppKit serializes a Databricks TIMESTAMP to a string with NO zone designator
 * (e.g. "2026-09-21 11:30:00"). `new Date(zonelessString)` parses that as LOCAL time,
 * so the 72h stale boundary would drift by the app host's UTC offset. Mirror the backend
 * (executor._aware treats a naive datetime as UTC): a zoneless string is read as UTC; a
 * string already carrying `Z` or a `±HH:MM` / `±HHMM` offset is parsed as-is. Returns null
 * for null/empty/unparseable input (age then unknowable → never counted toward staleness).
 */
export function parseLedgerTs(s: unknown): number | null {
  if (typeof s !== 'string') return null;
  const trimmed = s.trim();
  if (!/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:?\d\d)?$/.test(trimmed)) return null;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(trimmed);
  // Zone-less → normalize the date/time separator to `T` and pin to UTC.
  const iso = `${trimmed.replace(' ', 'T')}${hasZone ? '' : 'Z'}`;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? null : ms;
}

export function appliedFreezeForScope(
  rows: readonly FreezeLedgerRow[],
  opts: { planRunId?: string | null; waveId?: string | null; staleHours?: number; now?: Date },
): { applied: boolean; frozenCount: number; stale: boolean; ops: { op_kind: string; label: string; count: number }[] } {
  const staleMs = opts.staleHours === undefined ? STALE_PAUSE_MS : opts.staleHours * 3_600_000;
  const now = opts.now ?? new Date();
  const duplicates = duplicateLedgerKeys(rows);
  const scoped = rows.filter(
    (r) =>
      r.status === 'FROZEN' && r.dry_run === false && ledgerIdentity(r) && !duplicates.has(r.ledger_key)
      && ((opts.waveId === undefined && opts.planRunId === undefined)
        || (opts.waveId && opts.planRunId && r.wave_id === opts.waveId && r.plan_run_id === opts.planRunId)),
  );
  const counts = new Map<string, number>();
  let stale = false;
  for (const r of scoped) {
    const op = recordedText(r.op_kind) ?? 'UNKNOWN';
    counts.set(op, (counts.get(op) ?? 0) + 1);
    const frozenMs = parseLedgerTs(r.frozen_at);
    if (frozenMs !== null && now.getTime() - frozenMs >= staleMs) stale = true;
  }
  const ops = [...counts.entries()].map(([op_kind, count]) => ({
    op_kind,
    label: OP_LABELS[op_kind] ?? op_kind,
    count,
  }));
  return { applied: scoped.length > 0, frozenCount: scoped.length, stale, ops };
}
