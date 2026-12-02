"""Tasks that change tables never retry automatically (no Spark).

Serverless auto-optimization retries a failed task by default, even with no retry policy. A
convert/rollback/cleanup that fails loud after persisting state would then be re-run, find its
tables already BLOCKED (or ROLLED_BACK / CLEANED), do nothing, and report SUCCESS, masking the
failure (observed on a live in-place convert, 2026-12-01). Every task that runs one of these
notebooks must set max_retries: 0 and disable_auto_optimization: true.
"""
from pathlib import Path

import yaml

RESOURCES = Path(__file__).resolve().parents[2] / "resources"
TABLE_CHANGING = {"04_convert.py", "06_rollback.py", "07_post_convert_cleanup.py"}


def _tasks(task_list):
    for t in task_list or []:
        yield t
        inner = (t.get("for_each_task") or {}).get("task")
        if inner:
            yield inner


def _table_changing_tasks():
    found = []
    for path in sorted(RESOURCES.glob("job_*.yml")):
        doc = yaml.safe_load(path.read_text()) or {}
        for name, job in ((doc.get("resources") or {}).get("jobs") or {}).items():
            for t in _tasks(job.get("tasks")):
                nb = ((t.get("notebook_task") or {}).get("notebook_path") or "").rsplit("/", 1)[-1]
                if nb in TABLE_CHANGING:
                    found.append((name, t["task_key"], t))
    return found


def test_every_table_changing_notebook_is_found():
    jobs = {name for name, _, _ in _table_changing_tasks()}
    assert {"job_04_convert", "job_11_bulk_convert", "job_06_rollback",
            "job_07_post_convert_cleanup"} <= jobs


def test_table_changing_tasks_never_retry_automatically():
    for name, key, task in _table_changing_tasks():
        assert task.get("max_retries") == 0, f"{name}.{key}: set max_retries: 0"
        assert task.get("disable_auto_optimization") is True, (
            f"{name}.{key}: set disable_auto_optimization: true (serverless auto-retry masks fail-loud)")
