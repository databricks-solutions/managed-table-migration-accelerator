/**
 * workstreams.data — sample Workstream tracks taught by the academy, each keyed to the real
 * `migration_actions` kinds and phases the engine emits (backend/src/migration/actions.py).
 * Kept as pure data (no JSX) so the pure test can import it and assert kind coverage against
 * `ACTION_KINDS`. Examples explain impact, not commands for operating on real resources.
 */

import type { WorkstreamTrack } from './workstreams.pure';
import { HOW_HELP, HOW_LABELS, HOW_LINKS } from './howCopy';

export const TRACKS: WorkstreamTrack[] = [
  {
    id: 'path_access',
    label: 'Path-based access',
    signal: 'has_path_based_access · path_redirect_verdict · path_redirect_optin_status',
    what: 'A consumer uses a storage path instead of the table name. Recheck every previously located source after fixing it. External tools cannot be scanned and require 90 days without path use.',
    steps: [
      {
        kind: 'FIX_PATH_ACCESS',
        phase: 'PRE_CONVERT',
        blocking: true,
        appRole: 'ADVISORY',
        sample: 'spark.table("prod.sales.orders")  # was: spark.read.format("delta").load("s3://…")',
        detail:
          `${HOW_HELP.path} Redirect needs a reason and explicit opt-in. Every Databricks consumer must qualify: DBR 18.1+ for reads, 18.2+ for writes or proven Serverless. External or unknown consumers cannot opt in. Recheck eligibility if consumers change.`,
      },
    ],
    repeatAfterRollback: false,
    youDo: 'Use catalog.schema.table and check the new scan verdict. If relying on redirect, account for extra latency and restart path-based streams.',
    liveLinks: [
      { to: '/workstreams/path_access', label: 'Path findings' },
      { to: '/runbook', label: 'Do by hand' },
    ],
  },
  {
    id: 'compaction',
    label: 'Compaction / OPTIMIZE / VACUUM',
    signal: 'has_recurring_compaction · compaction_sources',
    what: `Concurrent maintenance can cause conversion to fail. ${HOW_HELP.maintenance}`,
    steps: [
      {
        kind: 'FREEZE_COMPACTION',
        phase: 'PRE_CONVERT',
        blocking: true,
        appRole: 'RUNS_GATED',
        job: 'job_03c_freeze',
        attributedOnly: true,
        sample: 'Example: a schema pause can affect tables outside the reviewed wave.',
        detail:
          'Preview jobs and schema settings. Approve each required pause and verify it took effect. Only a human in Jobs can confirm an ambiguous maintenance workspace after independent verification.',
      },
      {
        kind: 'UNFREEZE_COMPACTION',
        phase: 'POST_CONVERT',
        blocking: false,
        appRole: 'RUNS_GATED',
        job: 'job_05b_unfreeze_verify',
        attributedOnly: true,
        sample: 'Check the prior setting, all dependent tables and the next trigger before restoring.',
        detail: HOW_HELP.forward,
      },
    ],
    repeatAfterRollback: false,
    youDo: 'Coordinate manual stops with owners. Keep VACUUM away from protected files. Check maintenance obligations again after rollback.',
    liveLinks: [
      { to: '/workstreams/maintenance', label: HOW_LABELS.retirement },
      HOW_LINKS.workloads,
      { to: '/runbook', label: 'Do by hand' },
    ],
  },
  {
    id: 'streaming',
    label: HOW_LABELS.readers,
    signal: 'has_streaming_writer · streaming_plan',
    what: 'Identify streams and pipelines that read or write the table. Recorded writers may not include every reader. Coordinate stops and trigger pauses before conversion or rollback.',
    steps: [
      {
        kind: 'STOP_STREAM',
        phase: 'PRE_CONVERT',
        blocking: false,
        appRole: 'RUNS_GATED',
        job: 'job_03c_freeze',
        attributedOnly: true,
        sample: 'Stop the attributed job/pipeline for the conversion window (checkpoint preserved).',
        detail:
          'Approve stops for identified jobs and pipelines. Conversion checks attributed stops separately from the queue. Missing attribution does not establish that a stream stopped.',
      },
      {
        kind: 'RESTART_STREAM',
        phase: 'POST_CONVERT',
        blocking: false,
        appRole: 'RUNS_GATED',
        job: 'job_05b_unfreeze_verify',
        attributedOnly: true,
        sample: 'Pipeline restart: full_refresh=False. Preserve the checkpoint.',
        detail: HOW_HELP.restart,
      },
    ],
    repeatAfterRollback: true,
    youDo: 'Handle unidentified streams with their owners. Verify a new run or update after conversion and again after rollback. An earlier restart does not count.',
    liveLinks: [
      { to: '/workstreams/streaming', label: HOW_LABELS.readers },
      HOW_LINKS.workloads,
      { to: '/runbook', label: 'Do by hand' },
    ],
  },
  {
    id: 'writer_jobs',
    label: 'Writer jobs',
    signal: 'writer_classes · writer_sources',
    what: 'A scheduled or event-triggered job writes the table. Schedule estimates are advisory. They neither approve nor block conversion. Missing evidence does not mean idle.',
    steps: [
      {
        kind: 'STOP_WRITER_JOB',
        phase: 'PRE_CONVERT',
        blocking: true,
        appRole: 'RUNS_GATED',
        job: 'job_03c_freeze',
        attributedOnly: true,
        sample: 'Check the prior trigger state and active runs before approving the pause.',
        detail: 'Pausing a shared job can cancel active runs and interrupt unrelated tables. Verify the pause and coordinate manual stops for ad hoc or external writers.',
      },
      {
        kind: 'RESTART_WRITER_JOB',
        phase: 'POST_CONVERT',
        blocking: false,
        appRole: 'RUNS_GATED',
        job: 'job_05b_unfreeze_verify',
        attributedOnly: true,
        sample: 'Only restore an eligible trigger that was active before the pause.',
        detail: 'Restoring a schedule does not prove a run started. Keep prior pauses in place. Check each shared dependency and review any cancelled work with the owner.',
      },
    ],
    repeatAfterRollback: true,
    youDo: `Verify triggers after conversion or rollback. ${HOW_HELP.uncertain}`,
    liveLinks: [
      { to: '/workstreams/writer_jobs', label: 'Writer-jobs cockpit' },
      { to: '/runbook', label: 'Do by hand' },
    ],
  },
  {
    id: 'consumer_dbr',
    label: 'Below-floor runtimes',
    signal: 'has_below_floor_consumer',
    what: 'A reader or writer runs below the recommended DBR 15.4 LTS.',
    steps: [
      {
        kind: 'UPGRADE_CONSUMER_DBR',
        phase: 'PRE_CONVERT',
        blocking: false,
        appRole: 'ADVISORY',
        sample: 'Uninterrupted name-based reads during the switch require DBR 16.4 LTS or later.',
        detail:
          'The app flags below-floor consumers from lineage and runtime evidence — it cannot change consumer runtimes. Unresolved consumers are not confirmed safe.',
      },
    ],
    repeatAfterRollback: false,
    youDo: 'Upgrade those consumers to DBR 15.4 LTS+ before they read the converted table.',
    liveLinks: [
      HOW_LINKS.held,
      { to: '/runbook', label: 'Do by hand' },
    ],
  },
  {
    id: 'delta_sharing',
    label: HOW_LABELS.sharing,
    signal: 'is_delta_shared',
    what: 'The table is shared via Databricks-to-Databricks Delta Sharing. Recipients are not auto-updated to the new managed location after convert.',
    steps: [
      {
        kind: 'RESHARE_D2D',
        phase: 'POST_CONVERT',
        blocking: false,
        appRole: 'RUNS_GATED',
        job: 'job_08_reshare',
        sample: 'Review each identified share: remove and re-add the table with history.',
        detail:
          'After approval the job re-shares and verifies membership. Unidentified shares require manual review. Coordinate any interruption with recipients.',
      },
    ],
    repeatAfterRollback: false,
    youDo: 'Verify the share and recipient access. If necessary, defer with a reason and reopen later.',
    liveLinks: [
      { to: '/workstreams', label: 'Live queue' },
      { to: '/runbook', label: 'Do by hand' },
    ],
  },
  {
    id: 'compat',
    label: 'External readers',
    signal: 'needs_compatibility_mode',
    what: 'Non-Databricks clients need to keep reading after convert. Preferred: point them at the UC open APIs (Delta clients via the Unity REST API, Iceberg clients via the Iceberg REST catalog), which read the one managed copy, then mark the step not needed. Only if a reader cannot, Compatibility Mode serves a second read-only copy at an empty external location only you can choose.',
    steps: [
      {
        kind: 'ENABLE_COMPAT',
        phase: 'POST_CONVERT',
        blocking: false,
        appRole: 'RUNS_GATED',
        job: 'job_08b_enable_compat',
        sample: 'Compatibility Mode: a distinct, empty external location for each managed table.',
        detail:
          'Record the open APIs decision or review the fallback with the reader team. Missing or shared locations require manual attention. Neither option serves tables with row filters or column masks.',
      },
    ],
    repeatAfterRollback: false,
    youDo: 'Check reader warnings before conversion. Verify access afterward. Where fine-grained controls apply, review cross-engine access policies with the owner.',
    liveLinks: [
      { to: '/workstreams/compat_mode', label: 'External readers' },
      { to: '/runbook', label: 'Do by hand' },
    ],
  },
];
