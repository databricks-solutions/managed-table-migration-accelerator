import { z } from 'zod';
import type { TriggerPhase } from '../../hooks/useJobTrigger';
import { utcTime } from './recoveryReview.pure';

const exact = z.string().refine((value) => !!value && value.trim() === value);
// useMigrationQuery decodes literal 'true' and 'false' even in name columns.
// Accept only when all three components agree with the original full_name.
const namePart = z.union([exact, z.boolean().transform(String)]);
const candidate = z.object({
  full_name: z.string().regex(/^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+){2}$/u),
  catalog: namePart, schema: namePart, table_name: namePart, size_band: z.string().nullish(),
  conversion_cycle_id: exact, uc_table_id: exact, po_enabled: z.boolean(),
  deadline_at: exact, evaluated_at: exact,
  disposition: z.enum(['ELIGIBLE', 'SKIP_PO']), reason: exact,
}).refine((row) => {
  if (row.full_name !== `${row.catalog}.${row.schema}.${row.table_name}`) return false;
  // This SQL only returns rows strictly past its own cutoff. Reject contradictory
  // evidence, never compute age or use the browser clock to grant eligibility.
  const deadline = utcTime(row.deadline_at);
  const evaluated = utcTime(row.evaluated_at);
  if (!deadline || !evaluated || evaluated <= deadline) return false;
  return row.disposition === 'ELIGIBLE'
    ? !row.po_enabled && row.reason === 'after_cleanup_deadline'
    : row.po_enabled && row.reason === 'po_enabled';
});

export type CleanupCandidate = z.infer<typeof candidate>;
export type CleanupRead = 'loading' | 'failed' | CleanupCandidate[];
type Query = { loading: boolean; data: unknown; error?: unknown; errorCode?: unknown };

/** No cached fallback, ambiguous spelling, mixed snapshot or partial row. */
export function readCleanupCandidates(q: Query): CleanupRead {
  if (q.error != null || q.errorCode != null) return 'failed';
  if (q.loading !== false || q.data == null) return 'loading';
  const rows = z.array(candidate).safeParse(q.data).data;
  if (!rows) return 'failed';
  const names = new Set<string>();
  for (const row of rows) {
    const key = row.full_name.toLowerCase();
    if (names.has(key) || row.evaluated_at !== rows[0].evaluated_at) return 'failed';
    names.add(key);
  }
  return rows;
}

export function matchCleanup(shown: CleanupCandidate, read: CleanupRead): CleanupCandidate | null {
  if (!Array.isArray(read) || shown.disposition !== 'ELIGIBLE') return null;
  const next = read.find((row) => row.full_name === shown.full_name);
  if (!next || next.disposition !== 'ELIGIBLE' || shown.uc_table_id !== next.uc_table_id ||
    shown.conversion_cycle_id !== next.conversion_cycle_id || shown.deadline_at !== next.deadline_at) return null;
  const previous = utcTime(shown.evaluated_at);
  const evaluated = utcTime(next.evaluated_at);
  return previous && evaluated && evaluated > previous ? next : null;
}

export type Approval = { review: CleanupCandidate; typed: string; confirmed: boolean };
export type CleanupTrigger = (alias: 'cleanup', params: { full_name: string; confirm_vacuum: true }) => Promise<TriggerPhase>;

export function cleanupApproved({ review, typed, confirmed }: Approval): boolean {
  return confirmed === true && typed === review.full_name && review.disposition === 'ELIGIBLE'
    && candidate.safeParse(review).success;
}

export function cleanupIntent() {
  const controller = new AbortController();
  const { signal } = controller;
  let consumed = false;
  async function confirm(
    approval: Approval,
    recheck: (signal: AbortSignal) => Promise<CleanupRead>,
    trigger: CleanupTrigger,
  ): Promise<TriggerPhase | { status: 'changed' }> {
    if (consumed || signal.aborted || !cleanupApproved(approval)) return { status: 'idle' };
    // Pin the reviewed values before yielding to the recheck, never a live picker reference.
    const shown = { ...approval.review };
    consumed = true;
    let fresh: CleanupRead;
    try {
      fresh = await recheck(signal);
    } catch {
      return { status: 'changed' };
    }
    if (signal.aborted) return { status: 'idle' };
    if (!matchCleanup(shown, fresh)) return { status: 'changed' };
    return trigger('cleanup', { full_name: shown.full_name, confirm_vacuum: true });
  }
  return { confirm, cancel: () => controller.abort() };
}
