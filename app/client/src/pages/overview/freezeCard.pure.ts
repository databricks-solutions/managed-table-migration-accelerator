import { recordedScope } from '../../components/appliedFreeze.pure';
import { WORKLOAD_COPY } from '../../components/workloadCopy';
import type { WorkloadReview } from '../../components/workloadReview.pure';
import { actionKindLabel, KNOWN_ACTION_KINDS } from './actionCopy.pure';

/**
 * Pure reducers for the guided freeze-step card (northstar Screen 4). Consume the
 * `freeze_plan_for_scope` rows (Phase 0 view) and derive the downtime read, the ordered
 * "what pauses" groups, the auto-pausable affected list (for the confirm dialog), and the
 * consumers to warn. No React, no network — unit-tested in freezeCard.pure.test.ts.
 */
export interface FreezePlanRow {
  full_name: string;
  entity_kind: string;
  entity_id: string | null;
  entity_name: string | null;
  op_kind: string | null;
  next_scheduled_run_at: string | null;
  safety_class: string;
  operation_classes?: string | null;
}

const SAFE_WINDOW = 'SAFE_WINDOW';
const DOWNTIME = 'DOWNTIME_UNTIL_UNFREEZE';
const WONT_RUN = 'WONT_RUN';
const MANUAL = 'MANUAL';
const UNKNOWN = 'UNKNOWN';

export function parseScopeSelector(
  selector: string | null,
): { ok: boolean; scopeCatalog: string; scopeSchema: string; label: string } {
  const parts = (selector ?? '').split('.');
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { ok: true, scopeCatalog: parts[0], scopeSchema: parts[1], label: selector as string };
  }
  return { ok: false, scopeCatalog: '', scopeSchema: '', label: selector ?? '' };
}

/** Keep sibling PO rows visible as context. They cannot justify the setting change. */
export function freezeRowsForWave<T extends FreezePlanRow & { scope_catalog: string; scope_schema: string }>(
  rows: readonly T[] | null | undefined, members: ReadonlySet<string>, schema: string,
): T[] | null {
  if (!loaded(rows) || !members.size || rows.some((r) => !r || `${r.scope_catalog}.${r.scope_schema}` !== schema
    || !text(r.full_name) || (r.full_name !== schema && !r.full_name.startsWith(`${schema}.`))
    || !text(r.entity_kind) || !text(r.safety_class))) return null;
  return rows.filter((r) => r.entity_kind === 'PO' || members.has(r.full_name));
}

type WorkloadRow = { scope: string; catalog: string; schema: string; full_name: string | null };

