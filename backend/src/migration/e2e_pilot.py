"""Read-only assertions for one reviewed table and its scheduled writer. No launch authority."""
import json

from . import executor, job_outcome, operation_receipts as receipts, reviewed_scope


def _require(ok, message):
    if not ok:
        raise ValueError(f"Pilot: {message}")


def _match(row, **fields):
    _require(isinstance(row, dict), "missing evidence object")
    for key, value in fields.items():
        _require(key in row and type(row[key]) is type(value) and row[key] == value,
                 f"missing or unexpected {key}")


def _original(snapshot):
    _require(isinstance(snapshot, dict), "missing review snapshot")
    members = snapshot.get("members")
    _require(isinstance(members, list) and len(members) == 1, "expected exactly one reviewed member")
    member = members[0]
    _match(member, state="DRY_RUN_OK", eligibility="ELIGIBLE")
    pin = {k: snapshot.get(k) for k in ("plan_run_id", "wave_id", "bucket")}
    row = dict(member, **pin, operation_id=None)
    _require(snapshot == reviewed_scope.wave_snapshot(pin["plan_run_id"], pin["wave_id"], [row]),
             "inconsistent original review or scope digest")
    return pin, member


def _indexed(rows, key):
    _require(isinstance(rows, list), f"missing {key} list")
    index = {}
    for row in rows:
        name = row.get(key) if isinstance(row, dict) else None
        _require(isinstance(name, str) and name and name not in index, f"missing or repeated {key}")
        index[name] = row
    return index


def require_conductor(job, *, job_id, deployment, root, catalog, schema):
    """Matching parent references alone cannot prove the child uses the pilot control plane."""
    _match(job, job_id=job_id)
    settings = job.get("settings")
    _require(not job.get("has_more") and not job.get("next_page_token") and isinstance(settings, dict)
             and str(settings.get("name")).endswith(deployment + " :: 08 conductor"),
             "incomplete or unrelated conductor")
    params = _indexed(settings.get("parameters"), "name")
    _require({k: v.get("default") for k, v in params.items()} ==
             dict(pin_action="none", pin_scope="", pin_rank="", pin_reason="", operator=""),
             "unexpected conductor defaults or scope overrides")
    tasks = _indexed(settings.get("tasks"), "task_key")
    notebooks = {"pin_decision": "08a_focus_pins", "conductor": "08_conductor"}
    _require(tasks.keys() == {"gate_pin", *notebooks}, "unexpected conductor task graph")
    for key, task in tasks.items():
        kind = "condition_task" if key == "gate_pin" else "notebook_task"
        _require(not task.get("disabled") and {k for k in task if k.endswith("_task")} == {kind},
                 "unexpected conductor task")
        if key == "gate_pin":
            _match(task[kind], op="NOT_EQUAL", left="{{job.parameters.pin_action}}", right="none")
        else:
            _match(task[kind], notebook_path=root + notebooks[key])
            _match(task[kind].get("base_parameters"), manifest_catalog=catalog, manifest_schema=schema)


def require_submitted_review(snapshot, run, claim, *, job_id, run_id, workspace_id, operation_id):
    """Bind the saved review to the actual launch AND the worker's pre-claim revision."""
    pin, member = _original(snapshot)
    _match(run, job_id=job_id, run_id=run_id, job_run_id=run_id)
    _match(run.get("state"), life_cycle_state="TERMINATED", result_state="SUCCESS")
    history = run.get("repair_history")
    _require(not run.get("has_more") and not run.get("next_page_token")
             and isinstance(history, list) and len(history) == 1, "incomplete or repaired pilot run")
    _match(history[0], type="ORIGINAL")
    params = _indexed(run.get("job_parameters"), "name")
    submitted = dict(expected_plan_run_id=pin["plan_run_id"], wave_ids=pin["wave_id"],
                     expected_scope_digest=snapshot["scope_digest"],
                     confirm_compaction_paused="true", confirm_vacuum_window="true")
    # A job default is not evidence that the operator supplied either confirmation.
    for key, value in submitted.items():
        _match(params.get(key), value=value)
    effective = {k: v.get("value", v.get("default")) for k, v in params.items()}
    _match(effective, allow_unreviewed="false", target_schema="", bucket="")
    # `operator` is server-injected attribution on an app/MCP launch (jobs.md). It may only name the
    # identity Jobs recorded as this run's creator; any other value is an override.
    creator = run.get("creator_user_name")
    stamped = {"operator"} if creator and effective.get("operator") == creator else set()
    _require(all(k in submitted or k in stamped or effective[k] == v.get("default") for k, v in params.items()),
             "unexpected pilot parameter override")
    _match(claim, action="LIFECYCLE_CLAIM", phase="STARTED", from_state=member["state"],
           full_name=member["full_name"], job_id=str(job_id), job_run_id=str(run_id),
           operation_id=operation_id)
    _require(isinstance(claim.get("detail"), str) and member["state_revision"] is not None,
             "missing claim or reviewed revision")
    _match(json.loads(claim["detail"]), kind="claim_requested", workspace_id=workspace_id,
           expected_revision=int(member["state_revision"]))


