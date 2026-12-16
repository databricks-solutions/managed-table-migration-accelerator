# 15 - Genie Code MCP

A third front door onto the same engine: expose the control plane to **Genie Code** (and the AI
Playground) as a custom **MCP server**, so an LLM can drive the migration through governed tool calls
instead of the notebooks or the app UI. Same model as the other surfaces — *read almost everything,
write almost nothing, trigger jobs (never SQL)* — and the **job still enforces every gate**. Every
mutating tool additionally requires `confirm=true` at the MCP layer.

This page is the operator narrative. The **design of record and the exact registration commands** live
in [`backend/docs/integration/genie-code-mcp.md`](../backend/docs/integration/genie-code-mcp.md);
this page links into it rather than restating it.

Genie Code is not the app's **Ask Genie** button. Ask Genie is a Genie space docked in the app that
answers questions about the control tables (see [Dashboard and Genie](./16-dashboard-and-genie.md)).
Genie Code is the workspace assistant; through this MCP server it calls the migration's own tools and
can launch its jobs.

## What you can ask

You ask in plain language; Genie Code picks the tool. Some examples, with the tools behind them:

| Ask | Tools it calls | Changes anything? |
|---|---|---|
| "Where does the migration stand? What should I do next?" | `mtm_get_estate_status`, `mtm_get_next_step` | No |
| "What is blocking `main.sales`, and who has to fix it?" | `mtm_list_blockers`, `mtm_list_open_actions`, `mtm_get_convert_permissions` | No |
| "Show me the waves and what is in wave 3." | `mtm_list_waves`, `mtm_get_wave_members`, `mtm_get_readiness` | No |
| "Which tables are read by path, and from where?" | `mtm_get_path_access` | No |
| "Give me the runbook of manual steps." | `mtm_get_runbook` | No |
| "Rescan the estate", "Re-plan the waves", "Dry-run `main.sales`" | `mtm_run_profiler`, `mtm_plan_waves`, `mtm_dry_run` | No tables (these stages only read and record) |
| "Can I convert `main.sales`?" | `mtm_conversion_preflight`, always first for any convert request | No |
| "Freeze, authorize and convert wave 3." | `mtm_conversion_preflight`, then `mtm_freeze` and `mtm_authorize_convert` as needed; review the wave again before `mtm_convert` | Separate launches, each behind `confirm=true`; conversion also needs the two attestations below |
| "Finish wave 3: restart streams, re-share, set up external readers, turn on clustering." | `mtm_unfreeze`, `mtm_reshare`, `mtm_enable_compat`, `mtm_enable_optimization` | Yes, each behind `confirm=true` |
| "Show the rollback impact for `main.sales.orders`. Do not launch." | `mtm_get_rollback_impact` (v1 and v2) | No |
| "Roll back the table I reviewed; the reason is ..." | `mtm_rollback` (v2) | Yes, with the reviewed digest, reason and `confirm=true` |
| "Clean up this one table after its rollback window." | `mtm_cleanup` (v2) | Irreversible VACUUM request; requires both `confirm=true` and `confirm_vacuum=true` |
| "What did that exact run prove?" | `mtm_get_run_status` with `alias` and `run_id` | No |
| "What permissions does the migration need, and which can I grant?" | `mtm_get_permissions` | No |
| "Grant them", "Hand back the convert rights on `main.sales`" | `mtm_grant_permissions`, `mtm_hand_back_convert_rights` (v2) | Yes, as **you**, behind `confirm=true` and the previewed plan |

Three rules hold for every answer. Genie Code signs in as **you** (so you need `CAN_USE` on the app)
and you are recorded as the operator, while the reads and job launches themselves run as the app's
service principal, exactly as when you click in the app. A tool that changes something only returns
a "needs confirmation" preview until it is called again with `confirm=true`, and the job it launches
re-checks every gate. The permissions tools are the exception to the service-principal rule: they
read and grant with **your** sign-in, just as in **Connection & policy → Permissions**.
Unity Catalog checks your rights, and a grant also needs the `plan_id` you previewed. With no scopes
stored, `mtm_get_permissions` plans every catalog you can grant on (`scopes_from: "all"`) and its
`scope_note` says how to narrow it, which the assistant passes on. `mtm_convert` rejects gate
downgrades. With `mcp_tier=v1` only the "No" rows are available.

A permissions question, then a grant called without `confirm`, which returns a preview and runs
nothing:

