import {
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@databricks/appkit-ui/react';
import type { QueryRegistry } from '@databricks/appkit-ui/react';
import { Link, useLocation } from 'react-router';
import { useCatalog } from '../../context/CatalogProvider';
import { FinishStepCta } from '../../components/FinishStepCta';
import { JobTriggerDialog } from '../../components/JobTriggerDialog';
import { validTriggerParams } from '../../hooks/jobTriggerContract';
import { DIALOG_COPY, REVIEW_ENTRY, dialogProps } from '../../lib/sectionCopy';
import { Stepper, type StepperStep, type StepStatus } from '../../components/Stepper';
import { formatBytes } from '../../lib/bytes';
import { finishScope } from '../../lib/finishScope.pure';
import { exactSchemaScope } from '../overview/guidedConvertScope.pure';
import {
  BulkStep,
  nextBulkStep,
  readerStepNote,
  rolledBackStepNote,
  type BatchRollup,
  type BulkStepValue,
} from './bulkBatches.pure';
import { batchGates, remainingToConvert } from './batchGates.pure';
import { batchReviewTarget } from './batchReview.pure';
import { BatchReviewDialog } from './BatchReviewDialog';
import { BATCH_REVIEW_COPY } from './batchReviewCopy';
import { BulkPrechecksPanel } from './BulkPrechecksPanel';
import { AUTHORITY_PROVENANCE, leaseCardView } from './bulkLease.pure';

/** One joined `wave_parallel_groups ⋈ wave_status` row — carries both group + status columns. */
export type BatchMemberRow = QueryRegistry['wave_parallel_groups']['result'][number];

const STEP_LABEL: Record<BulkStepValue, string> = {
  [BulkStep.DRY_RUN]: 'Re-run dry run',
  [BulkStep.FREEZE]: 'Bulk freeze',
  [BulkStep.LEASE]: 'Bulk authorize',
  [BulkStep.CONVERT]: 'Bulk convert',
  [BulkStep.VALIDATE]: 'Bulk validate',
  [BulkStep.UNFREEZE]: 'Bulk unfreeze',
  [BulkStep.RESHARE]: 'Bulk re-share',
  [BulkStep.COMPAT]: 'Bulk external readers',
  [BulkStep.OPTIMIZE]: 'Bulk optimize',
  [BulkStep.DONE]: 'Done — batch converted, validated and finished',
};

const ROLLUP_BADGE: Record<BatchRollup['rollup'], string | undefined> = {
  READY: 'border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success-foreground)]',
  DONE: 'border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success-foreground)]',
  AWAITING_ACTIONS:
    'border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning-foreground)]',
  ROLLED_BACK:
    'border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning-foreground)]',
  BLOCKED: undefined,
  IN_PROGRESS: undefined,
};

/** Bracket step statuses — everything before the recommended step is done, the recommended
 *  step is active, everything after is pending; a BLOCKED batch marks convert blocked. A batch
 *  with a rolled-back member leads with the dry run it owes. */
function bracketSteps(rollup: BatchRollup, recommended: BulkStepValue): StepperStep[] {
  const rolledBack = recommended === BulkStep.DRY_RUN;
  const order: BulkStepValue[] = [
    ...(rolledBack ? [BulkStep.DRY_RUN] : []),
    BulkStep.FREEZE,
    BulkStep.LEASE,
    BulkStep.CONVERT,
    BulkStep.VALIDATE,
    BulkStep.UNFREEZE,
    BulkStep.RESHARE,
    BulkStep.COMPAT,
    BulkStep.OPTIMIZE,
  ];
  const labels = [...(rolledBack ? ['Dry run'] : []), 'Freeze', 'Authorize', 'Convert', 'Validate', 'Unfreeze', 'Re-share', 'External readers', 'Optimize'];
  const activeIdx = recommended === BulkStep.DONE ? order.length : order.indexOf(recommended);
  const blocked = rollup.rollup === 'BLOCKED';
  return order.map((step, i) => {
    let status: StepStatus;
    if (blocked && step === BulkStep.CONVERT) status = 'blocked';
    else if (i < activeIdx) status = 'done';
    else if (i === activeIdx) status = 'active';
    else status = 'pending';
    return { id: step, label: labels[i], status };
  });
}

function WarehouseSizing({ members }: { members: BatchMemberRow[] }) {
  const suggestions = members.map((m) => ({
    wave: m.wave_id, scope: m.group_key, size: m.recommended_warehouse?.trim(),
  }));
  const sizes = new Set(suggestions.map(({ size }) => size).filter(Boolean));
  if (!sizes.size) return <p>Warehouse size not reported</p>;
  if (sizes.size === 1 && suggestions.every(({ size }) => size)) {
    return <p>Suggested warehouse: {suggestions[0].size}</p>;
  }
  return (
    <>
      <p>{sizes.size > 1 ? 'Warehouse size varies by wave' : 'Warehouse size missing for some waves'}</p>
      <ul aria-label="Suggested warehouse by wave" className="flex flex-wrap gap-x-4 gap-y-1">
        {suggestions.map(({ wave, scope, size }) => (
          <li key={wave}>{scope} ({wave}): {size || 'not reported'}</li>
        ))}
      </ul>
    </>
  );
}

/**
 * One card per parallel `batch_id` — the app twin of a `11_bulk_cockpit` scorecard card. It
 * REFLECTS the rollup (readiness, stats, recommended next) and TRIGGERS the four bulk jobs, the
 * batch lease (`03d`), and the batch finish step through the shared `FinishStepCta` (`08` / `08b` /
 * `08c` with `batch_id`), each honestly gated per the rollup (`batchGates`). It computes nothing and mutates nothing — the operator
 * confirms and launches each step; the engine enforces every gate.
 */
export function BatchCard({
  rollup,
  members,
  planRunId,
  bulkMaxParallel,
  recommendedBatch,
}: {
  rollup: BatchRollup;
  members: BatchMemberRow[];
  planRunId: string | null;
  bulkMaxParallel: number;
  recommendedBatch?: boolean;
}) {
  const recommended = nextBulkStep(rollup);
  const lease = leaseCardView(rollup);
  const batchId = rollup.batch_id;
  const waveCount = rollup.total_count;
  const memberNames = members.map((m) => m.group_key || m.wave_id);

  const planResolved = !!planRunId && planRunId === rollup.plan_run_id
    && members.length === waveCount && members.every((m) => m.plan_run_id === planRunId && m.batch_id === batchId);
  const gates = batchGates(rollup, planResolved);
  const target = batchReviewTarget(rollup, members, planRunId);
  const remaining = target && remainingToConvert(target.rows);
  const { catalog, schema, user, workspaceHost, workspaceId, refreshToken } = useCatalog();
  const location = useLocation();
  // A config refresh can change workspace identity without changing the refresh token.
  const reviewKey = JSON.stringify(
    [location.key, catalog, schema, user, workspaceHost, workspaceId, refreshToken, target],
    (key, value: unknown) => key === 'as_of' || key === 'batch_as_of' ? undefined : value,
  );
  const isPrimary = (step: BulkStepValue) => recommended === step;
  const rolledBackNote = rolledBackStepNote(rollup);
  const rechecks = rolledBackNote && isPrimary(BulkStep.DRY_RUN) ? rollup.dry_run_scopes ?? [] : [];
  const readerNote = readerStepNote(rollup);

  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1.5">
            <CardTitle className="font-mono">{batchId}</CardTitle>
            <CardDescription>
              {rollup.parallel_degree > 1
                ? `Planned capacity: Up to ${rollup.parallel_degree} waves in parallel (default limit ${bulkMaxParallel})`
                : 'One wave at a time'}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {recommendedBatch ? (
              <Badge
                variant="outline"
                className="border-[var(--success-border)] text-[var(--success-foreground)]"
              >
                Suggested batch
              </Badge>
            ) : null}
            <Badge
              variant={rollup.rollup === 'BLOCKED' ? 'destructive' : 'outline'}
              className={ROLLUP_BADGE[rollup.rollup]}
            >
              {rollup.rollup}
            </Badge>
          </div>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap gap-1.5">
          {members.map((m) => {
            const ready = m.wave_state === 'READY';
            return (
              <Badge key={m.wave_id} variant="outline" className="max-w-full font-mono text-[11px] whitespace-normal">
                {(m.group_key || m.wave_id) + (ready ? ' \u2713' : '')}
              </Badge>
            );
          })}
        </div>

        <div className="space-y-1 text-xs tabular-nums text-muted-foreground">
          <p>Batch plan: {BATCH_REVIEW_COPY.tables(rollup.table_count)} · {formatBytes(rollup.size_bytes)} · ~{Math.round(rollup.est_copy_min)} min copy</p>
          {remaining && (
            <p>Remaining to convert: {BATCH_REVIEW_COPY.tables(remaining.tables)} in {remaining.waves.length} wave{remaining.waves.length === 1 ? '' : 's'}</p>
          )}
          <p>Estimated table switch: {Math.round(rollup.max_downtime_min)} min. Workloads may stay paused longer.</p>
          <WarehouseSizing members={members} />
        </div>

        <div className="flex flex-col gap-1 text-xs">
          <div>
            <span className="text-muted-foreground">{recommendedBatch ? 'Suggested batch step' : 'Batch step'}: </span>
            <span className="font-medium text-foreground">{STEP_LABEL[recommended] ?? 'Review outstanding work'}</span>
          </div>
          {recommended === BulkStep.DONE && (
            <p>This decision covers this batch only. Check Migration for held tables and Activity for individual runs.</p>
          )}
          {rolledBackNote ? <p className="text-muted-foreground">{rolledBackNote}</p> : null}
          {rollup.remaining_reasons && rollup.remaining_reasons !== rolledBackNote && (
            <p>{rollup.remaining_reasons}</p>
          )}
          {!rollup.plan_finished && !!rollup.deferred_post_convert && (
            <p>{BATCH_REVIEW_COPY.deferred(rollup.deferred_post_convert)}</p>
          )}
          {!rollup.next_step && <Link to="/runs" className="underline">Inspect Activity</Link>}
          {gates.convert.enabled && !target && <p role="status">{BATCH_REVIEW_COPY.unavailable}</p>}
          {readerNote ? (
            <p className="text-[var(--warning-foreground)]">
              {readerNote}{' '}
              <Link to="/workstreams/compat_mode" className="underline">
                External readers
              </Link>
            </p>
          ) : null}
          {lease.hints.map((hint) => (
            <p key={hint} className="text-muted-foreground">
              {hint}
            </p>
          ))}
        </div>

        <p className="text-xs text-muted-foreground">Check marks show reported readiness or step order, not verification of a run.</p>
        <Stepper variant="bracket" steps={bracketSteps(rollup, recommended)} />

        {rechecks.length > 0 && <p className="text-sm">{REVIEW_ENTRY.schemaWarning}</p>}
        <div className="flex flex-wrap items-center gap-2">
          {rechecks.map((d) => {
            // The shared rollup trims group keys and expands catalog groups to '*'.
            // Only launch from an unchanged, named schema in the original wave.
            const member = members.find((m) => m.wave_id === d.wave_id);
            const scope = exactSchemaScope(member?.group_key);
            if (!scope || scope.label !== `${d.catalog_filter}.${d.schema_filter}` || !validTriggerParams('dry_run', scope.params)) {
              const query = planResolved && planRunId ? new URLSearchParams({ plan: planRunId, wave: d.wave_id }) : null;
              return (
                <Link key={d.wave_id} className="text-sm underline" to={query ? `/waves?${query}` : '/waves'}>
                  Inspect {d.wave_id} and choose individual schemas
                </Link>
              );
            }
            return (
              <JobTriggerDialog
                key={scope.label}
                alias="dry_run"
                {...dialogProps(REVIEW_ENTRY.dryRun, { scope: scope.label })}
                triggerVariant="default"
                triggerSize="sm"
                triggerDisabled={!gates.dryRun.enabled}
                disabledReason={gates.dryRun.reason}
                params={scope.params}
              />
            );
          })}
          <JobTriggerDialog
            alias="bulk_freeze"
            {...dialogProps(DIALOG_COPY.bulkPausePlan, { scope: batchId })}
            triggerVariant="outline"
            triggerSize="sm"
            triggerDisabled={!gates.freeze.enabled}
            disabledReason={gates.freeze.reason}
            params={{ plan_run_id: planRunId ?? undefined, batch_id: batchId, confirm_execute: false }}
          />
          <JobTriggerDialog
            alias="bulk_freeze"
            {...dialogProps(DIALOG_COPY.bulkPause, { scope: batchId })}
            triggerVariant={isPrimary(BulkStep.FREEZE) ? 'default' : 'secondary'}
            triggerSize="sm"
            triggerDisabled={!gates.freeze.enabled}
            disabledReason={gates.freeze.reason}
            params={{ plan_run_id: planRunId ?? undefined, batch_id: batchId, confirm_execute: true }}
            confirmText={batchId}
          />
          <JobTriggerDialog
            alias="lease_ownership"
            {...dialogProps(DIALOG_COPY.bulkLeasePlan, { scope: batchId })}
            triggerVariant="outline"
            triggerSize="sm"
            triggerDisabled={!gates.lease.enabled}
            disabledReason={gates.lease.reason}
            notes={<span>{AUTHORITY_PROVENANCE}</span>}
            params={{ plan_run_id: planRunId ?? undefined, batch_id: batchId, confirm_execute: false }}
          />
          <JobTriggerDialog
            alias="lease_ownership"
            {...dialogProps(DIALOG_COPY.bulkLease, { scope: batchId })}
            triggerVariant={isPrimary(BulkStep.LEASE) ? 'default' : 'secondary'}
            triggerSize="sm"
            triggerDisabled={!gates.lease.enabled}
            disabledReason={gates.lease.reason}
            notes={<span>{AUTHORITY_PROVENANCE}</span>}
            affected={{ count: rollup.open_lease_to_convert || (rollup.open_pre_convert_lease ?? 0), scope: batchId, names: memberNames }}
            params={{ plan_run_id: planRunId ?? undefined, batch_id: batchId, confirm_execute: true }}
            confirmText={batchId}
          />
          <BatchReviewDialog key={reviewKey} target={target} reason={gates.convert.reason} />
          <JobTriggerDialog
            alias="bulk_validate"
            {...dialogProps(DIALOG_COPY.bulkCheck, { scope: batchId })}
            triggerVariant={isPrimary(BulkStep.VALIDATE) ? 'default' : 'secondary'}
            triggerSize="sm"
            triggerDisabled={!gates.validate.enabled}
            disabledReason={gates.validate.reason}
            params={{ plan_run_id: planRunId ?? undefined, batch_id: batchId }}
          />
          <JobTriggerDialog
            alias="bulk_unfreeze"
            {...dialogProps(DIALOG_COPY.bulkRestartPlan, { scope: batchId })}
            triggerVariant="outline"
            triggerSize="sm"
            triggerDisabled={!gates.unfreeze.enabled}
            disabledReason={gates.unfreeze.reason}
            params={{ plan_run_id: planRunId ?? undefined, batch_id: batchId, confirm_execute: false }}
          />
          <JobTriggerDialog
            alias="bulk_unfreeze"
            {...dialogProps(DIALOG_COPY.bulkRestart, { scope: batchId })}
            triggerVariant={isPrimary(BulkStep.UNFREEZE) ? 'default' : 'secondary'}
            triggerSize="sm"
            triggerDisabled={!gates.unfreeze.enabled}
            disabledReason={gates.unfreeze.reason}
            params={{ plan_run_id: planRunId ?? undefined, batch_id: batchId, confirm_execute: true }}
            confirmText={batchId}
          />
        </div>
        {target && (
          <BulkPrechecksPanel key={reviewKey} members={members} planRunId={target.plan_run_id} cap={bulkMaxParallel} />
        )}
        {gates.finishKind ? (
          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <span className="text-xs text-muted-foreground">
              Finish step for the whole batch ({rollup.finish_step ? STEP_LABEL[rollup.finish_step] : 'finish'}).
              Review all member waves before confirming.
            </span>
            <FinishStepCta
              kind={gates.finishKind}
              scope={finishScope({ planRunId, batchId })}
              surface="light"
              size="sm"
              fallback={null}
            />
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
