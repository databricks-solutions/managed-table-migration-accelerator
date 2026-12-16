import { z } from 'zod';

export type WavePin = { plan_run_id: string; wave_id: string };
export type WaveSelection = WavePin & { bucket: string };

const exactId = (id: unknown): id is string =>
  typeof id === 'string' && id.length > 0 && !/[\s,;\p{Cc}\p{Cs}]/u.test(id);

/** A pin is a place to open, never a launch decision. */
export function reviewPin(plan: unknown, wave: unknown, current: unknown, matches: number): WavePin | null {
  return exactId(plan) && exactId(wave) && plan === current && matches === 1
    ? { plan_run_id: plan, wave_id: wave }
    : null;
}

const bucket = z.enum(['pilot', 'normal', 'streaming', 'compat', 'share', 'final_large']);
export function waveSelection(plan: unknown, wave: unknown, group: unknown): WaveSelection | null {
  const parsed = bucket.safeParse(group);
  return exactId(plan) && exactId(wave) && parsed.success
    ? { plan_run_id: plan, wave_id: wave, bucket: parsed.data }
    : null;
}

// HTTP is not AppKit: counts in this envelope are JSON numbers. BIGINT revisions
// are decimal strings on BOTH transports. Never feed them through Number().
const text = z.string().refine((v) => v.trim() !== '');
const name = text.refine((s) => s.split('.').length === 3 &&
  s.split('.').every((p) => p.length > 0 && p === p.trim() && !/[\p{Cc}\p{Cs}]/u.test(p)));
const revision = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((v) => v.length < 19 || v <= '9223372036854775807').nullable();
const count = z.int().nonnegative();
const sqlCount = z.union([count, z.string().regex(/^(0|[1-9]\d*)$/).transform(Number).pipe(count)]);
const member = z.object({
  full_name: name, state_revision: revision,
  eligibility: z.enum(['ELIGIBLE', 'BLOCKED', 'NEEDS_REVIEW']),
  state: z.enum(['DISCOVERED', 'ASSESSED', 'ELIGIBLE', 'BLOCKED', 'DRY_RUN_OK', 'CONVERTING',
    'CONVERTED', 'VALIDATED', 'ROLLING_BACK', 'ROLLED_BACK', 'CLEANED', 'CONVERTED_EXTERNAL', 'DROPPED']),
});
const coverage = z.enum(['VERIFIED', 'UNVERIFIED', 'NOT_REQUIRED']).nullable();
const writer = z.object({
  full_name: name, job_id: text.nullable(), writer_class: z.enum(['SCHEDULED_JOB', 'EVENT_JOB']),
  next_scheduled_write_at: text.nullish(),
});
const unit = z.object({
  full_name: name, target_kind: text.nullable(), target_id: text.nullable(),
  title: z.string(), remediation: z.string().nullable(),
});

// SQL ties can change order between reads. Sort complete decoded rows (Zod
// fixes the property order), preserving duplicates and every material field.
function canonicalRows<T>(values: T[]): T[] {
  return values.map((value) => ({ value, key: JSON.stringify(value) }))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    .map(({ value }) => value);
}
const unordered = <T extends z.ZodType>(item: T) => z.array(item).transform((values) => canonicalRows(values));

const authority = z.object({
  actor: text.nullable(), total: count, not_authorized: count, unevaluated: count, self_grantable: count,
  unverified: count, authorize_can_close: z.boolean(), text: z.string(), grant_script: z.string(),
  counts: z.object({ AUTHORIZED: count, NEEDS_GRANT: count, SELF_AUTHORIZABLE: count, UNKNOWN: count }),
  tables: z.array(z.object({
    full_name: name, status: z.enum(['UNKNOWN', 'NEEDS_GRANT', 'SELF_AUTHORIZABLE']).nullable(),
    reason: z.string().nullable(), missing: z.array(text), basis: text.nullable(), basis_via: text.nullable(),
    grant_requests: z.array(z.object({ statement: text, ask_text: text })),
  })),
});
const reportSchema = z.object({
  target: text, resolved_as: z.literal('wave'), plan_run_id: text, wave_id: text,
  // A refusal can intentionally omit the review. Keep its reason and impact visible.
  bucket: bucket.optional(), scope_digest: z.string().optional(),
  members: z.array(member.strict()).min(1).max(10_000).optional(),
  actionable_members: z.array(member.strict()).max(10_000).optional(),
  verdict: text, why: text, do_not: z.array(text).min(1), suggestions: unordered(text).optional(),
  recommendation: text, then: z.array(text), next_step: z.unknown(),
  resume_needed: z.literal(false).optional(), operation_id: z.null().optional(),
  blockers: z.array(z.object({ full_name: name, blocker_code: z.string(), remediation_statement: z.string().nullable() })),
  writers: z.object({
    has_adhoc_writer: z.boolean().nullable(), stop_coverage: coverage,
    jobs: unordered(writer.extend({ writer_schedule_verdict: text.nullable(), reason: z.string().nullable(), remediation: text })),
    will_be_paused: unordered(writer),
  }),
  impacts: z.object({
    authority,
    freeze: z.object({
      coverage: z.object({ compaction: coverage, stream: coverage, writer: coverage }),
      will_freeze: z.object({ compaction_actors: unordered(unit), streams: unordered(unit), writer_jobs: unordered(writer) }),
    }),
    post_convert: z.object({ needs_streaming_restart: z.boolean(), needs_reshare: z.boolean(), needs_compat: z.boolean() }),
    external_readers: z.object({ undecided: z.array(name), fgac_required: z.array(name), open_apis: count, compat_on: count }),
  }),
});

