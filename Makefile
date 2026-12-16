.DEFAULT_GOAL := help
TARGET ?= dev

.PHONY: help validate deploy deploy-prod test ci docs-dev docs-build release-check release typegen-check install setup profiler wave-plan dry-run convert validate-stage rollback cleanup e2e-all

# E2E conductor selectors (backend/.e2e/e2e_all.py). PROFILE is REQUIRED — never auto-selected.
# The default is a non-mutating read-mostly pass (L2 runs as a dry-run); set CONFIRM_EXECUTE=true
# for the full mutating backbone. THROUGH stops early (e.g. L3); SKIP is space-separated (e.g. "L4 L5").
PROFILE ?=
THROUGH ?=
SKIP ?=
CONFIRM_EXECUTE ?= false

help: ## Show available targets
	@grep -E '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "  %-16s %s\n", $$1, $$2}'

validate: ## Validate the bundle config (TARGET=dev|prod)
	databricks bundle validate -t $(TARGET)

deploy: ## Deploy all jobs to dev
	databricks bundle deploy -t dev

deploy-prod: ## Deploy all jobs to prod (PROFILE=<prod workspace profile>; the jobs run as the deployer)
	@if [ -z "$(PROFILE)" ]; then echo "ERROR: PROFILE is required (make deploy-prod PROFILE=<profile>)"; exit 1; fi
	databricks bundle deploy -t prod --profile $(PROFILE)

test: ## Run the pure-logic unit tests (no cluster)
	python -m pytest backend/src/tests/ -q

ci: test docs-build ## Every pre-merge check (CI runs the same on GitHub): backend tests, docs site build, app typecheck/tests/lint
	cd app && npm ci --ignore-scripts --no-audit --no-fund && npm run typecheck && npx vitest run && npx eslint client/src server

docs-dev: ## Run the docs site locally with live reload (docs/site, http://localhost:3000)
	cd docs/site && npm start

docs-build: ## Build the docs site (link-rewrite tests, typecheck, build; a broken link fails it)
	cd docs/site && npm ci --ignore-scripts --no-audit --no-fund && npm test && npm run typecheck && npm run build

release-check: ## Check TAG=vX.Y.Z matches the version in every versioned file and CHANGELOG.md
	@if [ -z "$(TAG)" ]; then echo "ERROR: TAG is required (make release-check TAG=v0.1.0)"; exit 1; fi
	python scripts/release.py check $(TAG)

release: release-check ci ## Tag main as TAG=vX.Y.Z, push the tag, publish the GitHub Release (see AGENTS.md)
	python scripts/release.py publish $(TAG)

typegen-check: ## Fail if committed app query types drift from the .sql (run before pushing query changes; needs a warehouse + USE CATALOG)
	cd app && npm run typegen -- --wait
	git diff --exit-code app/shared/appkit-types/


install: ## Run the install CLI (rights, plan, grants; options as MTM_* env, e.g. MTM_ACTION=check)
	databricks bundle run install -t $(TARGET) $(if $(PROFILE),--profile $(PROFILE),)

setup: ## Run stage 99 setup (install-time: Genie space + App SP grants; order-independent with profiler)
	databricks bundle run job_99_setup -t $(TARGET)

profiler: ## Run stage 00 profiler
	databricks bundle run job_00_profiler -t $(TARGET)

wave-plan: ## Run stage 02 wave planner
	databricks bundle run job_02_wave_planner -t $(TARGET)

dry-run: ## Run stage 03 dry run
	databricks bundle run job_03_dry_run -t $(TARGET)

# Resolve assigned job IDs once. Check them against the target's resolved variables,
# never against a namespace inferred from the deployed selector or worker.
define _checked_convert
import json, os, re, subprocess
from uuid import uuid4
from databricks.sdk import WorkspaceClient
from migration import reviewed_scope as review

env = os.environ
profile = env.get("PROFILE", "")
if not profile.strip():
    raise SystemExit("PROFILE is required for conversion.")
params = {k: env.get(k.upper(), "false") for k in ("confirm_compaction_paused", "confirm_vacuum_window")}
if set(params.values()) != {"true"}:
    raise SystemExit("Independently confirm CONFIRM_COMPACTION_PAUSED and CONFIRM_VACUUM_WINDOW for this scope.")
params["include_streaming"] = env.get("INCLUDE_STREAMING", "false")
expert = env.get("ALLOW_UNREVIEWED", "false")
if not {expert, params["include_streaming"]} <= {"true", "false"}:
    raise SystemExit("ALLOW_UNREVIEWED and INCLUDE_STREAMING accept only true or false.")
wave, schema, bucket = (env.get(k, "") for k in ("WAVES", "SCHEMA", "BUCKET"))
plan, digest = env.get("EXPECTED_PLAN_RUN_ID", ""), env.get("EXPECTED_SCOPE_DIGEST", "")
if wave and (schema or bucket or not re.fullmatch(r"[A-Za-z0-9_-]+", wave)):
    raise SystemExit("WAVES must be one exact wave id, without SCHEMA or BUCKET.")