![Genie Code calling mtm_get_permissions: the rights check, the scopes and the plan counts, with every line in place, then mtm_grant_permissions without confirm, which asks for confirmation](images/install/mcp/permissions.png)

## What ships in the bundle

The MCP server is part of the app (`app/server/mcp/`), mounted at `POST /mcp`. The bundle wires up
everything the app controls:

- **`MCP_TIER=v2` by default** — reads + non-mutating stages + `mtm_conversion_preflight` **plus** the
  gated mutating tools (freeze / authorize / convert / unfreeze / rollback / cleanup / reshare / compat /
  optimize / campaign; the bulk family — the four `mtm_bulk_*` tools and the `mtm_get_bulk_status` read — is built but withheld until customers ask for it). To hide the mutating tools, deploy with the
  bundle variable `mcp_tier=v1` (`--var="mcp_tier=v1"`); it sets the app's `MCP_TIER` env.
- **`mcp-` app-name prefix** (`var.app_name` = `mcp-${bundle.name}`) so Databricks recognizes it as a
  custom MCP server.
- **`ai-gateway` user API scope** so the forwarded user token flows through Unity Gateway.
- **Streamable HTTP transport** — stateless, `enableJsonResponse: true`, CORS locked to the workspace
  host, and a normalized `Accept` header for maximum client tolerance.

## Connecting Genie Code — start here (no account admin needed)

**Recommended path: add the app directly as a custom MCP server in Genie Code.** Genie Code can point
straight at the app's `/mcp` URL as a *Custom MCP server*. It authenticates with **your own in-platform
Databricks identity**, so there is **no account-admin step, no custom OAuth app, and no Unity Catalog
MCP Service** to create. This is the fastest path and the one to use unless you specifically need
centralized UC governance of the tool surface.