def _preflights(snapshot, app, mcp, verdict, tool=None, *, writer_id, **args):
    review = snapshot.copy()
    review["actionable_members"] = review["members"] if review.pop("actionable") else []
    _require(isinstance(writer_id, str) and writer_id.isdecimal(), "missing pilot writer")
    writer = dict(full_name=review["members"][0]["full_name"], job_id=writer_id, writer_class="SCHEDULED_JOB")
    for surface, doc in (("HTTP", app), ("MCP", mcp)):
        _match(doc, **review, verdict=verdict, blockers=[])
        # Coverage is historical gate evidence, not proof that restore ran.
        writers = doc.get("writers")
        _match(writers, stop_coverage="VERIFIED")
        _match(_sample(writers, "jobs", 1)[0], **writer)
        if doc.get("resolved_as") == "table":
            _match(doc, target=review["members"][0]["full_name"])
            _match(doc.get("blast_radius"), wave_atomic=True, also_converts=[])
        else:
            _match(doc, resolved_as="wave", target="wave:" + review["wave_id"])
            _require("blast_radius" not in doc, "unexpected blast radius")
        if verdict == "READY_TO_CONVERT":
            _match(_sample(writers, "will_be_paused", 1)[0], **writer)
            _match(doc, then=["mtm_validate", "mtm_unfreeze", "mtm_enable_optimization"])
        else:
            _match(doc, then=[])
        if not tool:
            _match(doc, next_step=None)
            continue
        step = doc.get("next_step")
        _match(step, tool=tool, mutating=True, reversible=True)
        # reviewedAdvice removes the HTTP template's confirmations. Neither
        # surface can supply a human's fresh vacuum-window confirmation.
        expected = args.copy()
        if surface == "HTTP":
            expected["confirm"] = True
            if tool == "mtm_convert":
                expected["confirm_compaction_paused"] = True
        _match(step.get("args"), **expected)
        _require(step["args"].keys() == expected.keys(), f"extra {surface} proposal arguments")


def require_review(snapshot, app, mcp, *, writer_id):
    """Require the exact pre-conversion wave and only its reviewed launch pins."""
    pin, _ = _original(snapshot)
    _preflights(snapshot, app, mcp, "READY_TO_CONVERT", "mtm_convert", writer_id=writer_id, wave_ids=pin["wave_id"],
                expected_plan_run_id=pin["plan_run_id"], expected_scope_digest=snapshot["scope_digest"])


def _sample(operation, key, count):
    rows = operation.get(key)
    _require(isinstance(rows, list) and len(rows) == count and all(isinstance(r, dict) for r in rows),
             f"incomplete {key} sample")
    return rows


