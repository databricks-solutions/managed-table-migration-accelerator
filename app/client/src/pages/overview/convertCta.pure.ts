/** Route a published recommendation. Only the mandatory read-only review can determine
 * what, if anything, the operator can submit. Historical gate results play no role. */
export function convertCtaMode({ kind, active, bucket, actionable, remaining }: {
  kind: string; active: boolean; bucket: string; actionable: number | null; remaining: number | null;
}) {
  if (kind !== 'convert' || active) return 'inspect';
  if (!actionable || !remaining || actionable > remaining) return 'stale-recompute';
  return bucket === 'streaming' ? 'select-streaming' : 'review';
}
