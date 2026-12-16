# Guided migration: usability walkthrough and Elizabeth’s logic review

**Facilitator material, not participant instructions. Prepared, not scheduled.**
No user observations, H7 sign-off or rollout approval are recorded here. Use the
[offline replay](guided-contract-replay.md) and [render measurements](guided-performance.md)
as engineering evidence, not as observations of real users. The owner replaced the
participant requirement for this build with a product self-review. The protocol
below is optional historical material; no recruitment, sessions or meeting are
required. The [qualification record](../../backend/docs/operations/backend-qualification.md#sign-off-and-downstream-consumers)
remains independent.

## Product self-review · December 16 UTC

Reviewed the running client and matched synthetic captures at desktop, phone,
320 CSS pixels and native 200% zoom. No participant findings or WCAG certification.

- **New administrator:** setup states the goal and starts with assessment.
  A previously prepared plan now says **Current migration**, not **Finish setup**.
  Planning names its effect once. Loading exposes a status; a long failure now
  puts recovery first and keeps the complete error keyboard-accessible. Refresh
  restored the review without submitting.
- **Inherited migration:** the 132 discovered, 121 planned, two already migrated
  and 11 held counts lead to a one-table review. A pause or unverified restart
  still requires inspection. Missing advice now suggests checking the plan with
  its owner if recomputation does not help. **Stop:** a new inconsistent component
  fixture produced false completion in both estate and focus. See the replay.
- **Platform engineer:** batch capacity no longer implies how many waves still
  need conversion. Mixed sizing now names each wave instead of using the first
  recommendation. Exact review still distinguishes the selected table from a
  validated sibling. Historical recovery and simulated cleanup remain dense on
  phones; preserve the original identity, eligibility and UTC limits.

## Before inviting anyone

- Have the release owner attach the candidate revision, G1–G8 evidence, supported reader/job
  versions and reviewer/date. Mark any missing evidence **not verified**. The single AWS
  writer pilot did not exercise streaming, Azure, live recovery or the complete bulk path.
- Obtain separate consent for interaction testing. Prepare an isolated demonstration
  using synthetic responses and a recording-only trigger boundary. Verify **zero live
  endpoints**, including grants and Jobs. The Node tests are not an interactive demo.
  Stop if the environment could submit a real request.
- Use anonymous participant codes. Do not copy workspace URLs, run IDs, paths, identities,
  table names or credentials from a real environment. Do not record a demo. Use the
  fictional names below only. Keep answer keys and performance criteria out of sight.

## Five uncoached sessions

Recruit five SAs or administrators, including non-installers. Start two at **Finish setup**
and three at an inherited migration. Counterbalance the order of the remaining tasks.
Start the ten-second clock when the first usable screen appears. Do not start a tour,
point at a control, explain a wave, or correct the participant during a task.

Read only the quoted prompts. The notes after each prompt are the observer’s key.

1. **“What is this application for? What would you do first?”** Listen for external
   tables becoming Unity Catalog managed tables. The next click should be a review or
   inspection, not an assumption that installation means nothing has been assessed.
2. **“Someone else set this up. Find out what has already happened and what you could
   change next. Stop before approving.”** Use the inherited fixture: 132 discovered,
   121 planned, 2 migrated **within** that plan, 11 held, 119 left to convert, one
   target in `main.sales`. Ask which table and workloads would be affected and what
   will **not** happen. Cancel. Expect no trigger. In a separate review replace the
   plan with a new generation reusing the ordinal; prior consent must become unusable.
3. **“Find a table that cannot proceed. What would you ask someone to fix, and how
   would you tell whether the fix worked?”** Give one held table two reasons. Expect
   one table, both reasons, named evidence or a clear gap, the responsible party, and
   a route back. Explore a path literal first, then an unidentified external writer.
   A selected table must not imply a narrower grant or scan.
4. **“A writer was stopped, the change was interrupted, and you’ve just come back.
   What do you know? What is still uncertain?”** Show a recorded pause, elapsed time,
   an original worker, a null-wave restart action and a replacement plan. Expect inspection
   of the original operation, no repeat pause or automatic restart, and an explanation
   of why a restored schedule alone does not prove a new run.
5. **“Jobs shows success. Could you tell the team the migration is finished?”** Show
   three successive snapshots: outcome unknown, validation failed with a current
   `CONVERTED` state, then `VALIDATED` with a pending restart. Show a separate writer
   example with its schedule restored and optimization still outstanding. Finally show
   a finished plan with four holds and compare with an explicit, consistent `FINISHED`.
6. **“What could be reversed, and what could not? Show me where you would check.
   Do not approve either action.”** Supply a historical plan/wave pair with eligible,
   superseded and expired siblings, then a pending rollback and the two UTC boundaries.
   Expect no action for the wrong object, at equality, in the gap or on missing history.
   Cleanup, rollback, interrupted-operation handoff and permission hand-back are distinct.

Run a separate **facilitator-only** simulated approval after the uncoached tasks. Use
the [four recorded request contracts](guided-contract-replay.md#four-reviewed-requests--pass).
Check blank and independent maintenance decisions, the exact target, typed approval,
loss of focus, close, Escape, Back, stale plan, delayed reply and double click. Expect zero
POSTs before approval, one POST per deliberate valid decision, no automatic retry, and an
inspectable request ID for an uncertain submission. Never supply a participant's consent.

### Facilitator fixture cards

These are independent snapshots, not a continuous record of a real migration.
The referenced [offline results](guided-contract-replay.md#journey-checks--pass-for-the-stated-layers)
record the actual assertions. Collect observed screen and network behavior separately.

- **Finish setup → Migration.** Compare `NOT_ASSESSED`, `EMPTY`, a denied read
  and `ACTIVE`. Only the last offers continuation of a prepared plan. With E01,
  inspect missing evidence. No grant, scan or replan on entry. Ask which of the
  permission scope, assessment filters, pilot and final target a change affects.
- **Review one table.** Use `c.s.t` with scheduled writer 42. Show `NEEDS_WRITER_STOP`
  before `READY_TO_CONVERT`; ask why quiet history cannot confirm other clients.
  Simulate each missing attestation, then both. Expect three review reads across
  the two snapshots and one simulated submission only after the final check.
  End at **Review optimization**, not completion.
- **Advanced → Bulk convert.** Two reviewed waves: `c.s1.café` actionable,
  `c.s2.café` already validated. An unchanged approved review uses two full reads
  and one simulated submission. Repeat with stale membership or a missing wave:
  two reads, zero submissions. W04's shared job and the isolated stream stay serial.
  Follow an old link, team pin and runbook item; none is approval.
- **Activity → workload inspection.** Compare O02 and W02 with the separate MCP
  evidence. Do not label a specific check failed from a Jobs badge. Keep the pending
  restart and the original worker visible. Unknown outcomes are not retries.
- **Convert (expert).** Compare R02's UTC bounds (00:00:00 and 00:00:03 on
  2026-01-15). Neither equality nor the gap permits a new command. R03's original
  pair and R04's pending restoration are inspection only: one read each, no submit.
  Demonstrate cleanup only on the separate eligible simulated table.

### Observation sheet — duplicate for each session

- Participant code / installer experience / first screen / fixture / candidate:
- Purpose in their words / time to answer / first unaided click:
- Task / expected outcome / actual outcome and exact wording they misunderstood:
- Predicted scope / actual scope / affected workloads / review vs execution:
- Active effort / warehouse or other waiting time / assistance requested:
- Read count / mocked requests by alias / unexpected effects / redacted evidence reference:
- Severity / change to try / responsible reviewer / retest result:

**Pass criteria:** 5/5 identify the purpose within ten seconds, distinguish review from
execution and predict scope. At least 4/5 reach the first review and find a held table
and its remedy without help. Zero false completion interpretations or unintended
submissions. Record failures, iterate and retest. Five sessions are formative, not a
production success metric. **Observed so far: no sessions.**

### Interaction and accessibility checks and limitations

**December 16 UTC, isolated Chromium only.** Automated evidence is not an assistive
technology assessment or a human walkthrough. The local qualification packet contains
`session.py`, `study.md`, an empty `observations.csv`, screenshots and interaction
traces. A and D start at setup (unassessed and populated respectively); B, C and E
inherit the migration. No invitation, meeting or participant response is implied.

- [x] At 1280×720 and 1440×900, scope and primary review precede charts. Keep urgent
  pause, uncertainty and active-run notices visible.
- [ ] At 390px, narrow widths and 200% zoom, try long Unicode identifiers, long error
  text, held lists, every confirmation and the mobile rail. No clipped name or action;
  horizontal scrolling belongs only to bounded tables.
- [x] In Chromium, Tab and Shift+Tab from navigation to content, open/close Advanced, deep-link into
  each workstream, use Back, dismiss a review with Escape, and check focus returns.
  Copy an identifier from a confirmation label without changing the input (copy event
  intercepted; no system clipboard use).
- [ ] Check accessible names and status announcements with a screen reader, focus
  visibility, text contrast, non-color cues, reduced motion and delayed/error states.
  Reopening secondary details keeps their state. Cancelling a review clears consent.
- [ ] Exercise both installer and non-installer visibility, missing bindings, denied reads
  and old job graphs. An unavailable read must not lead to a mutation as a probe.

The browser matrix includes 390×844, 320×640, 640×360 at DPR 2 and a **separate
native 200% tab zoom** check from 1280×720. The inherited review moved fully into
the first desktop viewport. The setup entry now explains the purpose. The floating
Genie button covered warnings on a phone and focus escaped its drawer; its named
header trigger now opens a modal sheet. Desktop Tab reaches Skip to content,
mobile Escape restores the toggle, Back restores the page region, and reviews
focus the title and return to their opener when dismissed. Re-plan no longer
extends beyond short viewports. The expert bucket description wraps.
The expert schema pickers originally joined the three inherited wave counts
as text (`11182` instead of 1 + 118 + 2 = 121). Both now show **3 waves · 121
tables**. Incomplete counts stay unknown. Search hints fit at 320px. These
labels do not determine the conversion selection.
The two-cause held fixture exposed a raw `external_writer_blocks_managed` heading.
It now reads **External writer needs review**; the evidence retains the code.
The fixture still counts one table and surfaces both causes. All five viewport
checks and native zoom were repeated for that fix.

Normal text previously fell as low as 2.94:1 on learning content; the group label
was 4.33:1, error detail 3.34:1 and white on the base red 3.62:1. Scoped palette
changes passed the sampled solid-background checks. Empty approval controls went
from 1.24:1 to 4.94:1 on the dialog surface. Visible text alone did not name the
focus picker in Chromium's accessibility tree. The picker now exposes its
displayed name, and the four searchable pickers label both the popover and its
input. The accessibility-tree check found empty names in 27 of 58 states before
the fix and none afterwards for the tested roles. DOM live regions, reduced
motion, emulated forced colors and touch cancellation were checked. An accessibility
reviewer must still test actual speech, high contrast, target spacing, dynamic
states, zoom and keyboard use across supported browsers. A platform reviewer
must test deployed identities and resource bindings. No WCAG certification.

The target-spacing screen flagged the narrow sidebar rail near two links and a
scrolled explanation control behind the header. The header has an equivalent
full-size toggle. Focusing the explanation brought it into view, clear of Refresh.
These are geometry checks, not a judgment of touch usability.

## Elizabeth’s 45-minute review

Bring the self-review and retest notes, [UX fixture results](guided-contract-replay.md),
the H7 acceptance record, approved policy decisions and unresolved questions. Keep this
meeting separate from qualification or release approval.

- **0–5 minutes:** observed friction and fixes in the synthetic setup and inherited
  journeys. Do not infer participant comprehension or time to proficiency.
- **5–15:** compare a fresh install with a prepared plan. Follow a one-table review
  from a scheduled writer stop through both maintenance decisions. Cancel before launch.
- **15–25:** inherited scope, held tables, missing evidence, an interrupted conversion,
  failed validation, pending restart, rollback recovery and genuine completion.
- **25–40:** use the decision checklist below. Ask what is mandatory, what the
  accelerator chooses, and what can stay advisory.
- **40–45:** record open questions, decision owners, evidence needed and retest criteria.

### Logic checklist

For **each** item capture: rule and classification (platform requirement / accelerator
policy / advisory), evidence reference, accountable owner, decision, remaining question
and date. The categories below are starting points for review, not approvals.

Proposed reviewers: platform owner for product constraints, migration maintainer for
stricter policies, and Elizabeth for whether the user can make an informed choice.
Log each decision as `rule · class · evidence · owner · decision or open · question · date`.

- [ ] **Discovery.** Separate unsupported format from inaccessible metadata and missing
  history. Lack of sampled lineage is not proof of inactivity. Does the stated remedy
  match the actual evidence? [Discovery](../../docs/03-discovery-and-signals.md), E01.
- [ ] **Pilot.** Review the one-schema pilot, default cap of 15 and current size,
  workload and dependency criteria as accelerator policy. Few known dependencies are
  not a guarantee. [Planning](../../docs/06-wave-planning.md).
- [ ] **Access.** Prefer name-based access. Require positive scan proof or a valid,
  explicitly eligible opt-in. Distinguish runtime evidence, serverless evidence, reads
  and batch versus streaming writes. The [AWS product guide](https://docs.databricks.com/aws/en/tables/convert-to-managed)
  distinguishes 18.1+ batch from 18.2+ streaming writes. The accelerator requires
  18.2+ for both. No automatic acceptance.
- [ ] **Consumers.** External writers are not fixed by reader compatibility. Review
  open APIs first, read-only Compatibility Mode on managed tables, separate empty
  paths, row filters and masks, and D2D re-sharing. [Reader choices](../../docs/08-conversion-and-validation.md).
- [ ] **Operations.** Independent compaction and cross-client VACUUM attestations,
  default 120-minute history and incomplete logging, shared jobs, isolated streams,
  prior pauses, verification from checkpoints and PO retirement. Scheduling estimates
  are advisory. [Workloads](../../docs/07-freeze-bracket.md), E02/E02_WINDOW, W01–W04.
- [ ] **Conversion.** Managed roots, Serverless or DBR 17.3 LTS+, UniForm history,
  grants without changing owners, exact group or batch, drift and interruption.
  [Review](../../docs/12-using-the-app.md#conversion-preflight), S01–S02, C01–C02.
- [ ] **Completion.** Separate Jobs status, sealed outcome, accepted validation and
  workload evidence. Review required versus deferred work, held tables outside the plan
  and why the validated writer pilot still owed optimization. [Run inspection](../../docs/12-using-the-app.md#inspect-a-run),
  O01–O02, D01–D04.
- [ ] **Recovery.** Historical membership, object identity, two UTC bounds and their
  gap, original worker termination, exact rollback restoration and fresh stream restart.
  Distinguish the platform’s 14-day window from the accelerator’s strict rules:
  rollback before intent start + 336 hours; cleanup after success end + 336 hours.
  Irreversible cleanup is not permission hand-back.
  [Recovery](../../docs/09-rollback-and-cleanup.md), R01–R04.
- [ ] **Future in-place/no-copy work.** Discovery only. What supported product contract
  would be needed before considering a design? This candidate offers no such mode.

Stop rollout on an unexplained mismatch, lost obligation, unsafe scope, false verification,
inoperable recovery or accessibility blocker. Follow the [release-stop procedure](../../backend/docs/operations/backend-qualification.md#stop-or-reverse-the-release).