function loaded<T>(rows: readonly T[] | null | undefined): rows is readonly T[] {
  return Array.isArray(rows);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

/** The wave query keeps *all* schema actions. The estate ledger can include other
 * generations. Compare current membership, never optional action/ledger wave IDs. */
export function scopedWorkloadRows<T extends WorkloadRow>(
  rows: readonly T[] | null | undefined, tables: ReadonlySet<string>, schemas: ReadonlySet<string>,
): T[] | null {
  if (!loaded(rows) || !tables.size || !schemas.size) return null;
  const scoped: T[] = [];
  for (const row of rows) {
    const ref = row && recordedScope(row);
    if (!ref) return null;
    if (row.scope === 'SCHEMA' ? schemas.has(ref) : tables.has(ref)) scoped.push(row);
  }
  return scoped;
}

export function isRestoreAction(row: { action_kind: string }) {
  return ['RESTART_STREAM', 'RESTART_WRITER_JOB', 'UNFREEZE_COMPACTION'].includes(row.action_kind);
}

export function isUnknownAction(row: { action_kind: string }) {
  return !KNOWN_ACTION_KINDS.includes(row.action_kind);
}

export function isWorkloadOrManualAction(row: { action_kind: string; phase: string }) {
  return isUnknownAction(row) || isRestoreAction(row) || (row.phase === 'PRE_CONVERT' && row.action_kind !== 'LEASE_OWNERSHIP');
}

/** The dialog owns logical identity matching. Overview also needs a positive open
 * action for each displayed candidate and a consistent description of its impact.
 * Count obligations, not attribution rows or workspace-local ID strings. */
export function pauseImpact(review: WorkloadReview) {
  const actions = review.actions.filter((a) => a.phase === 'PRE_CONVERT');
  let issue: string | null = null;
  if (review.kind !== 'ready') issue = review.problems.join(' ') || WORKLOAD_COPY.discrepancy;
  else if (!actions.length || review.plans.some((p) => !p.contextOnly && !p.has_open_freeze_action)) {
    issue = WORKLOAD_COPY.discrepancy;
  }
  // A reader/writer can be attributed twice. Keep one detail line per
  // identical observation, without merging roles or inferring job identity.
  const details = [...new Map(review.plans.map((p) => [JSON.stringify(p), p])).values()].map((p) => ({
    ...p, entity_name: p.entity_name ?? null, next_scheduled_run_at: p.next_scheduled_run_at ?? null,
  }));
  return {
    issue,
    details,
    names: actions.map((a) => a.scope === 'SCHEMA' ? `Predictive Optimization · entire schema ${a.catalog}.${a.schema}`
      : `${actionKindLabel(a.action_kind)} · ${a.target_kind} ${a.target_id} · ${a.full_name}`),
    jobs: actions.filter((a) => a.target_kind === 'JOB').length,
    pipelines: actions.filter((a) => a.target_kind === 'PIPELINE').length,
    schemas: actions.filter((a) => a.scope === 'SCHEMA').length,
  };
}

export function freezeDowntimeSummary(
  rows: FreezePlanRow[],
  windowMin: number | null,
): { windowMin: number | null; nSafe: number; nHeadsUp: number; nWontRun: number; nManual: number; nUnknown: number; headsUpNames: string[] } {
  const by = (cls: string) => rows.filter((r) => r.safety_class === cls);
  return {
    windowMin,
    nSafe: by(SAFE_WINDOW).length,
    nHeadsUp: by(DOWNTIME).length,
    nWontRun: by(WONT_RUN).length,
    nManual: by(MANUAL).length,
    nUnknown: by(UNKNOWN).length,
    headsUpNames: by(DOWNTIME).map((r) => r.entity_name ?? r.full_name),
  };
}

const _GROUP_ORDER: { kind: string; match: (r: FreezePlanRow) => boolean }[] = [
  { kind: 'Maintenance jobs (OPTIMIZE / VACUUM)', match: (r) => r.entity_kind === 'COMPACTION_JOB' },
  { kind: 'Predictive Optimization', match: (r) => r.entity_kind === 'PO' },
  { kind: 'DLT pipelines', match: (r) => r.entity_kind === 'PIPELINE' },
  { kind: 'Structured Streaming', match: (r) => r.entity_kind === 'STREAM' },
  { kind: 'Writer jobs (scheduled / event-triggered)', match: (r) => r.entity_kind === 'WRITER_JOB' },
  { kind: "Manual — stop these yourself (freeze can't pause a person)", match: (r) => r.safety_class === MANUAL },
  { kind: 'Unclassified (review manually)', match: (r) => r.safety_class === UNKNOWN },
];

const _ADHOC_KINDS = new Set(['MANUAL_COMPACTION', 'UNKNOWN_COMPACTION', 'ADHOC_WRITER']);

function maintenanceClasses(operationClasses: string | null | undefined): { optimize: boolean; vacuum: boolean } {
  const set = new Set((operationClasses ?? '').split(',').map((c) => c.trim().toUpperCase()).filter(Boolean));
  return { optimize: set.has('COMPACTION'), vacuum: set.has('VACUUM') };
}

/** Human label for a freeze-plan `entity_kind` — the OPERATION family. `op_kind` is NULL for
 *  manual/unknown actors (there is no auto freeze op), so the operation MUST come from
 *  `entity_kind`, never from `op_kind`. Unrecognized kinds fall back to the raw value.
 *  `operationClasses` (the view's comma-joined `COMPACTION`/`VACUUM`) names which maintenance a
 *  compaction-arm actor runs; when absent, a COMPACTION_JOB reads as a generic maintenance job. */
export function whatPausesKindLabel(entityKind: string | null, operationClasses?: string | null): string {
  const { optimize, vacuum } = maintenanceClasses(operationClasses);
  switch ((entityKind ?? '').toUpperCase()) {
    case 'PO':
      return 'Predictive Optimization';
    case 'COMPACTION_JOB':
      if (optimize && vacuum) return 'OPTIMIZE + VACUUM job';
      if (vacuum) return 'VACUUM job';
      if (optimize) return 'OPTIMIZE job';
      return 'Maintenance job (OPTIMIZE/VACUUM)';
    case 'MANUAL_COMPACTION':
      if (optimize && vacuum) return 'Ad-hoc OPTIMIZE + VACUUM';
      if (vacuum) return 'Ad-hoc VACUUM';
      return 'Ad-hoc OPTIMIZE/compaction';
    case 'UNKNOWN_COMPACTION':
      if (optimize && vacuum) return 'OPTIMIZE + VACUUM (unclassified)';
      if (vacuum) return 'VACUUM (unclassified)';
      return 'Compaction (unclassified)';
    case 'PIPELINE':
      return 'DLT pipeline';
    case 'STREAM':
      return 'Streaming job';
    case 'WRITER_JOB':
      return 'Writer job';
    case 'ADHOC_WRITER':
      return 'Ad-hoc writer';
    default:
      return (entityKind ?? '').trim() || 'Attributed writer';
  }
}

/** One legible "what pauses" line. Leads with the OPERATION and the TABLE (`full_name` is NEVER
 *  hidden) and attributes the actor (job id / person) SECONDARILY. This fixes the manual-compaction
 *  line that used to render as a bare actor identity — e.g. "You must stop yourself → your email"
 *  with no table and no operation. For ad-hoc/manual actors the person reads as "last run by …". */
export function whatPausesItemLabel(row: FreezePlanRow): string {
  const kind = whatPausesKindLabel(row.entity_kind, row.operation_classes);
  const table = row.full_name;
  let line = `${kind} · ${table}`;
  const actor = row.entity_name;
  if (actor && actor !== table && actor !== kind) {
    const isAdhoc = _ADHOC_KINDS.has((row.entity_kind ?? '').toUpperCase());
    line += isAdhoc ? ` — last run by ${actor}` : ` — ${actor}`;
  }
  if (row.op_kind) line += ` · ${row.op_kind}`;
  if (row.next_scheduled_run_at) line += ` · next run ${row.next_scheduled_run_at}`;
  return line;
}

export function whatPausesGroups(rows: FreezePlanRow[]): { kind: string; items: FreezePlanRow[] }[] {
  const groups = _GROUP_ORDER.map((g) => ({ kind: g.kind, match: g.match, items: [] as FreezePlanRow[] }));
  for (const row of rows) {
    const group = groups.find((g) => g.match(row));
    if (group) {
      group.items.push(row);
    }
  }
  return groups
    .map(({ kind, items }) => ({ kind, items }))
    .filter((g) => g.items.length > 0);
}

export function willPauseAffected(rows: FreezePlanRow[]): { count: number; names: string[] } {
  const auto = rows.filter((r) => r.safety_class === SAFE_WINDOW || r.safety_class === DOWNTIME || r.safety_class === WONT_RUN);
  return { count: auto.length, names: auto.map((r) => r.entity_name ?? r.full_name) };
}

export function headsUpNotes(rows: FreezePlanRow[]): string[] {
  return rows.filter((r) => r.safety_class === DOWNTIME).map((r) => r.entity_name ?? r.full_name);
}

/** Attribution alone cannot establish that no pause is needed. */
export type FreezePosture = 'FREEZABLE' | 'MANUAL_ONLY' | 'EMPTY';

export function freezeCardPosture(rows: FreezePlanRow[]): FreezePosture {
  if (willPauseAffected(rows).count > 0) return 'FREEZABLE';
  if (rows.length > 0) return 'MANUAL_ONLY';
  return 'EMPTY';
}

export function freezeCtaModel(posture: FreezePosture) {
  return posture === 'FREEZABLE'
    ? { primary: 'FREEZE', showFreeze: true }
    : { primary: 'RESOLVE_ACTIONS', showFreeze: false };
}

/** Link from the guided freeze card to the Freeze page's PLANNED view, scoped to one
 *  `catalog.schema`. FreezePage reads `?scope` and previews `freeze_plan_for_scope` for it. */
export function freezePlanHref(label: string): string {
  return `/freeze?scope=${encodeURIComponent(label)}`;
}

/** Tone for a freeze-plan review pill (maps to a tint class at the render edge). */
export type FreezePillTone = 'safe' | 'downtime' | 'wontRun' | 'manual' | 'unknown';

/** Map a `freeze_plan` `safety_class` to a short review pill (label + tone). Mirrors the
 *  Phase-0 contract values; any unrecognized value is `unknown` — never silently "safe" (SR7). */
export function freezePlanRowPill(safetyClass: string): { label: string; tone: FreezePillTone } {
  switch (safetyClass) {
    case SAFE_WINDOW:
      return { label: 'Safe', tone: 'safe' };
    case DOWNTIME:
      return { label: 'Downtime until unfreeze', tone: 'downtime' };
    case WONT_RUN:
      return { label: "Won't run", tone: 'wontRun' };
    case MANUAL:
      return { label: 'Manual — you stop it', tone: 'manual' };
    case UNKNOWN:
    default:
      return { label: 'Unclassified — review', tone: 'unknown' };
  }
}
