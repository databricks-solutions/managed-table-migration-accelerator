"""Read-only terminal checks. A successful recommendation refresh cannot certify the work."""

from typing import NamedTuple


class ReceiptTasks(NamedTuple):
    stage: str
    selector: str
    worker: str

    @property
    def fanout(self) -> bool:
        return self.selector != self.worker


# The leaf sees the outer for_each task; receipts come from its nested notebook.
RECEIPT_TASKS = {
    "convert_waves": ReceiptTasks("convert", "select_waves", "convert_one_wave"),
    "convert_batch": ReceiptTasks("convert", "select_batch", "convert_one_wave"),
    "validate": ReceiptTasks("validate", "validate", "validate"),
    "validate_batch": ReceiptTasks("validate", "select_batch", "validate_one_schema"),
    "unfreeze_verify": ReceiptTasks("unfreeze", "unfreeze_verify", "unfreeze_verify"),
    "unfreeze_batch": ReceiptTasks("unfreeze", "select_batch", "unfreeze_one_wave"),
}
# These workers publish proof to the freeze ledger or recovery audit. Only
# bulk freeze also needs an independently successful selector.
_STATUS_ONLY = {"freeze": False, "freeze_batch": True, "rollback": False}


def require_task_success(*, worker_task: str, worker_result: str, conductor_result: str,
                         selector_result: str, receipt_stage: str) -> None:
    """Jobs dynamic result_state is lower-case, unlike Jobs API result enums."""
    tasks = RECEIPT_TASKS.get(worker_task)
    if tasks and receipt_stage == tasks.stage:
        fanout = tasks.fanout
    elif worker_task in _STATUS_ONLY and receipt_stage == "":
        fanout = _STATUS_ONLY[worker_task]
    else:
        raise RuntimeError("Missing or inconsistent worker and receipt stage")
    results = {worker_task: worker_result, "recompute_next_step": conductor_result}
    if fanout:
        results["selector"] = selector_result
    elif selector_result != "":
        raise RuntimeError("Unexpected selector result for a single task")
    failed = [key for key, result in results.items() if result != "success"]
    if failed:
        raise RuntimeError(f"Missing or unsuccessful task result: {', '.join(failed)}. Inspect the job run.")


def require_complete(outcome: str) -> None:
    if outcome not in ("SUCCEEDED", "NO_OP"):
        result = outcome if outcome in ("REFUSED", "PARTIAL", "FAILED") else "UNKNOWN"
        raise RuntimeError(f"Operation outcome: {result}. Inspect this run's receipts; "
                           "do not repeat work to recreate missing evidence.")