1. Genie Code → **Settings → Custom MCP server** → search for `mcp-managed-table-migration` (or paste
   the app's `/mcp` URL).
2. **Save.** Genie Code validates connectivity (an `initialize` + `tools/list` handshake) *before* it
   persists the entry.

> **If it lists but won't persist on Save, it's a CORS preflight failure — not a Genie Code bug.**
> Genie Code validates from the browser at the workspace origin, so the app must return
> `Access-Control-Allow-Origin: https://<workspace-host>` **with the scheme** and reflect the browser's
> requested headers (including `mcp-session-id`). A bare-hostname `DATABRICKS_HOST` (no `https://`) or a
> too-narrow `Access-Control-Allow-Headers` makes the preflight fail and the entry silently vanishes on
> Save. This is handled in `app/server/mcp/register-mcp.ts` (`normalizeOrigin` forces a full origin;
> `setCors` reflects `Access-Control-Request-Headers`) — redeploy the bundle (`databricks bundle deploy
> -t <target>`) if you still see it. Verify with:
>
> ```bash
> curl -sS -i -X OPTIONS "$APP_URL/mcp" \
>   -H "Origin: https://<workspace-host>" \
>   -H "Access-Control-Request-Method: POST" \
>   -H "Access-Control-Request-Headers: content-type,authorization,mcp-protocol-version,mcp-session-id,accept" \
>   | grep -iE '^access-control'
> # expect: access-control-allow-origin: https://<workspace-host>  (with scheme)
> #         access-control-allow-headers reflecting mcp-session-id
> ```

## Alternative: Unity Catalog MCP Service (centralized governance — needs account admin)

Prefer this only when you want the tool surface governed as a **Unity Catalog `MCP_SERVICE` securable**
(central `EXECUTE` grants, audit, one registration shared across users). It is **not** required for
Genie Code to work — the direct path above already runs on each user's identity. DABs cannot manage an
`MCP_SERVICE`, so this is a one-time **UC admin flow** that `bundle destroy` / a fresh clone will
neither remove nor recreate. Treat the commands in
[the runbook (§9)](../backend/docs/integration/genie-code-mcp.md#9-registration-runbook--source-of-truth)
as the source of truth.

The flow, in brief (full commands + the wizard walkthrough in §9):

1. **Register** the app's `/mcp` URL as an external MCP server — recommended via the **AI Gateway →
   Register MCP Server** wizard (it provisions the OAuth app + redirect for you), or headless over
   REST once you have a valid OAuth client.
2. **Grant** the caller `EXECUTE` on the service + `USE CATALOG`/`USE SCHEMA` on its parents, and
   `CAN_USE` on the app; each user logs in once (per-user OAuth).
3. **Verify** with a `tools/list` call against the Unity Gateway service URL.

> **Why this needs an account admin (§9.2):** per-user U2M completes at the fixed redirect
> `https://<workspace-host>/login/oauth/http.html`. The connection's OAuth client **must** have that
> redirect registered — do **not** use the app's own `oauth2_app_client_id` (its redirects are the
> app's own login callback, so authorize fails with `redirect_uri … not registered`). Registering a
> dedicated custom OAuth app (or letting the wizard provision one) is an **account-admin** operation.
> No account admin? Use the direct Genie Code path above instead.

## Finishing a wave

After conversion, [verify the run](#check-an-exact-run) and check validation
separately. The [finish steps](./12-using-the-app.md#finishing-a-wave) use the exact
`plan_run_id` + `wave_id`: `mtm_unfreeze`, `mtm_reshare`, `mtm_enable_compat` and
`mtm_enable_optimization`, each approved separately where needed. A restored
schedule does not prove a writer ran. Verify a new run or update for every affected
streaming reader and writer. Check Unity Catalog open APIs before considering
read-only Compatibility Mode, which needs a separate empty location per table.
Skipping clustering records the decision and keeps the statements on the runbook
without changing tables. Deferring a re-share or Compat action requires a reason.
Neither decision is automatic. Details:
[the design doc §5.2d–§5.2f](../backend/docs/integration/genie-code-mcp.md).

## Rollback and cleanup

**Review before rollback.** Ask for `mtm_get_rollback_impact` with one exact
`full_name` or the historical `plan_run_id` + `wave_id`. A `needs_confirmation`
response from a mutating tool is not this review.

Have Genie Code show **every member**, its cycle, disposition, reason and UTC
deadlines. Stop on `complete=false`, truncated output, `UNVERIFIABLE`, changed
evidence or a missing `expected_recovery_digest`. Never substitute the current
plan, a recent audit list or a conversion digest. Only after human review may
`mtm_rollback` repeat that exact selector and digest with a nonblank `reason`
and `confirm=true`.

**Interrupted operation?** Stop and hand the evidence to the migration owner.
`RECOVERY_PENDING` means [inspect the original operation](./09-rollback-and-cleanup.md#recover-an-interrupted-operation),
not retry. A human must establish that the worker and all branches stopped and
approve the specific recovery effect. For deliberate recovery of **one table only**,
both the impact review and execution must include the original `operation_id` as
`recover_operation_id`. Use a fresh digest and reason. If an interrupted rollback
left the table MANAGED, approval can issue a new `UNSET MANAGED` within the original
window. Never infer approval from an earlier request.

**Approve VACUUM separately.** `mtm_cleanup` requires one exact `full_name` and
fresh human approval for **both** `confirm=true` and `confirm_vacuum=true`.
Conversion's `confirm_vacuum_window` does not count. This tool cannot enable
estate cleanup or `07` permission revocation. Even a cleanup preview in Jobs
can update installer readiness and runbook items.
`mtm_hand_back_convert_rights` is a separate installer action. It records the
revoke in the audit and ledger. A later `07` reconciles the reminder in scope;
do not repeat a revoke just because its reminder is still open.

The server checks the deployed `mtm_recovery=cycle-v1` job before launch. A tag
alone cannot verify compatibility. The job still enforces the [strict 336-hour bounds](./09-rollback-and-cleanup.md#which-window-is-open)
and live checks. On compatible deployments, [Convert (expert)](./12-using-the-app.md#rollback-and-cleanup)
has separate browser reviews for table or historical wave rollback and one-table
VACUUM. It cannot send `recover_operation_id` or launch a cleanup preview.
Live qualification in non-production is still required.

## Check an exact run

Save the trigger's job `alias` and parent `run_id`. Pass **both** to
`mtm_get_run_status` (either tier). Without `run_id` you are browsing active
and recent Jobs runs only. Never substitute the latest run for the one launched.
[Activity](./12-using-the-app.md#inspect-a-run) can show these identifiers and
Jobs status. It does not call MCP or verify the exact operation.

Exact operation checks require the app's existing `workspace_id` bundle setting
to match the workspace. An unset ID, a partial repair or missing Jobs iteration
details leaves the operation `UNKNOWN`, even if the Jobs result is visible.

Read `jobs.state` and `jobs.result_state` separately from `operation.outcome`.
For convert, validate and unfreeze, require a verified [run seal](./08-conversion-and-validation.md#verify-a-run).
An older reader that only understands child `COMPLETE` rows cannot certify
the operation. Do not reconstruct a verdict from the returned samples.
While work is running, poll the **same ID**. Missing, conflicting or unreadable
evidence, an unsupported stage or an unproven aggregate means `UNKNOWN`.
MCP can return `UNKNOWN` even when some children have results. Inspect the
original run; never relaunch to get a better answer. `06` checks task status
only; use the rollback audit and live verification. A validation success does
not certify a stream restart.

## Working on one schema, and team priorities

Name a schema and the agent works on it: "let's migrate `main.finance`" makes it pass that
schema as `target` to `mtm_get_next_step` on every turn until you say otherwise. The answer is
pinned to the wave the plan works on next **for that schema** (a converted wave finishes its
restarts / re-share / optimize before the next wave starts) and carries a `focus` block: where the
schema stands, "wave i of n", work handled elsewhere (streaming, review, blocked), and tables found
after the plan. `mtm_list_schema_steps` lists schema decisions. Check the
[disposition and remaining reasons](./10-cockpit-and-conductor.md#read-the-conductor-disposition)
for the exact scope and estate snapshot. Only `FINISHED` proves completion.
On `REVIEW`, inspect the outstanding work. On a stale or missing result, treat
it as `UNKNOWN` and refresh `08`; do not infer a step or reuse an old command.

**Team priorities** change the order for everyone: `mtm_set_focus_pins` (v2, `confirm=true`) adds
(with a reason), moves, removes or clears pinned schemas. The recommendation follows the first
pinned schema only after work already in flight, never skips a check, and a pin clears itself when
its schema is done. The agent calls it only when you explicitly ask to prioritize a schema for the
team.

## Safety

**Approve one reviewed wave at a time.** A schema or table is a starting point for a question,
not a conversion selector. Ask Genie Code to run `mtm_conversion_preflight` with
`target: "wave:<id>"`. Check the plan, wave, bucket (especially streaming), **all** wave members
and the subset that will change. A wave can include tables outside the schema you asked about.
If you don't intend to convert that set, stop. A readiness result or the same number of tables
in a newer plan is not enough.

When the review is complete, `mtm_convert` takes **one** `wave_ids` value, `expected_plan_run_id`
and `expected_scope_digest` exactly as returned in the proposed arguments. Genie Code must not
invent a digest, replace it with a newer one, use a bucket or schema, or retry through another
tool. If the plan or membership changes, review the new scope and approve it again. If the
review is incomplete or the deployed job cannot enforce it, stop and resolve that issue first.

**A conversion request is not a VACUUM attestation.** For `mtm_convert`, the operator must
approve the mutation (`confirm`), confirm that compaction is paused (`confirm_compaction_paused`)
and separately attest to the VACUUM window (`confirm_vacuum_window`, default `false`).
For every selected table, across **all clients**, no VACUUM ran during the prior lookback
(default 120 minutes) and none is active or scheduled through conversion. This confirmation
neither starts nor authorizes VACUUM.

The MCP wave proposal omits all three confirmations. The assistant must ask for each
before adding the boolean `true`. A general approval or `READY_TO_CONVERT`
is insufficient. A recorded hit, a history error or an incomplete scan blocks conversion.
Even a complete scan with no recorded hit still requires verified current maintenance
suspension and human confirmation. The audit records client logging as `UNVERIFIED`.
The [browser review](./12-using-the-app.md#conversion-preflight) collects both
maintenance confirmations separately. It also asks the operator to acknowledge
recency and any external-reader warning. These acknowledgements stay in the
browser; they do not approve an MCP call or verify reader access. The app's
**Bulk convert** screen does not make batch conversion available through MCP.
**This release is not qualified.**

The MCP surface adds no new authority. Conversions run as the jobs' identity (the deployer by default), gated exactly as
the app and notebooks are: the fail-closed managed-location gate, the freeze / stream-stop coverage
gates, the convert permission, and dry-run status are all re-checked inside `04_convert`. The MCP layer
only *steers* the agent — `mtm_conversion_preflight` refuses unreasonable requests (e.g. "convert
everything") and points at the correct next stage — and requires `confirm=true` before any mutating
tool triggers. See [Conversion and validation](./08-conversion-and-validation.md) for the gates and
[the design doc §5](../backend/docs/integration/genie-code-mcp.md) for the guardrail model.
