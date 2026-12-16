/** Context only. READY means a publication accompanies inventory, not that any action is safe. */
export type OverviewLanding =
  | { kind: 'READY' }
  | { kind: 'PROFILED_UNPLANNED'; tables: number; schemas: number; lastAssessedAt: string | null }
  | { kind: 'ZERO_DISCOVERY'; scopeLabel: string }
  | { kind: 'NEVER_PROFILED' };

type Row = Record<string, unknown>;

function rows(value: unknown): value is Row[] {
  return Array.isArray(value) && value.every((r) => r !== null && typeof r === 'object' && !Array.isArray(r));
}

function count(value: unknown): number | null {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// Warehouse timestamps can differ within a millisecond. Parse the whole second separately
// and reject calendar overflows (Date would silently roll February 30 into March).
function micros(value: unknown): bigint | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:?\d\d)?$/.exec(value);
  if (!match) return null;
  const [, date, clock, fraction = '', offset = 'Z'] = match;
  const wall = `${date}T${clock}`;
  const utc = new Date(`${wall}Z`);
  if (!Number.isFinite(utc.getTime()) || utc.toISOString().slice(0, 19) !== wall) return null;
  const ms = Date.parse(wall + offset);
  return Number.isFinite(ms) ? BigInt(ms) * 1000n + BigInt(fraction.padEnd(6, '0')) : null;
}

/** coverage_report has one latest run per workspace. Run scopes may overlap; only
 * attributed manifest counts are disjoint, and a LEFT JOIN miss is a legitimate null. */
function latestProfile(coverage: Row[], tables: number) {
  if (new Set(coverage.map((r) => r.workspace_id)).size !== coverage.length
    || new Set(coverage.map((r) => r.latest_run_id)).size !== coverage.length) return null;
  let latest: { finished: bigint; systemOk: boolean; catalog: string; schema: string } | null = null;
  let tied = false;
  let attributed = 0;
  for (const run of coverage) {
    const finished = micros(run.finished_at);
    const discovered = count(run.tables_discovered_latest_run);
    if (finished === null || discovered === null || discovered > tables
      || typeof run.latest_run_id !== 'string' || !run.latest_run_id.trim()
      || typeof run.system_information_schema_ok !== 'boolean'
      || typeof run.catalog_filter !== 'string' || typeof run.schema_filter !== 'string') return null;
    if (run.manifest_tables != null) {
      const n = count(run.manifest_tables);
      if (n === null || attributed + n > tables) return null;
      attributed += n;
    }
    if (!latest || finished > latest.finished) {
      latest = {
        finished, systemOk: run.system_information_schema_ok,
        catalog: run.catalog_filter, schema: run.schema_filter,
      };
      tied = false;
    } else if (finished === latest.finished) {
      tied = true;
    }
  }
  return tied ? null : latest;
}

/** Only successful reads enter here. Missing recommendations and coverage may be empty
 * arrays; estate_discovery must return its single COUNT row even on an empty manifest. */
export function overviewLandingState({ next, discovery, coverage }: {
  next: unknown;
  discovery: unknown;
  coverage: unknown;
}): OverviewLanding | null {
  if (!rows(discovery) || discovery.length !== 1 || !rows(coverage) || !rows(next) || next.length > 1) return null;
  const tables = count(discovery[0].tables_discovered);
  const schemas = count(discovery[0].schemas_discovered);
  const lastAssessedAt = discovery[0].last_assessed_at;
  if (tables === null || schemas === null || schemas > tables || (tables > 0 && schemas === 0)) return null;
  const assessed = micros(lastAssessedAt);
  if (lastAssessedAt !== null && (typeof lastAssessedAt !== 'string' || assessed === null || tables === 0)) return null;

  const profile = latestProfile(coverage, tables);
  if (coverage.length && !profile) return null;
  const publication = next[0];
  if (publication) {
    const asOf = micros(publication.as_of);
    if (asOf === null || (profile && profile.finished > asOf) || (assessed !== null && assessed > asOf)) return null;
    // The aggregate includes DROPPED rows and unplanned schemas, so it gives upper bounds only.
    const active = count(publication.estate_discovered_tables);
    const planned = count(publication.estate_total_schemas);
    if (active === null || active > tables || planned === null || planned > schemas) return null;
    if (publication.disposition === 'NOT_ASSESSED' && (tables > 0 || profile)) return null;
  }

  if (tables > 0) {
    return publication ? { kind: 'READY' } : { kind: 'PROFILED_UNPLANNED', tables, schemas, lastAssessedAt };
  }
  if (profile) {
    if (!profile.systemOk || (publication && publication.disposition !== 'EMPTY')) return null;
    return { kind: 'ZERO_DISCOVERY', scopeLabel: profilerScopeLabel(profile.catalog, profile.schema) };
  }
  if (publication && publication.disposition !== 'NOT_ASSESSED') return null;
  return { kind: 'NEVER_PROFILED' };
}

/** A wildcard/empty glob means "no narrowing" — report the whole estate rather than "*.*".
 *  Operates on an already-trimmed value so callers trim each side exactly once. */
function isWildcard(trimmed: string): boolean {
  return trimmed === '' || trimmed === '*';
}

export function profilerScopeLabel(catalogFilter: string | null, schemaFilter: string | null): string {
  const cat = catalogFilter?.trim() ?? '';
  const sch = schemaFilter?.trim() ?? '';
  if (isWildcard(cat) && isWildcard(sch)) return 'all catalogs';
  return `${isWildcard(cat) ? '*' : cat}.${isWildcard(sch) ? '*' : sch}`;
}
