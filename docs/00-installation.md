# 00 - Installation

**First install?** [Use the workspace](#install-from-the-workspace-recommended-no-local-cli)
with a Git folder and a SQL warehouse ID. No local tools are needed. The
[CLI](#install-with-the-cli) is an alternative, not a second step. The app cannot do the first install.

Deploy the bundle once for the jobs, dashboard and app. Then preview permissions and confirm
the installer plan. Setup creates the control tables, provisions app access and attempts to
configure Genie. The default also assesses tables and builds a plan. Nothing here converts a table.

**Joining an existing migration?** Go straight to [Connection & policy](#check-that-it-worked).
For a version change, use [Upgrade](#upgrade), not a fresh install.

## Before you start

| You need | Why |
|---|---|
| A Unity Catalog workspace | Every table this tool converts is a Unity Catalog EXTERNAL table. |
| Databricks Runtime 17.3 LTS+ or serverless | `SET MANAGED`, `UNSET MANAGED` and post-window `VACUUM` need it. Every stage job runs on serverless; on a classic-cluster workspace, give each job a cluster pinned to one 17.3+ runtime so convert and rollback never drift. |
| Workspace admin, and owner of (or `MANAGE` on) the control catalog | Workspace admin covers the app's job and warehouse bindings and the job permissions the install sets. Creating the control schema and granting access to it needs the catalog. Day-to-day users need neither ([recommended installer](#recommended-installer), [who needs what](#who-needs-which-permissions)). |
| A SQL warehouse you can use, and its ID | Powers the app, the AI/BI dashboard and the Genie space (`warehouse_id`). The ID is the last part of the warehouse's URL. |
| A managed storage location on each target schema, catalog or metastore | Converted data is written there. The convert refuses a table without one (`no_managed_location`). |
| The Databricks CLI, CLI path only | 1.3.0 or later: the bundle uses the direct deployment engine (`bundle.engine: direct`). |

### Recommended installer

Choose a workspace admin with authority on the control catalog. For a pilot, arrange
access with the owner of one small schema. For broader grants, involve a metastore admin.

- **Workspace admin, for the workspace side.** Workspace admins hold `CAN MANAGE` on every job,
  so they can read and set the jobs' permissions, including an OPTIMIZE or VACUUM job someone else
  owns that the freeze pauses. Binding the warehouse and the jobs to the app needs Can Manage on
  each of them and on the app. Workspace admins also manage the deploy folder.
- **Unity Catalog authority.** Workspace admin alone does not give you grant authority on
  the target data. Check ownership or `MANAGE` on the intended catalogs and schemas.
- **Not needed: account admin**, unless you create or rotate a service principal. One caveat:
  Databricks documents that granting access to the system tables takes an admin who is both a
  metastore admin and an account admin. If the installer's system-schema lines fail, ask one, or
  skip them when the jobs' identity can already read `system.access`, `system.compute` and
  `system.lakeflow`.

The **installer** uses the notebook session or CLI profile to grant access. **Jobs** run as
the deployer by default, even on `prod`. Anyone who can start them uses that identity's
access. The **app service principal** reads migration records and starts bound jobs; it
never grants permissions. Day-to-day operators need `CAN_USE` on the app. A person approving
grants in the app needs their own authority.

### Decide first

1. **Where can the jobs get access?** Preview `scopes=sales.orders` (replace with one small
   `catalog.schema`). Blank `scopes` keeps stored scopes. With none stored, it expands to
   **all** grantable scopes with visible external tables, including `catalog.*` where possible.
   A catalog grant covers future schemas too. `convert_rights=all_at_once` (default) includes
   `MANAGE` now; `per_wave` defers it for separate review. Neither choice limits discovery.
2. **What should setup assess?** Choose `data_mode=real` (default) for discovery across what
   the jobs can see, planning and a recommendation. Allow **30–45 minutes** for infrastructure
   and job runs, mostly unattended. To [assess one schema](#assess-one-schema) or keep an
   existing plan, use `data_mode=none`: setup and the conductor still run, but no profiler
   or planner. `fixture` is for allowlisted development environments only.
3. **What will convert?** Nothing during installation. Later, review one actual group in the
   shared plan. The grant scope, last scan and pilot schema are not conversion selections.

## Install from the workspace (recommended, no local CLI)

1. In **Workspace → Create → Git folder**, clone
   `https://github.com/databricks-solutions/managed-table-migration-accelerator.git`.
2. **Set your warehouse.** Open `databricks.yml` in the Git folder and find the `dev` target:

   ```yaml
   targets:
     dev:
       mode: development
       default: true
       variables:
         warehouse_id: ""
         # manifest_catalog: main
         # manifest_schema: migration
   ```

   Set `warehouse_id` to your SQL warehouse ID. To keep the control tables somewhere other than
   `main.migration`, uncomment `manifest_catalog` and `manifest_schema` and set them. There is no
   host to set: the workspace is the one that holds the Git folder.
3. **Deploy.** With `databricks.yml` open, click the **Deployments** icon, pick the `dev` target
   and click **Deploy**. In a few minutes this creates the stage jobs, the setup job, the
   dashboard and the app. A blank `warehouse_id` stops the deploy, and any later `bundle run`,
   with `dashboard warehouse_id is required`.
4. **Preview only.** Open `backend/notebooks/install.py` in the same Git folder. If the widgets
   aren't visible, run only through **Cell 1 — Options** to create them. Match `target`,
   `catalog` and `schema` to the deployment (`dev`, `main`, `migration` by default).
   Set `action=check`, `confirm_grants=false`, clear `plan_id`, and set your `scopes`,
   `convert_rights` and `data_mode` choices above. Click **Run all**.

   Use **`action=check`** to stop after the plan. With `action=install`, `confirm_grants=false`
   skips the installer's grants but the notebook can still run setup, including the app's
   grants, and the selected data jobs.

   ![The installer notebook's options: each widget with its value and a one-line meaning, set to action=check with scopes blank, which uses the stored scopes or all](images/install/notebook/options.png)

   Check the resolved app, job IDs, jobs' identity and
   [each rights result](#check-that-it-worked):

   ![The rights and coverage report: go lines for workspace admin, the control catalog, the jobs' identity (you, with how to switch to a service principal) and the install records, a warning for metastore admin, and the coverage headline](images/install/notebook/rights.png)

   Review the scopes, grantees and statements, including any catalog-wide rights. If the
   notebook abbreviates the plan, narrow it and check again or use the CLI's JSON preview
   to review all lines. Copy the `plan_id` for the plan you intend to apply.

   ![The printed grant plan shows the jobs' identity, grantees, plan_id and count of permissions already held](images/install/notebook/plan.png)

5. **Apply once.** Keep those choices, including `data_mode`. Set `action=install`,
   paste the reviewed `plan_id`, set `confirm_grants=true` and click **Run all**.
   The installer handles initial catalog access, runs `99 setup`, applies the remaining
   grants it can, reads them back and records scopes and convert rights. It then runs
   the selected jobs and reports its checks.

   ![The apply step's read-back: 18 present, 0 missing, 0 unreadable, since every grant was already held](images/install/notebook/apply.png)

   ![Verify: the control-config handshake, the app service principal's grants, the app status and URL, a representative read and the grant plan, all ok, ending VERIFY PASSED](images/install/notebook/verify.png)

   Follow **Open the app → /settings** and [check the results](#check-that-it-worked).
   Before a later preview, switch back to `action=check`, clear the ID and reset confirmation.

## Install with the CLI

You need the Databricks CLI 1.3.0 or later, Python 3 with the Databricks SDK, and a profile for the workspace
(`databricks auth login --host <workspace-url> --profile <profile>`). The workspace comes from
`--profile`, so there is no host to set in `databricks.yml`. Replace the placeholders and
`sales.orders`. The example defers `MANAGE` but runs the **broad** default assessment.
For a filtered assessment, use `MTM_DATA_MODE=none` in both commands.

```bash
git clone https://github.com/databricks-solutions/managed-table-migration-accelerator.git
cd managed-table-migration-accelerator

# The same settings for every command below.
export BUNDLE_VAR_warehouse_id=<warehouse-id>
# export BUNDLE_VAR_manifest_catalog=<catalog>   # only if not main.migration
# export BUNDLE_VAR_manifest_schema=<schema>

databricks bundle validate -t dev --profile <profile>
databricks bundle deploy   -t dev --profile <profile>

# Preview only. Review the rights, grantees and statements.
MTM_ACTION=check MTM_SCOPES=sales.orders MTM_CONVERT_RIGHTS=per_wave MTM_DATA_MODE=real \
  databricks bundle run install -t dev --profile <profile>
```

Apply only the reviewed plan, with the same profile, target and options:

```bash
MTM_ACTION=install MTM_SCOPES=sales.orders MTM_CONVERT_RIGHTS=per_wave MTM_DATA_MODE=real \
  MTM_PLAN_ID=<plan_id> MTM_CONFIRM_GRANTS=true \
  databricks bundle run install -t dev --profile <profile>
```

Set the variables once, as above or in the `dev` target, so the deploy and every `bundle run` see
the same values: `bundle run` resolves them again, so a `--var` given only to the deploy is lost.
A run with no warehouse stops with `dashboard warehouse_id is required`; a run that resolves a
different control schema from the deploy stops with exit code `2` and names the deployed one.

With no stored scopes and blank `MTM_SCOPES`, an interactive `install` can offer a scope
picker (Enter keeps all) and prompt to apply. `check` does not apply. `MTM_OUTPUT=json`
prints the rights, scopes (`scopes_from`, `scope_note`), plan and `plan_id` without prompting.
Exit codes: `0` done, `1` a no-go, `2` invalid options, `3` applied with gaps,
`4` the `plan_id` no longer matches (nothing ran), `5` waiting on a redeploy.

![The CLI check: the rights and coverage report, the scopes it covers (every catalog you can grant on, as catalog.*) with how to narrow, and the grant plan, every line already held](images/install/cli/check.png)

`databricks bundle deploy` is the only deploy command: it also deploys the app, which the Apps
platform builds from `app/`. Do not run `databricks apps deploy`. After a deploy, the app can still
be starting: `databricks apps get <app-name>` shows when it is `RUNNING`. The `Makefile` wraps the
common commands (`make validate`, `make deploy`, `make test`).

Follow the CLI's `/settings` link. If `09 get started` completed, skip the alternative
profiler command in the output. Check the run and the current plan first.

For production, deploy with the production workspace's profile:
`databricks bundle deploy -t prod --profile <prod-profile>`, and pass the same `-t prod --profile`
to the installer. The jobs run as you
there too: anyone who can start them runs them with your access, which the installer says on the
jobs' identity line. To use a service principal instead, run the installer with
`MTM_JOBS_IDENTITY=sp:<application-id>` and redeploy. Runs are approved through job-run permissions
and a person triggering each run.

## Check that it worked

**Before applying**, read each installer result. **GO** covers that check only. **WARN**
describes a limitation. Resolve **NO-GO** with the named owner. **UNKNOWN** means the check
could not establish the answer. Stop if the control catalog or jobs' identity is unresolved,
the jobs disagree, or their identity differs from the recorded grantee. Missing records can
be expected before the first setup; unreadable existing records are not an empty installation.

**After applying**, check the live grant read-back, audit and recording errors, and the
actual runs in **Jobs**. Match the deployment and job ID, not just a name suffix.
`data_mode=real` uses **09 get started (discover→plan→conduct)**: look for **00 profiler**,
then **02 wave planner** with its conductor task. `none` runs **08 conductor** without
either of those jobs. A skipped or failed step needs investigation, not a second launch.

The notebook's `VERIFY PASSED` covers its own checks, including a manifest read as the
installer. The CLI reports read-back and an exit code. Neither proves all app queries work,
that historical records are complete, or that every bound job is compatible. A missing
Genie space ID can appear in notebook verification; Genie is optional for migration.

### Finish setup

Open **Connection & policy** (`/settings`). Check the catalog and schema against the
deployment, then compare **The app's own access** with **Permissions → Who runs the jobs**.
Expand **Query health** for details. These are selected reads, not a test of every group
or the jobs' rights to convert. The **Finish setup** links don't start jobs or grant access.

- **Checks still running:** wait, including while the warehouse starts.
- **App read denied:** choose **Review app access** and verify the exact gap with the installer.
- **Wrong schema, missing column or view, or conflicting job identities:** choose
  **Review upgrade procedure** and check the deployment with its owner.
- **Unavailable warehouse, incomplete or conflicting results:** choose **Review migration status**.
  Inspect [Activity](./12-using-the-app.md#inspect-a-run) and
  [Workload inspection](./12-using-the-app.md#inspect-workload-changes).
  [Check the underlying error](#troubleshooting): `BAD_REQUEST` alone does not prove a missing plan.
- **Current plan available:** **Continue migration** opens **Migration** (`/overview`).
  [Check the current focus, active runs and recorded pauses](./12-using-the-app.md#read-the-guided-status)
  before reviewing a teammate's plan. If the recommendation is stale, **Refresh status**
  rereads the records without launching a job. Don't repeat setup, discovery or planning
  just to open the app.
- **No plan yet, with reliable reads:** **Review assessment** opens the same page without
  launching a job. If never assessed, check the intended filters first. If a scan returned
  zero tables, check scope and visibility. If tables were assessed but not planned, inspect
  holds and the last planner run before deciding whether to plan.

### Assess one schema

Use this path **instead of** the default first assessment. `09 get started` passes blank
filters to the profiler by default. It does not use installer `scopes` or inherit the
profiler's narrower job defaults.

1. Install with `data_mode=none`. In **Jobs**, open this deployment's **00 profiler**
   (`job_00_profiler`). Run with `catalog_filter=sales` and `schema_filter=orders`,
   replacing each name separately. Blank or `*` is unrestricted. These are pattern
   filters, not access controls. Check the recorded scope and discovered tables.
2. If a plan is needed, coordinate with anyone sharing the control tables before running
   **02 wave planner** (`job_02_wave_planner`). It considers eligible rows across the
   **shared manifest**, including other schemas, and replaces the current plan. The
   optional `pilot_schema=sales.orders` picks the pilot schema only, with up to 15
   pilot candidates by default. It does not restrict the rest of the plan.
3. Start with one group in **Migration** or **Waves**. Check the plan ID, exact wave,
   table names, exclusions and warnings in [Review conversion](./12-using-the-app.md#conversion-preflight).
   For bulk conversion, review the complete batch. Only the reviewed targets are proposed
   for conversion. A schema dry run, permission grant or shared pause can reach beyond them.

## Carry on in the app

Use **Connection & policy → Permissions** only when you need to review or change access.
**Where the jobs have access** shows stored scopes or, if none are stored, grantable
candidates. **Add schemas** edits the proposed grants. Removing a proposed row does not
revoke existing rights. Review the executing user, grantee, statements and `plan_id` before
**Grant**. The app checks the plan again, applies grants as the signed-in user and reads
them back. If the plan changes, review the new one. Screenshots below illustrate earlier
examples; labels and counts can differ.

![Settings → Permissions: the rights check, who runs the jobs (you), where the jobs have access, starting with every catalog you can grant on and its Look, Read and Change status, convert rights, and the plan with nothing missing](images/install/app/settings-permissions.png)

**Who runs the jobs** can show run permission based on ownership or other Jobs evidence:

![Who runs the jobs: person, all 19 jobs the app knows, and Can Manage Run held because you deployed these jobs](images/install/app/jobs-held.png)

Before the first assessment, **Convert rights** has no table verdicts to show. Check
**Migration** for the assessment status before deciding whether a scan is needed.

![Convert rights before profiling: all at once, handed back at the end, the jobs hold MANAGE on the catalog, and No tables profiled yet with Run the profiler](images/install/app/convert-rights-empty.png)

![Add schemas under Where the jobs have access: the schemas with external tables you can see, grouped by catalog with table counts, and a box for catalog.schema or catalog.*](images/install/app/add-schemas.png)

For example, a service principal running the jobs may need the following permissions:

![The Grant confirm: Grant 5 permissions, the exact GRANT statements, who they run as, and the plan id they are pinned to](images/install/app/grant-dialog.png)

![After Grant: Look, Read and Change are all granted, and only the deployment-folder and jobs permission lines the app cannot read are left, as not checked, with the CLI check that reads them](images/install/app/granted.png)

**Not checked** is not **Missing**. For example, the app may lack evidence about the
deployment folder or job permissions. Ask the installer to check with `action=check` or
`MTM_ACTION=check` under the intended identity. Don't grant again to resolve an unreadable result.

![Not checked from the app: the deployment folder's CAN_READ and the jobs' CAN_MANAGE_RUN for the service principal, each marked not checked, with the CLI check command](images/install/app/not-checked.png)

For confirmed missing rights you cannot grant, **Copy request** lists the statements by
grantor. Workspace permissions such as `CAN_MANAGE_RUN` are not SQL grants.

![The operator's view: the lines it cannot grant, each naming who can, and the lines the app cannot read, with Copy request](images/install/app/operator.png)

When offered, **Grant convert rights** runs as you and reads the grant back. It grants
`MANAGE` on the wave's **schemas**, including tables outside the group. The older screenshot
below illustrates the grant result only. A grant invalidates the open review. Use
**Review updated group** to [check the current targets](./12-using-the-app.md#conversion-preflight)
and approve conversion separately.

![The convert gate after Grant convert rights: Granted 1, checked after, all in place, with the convert button still behind its own confirm](images/install/app/convert-gate-granted.png)

The jobs publish the per-table permission verdicts. **Check readiness** runs a schema
dry run and refreshes the recommendation. On **Migration → Review permissions**,
**Grant missing permissions** (Authorize) uses the job identity and grants only what
it can grant itself for the wave. It does not change ownership.

If the app cannot use SQL as you, treat your permission checks as unverified. Check the
sign-in consent and warehouse access or use the notebook or CLI preview.

### From Genie Code

`mtm_get_permissions` returns the check and plan. The `v2` tools act as you and require
`confirm=true`: use the reviewed `plan_id` for `mtm_grant_permissions`, or the separate
`handback.plan_id` from `action=revoke_convert` for `mtm_hand_back_convert_rights`.

![Genie Code calling mtm_get_permissions, which reports the rights, the stored scopes and a plan with every line in place, then mtm_grant_permissions without confirm, which asks for confirmation and runs nothing](images/install/mcp/permissions.png)

## Hand convert rights back

[Cleanup](./09-rollback-and-cleanup.md) can mark installer `MANAGE` ready and open a
**Hand back** item even with both cleanup approvals off. The entire grant must fit
the selected scope and table budget. Every affected table must be unclaimed and
`CLEANED` or `ROLLED_BACK`, across all covered schemas for a catalog grant. The
job does not revoke installer rights. A person reviews and confirms that plan.

In **Connection & policy → Permissions**, the schema picker does not narrow
**Hand back**. For one grant scope, open its **Hand back** item in **Do by hand**.
Check the grantee and every `REVOKE`. Use the separate `handback.plan_id`
(the hand-back preview's `plan_id` in the notebook or CLI), never the original grant ID.
Waiting items have not been marked ready; refused items stay in place. Check every schema
that depends on a shared grant. Decline any interactive revoke prompt until you have
reviewed and pinned the plan.

![The runbook row Hand back convert rights on a schema, with its Hand back button](images/install/app/runbook-handback.png)

![The Hand back confirm: the exact REVOKE, who it runs as, and the hand-back plan id](images/install/app/runbook-handback-dialog.png)

```bash
# Preview all ready grants, or specify the same scope for preview and confirmation.
MTM_ACTION=revoke_convert databricks bundle run install -t <target> --profile <profile>
MTM_ACTION=revoke_convert MTM_SCOPES=sales.orders databricks bundle run install -t <target> --profile <profile>
MTM_ACTION=revoke_convert MTM_SCOPES=sales.orders MTM_PLAN_ID=<plan_id> MTM_CONFIRM_GRANTS=true \
  databricks bundle run install -t <target> --profile <profile>
```

![The CLI hand-back dry run for a catalog scope: the hand-back plan id and the one REVOKE MANAGE ON CATALOG it would run](images/install/cli/handback.png)

Naming a scope selects grants; it does not prove readiness. Handback rechecks the
current members and grant history. Missing, empty, claimed or unfinished scopes
and conflicting records block handback, even with an old `HANDBACK_READY` flag.
Any displayed window estimate is advisory. Rollback still needs the rights.

After a successful revoke, check `INSTALL_REVOKE` and the `REVOKED` ledger row.
The installer does not write actions. The reminder can remain open until a
later `07` covers the whole grant and verifies it is still revoked. A visible
reminder alone is not a reason to repeat the revoke.

## Upgrade

First [drain old writers and check the upgrade requirements](./08-conversion-and-validation.md#upgrading-an-existing-control-plane).
Discard old installer `plan_id` values and preview again after this upgrade.
To move to a new version, pull it and deploy again, from the Git folder (**Pull**, then
**Deploy**) or with `databricks bundle deploy -t <target> --profile <profile>`. You do not run the
installer again unless the release notes say so.

Have the deployment owner check the app/MCP readers, control schema, notebooks, shared
code and job definitions together before reopening launches. A newer app can read some
records while an older job cannot honor its review. The server checks the exact bound
Jobs ID, complete definition, parameters, defaults and task wiring, including:

- `04` convert and `11` bulk convert: `mtm_review: scope-v1`, at review and submission.
- `06` rollback and `07` cleanup: `mtm_recovery: cycle-v1`. Rollback checks compatibility
  before offering a digest and again at submission. Cleanup has no standalone HTTP
  capability preview; the server checks it at submission. Never submit to test it.

Neither a tag nor successful **Query health** checks establish compatibility. If a
definition is incomplete, inaccessible or mismatched, pause that launch. You can still
[inspect runs in Activity](./12-using-the-app.md#inspect-a-run), but Jobs status alone
cannot verify an operation. Older readers may not understand current run receipts.
Do not downgrade, grant more rights or rescan to repair a version mismatch.

Deployment alone does not refresh the control views. As part of the coordinated upgrade,
run **08 conductor** once against the intended control schema:

```bash
databricks bundle run job_08_conductor -t <target> --profile <profile>
```

The app's equivalent, where offered, is **Recompute recommendation**. **Refresh status**
only rereads records. The conductor reconciles views and publishes a recommendation without
replacing the plan. Inspect any warnings. It cannot supply missing history. Follow the
[upgrade procedure](./08-conversion-and-validation.md#upgrading-an-existing-control-plane)
for required discovery evidence on older plans and non-production qualification.

## Connect Genie Code (optional)

The deployed app is also an MCP server, so you can drive the migration from Genie Code in plain
language. No account admin and no extra resource is needed:

1. In Genie Code, open **Settings → Custom MCP server**.
2. Choose `mcp-managed-table-migration`, or paste the app's `/mcp` URL, and **Save**. Genie Code
   checks the connection before it saves.
3. Ask "Where does the migration stand?" to confirm the tools answer.

The bundle variable `mcp_tier` controls what Genie Code can do: `v2` (the default) adds the gated
tools that change things, each behind `confirm=true`; `v1` allows reads and non-mutating stages
only. If the server lists but will not save, it is a CORS preflight problem; the fix and the
governed Unity Catalog MCP Service alternative are in [Genie Code MCP](./15-genie-code-mcp.md).

## Restarting the app

The app reads its whole environment (control catalog and schema, the warehouse and every job
binding) from the bundle, applied at deploy time. `databricks apps stop` followed by `start`
restarts the container **without** that environment, and the app crashes at boot with
`MIGRATION_CATALOG is missing or invalid`. To restart the app, run `databricks bundle deploy -t
<target>` again. A new `genie_space_id` needs no restart: the app looks it up per request.

## Uninstalling

First revoke what the tool granted, then destroy the bundle. `action=uninstall` (notebook or CLI)
previews the proven installer additions still held. Confirm only that reviewed
`plan_id` with `confirm_grants=true`. Uninstall requires complete, nonempty
scope evidence, only unclaimed `CLEANED` or `ROLLED_BACK` tables and consistent
grant history. Elapsed time alone is insufficient. Your own access to the install
records is listed last, to run yourself:

```bash
MTM_ACTION=uninstall databricks bundle run install -t <target> --profile <profile>
MTM_ACTION=uninstall MTM_PLAN_ID=<plan_id> MTM_CONFIRM_GRANTS=true \
  databricks bundle run install -t <target> --profile <profile>
```

Then `databricks bundle destroy -t <target>` removes the jobs, the dashboard and the app. It does not
drop the control-plane schema or its tables (the jobs create those at run time) or the Genie space
(created by `job_99_setup`), and it never touches your tables. Roll back any converted table you
want to keep EXTERNAL **before** the 14-day window closes; see
[Rollback and cleanup](./09-rollback-and-cleanup.md).

## Reference

The detail behind the steps above.

### How the installer works

The installer is one engine you can run from three places, and every place records what it did in
the same control tables, so you can start in one and finish in another:

| Run it from | Suits | How |
|---|---|---|
| **Notebook** | The first install, from the workspace with no local tools | Preview with `action=check` in `backend/notebooks/install.py` |
| **CLI** | The first install, scripted or repeatable | `MTM_ACTION=check databricks bundle run install -t <target> --profile <profile>` |
| **App** | After the first install: adding schemas, convert rights per wave, handing rights back | **Connection & policy → Permissions**, as the signed-in admin |

The app cannot do the first install: until the installer has run, there are no control tables for
it to read and no grants for it to read them with.

Genie Code can also read the same check and plan, and grant behind `confirm=true`
([From Genie Code](#from-genie-code)).

```mermaid
flowchart LR
  deploy["Deploy the bundle"] --> check["Check rights<br/>and coverage"]
  check --> scopes["Review permission scopes"]
  scopes --> plan["Preview the<br/>grant plan"]
  plan --> apply["Confirm grants,<br/>set up and read back"]
  apply -->|real| assess["Profile, plan,<br/>recommend"]
  apply -->|none| recommend["Recommend only"]
  assess --> review["Review migration status"]
  recommend --> review
```

The `plan_id` (rules v3) identifies the intended installer grants, including those already
held. It does **not** pin `data_mode`, discovery filters or a conversion group. Always
supply it when confirming in the notebook or CLI, where it is optional. The app and MCP
require it. A mismatched ID stops the apply. Inspect an incomplete run and check which
grants took effect. Another `real` install can replace the plan even if grants are skipped.

#### What the installer grants

Access is split into four sets. None approves conversion.

| Set | Grantee | What and why |
|---|---|---|
| **Control** | The app's service principal, jobs' identity and installer or installer group | App reads and action updates, job setup and run access, and access to installation records |
| **Look** | The jobs' identity | `BROWSE` per catalog and access to `system.access`, `system.compute` and `system.lakeflow` for discovery and history |
| **Read** | The jobs' identity | `USE CATALOG`, `USE SCHEMA` and `SELECT` for profiling the selected schemas or catalogs |
| **Change** | The jobs' identity | `MANAGE` on the reviewed schemas or catalogs; separate [handback](#hand-convert-rights-back) |

**Convert rights.** `convert_rights=all_at_once` includes Change at install. `per_wave`
omits Change. Later, preview `action=grant_convert` with the reviewed `wave_id` and
`plan_run_id`, then confirm that grant plan with its own `plan_id`. The grant covers
whole schemas, not just wave members. Switching modes does not revoke previous grants.
`MANAGE` alone does not establish [conversion authority](./07b-convert-permissions.md).

**The jobs' identity.** Check the deployed `jobs_run_as` on every job. An identity change
relative to held installer grants is a **NO-GO**. Resolve it with the deployment owner;
don't silently grant to a second identity. For a deliberate switch to a service principal,
`jobs_identity=sp:<application-id>` requires redeployment. The notebook prints the override
to put in your checkout; the CLI writes it on confirmed change. Check the new deployment
and preview again. The app cannot change who runs the jobs.

#### Installer options

The notebook widgets and the CLI read one option set. Through the bundle, each option is an
`MTM_<NAME>` environment variable (a bundle script takes no arguments). Run
`python3 backend/scripts/install.py --help` for the same options as flags.

| Option | Default | What it does |
|---|---|---|
| `action` | `install` | `check` (rights and grant plan only); `install`; `grant_convert` (one wave's schemas); `revoke_convert` (hand back); `uninstall` (review proven installer additions) |
| `confirm_grants` | `false` | `true` approves the grant or revoke plan. Use `action=check` for an install preview without setup jobs. |
| `plan_id` | blank | Pin the reviewed grant or revoke plan. Never reuse a grant ID for handback. |
| `scopes` | the stored scopes, else `all` | Comma-separated permission scopes: `catalog.schema`, `catalog.*`, or `all` (`install` and `check` only) |
| `convert_rights` | `all_at_once` | `all_at_once` or `per_wave` (above) |
| `wave_id`, `plan_run_id` | blank | The wave for `grant_convert`, pinned to the wave plan you reviewed |
| `jobs_identity` | `keep` | `sp:<application-id>`, `group:<name>` or `user:<email>` to move the jobs; needs a redeploy |
| `grantee_group` | blank | Grant to a group that contains the jobs' identity instead |
| `data_mode` | `real` | `real` profiles, plans and recommends; `none` skips profiling and planning; `fixture` seeds an allowlisted development sample |
| `output` (CLI) | `text` | `json` prints one document for scripts and change tickets |

For `install` and `check`, named scopes alone select the grant plan for that run. Blank
keeps stored scopes or expands to `all` on first use. Explicit `all` **adds** the expansion
to stored and named scopes. It proposes `catalog.*` where you can grant on the catalog,
otherwise grantable schemas with visible external tables. It skips `system`, `hive_metastore`,
`samples` and `__databricks_internal`, and excludes nonstandard types such as shared and
foreign catalogs when type information is available. If that read fails, only name
exclusions apply. Verify the list before applying.

### Who needs which permissions

People who operate the migration need `CAN_USE` on the app. Grant and handback decisions
require a person with authority over the affected objects.

```mermaid
flowchart LR
  installer(["Installer"])
  operator(["Operator<br/>day to day"])

  subgraph ws["Databricks workspace"]
    app["Migration app<br/>runs as the app service principal"]
    jobs["Stage jobs<br/>run as the convert identity"]
  end

  subgraph uc["Unity Catalog"]
    control[("Control schema<br/>&lt;catalog&gt;.migration")]
    tables[("Your external tables")]
  end

  installer -- "bundle deploy<br/>workspace admin" --> app
  installer -- "creates it, grants the app access<br/>owner or MANAGE on the catalog" --> control
  operator -- "CAN_USE" --> app
  app -- "reads state<br/>USE + SELECT, MODIFY on migration_actions" --> control
  app -- "starts runs<br/>CAN_MANAGE_RUN" --> jobs
  jobs -- "SET MANAGED<br/>USE CATALOG + USE SCHEMA<br/>owner or MANAGE<br/>SELECT + MODIFY" --> tables
  jobs -- "state + audit log" --> control
```

For a job launch, the app service principal starts the run and the job runs as its
**convert identity**. The operator is recorded for attribution. Permission grants and
handbacks are different: they use the signed-in person's own authority.

What each step needs:

| Step | Who | Needs | Granted by |
|---|---|---|---|
| **Install** | Installer | Workspace admin (to bind the jobs and warehouse to the app and set job permissions); owner of, or `MANAGE` on, the control catalog | Your admins, once |
| **Provision the app** | App service principal | `USE CATALOG`, `USE SCHEMA` and `SELECT` on the control schema; `MODIFY` on `migration_actions` only | `job_99_setup`, automatically |
| **Use the app** | Operators | `CAN_USE` on the app. No data grants. | App permissions |
| **Profile, dry run, validate** | Convert identity | `USE CATALOG`, `USE SCHEMA` and `SELECT` on the target schemas | A target schema owner, or the Settings page script |
| **Freeze**, only if recommended | Convert identity | `CAN_MANAGE` on each OPTIMIZE / VACUUM job and pipeline it pauses (a workspace permission, not a grant); `MANAGE` on the schema to pause Predictive Optimization | Job and pipeline owners; a schema owner |
| **Convert and roll back** | Convert identity | `USE CATALOG`, `USE SCHEMA`, ownership **or** `MANAGE` on the table, its schema or its catalog, plus `SELECT` + `MODIFY` unless it owns the table | **Authorize** for rights it can grant itself; otherwise the named grantor. Installer `MANAGE` needs separate handback. |
| **Re-share**, Delta Sharing only | Convert identity | Ownership of the share (not a grant), or a provider admin runs the two `ALTER SHARE` statements from the runbook | The share owner |

How Authorize grants and cleanup revokes is pictured in
[Convert permissions and Authorize](./07b-convert-permissions.md#revoke-at-cleanup-not-unfreeze).

In detail, the four identities:

- **The installer** (deploys the bundle and provisions the app's service principal):
  - **Workspace side**: any workspace user can create an app, but binding the warehouse and the
    jobs to it needs Can Manage on each, and setting the jobs' permissions needs `CAN MANAGE` on
    every job, so in practice a workspace admin. Also write access to the deploy path.
  - **Unity Catalog side**: owner of, or `MANAGE` on, the control catalog (to create the control
    schema and grant the app SP read access) and on each target catalog or schema (to grant the
    convert identity what it needs). For a whole-estate migration a metastore admin covers all of
    it ([recommended installer](#recommended-installer)).
    Account admin is not needed unless you create or rotate the service principal.
- **The app service principal** (the app's own identity). `job_99_setup` grants it least-privilege
  access to the control plane (`USE CATALOG`, `USE SCHEMA`, `SELECT` on the control schema, and
  `MODIFY` on `migration_actions` only) and verifies each grant with `SHOW GRANTS`.
- **The convert identity** (the jobs' `run_as`, which actually runs `SET MANAGED`). Every stage job
  runs as the `jobs_run_as` variable: by default **you**, the deployer, on every target, `prod`
  included. `jobs_identity=sp:<application-id>` moves it to a service principal. On each table it
  needs:
  - `USE CATALOG` and `USE SCHEMA`;
  - ownership **or** `MANAGE` on the table, its schema or its catalog (direct, inherited or through
    a group);
  - `SELECT` and `MODIFY`, unless it owns the table.

  **Ownership never changes.** The Authorize step (`job_03d_lease_ownership`) grants only what is
  missing when the identity can grant it itself, and the app generates a grant script, grouped by
  who must run each statement, for the rest. See
  [Convert permissions and Authorize](./07b-convert-permissions.md).
- **Operators** (the people using the app): `CAN_USE` on the app. Nothing else; the jobs run as the
  convert identity, and the operator is recorded for attribution only.

#### The app service principal's grants

`job_99_setup` resolves the app's service principal at run time and issues exactly these four
grants, then verifies each with `SHOW GRANTS` and prints the statement for any it could not land:

```sql
GRANT USE CATALOG ON CATALOG <catalog> TO `<app-sp-client-id>`;
GRANT USE SCHEMA  ON SCHEMA  <catalog>.<schema> TO `<app-sp-client-id>`;
GRANT SELECT      ON SCHEMA  <catalog>.<schema> TO `<app-sp-client-id>`;
GRANT MODIFY      ON TABLE   <catalog>.<schema>.migration_actions TO `<app-sp-client-id>`;
```

The set is deliberately narrow: never `ALL PRIVILEGES` on the schema, which would let the app
rewrite `audit_log`, `wave_plan` or `freeze_ledger`. `USE CATALOG` is the one grant that can exceed
the setup identity's authority on a shared catalog; when it is missing, a catalog owner or metastore
admin runs the printed statement once. The grantee is the service principal's client ID (a UUID in
backticks; a display name grants nothing), shown on the app's page in the workspace.

#### Check access in Connection & policy

The app has two permission panels, one per identity:

- **Permissions** is for the migration jobs. It checks, grants and hands back as the signed-in admin
  ([Carry on in the app](#carry-on-in-the-app)). The schema picker reflects your visibility,
  not necessarily the jobs' visibility or the whole estate. **Convert rights** shows
  recorded authority checks and can offer `convert-permissions.sql` grouped by grantor.
- **The app's own access** is for the app's service principal: the four control-table grants above
  (granted by `job_99_setup`), each checked with `SHOW GRANTS`, with **Copy** for the SQL.

The app never runs a `GRANT` as its own identity or changes an owner. The full grant contract,
including the `run_as` model, is in [App service principal grants](../app/docs/app-sp-grants.md).

### Configure the bundle

Set these bundle variables before deploying, either in `databricks.yml` under your target or as
`BUNDLE_VAR_<name>` environment variables. Set them the same way for `bundle run`, which resolves
them again:

| Variable | Default | Set it to |
|---|---|---|
| `warehouse_id` | blank | Your SQL warehouse ID. Required for the dashboard and Genie. |
| `manifest_catalog` / `manifest_schema` | `main` / `migration` | Where the control tables should live. |
| `dataset_catalog` / `dataset_schema` | the manifest catalog / schema | Where the dashboard and Genie read the control tables. Leave unset: they follow `manifest_catalog` / `manifest_schema`. |
| `catalog_filter` / `schema_filter` | `*` / `*` | Profiler defaults. `09 get started` passes its own filters; see [Assess one schema](#assess-one-schema). |
| `workspace_id` | blank | Your workspace ID, so links from the app open in the right workspace. Optional. |
| `jobs_run_as` | the deployer | Who every stage job runs as: `{service_principal_name: …}`, `{group_name: …}` or `{user_name: …}`. A complex variable: set it in the target or `.databricks/bundle/<target>/variable-overrides.json`, not `BUNDLE_VAR_*`. Required when a service principal deploys. |
| `prod_root_path` | `/Shared/.bundle/<bundle>/prod` | `prod` target only: the deployment folder. The default keeps existing installs in place. For a new install pick a folder only the deployers can edit; the installer warns when every workspace user can edit it. |
| `mcp_tier` | `v2` | What Genie Code may do through the app: `v2` adds the gated tools that change things; `v1` is reads and non-mutating stages only. |
| `telemetry_enabled` | `true` | `false` to turn off usage telemetry (see below). |

The `dev` target has no host: the workspace comes from `--profile`, or from the Git folder you
deploy from. Every other knob (wave sizes, scan caps, parallelism) has a safe default and is
documented in [the jobs contract](../backend/docs/contracts/jobs.md).

To keep your own settings out of the tracked `databricks.yml`, put them in a target of your own in
`databricks.local.yml` next to it. Git ignores that file, and the bundle includes it when it
exists:

```yaml
targets:
  demo:
    mode: development
    variables:
      warehouse_id: <warehouse-id>
```

## Troubleshooting

- **`dashboard warehouse_id is required`** (a deploy or a `bundle run`). The command has no
  warehouse. Set `warehouse_id` in the target, or `export BUNDLE_VAR_warehouse_id=<id>` in the
  shell you run every command from, then run it again.
- **`This target was deployed with the control schema …` / `This deployment's control schema is
  …`.** The run resolves a different control catalog or schema from the deploy. Use the values it
  names: the same variables as the deploy for the CLI, or the `catalog` and `schema` widgets in
  the notebook.
- **`Preflight failed`.** Check that the intended bundle target was deployed and the installer
  can see its app and Jobs IDs. A failed listing does not prove an object is missing.
- **"plan_id no longer matches".** The intended grants, grantee, revoke list or plan rules
  changed. Review a fresh preview. A grant becoming present does not by itself change the ID.
- **NO-GO: "the jobs now run as …, but this install's grants went to …".** Stop. Ask the
  deployment owner to reconcile `jobs_run_as` with the recorded grantee before proceeding.
  A deliberate identity change requires its own review.
- **"Nothing to revoke" on a hand-back.** Check the held grants and the full scope,
  including missing schemas, active claims and the cleanup table cap. Naming a
  scope requests a review; it cannot bypass the [handback checks](#hand-convert-rights-back).
- **Genie unavailable.** If you use it, check the space configuration and app access
  after the warehouse starts. Optional Genie access is not a migration prerequisite.
- **Warehouse starting or unavailable.** Wait for startup or ask the warehouse owner to
  check availability and the configured ID. A timeout or failed query is not a grant request.
- **Wrong catalog or schema.** Compare the diagnostic target, app configuration and deployed
  jobs with the intended control schema. Ask the deployment owner to resolve any mismatch.
  Do not create a new control plane or grant on the unexpected one.
- **Missing table, view or column.** Check setup history and the deployed reader and schema
  versions. An older view can lack a required column. If a required job capability is
  unavailable, verify the bound ID and task graph with the deployment owner. Follow
  [Upgrade](#upgrade); a grant or another scan cannot repair incompatible versions.
- **`INSUFFICIENT_PERMISSIONS` or `42501`.** Identify the denied principal, operation and
  object first. For app reads, check **The app's own access**. For signed-in SQL, check
  consent and warehouse access. For jobs, check `run_as`. Ask the named owner for only
  verified missing rights. A failed `SHOW GRANTS` is not proof that a grant is absent.
- **Incomplete evidence or fewer tables than expected.** Check the last run's filters,
  visibility, coverage and read errors. Don't treat skipped checks or missing history as
  zero work. Use **Activity** and **Workload inspection** before considering another run.
- **Conversion permission refused.** Check the recorded `convert_authority` verdict.
  Use [Authorize](./07b-convert-permissions.md) only for self-grantable gaps. Refer known
  missing grants to the named grantor and investigate unknown results.
- **`no_managed_location` or `managed_location_unresolved`.** The first means the lookup
  found no location; the second means it could not verify one. Resolve the lookup before
  changing storage. See [Conversion and validation](./08-conversion-and-validation.md).

## Usage telemetry

Each stage run and app job launch tags one call to the workspace's own control plane with
closed-vocabulary signals (stage, outcome, banded counts and the toolkit's own codes). It never
contains catalog, schema or table names, paths, identities, SQL or error messages, and it never
changes a gate. Turn it off with `telemetry_enabled: "false"` and a redeploy, or set
`DO_NOT_TRACK=1`. The full catalogue is in
[backend/docs/operations/telemetry.md](../backend/docs/operations/telemetry.md).

## Testing against your own workspace (e2e target)

The `e2e` target carries no workspace details: the host comes from `--profile` and everything else
from `BUNDLE_VAR_*` environment variables. Copy `.env.e2e.example` to `.env.e2e`, fill it in, load
it with `set -a; source .env.e2e; set +a`, and deploy with
`databricks bundle deploy -t e2e --profile <profile>`. The live e2e drivers are described in
[backend/.e2e/README.md](../backend/.e2e/README.md).
