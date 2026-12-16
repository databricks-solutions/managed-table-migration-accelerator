"""One isolated AWS rehearsal. No estate population, cleanup, rollback or gate overrides."""
from __future__ import annotations

import argparse
from datetime import timedelta
import json
from pathlib import Path
import re
from uuid import uuid4

from databricks.sdk import WorkspaceClient
from databricks.sdk.service import jobs

import _e2e_env as env
from e2e_app_contract import App, ARTIFACTS, QUERIES
from e2e_journey import Journey
from migration import app_contract, cycles, review_capability, reviewed_scope

STAGES = {"profiler": "00 profiler", "wave_planner": "02 wave planner", "dry_run": "03 dry run",
          "freeze": "03c freeze", "convert": "04 convert", "validate": "05 validate",
          "unfreeze_verify": "05b unfreeze + verify"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


# One isolation tag names every pilot resource. Default "uxpilot" keeps the original lock; a fresh
# rehearsal sets E2E_PILOT_TAG to a never-used [a-z0-9]+ tag so nothing from an earlier pilot is reused.
TAG = env.optional("E2E_PILOT_TAG") or "uxpilot"
require(re.fullmatch("[a-z0-9]{3,20}", TAG), "E2E_PILOT_TAG must be 3-20 lowercase letters or digits")


def fresh_path(base):
    base = base.rstrip("/")
    require(re.fullmatch(r"s3://[a-z0-9.-]+/[a-zA-Z0-9._/-]+", base)
            and "mtm_e2e" in base.split("/")[3:]
            and not {"", ".", ".."}.intersection(base.split("/")[3:]), "Expected an E2E S3 prefix")
    return f"{base}/{TAG}/{uuid4().hex}"


def one(rows, label):
    require(len(rows) == 1, f"Expected exactly one {label}, got {len(rows)}")
    return rows[0]


class Pilot:
    def __init__(self, profile):
        catalog = env.require("E2E_CATALOG")
        self.app_name = env.require("E2E_APP_NAME")
        self.schema = env.require("E2E_PILOT_SCHEMA")
        control = env.require("E2E_SCHEMA")
        require(profile == env.require("DATABRICKS_CONFIG_PROFILE")
                and env.require("E2E_BUNDLE_TARGET") == TAG
                and not env.optional("E2E_APP_URL") and self.app_name == f"mcp-mtm-{TAG}"
                and self.schema == f"e2e_{TAG}" and control == f"mtm_{TAG}_control"
                and re.fullmatch("[a-z0-9_]+", catalog), f"Expected isolated {TAG} environment")
        self.w = WorkspaceClient(profile=profile)
        self.workspace = env.require("BUNDLE_VAR_workspace_id")
        require(str(self.w.get_workspace_id()) == self.workspace, "Workspace does not match pilot pin")
        self.j = Journey(self.w, warehouse=env.require("E2E_WAREHOUSE_ID"),
                         catalog=catalog, control_schema=control)
        self.profile = profile
        self.name = f"{catalog}.{self.schema}.writer_probe"
        self.writer_name = f"{env.deployment()} :: synthetic writer"
        self.root = (f"/Workspace/Users/{self.w.current_user.me().user_name}/.bundle/"
                     f"managed-table-migration/{TAG}/files/backend/notebooks/")
        resources = self.w.apps.get(self.app_name).resources
        self.ids = {r.name: int(r.job.id) for r in resources if r.job}
        review_capability.require_capability(self.w, self.ids["convert"], conductor_id=self.ids["conductor"],
                                             manifest_catalog=catalog, manifest_schema=control)

    def run(self, job_id, label, params=None):
        waiting = self.w.jobs.run_now(job_id=job_id, job_parameters=params, idempotency_token=uuid4().hex)
        print(f"{label}: submitted run {waiting.run_id}", flush=True)
        run = waiting.result(timeout=timedelta(minutes=45))
        require(run.job_id == job_id and run.run_id == waiting.run_id
                and run.state.result_state == jobs.RunResultState.SUCCESS, f"Inspect {label} run {waiting.run_id}")
        print(f"{label}: SUCCESS", flush=True)
        return run.run_id

    def seed(self):
        require(not list(self.w.jobs.list(name=self.writer_name)), "Refusing to reuse a writer")
        overlaps = self.j.sql("SELECT count(*) AS matches FROM system.information_schema.schemata "
                              f"WHERE catalog_name LIKE '{self.j.catalog}' AND schema_name LIKE '{self.schema}'")
        require(overlaps == [{"matches": "0"}], "Pilot schema or overlapping discovery scope exists")
        path = fresh_path(env.require("E2E_EXTERNAL_BASE"))
        notebook = self.root + "e2e/seed_writer_job"
        self.w.workspace.get_status(notebook)
        self.j.sql(f"CREATE SCHEMA {self.j.catalog}.{self.schema}")
        self.j.sql(f"CREATE TABLE {self.name} USING DELTA LOCATION '{path}' AS SELECT 1 AS probe")
        table = self.w.tables.get(self.name)
        require(table.table_type.value == "EXTERNAL" and table.storage_location.rstrip("/") == path
                and table.table_id, "Unexpected seed registration")
        writer = self.w.jobs.create(
            name=self.writer_name, tags={"pilot_table_id": table.table_id},
            tasks=[jobs.Task(task_key="writer", max_retries=0, disable_auto_optimization=True,
                             notebook_task=jobs.NotebookTask(notebook_path=notebook,
                                                             base_parameters={"target": self.name}))],
            schedule=jobs.CronSchedule(quartz_cron_expression="0 0 5 31 12 ? 2099", timezone_id="UTC",
                                       pause_status=jobs.PauseStatus.UNPAUSED))
        self.run(writer.job_id, "seed writer")

    def check_conductor(self):
        from migration.e2e_pilot import require_conductor

        job_id = self.ids["conductor"]
        require_conductor(self.w.jobs.get(job_id=job_id).as_dict(), job_id=job_id,
                          deployment=env.deployment(), root=self.root, catalog=self.j.catalog, schema=self.j.ctl)

    def stage(self, alias, params):
        job_id = self.ids[alias]
        settings = self.w.jobs.get(job_id).settings
        require(settings.name.endswith(env.deployment() + " :: " + STAGES[alias]), "Wrong deployment or stage")
        for task in settings.tasks:
            if task.run_job_task:
                require(task.run_job_task.as_dict() == {"job_id": self.ids["conductor"]},
                        "Wrong conductor or unexpected overrides")
            if task.notebook_task:
                notebook = task.notebook_task
                pins = notebook.base_parameters
                require(notebook.notebook_path.startswith(self.root), "Wrong deployment root")
                if task.task_key != "check_outcome":
                    require(pins["manifest_catalog"] == self.j.catalog and pins["manifest_schema"] == self.j.ctl,
                            "Wrong control schema")
        self.check_conductor()
        return self.run(job_id, alias, params)

    def fixture(self, kind, pause):
        table = self.w.tables.get(self.name)
        require(table.table_type.value == kind and table.table_id, f"Pilot is not {kind}")
        writer = one(list(self.w.jobs.list(name=self.writer_name)), "synthetic writer")
        settings = self.w.jobs.get(writer.job_id).settings
        task = one(settings.tasks, "writer task")
        require(settings.name == self.writer_name and settings.tags["pilot_table_id"] == table.table_id
                and task.notebook_task.notebook_path == self.root + "e2e/seed_writer_job"
                and task.notebook_task.base_parameters == {"target": self.name}
                and settings.schedule.quartz_cron_expression == "0 0 5 31 12 ? 2099"
                and settings.schedule.timezone_id == "UTC" and settings.schedule.pause_status.value == pause
                and not list(self.w.jobs.list_runs(job_id=writer.job_id, active_only=True)),
                f"Writer is not the original idle {pause} fixture")
        candidates = self.j.sql("SELECT concat_ws('.', table_catalog, table_schema, table_name) AS name "
                                "FROM system.information_schema.tables "
                                f"WHERE table_catalog LIKE '{self.j.catalog}' AND table_schema LIKE '{self.schema}'")
        require(candidates == [{"name": self.name}], "Discovery scope is not exactly the fixture")
        require(self.j.sql(f"SELECT probe FROM {self.name} LIMIT 3") == [{"probe": "1"}] * 2,
                "Expected both original rows")
        return str(writer.job_id)

    def wave(self, state):
        row = one(self.j.sql("SELECT w.plan_run_id, w.wave_id, w.bucket, w.planned_table_count, m.full_name, "
                             "m.state, m.eligibility, m.state_revision, m.operation_id, m.conversion_cycle_id "
                             f"FROM {self.j.t('wave_plan')} w FULL JOIN {self.j.t('table_manifest')} m "
                             "ON w.full_name=m.full_name"), "planned table")
        require(row["full_name"] == self.name and row["state"] == state and row["eligibility"] == "ELIGIBLE"
                and row["planned_table_count"] == "1" and row["bucket"] == "pilot",
                f"Expected only the eligible {state} pilot")
        return reviewed_scope.wave_snapshot(row["plan_run_id"], row["wave_id"], [row])

    @property
    def filters(self):
        return {"catalog_filter": self.j.catalog, "schema_filter": self.schema}

    def prepare(self):
        writer = self.fixture("EXTERNAL", "UNPAUSED")
        rows = self.j.sql("SELECT DISTINCT entity_id, workspace_id FROM system.access.table_lineage "
                          f"WHERE target_table_full_name='{self.name}' AND entity_type='JOB'")
        require(rows == [{"entity_id": writer, "workspace_id": self.workspace}],
                "Missing or conflicting writer lineage; check again before discovery")
        self.stage("profiler", self.filters)
        self.check_actions(writer, "OPEN", "OPEN")
        self.stage("wave_planner", {"pilot_schema": f"{self.j.catalog}.{self.schema}"})
        self.stage("dry_run", self.filters)
        self.wave("DRY_RUN_OK")
        print("One DRY_RUN_OK pilot. No workloads paused.")

    def check_actions(self, writer, stop, restart):
        actions = self.j.sql(f"SELECT full_name, action_kind, target_id, status FROM {self.j.t('migration_actions')}")
        require(len(actions) == 2 and all(a["full_name"] == self.name and a["target_id"] == writer for a in actions)
                and {a["action_kind"]: a["status"] for a in actions}
                == {"STOP_WRITER_JOB": stop, "RESTART_WRITER_JOB": restart}, "Unexpected workload obligations")
        sources = self.j.sql("SELECT full_name, entity_id, actor_workspace_id, writer_class "
                             f"FROM {self.j.t('writer_sources')} WHERE writer_class IN ('SCHEDULED_JOB','EVENT_JOB')")
        require(sources == [dict(full_name=self.name, entity_id=writer, actor_workspace_id=self.workspace,
                                 writer_class="SCHEDULED_JOB")], "Not the single local pilot writer")

    def check_ledger(self, writer, status):
        ledger = self.j.sql("SELECT full_name, target_id, op_kind, dry_run, prior_pause_status, status "
                            f"FROM {self.j.t('freeze_ledger')}")
        require(ledger == [dict(full_name=self.name, target_id=writer, op_kind="PAUSE_WRITER_JOB",
                                dry_run="false", prior_pause_status="UNPAUSED", status=status)],
                f"Missing exact {status} writer ledger")

    def freeze(self):
        writer = self.fixture("EXTERNAL", "UNPAUSED")
        snap = self.wave("DRY_RUN_OK")
        self.check_actions(writer, "OPEN", "OPEN")
        require(not self.j.sql(f"SELECT 1 FROM {self.j.t('freeze_ledger')} LIMIT 1"), "Inspect existing ledger first")
        self.stage("freeze", {"plan_run_id": snap["plan_run_id"], "wave_id": snap["wave_id"],
                              "confirm_execute": "true"})
        require(self.fixture("EXTERNAL", "PAUSED") == writer, "Writer changed")
        self.check_ledger(writer, "FROZEN")
        self.check_actions(writer, "DONE", "OPEN")
        print("Verified writer UNPAUSED -> PAUSED; conversion has not run.")

    def app(self):
        app = App(self.profile)
        require(app.app_name == self.app_name, "Wrong pilot app")
        config = app.get("/api/config").json()
        require(config["catalog"] == self.j.catalog and config["schema"] == self.j.ctl, "Wrong app control schema")
        return app

    @staticmethod
    def tool(app, name, args):
        status, data = app.call_tool(name, args)
        require(status == 200 and isinstance(data, dict), f"Could not verify {name}")
        return data

    def preflights(self, app, snap):
        target = "wave:" + snap["wave_id"]
        response = app.get("/api/convert/preflight", target=target, **{"for": "convert"})
        response.raise_for_status()
        return response.json(), self.tool(app, "mtm_conversion_preflight", {"target": target})

    def review(self):
        from migration.e2e_pilot import require_review

        writer = self.fixture("EXTERNAL", "PAUSED")
        self.check_ledger(writer, "FROZEN")
        self.check_actions(writer, "DONE", "OPEN")
        snap = self.wave("DRY_RUN_OK")
        require_review(snap, *self.preflights(self.app(), snap), writer_id=writer)
        history = self.j.sql(f"DESCRIBE HISTORY {self.name}")
        require([(r["version"], r["operation"]) for r in history] == [("1", "WRITE"), ("0", "CREATE TABLE AS SELECT")],
                "Unexpected activity since fixture creation")
        path = Path(ARTIFACTS, f"{TAG}-{snap['scope_digest']}.json")
        path.parent.mkdir(exist_ok=True)
        if path.exists():
            require(json.loads(path.read_text()) == snap, "Conflicting local review")
        else:
            with path.open("x") as out:
                json.dump(snap, out)
        print(f"Reviewed {self.name}: plan={snap['plan_run_id']} wave={snap['wave_id']} digest={snap['scope_digest']}")
        return snap

    def convert(self, plan, wave, digest):
        # Only entered after the CLI requires all three independent operator flags.
        snap = self.review()
        require((plan, wave, digest) == (snap["plan_run_id"], snap["wave_id"], snap["scope_digest"]),
                "Review changed; do not launch")
        self.stage("convert", {"expected_plan_run_id": plan, "wave_ids": wave, "expected_scope_digest": digest,
                               "confirm_compaction_paused": "true", "confirm_vacuum_window": "true"})
        self.wave("CONVERTED")
        self.fixture("MANAGED", "PAUSED")

    def validate(self):
        self.wave("CONVERTED")
        self.fixture("MANAGED", "PAUSED")
        self.stage("validate", self.filters)
        self.wave("VALIDATED")

    def restore(self):
        snap = self.wave("VALIDATED")
        writer = self.fixture("MANAGED", "PAUSED")
        self.check_ledger(writer, "FROZEN")
        self.check_actions(writer, "DONE", "OPEN")
        self.stage("unfreeze_verify", {"plan_run_id": snap["plan_run_id"], "wave_id": snap["wave_id"],
                                       "confirm_execute": "true"})
        require(self.fixture("MANAGED", "UNPAUSED") == writer, "Restored writer changed")
        self.check_ledger(writer, "UNFROZEN")
        self.check_actions(writer, "DONE", "DONE")
        print("Verified writer PAUSED -> UNPAUSED and both obligations closed.")

    def analytics(self, app, key, **overrides):
        params = app_contract.query_parameters(Path(QUERIES, key + ".sql").read_text(),
                                               catalog=self.j.catalog, schema=self.j.ctl)
        for k, v in dict(refresh_token=uuid4().hex, **overrides).items():
            params[k]["value"] = v
        response = app.post("/api/analytics/query/" + key, {"parameters": params, "format": "JSON_ARRAY"},
                            accept="text/event-stream")
        response.raise_for_status()
        kind, rows = app_contract.sse_result(response.text)
        require(kind == "result" and isinstance(rows, list), f"App query {key} failed")
        return one(rows, key)

    def proof(self, snap, run_id):
        from migration.e2e_pilot import require_submitted_review

        run = self.w.jobs.get_run(run_id=run_id, include_history=True).as_dict()
        current = one(self.j.sql(f"SELECT conversion_cycle_id FROM {self.j.t('table_manifest')}"), "cycle")
        audit = self.j.sql("SELECT *, unix_micros(start_time) AS start_us, unix_micros(end_time) AS end_us "
                           "FROM (SELECT *, count(*) OVER (PARTITION BY audit_id) AS audit_id_count "
                           f"FROM {self.j.t('audit_log')}) WHERE action IN ('CONVERT', 'LIFECYCLE_CLAIM')")
        events = [e for e in audit if e["action"] == "CONVERT"]
        claim = one([e for e in audit if e["action"] == "LIFECYCLE_CLAIM" and e["job_run_id"] == str(run_id)],
                    "conversion claim")
        job_id = self.ids["convert"]
        require(len(events) == 2 and all(e["job_run_id"] == str(run_id) and e["job_id"] == str(job_id)
                                         for e in events), "Wrong conversion audit")
        for event in events:
            for field in ("audit_id_count", "pre_convert_version", "pre_convert_num_files", "pre_convert_size_bytes"):
                if event[field] is not None:
                    event[field] = int(event[field])
            for key in ("start", "end"):
                micros = event[key + "_us"]
                event[key + "_time"] = cycles.instant(int(micros)) if micros is not None else None
        cycle = current["conversion_cycle_id"]
        proof = cycles.proven_cycle(self.name, cycle, events)
        cycles.require_live(self.w, self.name, proof, "MANAGED")
        require(proof["plan_run_id"] == snap["plan_run_id"] and proof["wave_id"] == snap["wave_id"]
                and proof["pre_convert_version"] == 1, "Wrong original version or wave")
        require_submitted_review(snap, run, claim, job_id=job_id, run_id=run_id,
                                 workspace_id=self.workspace, operation_id=proof["operation_id"])
        return cycle

    def verify(self, digest, convert, validate, restore):
        from migration.e2e_pilot import require_finish, require_receipt

        self.check_conductor()
        snap = json.loads(Path(ARTIFACTS, f"{TAG}-{digest}.json").read_text())
        current = self.wave("VALIDATED")
        require(snap["scope_digest"] == digest and snap["actionable"] == [self.name]
                and all(snap[k] == current[k] for k in ("plan_run_id", "wave_id", "bucket")), "Review drift")
        writer = self.fixture("MANAGED", "UNPAUSED")
        self.check_ledger(writer, "UNFROZEN")
        self.check_actions(writer, "DONE", "DONE")
        cycle = self.proof(snap, convert)
        app = self.app()
        for alias, run in (("convert", convert), ("validate", validate), ("unfreeze_verify", restore)):
            doc = self.tool(app, "mtm_get_run_status", dict(alias=alias, run_id=run))
            require_receipt(alias, run, doc, self.name, cycle, writer)
            require(doc["operation"]["job_id"] == str(self.ids[alias])
                    and doc["operation"]["workspace_id"] == self.workspace, "Wrong receipt deployment")
            print(f"{alias}: exact Jobs and MCP receipts agree")
        member = self.analytics(app, "wave_members", wave_id=snap["wave_id"])
        status = self.analytics(app, "wave_plan_status")
        require(str(member["state_revision"]) == current["members"][0]["state_revision"], "Stale app member")
        next_row = self.j.next_row()
        require_finish(snap, *self.preflights(app, snap), status, member, next_row, writer_id=writer)
        print(f"Pilot verified: VALIDATED, writer restored. Conductor next: {next_row['next_step_kind']}")


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--profile", required=True)
    parser.add_argument("stage", choices=["seed", "prepare", "freeze", "review", "convert",
                                          "validate", "restore", "verify"])
    parser.add_argument("--confirm-execute", action="store_true")
    parser.add_argument("--confirm-compaction-paused", action="store_true")
    parser.add_argument("--confirm-vacuum-window", action="store_true")
    parser.add_argument("--plan")
    parser.add_argument("--wave")
    parser.add_argument("--digest")
    parser.add_argument("--convert-run", type=int)
    parser.add_argument("--validate-run", type=int)
    parser.add_argument("--restore-run", type=int)
    args = parser.parse_args(argv)
    if args.confirm_execute != (args.stage not in ("review", "verify")):
        parser.error("Supply --confirm-execute only for stages that launch jobs")
    runs = (args.convert_run, args.validate_run, args.restore_run)
    if args.stage == "verify":
        if not all(n and n > 0 for n in runs) or len(set(runs)) != 3:
            parser.error("Supply three exact run IDs")
    elif any(n is not None for n in runs):
        parser.error("Run IDs apply only to verify")
    if args.stage in ("convert", "verify"):
        if not re.fullmatch("[a-f0-9]{64}", args.digest or ""):
            parser.error("Supply the original review --digest")
    elif args.digest:
        parser.error("Unexpected digest")
    approval = [args.confirm_compaction_paused, args.confirm_vacuum_window, args.plan, args.wave]
    if args.stage == "convert":
        if not all(approval):
            parser.error("Require --plan --wave --digest and separate compaction and VACUUM-window confirmations")
    elif any(approval):
        parser.error("Review pins and maintenance confirmations apply only to convert")
    pilot = Pilot(args.profile)
    if args.stage == "convert":
        pilot.convert(args.plan, args.wave, args.digest)
    elif args.stage == "verify":
        pilot.verify(args.digest, *runs)
    else:
        getattr(pilot, args.stage)()
    return 0