// These suggested MCP arguments are evidence of the server's proposal only.
// No argument here is an acknowledgement or gets forwarded to the jobs route.
const proposal = z.strictObject({
  tool: z.literal('mtm_convert'), mutating: z.literal(true), reversible: z.literal(true),
  args: z.strictObject({
    wave_ids: text, expected_plan_run_id: text, expected_scope_digest: text,
    confirm_compaction_paused: z.literal(true), confirm: z.literal(true),
  }),
});
const summarySchema = z.object({
  bucket, membership_complete: z.literal(true), plan_stale: z.literal(false),
  total_tables: sqlCount, dropped: sqlCount, converting: sqlCount, rolling_back: sqlCount, claimed: sqlCount,
  dry_run_ok: sqlCount, converted: sqlCount, validated: sqlCount, cleaned: sqlCount, converted_external: sqlCount,
  blocked: sqlCount, rolled_back: sqlCount, remaining_tables: sqlCount, schema_count: sqlCount,
  fully_migrated: z.boolean(), wave_state: text, group_key: text, wave_writer_verdict: text.nullable(),
  flags_outranking: sqlCount, wave_schema: text,
  open_blocking: sqlCount, open_pre_convert: sqlCount, open_post_convert: sqlCount, open_pre_convert_lease_unverified: sqlCount,
});
const joined = member.extend({
  plan_run_id: text, wave_id: text, bucket, wave_member_count: sqlCount, operation_id: z.string().nullable(),
  has_streaming_writer: z.boolean().nullable(), needs_compatibility_mode: z.boolean().nullable(),
  has_path_based_access: z.boolean().nullable(), has_adhoc_writer: z.boolean().nullable(),
  writer_classes: z.string().nullable(), convert_window_ready: z.boolean().nullable(),
});

// AppKit may parse a JSON container in a STRING cell; useMigrationQuery also
// decodes the two boolean tokens. Compare in that direction only: the exact
// spelling comes from full_name, never from re-serializing a decoded cell.
const tableCell = z.union([text, z.boolean(), z.array(z.json()), z.record(z.string(), z.json())]);
function matchesTableCell(exact: string, cell: z.infer<typeof tableCell>) {
  if (typeof cell === 'string') return cell === exact;
  if (typeof cell === 'boolean') return exact === (cell ? 'true' : 'false');
  if (!exact.startsWith(Array.isArray(cell) ? '[' : '{')) return false;
  try {
    return JSON.stringify(JSON.parse(exact)) === JSON.stringify(cell);
  } catch {
    return false;
  }
}

const detail = joined.extend({
  catalog: text, schema: text, table_name: tableCell, bucket_would_change: z.boolean().nullable(), drift_kind: text.nullable(),
  est_data_copy_minutes: z.union([z.number(), text]).nullish(),
  est_downtime_minutes: z.union([z.number(), text]).nullish(),
  recommended_warehouse: text.nullish(), recommended_cores: sqlCount.nullish(),
}).transform((row, ctx) => {
  const [catalog, schema, table_name] = row.full_name.split('.');
  if (row.catalog !== catalog || row.schema !== schema || !matchesTableCell(table_name, row.table_name)) {
    ctx.addIssue({ code: 'custom', message: 'Table detail conflicts with full_name' });
    return z.NEVER;
  }
  return { ...row, table_name };
});
const evidence = joined.extend({
  current_plan_run_id: text, scope_count: sqlCount, producer_evidence_ok: z.boolean(),
  reader_readiness: z.enum(['NONE', 'UNDECIDED', 'FGAC_REQUIRED', 'OPEN_APIS', 'COMPAT_ON']),
  is_delta_shared: z.boolean().nullable(), blockers: z.string().nullable(),
  writer_schedule_verdict: text.nullable(), writer_schedule_reason: z.string().nullable(),
  next_scheduled_write_at: text.nullable(),
});
const root = z.object({
  wave_id: text, catalog: text, schema: text, table_count: sqlCount,
  managed_status: z.enum(['CONFIGURED', 'NOT_CONFIGURED', 'UNRESOLVED', 'NOT_EVALUATED']),
  managed_location: text.nullable(), managed_scope_type: z.enum(['CATALOG', 'SCHEMA', 'METASTORE']).nullable(),
  source_root: text.nullable(), source_root_count: sqlCount,
});
const rows = z.array(z.record(z.string(), z.unknown()));