def require_receipt(alias, run_id, doc, full_name, cycle_id, writer_id):
    """Check one exact mtm_get_run_status response, never browse results or latest-state caches."""
    _require(alias in ("convert", "validate", "unfreeze_verify") and type(run_id) is int
             and 0 < run_id < 2**53 and isinstance(doc, dict), "invalid Jobs poll")
    _require(all(isinstance(v, str) and v and v.strip() == v for v in (full_name, cycle_id, writer_id))
             and len(full_name.split(".")) == 3 and all(full_name.split(".")), "invalid evidence pins")
    _match(doc.get("jobs"), alias=alias, run_id=run_id, state="TERMINATED", result_state="SUCCESS")
    tasks = job_outcome.RECEIPT_TASKS["convert_waves" if alias == "convert" else alias]
    op = doc.get("operation")
    nchecks, nproofs = (8 if alias == "validate" else 0), int(alias == "unfreeze_verify")
    # EXPECTED, STARTED, COMPLETE, RESULT and RUN, plus the stage-specific evidence.
    _match(op, stage=tasks.stage, task_key=tasks.selector, job_run_id=str(run_id), outcome="SUCCEEDED",
           child_count=1, target_count=1, check_count=nchecks, verification_count=nproofs,
           receipt_count=5 + nchecks + nproofs)
    # IDs are public in the samples; the full evidence digest is checked only by the server.
    run = receipts._row(op, tasks.stage, "RUN", check_num=op["receipt_count"] - 1)
    _match(op, run_receipt_id=run["receipt_id"])
    child, = _sample(op, "children", 1)
    result, = _sample(op, "results", 1)
    checks = _sample(op, "checks", nchecks)
    proofs = _sample(op, "verifications", nproofs)
    selector, worker = receipts.complete_identity(op), receipts.complete_identity(child)
    _match(worker, **{k: selector[k] for k in receipts.RUN_FIELDS}, task_key=tasks.worker)
    _require(worker["task_run_id"] != selector["task_run_id"] if tasks.fanout else worker == selector,
             "wrong worker attempt")
    child_key = child.get("child_key")
    try:
        # The selector contract distinguishes one wave iteration from a single task.
        receipts._expected(selector, tasks.stage, [child_key])
    except RecursionError as exc:
        raise ValueError("Pilot: malformed child key") from exc
    complete = receipts._row(worker, tasks.stage, "COMPLETE", child_key)
    _match(child, receipt_kind="COMPLETE", stage=tasks.stage, outcome="SUCCEEDED", receipt_id=complete["receipt_id"])
    key = executor.ledger_key(executor.OP_PAUSE_WRITER_JOB, full_name, writer_id) if proofs else full_name
    expected = receipts._row(worker, tasks.stage, "RESULT", child_key, target_key=key)
    _match(result, receipt_kind="RESULT", outcome="SUCCEEDED", receipt_id=expected["receipt_id"])
    owner = result.get("operation_id")
    _require(isinstance(owner, str) and owner.strip() == owner and owner, "missing operation owner")
    for row in [result, *checks, *proofs]:
        _match(row, **worker, stage=tasks.stage, child_key=child_key, full_name=full_name,
               conversion_cycle_id=cycle_id, operation_id=owner, target_key=key,
               target_id=writer_id if proofs else None)
    if checks:
        # Reuse the writer's numbered check contract. The pilot additionally
        # needs affirmative data checks; 6–8 are advisory, never restore proof.
        for row, expected in zip(checks, receipts._check_rows(result, checks)):
            _match(row, receipt_kind="CHECK", receipt_id=expected["receipt_id"])
            _require(row["check_num"] > 5 or row["status"] == "PASS", "unproven validation check")
    if proofs:
        proof = proofs[0]
        _match(proof, receipt_kind="VERIFICATION", status="UNFROZEN")
        try:
            detail = json.loads(proof["detail"])
            catalog, schema, _ = full_name.split(".")
            # Unlike recovery, a fresh pilot must have performed its own restore.
            _match(detail, op_kind=executor.OP_PAUSE_WRITER_JOB, scope="TABLE", dry_run=0,
                   catalog=catalog, schema=schema, restore_job_run_id=str(run_id))
            verified = receipts._verification(result, detail)  # owner, timestamps, resource and cycle
            _match(proof, receipt_id=verified["receipt_id"])
        except (KeyError, TypeError, ValueError, RecursionError) as exc:
            raise ValueError("Pilot: invalid writer restore proof") from exc


def require_finish(snapshot, app, mcp, status, member, next_row, *, writer_id):
    """Recompute the final digest; a validated wave may still owe optional optimization."""
    pin, original = _original(snapshot)
    name = original["full_name"]
    catalog, schema, table = name.split(".")
    _match(member, **pin, full_name=name, catalog=catalog, schema=schema, table_name=table,
           eligibility="ELIGIBLE", state="VALIDATED", operation_id=None, drift_kind=None)
    _require(str(member.get("wave_member_count")) == "1", "changed membership")
    final = reviewed_scope.wave_snapshot(pin["plan_run_id"], pin["wave_id"], [member])
    _require(int(member["state_revision"] or 0) > int(original["state_revision"] or 0), "stale revision")
    _match(status, **pin)
    group = status.get("group_key")
    _require(group in (catalog, f"{catalog}.{schema}"), "unexpected wave scope")
    for key in ("total_tables", "validated", "dry_run_ok", "converting", "converted", "converted_external",
                "cleaned", "rolling_back", "rolled_back", "dropped", "blocked", "claimed", "remaining_tables",
                "flags_outranking", "open_blocking", "open_pre_convert", "open_post_convert_holding",
                "open_reshare", "open_compat"):
        expected = "1" if key in ("total_tables", "validated") else "0"
        _require(str(status.get(key)) == expected, f"unexpected wave count: {key}")
    for key, value in (("membership_complete", True), ("fully_migrated", True), ("plan_stale", False)):
        _require(status.get(key) is value or status.get(key) == str(value).lower(), f"invalid {key}")
    pending = status.get("optimize_pending")
    _match(next_row, plan_run_id=pin["plan_run_id"])
    if pending is True or pending == "true":
        _match(status, wave_state="AWAITING_ACTIONS")
        _match(next_row, next_step_kind="optimize", next_job_alias="enable_optimization",
               next_wave_id=pin["wave_id"], next_bucket=pin["bucket"], next_selector=group)
        _preflights(final, app, mcp, "NEEDS_FINISH", "mtm_enable_optimization", writer_id=writer_id,
                    plan_run_id=pin["plan_run_id"], wave_id=pin["wave_id"], enable_po_on_convert=True,
                    auto_liquid_policy="enable_eligible", confirm_execute=True)
    else:
        _require(pending is False or pending == "false", "unknown optimize_pending")
        _match(status, wave_state="DONE")
        _match(next_row, next_step_kind="done", next_job_alias=None, next_wave_id=None,
               next_bucket=None, next_selector=None)
        _preflights(final, app, mcp, "ALREADY_DONE", writer_id=writer_id)
