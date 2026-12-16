/**
 * Pure logic for the Maintenance surface (post-convert cleanup + rollback). Node-testable,
 * no React: row→option mapping for the searchable pickers and the rollback scope XOR.
 */
import { utcTime } from '../pages/convert/recoveryReview.pure';

export type BadgeTone = 'ready' | 'waiting' | 'expiring' | 'muted';

/** A table the operator can pick from a searchable dropdown. `full_name` is the value sent
 *  verbatim as the job's `full_name` parameter. */
export interface TableOption {
  full_name: string;
  /** One-line context under the name (state/size + operation-specific deadline). */
  secondary: string;
  /** Extra search tokens (catalog, schema, table_name, …) matched by the combobox. */
  keywords: string[];
  badge?: { label: string; tone: BadgeTone };
}

interface PickerRow {
  full_name: string;
  catalog: string;
  schema: string;
  table_name: string;
  deadline_at: string | null;
  disposition: string | null;
}

export interface CleanupRow extends PickerRow {
  size_band?: string | null;
  po_enabled: boolean | null;
}

export interface RollbackRow extends PickerRow {
  state: string;
  within_window: boolean | null;
}

/** Format the warehouse timestamp at full precision. Neither picker computes a window. */
export function pickerUtc(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return utcTime(value)?.replace('T', ' ').replace('Z', ' UTC') ?? null;
}

const unavailable = { label: 'Check unavailable', tone: 'muted' } as const;
const review = { label: 'Review', tone: 'waiting' } as const;

export function cleanupOption(row: CleanupRow, _nowMs?: number): TableOption {
  const deadline = pickerUtc(row.deadline_at);
  return {
    full_name: row.full_name,
    secondary: [row.size_band, deadline ? `Cleanup after ${deadline}` : 'Cleanup deadline unknown'].filter(Boolean).join(' · '),
    keywords: [row.catalog, row.schema, row.table_name].filter(Boolean),
    badge: deadline && row.disposition === 'ELIGIBLE' && row.po_enabled === false ? review
      : row.disposition === 'SKIP_PO' && row.po_enabled === true ? { label: 'No VACUUM', tone: 'muted' }
      : unavailable,
  };
}

export function rollbackOption(row: RollbackRow, _nowMs?: number): TableOption {
  const deadline = pickerUtc(row.deadline_at);
  return {
    full_name: row.full_name,
    secondary: `${row.state} · ${deadline ? `Rollback before ${deadline}` : 'Rollback deadline unknown'}`,
    keywords: [row.catalog, row.schema, row.table_name, row.state].filter(Boolean),
    badge: deadline && row.disposition === 'ELIGIBLE' && row.within_window === true ? review
      : deadline && row.disposition === 'EXPIRED' && row.within_window === false ? { label: 'Window closed', tone: 'muted' }
      : unavailable,
  };
}

/** Rollback scope: exactly one of a table (`fullName`) OR a wave (`waveId`+`planRunId`). */
export interface RollbackScope {
  fullName: string;
  waveId: string;
  planRunId: string;
}

export const EMPTY_ROLLBACK_SCOPE: RollbackScope = { fullName: '', waveId: '', planRunId: '' };

/** Choosing a table clears any wave selection — the two scopes are mutually exclusive. */
export function chooseTable(fullName: string | null): RollbackScope {
  return { fullName: fullName ?? '', waveId: '', planRunId: '' };
}

/** Choosing a wave clears any table selection and carries the correlated plan_run_id. */
export function chooseWave(wave: { wave_id: string; plan_run_id: string } | null): RollbackScope {
  return { fullName: '', waveId: wave?.wave_id ?? '', planRunId: wave?.plan_run_id ?? '' };
}

export function hasTable(scope: RollbackScope): boolean {
  return scope.fullName.trim() !== '';
}

export function hasWave(scope: RollbackScope): boolean {
  return scope.waveId.trim() !== '';
}

/** The scope shown to the operator and used as the type-to-confirm string. Empty when unset. */
export function scopeLabel(scope: RollbackScope): string {
  if (hasTable(scope)) return scope.fullName.trim();
  if (hasWave(scope)) return `wave ${scope.waveId.trim()}`;
  return '';
}
