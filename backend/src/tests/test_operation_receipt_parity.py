"""Python writer → SQL JSON_ARRAY → MCP. Regenerate only with MTM_REGEN_FIXTURES=1."""

import json
import os
from hashlib import sha256
from pathlib import Path

from .test_operational_outcomes import EXEC, Spark, checks, item, ledger, restore_item, with_ledger
from migration import job_outcome, operation_receipts as receipts

FIXTURES = Path(__file__).parent / "fixtures"
CASES = json.loads((FIXTURES / "operation_receipt_cases.json").read_text())
WIRE = FIXTURES / "operation_receipt_rows.json"


def _publish(case):
    alias = case["alias"]
    worker_task = {"convert": "convert_waves", "bulk_convert": "convert_batch", "bulk_validate": "validate_batch",
                   "bulk_unfreeze": "unfreeze_batch"}.get(alias, alias)
    stage, selector, worker = job_outcome.RECEIPT_TASKS[worker_task]
    restore = ledger()
    spark = with_ledger(restore) if stage == "unfreeze" else Spark()
    identity = dict(EXEC, task_key=selector)
    if case.get("repair"):
        identity.update(repair_count="1", execution_count="2", task_run_id="71")
    children = ["single"]
    if selector != worker:
        identity["task_run_id"] = "70" if case.get("repair") else "40"
        children = [receipts.schema("cat", "sch") if stage == "validate" else receipts.wave("p", f"w{i}")
                    for i in range(len(case["children"]))]
        receipts.expect(spark, "c", "s", identity, stage, children)
    for i, (child, outcome) in enumerate(zip(children, case["children"])):
        worker_id = (71 if case.get("repair") else 41) + i
        task = identity if selector == worker else dict(identity, task_key=worker, task_run_id=str(worker_id))
        target = item(name="cat.sch.t" if not i else f"cat.sch.t{i}", outcome=outcome, conversion_cycle_id="cycle")
        if stage == "validate":
            target["checks"] = checks(rowcount="FAIL" if outcome == "FAILED" else "PASS")
            target["checks"][0]["detail"] = 'Δ "café" 🧪\n\t\\路径\x7f'
            target["checks"][6]["detail"] = "restart — unverified"
        elif stage == "unfreeze":
            target = restore_item(restore)
        elif outcome != "SUCCEEDED":
            target.update(operation_id=None, conversion_cycle_id=None, reason="refusé — 確認")
        handle = receipts.begin(spark, "c", "s", task, stage, child, [target["key"]], single=selector == worker)
        assert handle.complete([target]) == outcome
    rows = spark.rows()
    checker = dict(identity, task_key="check_outcome", worker_task=worker_task,
                   task_run_id="79" if case.get("repair") else "49")
    assert receipts.aggregate(rows[::-1], checker, stage, require_run=True) == case["outcome"]
    seal, = [row for row in rows if row["receipt_kind"] == "RUN"]
    body = [{k: row[k] for k in receipts.RECEIPT_COLUMN_NAMES if k != "recorded_at"}
            for row in rows if row["receipt_kind"] != "RUN"]
    body.sort(key=lambda row: row["receipt_id"])
    canonical = json.dumps([seal["outcome"], body], sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    assert seal["evidence_digest"] == sha256(canonical.encode("ascii")).hexdigest()
    if case["outcome"] == "PARTIAL":
        changed = [dict(r, outcome="REFUSED") if r is seal else r for r in rows]
        assert receipts.aggregate(changed, identity, stage, require_run=True) == "UNKNOWN"
    assert seal["outcome"] == case["outcome"] and seal["check_num"] == len(body)
    assert all(seal[k] == identity[k] for k in receipts.IDENTITY_FIELDS)
    return rows


def test_operation_receipt_wire_parity():
    columns = receipts.RECEIPT_COLUMN_NAMES
    wire = {"columns": list(columns)}
    for name, case in CASES.items():
        rows = _publish(case)
        for row in rows:
            row["recorded_at"] = "2026-12-13T12:00:00Z"  # excluded from the digest
        wire[name] = [[None if row[k] is None else str(row[k]) for k in columns] for row in rows]
    if os.environ.get("MTM_REGEN_FIXTURES") == "1":
        # One line per SQL row; preserve null cells and the original Unicode.
        blocks = [f'  "columns": {json.dumps(wire["columns"])}']
        for name in CASES:
            records = ",\n".join("    " + json.dumps(row, ensure_ascii=False) for row in wire[name])
            blocks.append(f'  "{name}": [\n{records}\n  ]')
        WIRE.write_text("{\n" + ",\n".join(blocks).replace("\x7f", r"\u007f") + "\n}\n")
    assert json.loads(WIRE.read_text()) == wire