export type WaveReport = z.infer<typeof reportSchema>;
type Member = z.infer<typeof member>;
type Scope = z.infer<typeof evidence>;
type Summary = z.infer<typeof summarySchema>;
type Location = z.infer<typeof root>;
type CompleteReport = WaveReport & Required<Pick<WaveReport, 'bucket' | 'members' | 'actionable_members' | 'scope_digest'>>;
export type InspectionReason = 'plan' | 'operation' | 'evidence' | 'location' | 'verdict' | 'changed' | 'read';
export type ReviewedWave = {
  kind: 'ready'; pin: WavePin; report: CompleteReport; locations: Location[];
  summary: Summary; scope: Scope[]; members: z.infer<typeof detail>[];
};
export type WaveReview = ReviewedWave | {
  kind: 'inspect'; reason: InspectionReason; report: WaveReport | null; locations: Location[];
};
export type WaveReads = {
  selected: WaveSelection; current: unknown; summaries: unknown; members: unknown;
  scope: unknown; roots: unknown; report: unknown;
};

export function inspection(reason: InspectionReason, report: WaveReport | null = null, locations: Location[] = []): WaveReview {
  return { kind: 'inspect', reason, report, locations };
}

function completeGroup(report: WaveReport): report is CompleteReport {
  return !!report.bucket && !!report.members && !!report.actionable_members?.length
    && !!report.scope_digest && /^[0-9a-f]{64}$/.test(report.scope_digest)
    && sameMembers(report.members.filter((m) => m.eligibility === 'ELIGIBLE' && m.state === 'DRY_RUN_OK'), report.actionable_members);
}

const authorizeProposal = proposal.extend({
  tool: z.literal('mtm_authorize_convert'),
  args: z.strictObject({ wave_id: text, plan_run_id: text, confirm_execute: z.literal(true), confirm: z.literal(true) }),
});

/** Keep the installer's separately confirmed permissions preview. It never
 * supplies convert authority or calls a Jobs trigger. */
export function permissionPreviewPin(review: WaveReview): WavePin | null {
  if (review.kind !== 'inspect' || review.reason !== 'verdict' || !review.locations.length) return null;
  const { report } = review;
  if (!report || report.verdict !== 'NEEDS_PERMISSION' || !completeGroup(report)) return null;
  const { authority: a } = report.impacts;
  const step = authorizeProposal.safeParse(report.next_step).data;
  const targets = new Set(report.actionable_members.map((m) => m.full_name));
  if (!step || step.args.wave_id !== report.wave_id || step.args.plan_run_id !== report.plan_run_id
    || !a.actor || a.unverified || a.unevaluated || a.authorize_can_close || !a.counts.NEEDS_GRANT
    || a.total !== targets.size || a.not_authorized !== a.tables.length
    || !a.tables.every((t) => targets.delete(t.full_name))
    || !a.tables.some((t) => t.status === 'NEEDS_GRANT')) return null;
  return { plan_run_id: report.plan_run_id, wave_id: report.wave_id };
}

/** Exact set equality, not equal lengths or a join which silently overwrites duplicates. */
function sameMembers(expected: Member[], actual: Member[]) {
  const byName = new Map(actual.map((m) => [m.full_name, m]));
  return expected.length === actual.length && byName.size === actual.length
    && new Set(expected.map((m) => m.full_name)).size === expected.length
    && expected.every((m) => {
      const other = byName.get(m.full_name);
      return other?.state_revision === m.state_revision && other.eligibility === m.eligibility && other.state === m.state;
    });
}