if expert == "true":
    if plan or digest or not (wave or schema.strip() or bucket == "streaming"):
        raise SystemExit("Expert ALLOW_UNREVIEWED needs an explicit selector and no review fields.")
    params.update(allow_unreviewed="true", wave_ids=wave, target_schema=schema, bucket=bucket)
else:
    if not wave or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", plan) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise SystemExit("Copy WAVES, EXPECTED_PLAN_RUN_ID and EXPECTED_SCOPE_DIGEST from one complete 09 review.")
    params.update(wave_ids=wave, expected_plan_run_id=plan, expected_scope_digest=digest)

def bundle(command):
    return json.loads(subprocess.check_output(["databricks", "bundle", command, "-t", env["TARGET"],
                                               "--profile", profile, "-o", "json"]))

config = bundle("validate")
variables = config["variables"]
summary = bundle("summary")
jobs = summary["resources"]["jobs"]
job_id = int(jobs["job_04_convert"]["id"])
conductor_id = jobs.get("job_08_conductor", {}).get("id")
if not re.fullmatch(r"[1-9][0-9]*", str(conductor_id)):
    raise SystemExit("Cannot resolve this deployment's conductor. Nothing launched.")
w = WorkspaceClient(profile=profile)
if not w.config.host or any(w.config.host.rstrip("/") != b["workspace"]["host"].rstrip("/") for b in (config, summary)):
    raise SystemExit("Bundle and SDK workspaces differ. Nothing launched.")
review.require_capability(w, job_id, conductor_id=int(conductor_id),
                          manifest_catalog=variables["manifest_catalog"]["value"],
                          manifest_schema=variables["manifest_schema"]["value"])
run = w.jobs.run_now(job_id=job_id, job_parameters=params, idempotency_token=uuid4().hex)
print(f"Submitted job_04_convert run {run.run_id}. Check this run before any retry.", flush=True)
if run.result().state.result_state.value != "SUCCESS":
    raise SystemExit("Convert did not succeed. Inspect the run before retrying.")
endef
convert: export TARGET := $(TARGET)
convert: export MTM_CONVERT := $(_checked_convert)
convert: ## Run 04 with PROFILE, WAVES, EXPECTED_PLAN_RUN_ID, EXPECTED_SCOPE_DIGEST and both explicit confirmations
	@PYTHONPATH=backend/src python -c "$$MTM_CONVERT"

validate-stage: ## Run stage 05 validate
	databricks bundle run job_05_validate -t $(TARGET)

# Legacy jobs can mutate on preview. These targets cannot verify the deployment.
rollback: ## Guidance only (exits nonzero): review Job 06 in Jobs
	@echo 'Nothing launched. Verify the mtm_recovery=cycle-v1 tag on job_06_rollback before any run; otherwise stop.' >&2
	@echo 'Supply a nonblank reason and one exact full_name OR the historical plan_run_id and wave_id.' >&2
	@echo 'Use recover_operation_id only for the exact interrupted owner of a single table.' >&2
	@echo 'Blank expected_recovery_digest is preview only on the verified job. Review all impact, then echo the exact digest with unchanged inputs to execute.' >&2
	@exit 1

cleanup: ## Guidance only (exits nonzero): review Job 07 in Jobs
	@echo 'Nothing launched. Verify the mtm_recovery=cycle-v1 tag on job_07_post_convert_cleanup before any run; otherwise stop.' >&2
	@echo 'Use one exact full_name (catalog.schema.table), never blank. Only approve confirm_vacuum after the 14-day rollback window.' >&2
	@echo 'Neither confirm_execute (handback) nor confirm_vacuum_window (conversion) authorizes VACUUM.' >&2
	@exit 1

e2e-all: ## Run the full e2e conductor L0->L5 (PROFILE=<cli-profile> [THROUGH=L3] [SKIP="L4 L5"] [CONFIRM_EXECUTE=true])
	@if [ -z "$(PROFILE)" ]; then \
		echo "ERROR: PROFILE is required (never auto-selected)."; \
		echo "  make e2e-all PROFILE=<cli-profile>              # read-mostly (L2 dry-run)"; \
		echo "  make e2e-all PROFILE=<p> THROUGH=L3             # L0..L3 only"; \
		echo "  make e2e-all PROFILE=<p> SKIP=\"L4\"              # headless (no UI auth)"; \
		echo "  make e2e-all PROFILE=<p> CONFIRM_EXECUTE=true   # full mutating backbone"; \
		exit 1; \
	fi
	cd backend && python .e2e/e2e_all.py --profile $(PROFILE) \
		$(if $(THROUGH),--through $(THROUGH),) \
		$(foreach s,$(SKIP),--skip $(s)) \
		$(if $(filter true,$(CONFIRM_EXECUTE)),--confirm-execute,)
