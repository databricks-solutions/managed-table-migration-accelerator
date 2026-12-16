# Databricks notebook source
# MAGIC %md
# MAGIC # Check the operation after the ALL_DONE recommendation refresh
# MAGIC This leaf only reads task results and existing evidence. It never retries work.

# COMMAND ----------

import sys
from pathlib import Path

cwd = Path.cwd()
bases = [cwd, cwd.parent, cwd.parent.parent, cwd / "backend"]
try:
    ctx = dbutils.notebook.entry_point.getDbutils().notebook().getContext()
    bases.append(Path("/Workspace" + ctx.notebookPath().get()).parent.parent)
except Exception:
    pass  # Serverless can restrict notebook context; use the notebook working directory.
for base in bases:
    src = base / "src"
    if (src / "migration").is_dir():
        if str(src) not in sys.path:
            sys.path.insert(0, str(src))
        break
else:
    raise RuntimeError("Could not locate src/migration for the job outcome check")

from migration import job_outcome

# COMMAND ----------

for key in ("worker_task", "worker_result", "conductor_result", "selector_result", "receipt_stage"):
    dbutils.widgets.text(key, "")

stage = dbutils.widgets.get("receipt_stage")
job_outcome.require_task_success(
    worker_task=dbutils.widgets.get("worker_task"),
    worker_result=dbutils.widgets.get("worker_result"),
    conductor_result=dbutils.widgets.get("conductor_result"),
    selector_result=dbutils.widgets.get("selector_result"),
    receipt_stage=stage,
)

# Freeze and rollback use the ledger and recovery audit, not RUN receipts.
if stage:
    from migration import operation_receipts as receipts

    catalog = dbutils.widgets.get("manifest_catalog")
    schema = dbutils.widgets.get("manifest_schema")
    execution = receipts.execution(dbutils)
    outcome = receipts.read_outcome(spark, catalog, schema, execution, stage)
    job_outcome.require_complete(outcome)
    print(f"{stage}: {outcome}")