function summaryMatches(s: Summary, members: Member[]) {
  const inState = (state: Member['state']) => members.filter((m) => m.state === state).length;
  // wave_status counts even nonblocking pre-convert actions. Only preflight
  // checks the individual action rows. A started wave stays IN_PROGRESS.
  const expectedState = s.total_tables > s.dry_run_ok ? 'IN_PROGRESS'
    : s.open_pre_convert > 0 ? 'AWAITING_ACTIONS' : 'READY';
  return s.total_tables + s.dropped === members.length && s.dropped === inState('DROPPED')
    && s.converted === inState('CONVERTED') && s.validated === inState('VALIDATED')
    && s.converted_external === inState('CONVERTED_EXTERNAL') && s.cleaned === inState('CLEANED')
    && s.blocked === 0 && s.rolled_back === 0 && s.dry_run_ok === inState('DRY_RUN_OK')
    && s.remaining_tables === s.dry_run_ok && !s.fully_migrated
    && s.wave_state === expectedState && s.flags_outranking === 0 && s.open_pre_convert_lease_unverified === 0
    && s.open_blocking <= s.open_post_convert;
}

function locationsMatch(locations: Location[], members: Member[], summary: Summary) {
  // schema_locations has no plan column. Check its exact wave/schema partition
  // against both generation-bound reads. These are roots, not table paths.
  const counts = new Map<string, number>();
  for (const { full_name } of members) {
    const schema = full_name.slice(0, full_name.lastIndexOf('.'));
    counts.set(schema, (counts.get(schema) ?? 0) + 1);
  }
  return counts.size === summary.schema_count && locations.length === counts.size && locations.every((r) => {
    const key = `${r.catalog}.${r.schema}`;
    return (summary.group_key === r.catalog || summary.group_key === key)
      && (summary.schema_count !== 1 || summary.wave_schema === r.schema)
      && counts.get(key) === r.table_count && counts.delete(key)
      && r.source_root_count <= r.table_count && (r.source_root_count === 1) === !!r.source_root;
  });
}

function impactMatches({ impacts, writers, blockers, actionable_members }: CompleteReport, scope: Scope[]) {
  const { authority: a, external_readers: readers, freeze, post_convert: post } = impacts;
  const active = scope.filter((r) => r.state === 'DRY_RUN_OK');
  const facts = new Map(scope.map((r) => [r.full_name, r]));
  const forReader = (code: Scope['reader_readiness']) => active.filter((r) => r.reader_readiness === code);
  const sameNames = (values: string[], expected: Scope[]) => {
    const set = new Set(values);
    return set.size === values.length && values.length === expected.length && expected.every((r) => set.has(r.full_name));
  };
  const paused = canonicalRows(writers.jobs.map(({ full_name, job_id, writer_class, next_scheduled_write_at }) =>
    ({ full_name, job_id, writer_class, next_scheduled_write_at })));
  const { streams, compaction_actors, writer_jobs } = freeze.will_freeze;
  // Dry run replaces only its own codes. Keep manifest history in scope for
  // display and recheck; the report supplies the current preflight blockers.
  return !blockers.length && active.every((r) => r.has_path_based_access === false)
    && !!a.actor && !a.not_authorized && !a.tables.length && !a.unverified && !a.unevaluated
    && !a.authorize_can_close && !a.self_grantable && !a.counts.UNKNOWN && !a.counts.NEEDS_GRANT
    && !a.counts.SELF_AUTHORIZABLE && a.total === actionable_members.length && a.counts.AUTHORIZED === a.total
    && Object.values(freeze.coverage).every((v) => v === 'VERIFIED' || v === 'NOT_REQUIRED')
    && writers.stop_coverage === freeze.coverage.writer
    && [...streams, ...compaction_actors].every((r) => facts.has(r.full_name))
    && writers.jobs.every((r) => {
      const table = facts.get(r.full_name);
      return table && table.writer_schedule_verdict === r.writer_schedule_verdict
        && (table.writer_schedule_reason || null) === r.reason && table.next_scheduled_write_at === (r.next_scheduled_write_at ?? null);
    })
    && JSON.stringify(paused) === JSON.stringify(writers.will_be_paused)
    && JSON.stringify(paused) === JSON.stringify(writer_jobs)
    && post.needs_streaming_restart === scope.some((r) => r.has_streaming_writer)
    && post.needs_reshare === scope.some((r) => r.is_delta_shared)
    && post.needs_compat === scope.some((r) => r.needs_compatibility_mode)
    && sameNames(readers.undecided, forReader('UNDECIDED')) && sameNames(readers.fgac_required, forReader('FGAC_REQUIRED'))
    && readers.compat_on === forReader('COMPAT_ON').length && readers.open_apis === forReader('OPEN_APIS').length;
}

export function reviewTarget(selected: WaveSelection, plans: unknown, waves: unknown) {
  const current = rows.safeParse(plans).data;
  const summaries = rows.safeParse(waves).data;
  const matches = summaries?.filter((r) => r.wave_id === selected.wave_id) ?? [];
  const pin = reviewPin(selected.plan_run_id, selected.wave_id, current?.length === 1 ? current[0].plan_run_id : null, matches.length);
  if (!pin || summaries?.some((r) => r.plan_run_id !== pin.plan_run_id) || matches[0].bucket !== selected.bucket) return null;
  return { pin, row: matches[0] };
}

export function readWaveReview(input: WaveReads): WaveReview {
  const { selected } = input;
  const target = reviewTarget(selected, input.current, input.summaries);
  if (!target) return inspection('plan');
  const { pin, row } = target;
  const report = reportSchema.safeParse(input.report).data;
  if (!report || report.target !== `wave:${pin.wave_id}` || report.wave_id !== pin.wave_id
    || report.plan_run_id !== pin.plan_run_id || (report.bucket !== undefined && report.bucket !== selected.bucket)) {
    return inspection('evidence');
  }
  const summary = summarySchema.safeParse(row).data;
  const members = z.array(detail).safeParse(input.members).data;
  const scope = z.array(evidence).safeParse(input.scope).data;
  if (summary?.claimed || summary?.converting || summary?.rolling_back
    || report.members?.some((m) => ['CONVERTING', 'ROLLING_BACK'].includes(m.state))
    || members?.some((r) => r.operation_id !== null) || scope?.some((r) => r.operation_id !== null)) {
    return inspection('operation', report);
  }
  const refusal = report.verdict !== 'READY_TO_CONVERT';
  if (!report.members || !members || !scope || !summary) return inspection(refusal ? 'verdict' : 'evidence', report);
  const total = report.members.length;
  const details = new Map(members.map((m) => [m.full_name, m]));
  const facts = new Map(scope.map((m) => [m.full_name, m]));
  if (!sameMembers(report.members, members) || !sameMembers(report.members, scope)
    || [...members, ...scope].some((r) => r.plan_run_id !== pin.plan_run_id || r.wave_id !== pin.wave_id
      || r.bucket !== selected.bucket || r.wave_member_count !== total || (r.has_streaming_writer && r.bucket !== 'streaming'))
    || members.some((r) => r.bucket_would_change || r.drift_kind !== null)
    || scope.some((r) => {
      const m = details.get(r.full_name);
      return !m || r.current_plan_run_id !== pin.plan_run_id || r.scope_count !== total || !r.producer_evidence_ok
        || r.has_streaming_writer !== m.has_streaming_writer || r.needs_compatibility_mode !== m.needs_compatibility_mode
        || r.has_path_based_access !== m.has_path_based_access || r.has_adhoc_writer !== m.has_adhoc_writer
        || r.writer_classes !== m.writer_classes || r.convert_window_ready !== m.convert_window_ready;
    })) return inspection('evidence', report);

  const allRoots = rows.safeParse(input.roots).data;
  const locations = z.array(root).safeParse(allRoots?.filter((r) => r.wave_id === pin.wave_id)).data;
  if (!locations || !locationsMatch(locations, report.members, summary)) return inspection('location', report);
  if (refusal) return inspection('verdict', report, locations);
  if (locations.some((r) => r.managed_status !== 'CONFIGURED' || !r.managed_location || !r.managed_scope_type)) {
    return inspection('location', report, locations);
  }
  const step = proposal.safeParse(report.next_step).data;
  if (!step || step.args.wave_ids !== pin.wave_id || step.args.expected_plan_run_id !== pin.plan_run_id
    || step.args.expected_scope_digest !== report.scope_digest || !completeGroup(report) || !summaryMatches(summary, report.members)
    || report.members.some((m) => m.eligibility !== 'ELIGIBLE'
      || !['DRY_RUN_OK', 'CONVERTED', 'VALIDATED', 'CONVERTED_EXTERNAL', 'CLEANED', 'DROPPED'].includes(m.state))
    || !impactMatches(report, scope)) return inspection('evidence', report);
  // wave_members orders by size, not identity. A tie can arrive in either order.
  return {
    kind: 'ready', pin, report: { ...report, next_step: step }, summary, locations,
    scope: report.members.map((m) => facts.get(m.full_name)!),
    members: report.members.map((m) => details.get(m.full_name)!),
  };
}

/** Compare decoded material facts, not arbitrary HTTP metadata. Never create a digest here. */
export function sameWaveReview(a: WaveReview, b: WaveReview): boolean {
  return a.kind === 'ready' && b.kind === 'ready' && JSON.stringify(a) === JSON.stringify(b);
}
