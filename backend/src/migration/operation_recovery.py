"""R04: single-table inspection and conditional recovery of a drained Jobs attempt.

No user-table writes or workload calls here. A successful observation is NOT a
command result. 06 owns explicit consent, authority, quiescence, new intent,
verification and restore receipts. Nothing expires or releases an old owner.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from uuid import uuid4

from . import audit, convert, cycles, lifecycle as lc, manifest, optimization, recovery, rollback_receipts, writers
from .rollback_receipts import require as _require, text as _text, worker as _worker


RECONCILE_CONVERT = "RECONCILE_CONVERT"
FINISH_ROLLBACK = "FINISH_ROLLBACK"
RETRY_ROLLBACK = "RETRY_ROLLBACK"


def _now():
    return datetime.now(timezone.utc)


def _reason(detail):
    # 06 records the reason on both the intent and outcome. Recognition of
    # the old text envelope never exempts an event from the cycle checks.
    if isinstance(detail, str) and detail.startswith("{"):
        return json.loads(detail).get("reason")
    match = re.fullmatch(r"reason='(.+)'(?: days_elapsed=[0-9.]+)?", detail or "", re.DOTALL)
    return match[1] if match else None


def _target(row):
    parts = row["catalog"], row["schema"], row["table_name"]
    _require(all(_text(p) and "." not in p and "*" not in p for p in parts)
             and row["full_name"] == manifest.plain_full_name(*parts), "not one exact table")
    return manifest.make_full_name(*parts)


def _terminal(run, *, task=False):
    states = (getattr(getattr(run, "status", None), "state", None),
              getattr(getattr(run, "state", None), "life_cycle_state", None))
    statuses = {getattr(s, "value", s) for s in states if s is not None}
    # A sibling task may be skipped; the run that wrote the intent cannot be.
    return bool(statuses) and statuses <= ({"TERMINATED", "SKIPPED"} if task else {"TERMINATED"})


def _drained(workspace, origin, worker, now):
    """Return the original run interval, never a status supplied by the request."""
    job, run, _ = worker
    _require(writers.same_workspace(workspace.get_workspace_id(), origin), "different or unknown Jobs workspace")
    prior = workspace.jobs.get_run(run_id=int(run), include_history=True)
    _require(type(prior.run_id) is int and prior.run_id == int(run)
             and type(prior.job_id) is int and prior.job_id == int(job)
             and _terminal(prior) and not getattr(prior, "next_page_token", None)
             and not getattr(prior, "has_more", False)
             and all(_terminal(t, task=True) for t in getattr(prior, "tasks", None) or []),
             "original run not unambiguously terminal")
    start, end = prior.start_time, prior.end_time
    _require(type(start) is int and type(end) is int and 0 < start <= end
             and cycles.instant(end * 1000) <= now, "unproven original run interval")
    if prior.repair_history:
        original, = prior.repair_history
        _require(getattr(original.type, "value", original.type) == "ORIGINAL" and _terminal(original)
                 and (original.start_time, original.end_time) == (start, end), "ambiguous repair history")
    # Jobs timestamps are in milliseconds; the last interval is exclusive.
    return cycles.instant(start * 1000), cycles.instant((end + 1) * 1000)


def _conversion(events, proof, command):
    conversions = [e for e in events if e["action"] == audit.ACTION_CONVERT
                   and e["conversion_cycle_id"] == proof["conversion_cycle_id"]]
    intent, success = sorted(conversions, key=lambda e: e["phase"])
    _require(proof["operation_id"].startswith("convert:")
             and proof["sql_command"] in {convert.build_convert_command(command, flag) for flag in (True, False)}
             and _worker(intent) == _worker(success)
             and intent["start_time"] <= intent["created_at"] <= success["start_time"]
             and success["end_time"] <= success["created_at"]
             and intent["end_time"] is None and not success["error_class"] and not success["error_message"],
             "unproven conversion worker or command")
    return intent, success


def _rollback_events(rows, command, proof, operation_id):
    started = [r for r in rows if r["phase"] == audit.PHASE_STARTED]
    _require(len(started) == 1 and len(rows) <= 2, "missing or conflicting rollback intent")
    intent = started[0]
    reason = _reason(intent["detail"])
    _require(_text(reason) and intent["from_state"] in {"CONVERTED", "VALIDATED"}
             and not intent["error_class"] and not intent["error_message"]
             and intent["to_state"] == "ROLLING_BACK" and intent["end_time"] is None
             and intent["start_time"] >= proof["end_time"]
             and (intent["plan_run_id"], intent["wave_id"]) in {
                 (None, None), (proof["plan_run_id"], proof["wave_id"])},
             "rollback request is not bound to the conversion")
    for r in rows:
        _require(r["operation_id"] == operation_id and operation_id.startswith("rollback:")
                 and r["sql_command"] == convert.build_unset_command(command)
                 and _reason(r["detail"]) == reason and _text(r["runtime_version"])
                 and all(r[k] == intent[k] for k in ("runtime_version", "plan_run_id", "wave_id")),
                 "rollback command, scope or reason changed")
    if len(rows) == 1:
        return intent, None
    outcome = next(r for r in rows if r is not intent)
    success = outcome["phase"] == audit.PHASE_SUCCESS
    _require(outcome["from_state"] == "ROLLING_BACK"
             and intent["created_at"] <= outcome["start_time"] <= outcome["end_time"] <= outcome["created_at"]
             and ((success and outcome["to_state"] == "ROLLED_BACK"
                   and not outcome["error_class"] and not outcome["error_message"])
                  or (outcome["phase"] == audit.PHASE_FAILED
                      and outcome["to_state"] in {"ROLLING_BACK", "BLOCKED"})),
             "conflicting rollback outcome")
    return intent, outcome


def _decision(row, proof, owner, receipt, revision, interval, events, live, now):
    """Pure decision. The before-image must be at an exact, reachable crash boundary."""
    age = recovery.age_permissions(proof["start_time"], proof["end_time"], now)
    _require(age["disposition"] != "UNVERIFIABLE", "invalid conversion bounds")
    converting = owner == proof["operation_id"]
    rollbacks, reversals = rollback_receipts.history(
        events, proof, before=receipt["start_time"], allow_observation=not converting)
    conversion = _conversion(events, proof, _target(row))
    if converting:
        _require(receipt["conversion_cycle_id"] in (None, proof["conversion_cycle_id"])
                 and not rollbacks and not reversals and live == "MANAGED",
                 "conversion conflicts with claim, rollback or live state")
        intent, outcome = conversion
    else:
        _require(receipt["conversion_cycle_id"] == proof["conversion_cycle_id"]
                 and receipt["start_time"] >= conversion[1]["created_at"], "rollback claim predates this cycle")
        intent, outcome = _rollback_events(rollbacks, _target(row), proof, owner)
        rollback_receipts.verified_reversals(events, proof, reversals, outcome, stop=interval[1])

    start, stop = interval
    _require(receipt["from_state"] == intent["from_state"] and _worker(receipt) == _worker(intent)
             and receipt["uc_table_id"] in (None, proof["uc_table_id"])
             and start <= receipt["start_time"] <= receipt["created_at"] <= intent["start_time"]
             and intent["start_time"] <= intent["created_at"] < stop
             and (not outcome or (_worker(outcome) == _worker(intent) and outcome["created_at"] < stop)),
             "intent and outcome do not belong to the same drained worker")

    state = row["state"]
    active = row["operation_id"] == owner
    if state == "BLOCKED":
        # last_operation_id alone is never proof: also require the exact
        # claim, stage, effect, marker and revision of this terminal write.
        marker = "VERIFICATION_FAILED" if converting else "rollback_failed"
        _require((active or (row["operation_id"] is None and row["last_operation_id"] == owner))
                 and row["blockers"] == marker and outcome and (converting or outcome["to_state"] == "BLOCKED")
                 and row["state_revision"] == revision + 3, "unrelated or ambiguous block")
    elif not converting and state == intent["from_state"]:
        _require(active and row["state_revision"] == revision + 1 and not outcome and live == "MANAGED",
                 "invalid pre-advance interruption")
    else:
        _require(active and row["state_revision"] == revision + 2 and state == intent["to_state"],
                 "not the requested interrupted owner and revision")
    if converting:
        return RECONCILE_CONVERT
    if live == "EXTERNAL":
        return FINISH_ROLLBACK
    _require((not outcome or outcome["phase"] == audit.PHASE_FAILED) and age["rollback"],
             "rollback already succeeded or window has closed")
    return RETRY_ROLLBACK


def _live(spark, workspace, row, proof):
    # UC type and ID plus independent Spark corroboration, including when a
    # worker crashed between the platform change and recording its outcome.
    kind = convert._read_table_type(spark, _target(row))
    cycles.require_live(workspace, row["full_name"], proof, kind)
    return kind


@dataclass(frozen=True)
class _Evidence:
    control: tuple
    snapshot: dict
    proof: dict
    owner: str
    origin: str
    prior: tuple
    reviewer: tuple
    receipt: dict
    history: dict


class _Prepared(str):
    """String-compatible for the notebook; a literal or serialized mode cannot acquire."""

    def __new__(cls, value, workspace, evidence):
        result = super().__new__(cls, value)
        result.workspace, result.evidence = workspace, evidence
        return result


def prepare(spark, catalog, schema, workspace, *, row, proof, operation_id, now, operator) -> str:
    """Read only. Pass this exact result as ``mode`` to acquire after confirmation."""
    try:
        now = recovery.utc(now)
        row = row.asDict() if hasattr(row, "asDict") else row
        name = row["full_name"]
        _target(row)
        _require(now and _text(operation_id) and proof and row["conversion_cycle_id"] == proof["conversion_cycle_id"],
                 "missing operation, time or cycle")
        snapshot = {k: row[k] for k in ("full_name", *lc._KEYS, *lc._GUARDS)}
        # Read the actual worker from its persisted claim. Read stage history
        # AFTER checking Jobs so a just-finishing worker cannot hide an outcome.
        _, claims = rollback_receipts.read(spark, catalog, schema, name, operation_id)
        receipt = claims[operation_id]
        details = json.loads(receipt["detail"])
        origin, revision = details["workspace_id"], details["expected_revision"]
        _require(details["kind"] == "claim_requested"
                 and type(revision) is int and revision >= 0, "unproven original claim")
        prior = _worker(receipt)
        reviewer = _worker(audit.build_audit_row(full_name=name, action=audit.ACTION_LIFECYCLE_CLAIM,
                                                 phase=audit.PHASE_STARTED, operator=operator))
        _require(reviewer[1] != prior[1], "cannot take over this run")
        interval = _drained(workspace, origin, prior, now)
        history, fresh = rollback_receipts.read(spark, catalog, schema, name, operation_id)
        _require(fresh == claims, "original claim changed during drain check")
        live = _live(spark, workspace, snapshot, proof)
        mode = _decision(snapshot, proof, operation_id, receipt, revision, interval, list(history.values()), live, now)
        current = lc._index(lc._read(spark, manifest.manifest_fqn(catalog, schema), [name]))
        _require(current.keys() == {name} and lc.matches_snapshot(current[name], snapshot),
                 "manifest selection changed")
        return _Prepared(mode, workspace, _Evidence((catalog, schema), snapshot, dict(proof), operation_id,
                                                    origin, prior, reviewer, receipt, history))
    except lc.ClaimConflict:
        raise
    except Exception as exc:
        raise lc.ClaimConflict("Recovery evidence unavailable or malformed; inspect the original run") from exc


class _RecoveryClaim(lc.Claim):
    """A recovery cannot be used as a fresh conversion or an arbitrary stage transition."""

    def __init__(self, spark, catalog, schema, mode, operator):
        stage = "convert" if mode == RECONCILE_CONVERT else "rollback"
        super().__init__(spark, catalog, schema, stage, f"{stage}:{uuid4().hex}", operator, {})
        self._mode = mode
        self._dispatch_permitted = False
        evidence = mode.evidence
        self.receipts = rollback_receipts.Receipts(
            spark, catalog, schema, mode.workspace, [evidence.snapshot],
            {evidence.snapshot["full_name"]: evidence.proof}, mode=mode)

    def _check(self, expected_type, stage="terminal"):
        evidence = self._mode.evidence
        row, proof = evidence.snapshot, evidence.proof
        if expected_type == "EXTERNAL" and self._mode == RETRY_ROLLBACK:
            _require(self._dispatch_permitted, "rollback dispatch was not authorized")
        try:
            _drained(self._mode.workspace, evidence.origin, evidence.prior, _now())
            _require(_live(self.spark, self._mode.workspace, row, proof) == expected_type,
                     "live type changed during recovery")
            self.receipts.verify(row["full_name"], self.operation_id, stage)
            self.verify_targets([row["full_name"]])
        except lc.ClaimConflict:
            raise
        except Exception as exc:
            raise lc.ClaimConflict("Could not reverify the recovery claim") from exc

    def consume_effect(self, names, key):
        if key[0] == "dispatch":
            _require(self._mode == RETRY_ROLLBACK and key == ("dispatch", self._mode.evidence.snapshot["full_name"]),
                     "no recovery dispatch permit")
            super().consume_effect(names, key)
            self._check("MANAGED", "dispatch")
            proof = self._mode.evidence.proof
            _require(recovery.age_permissions(proof["start_time"], proof["end_time"], _now())["rollback"],
                     "rollback window closed before dispatch")
            self._dispatch_permitted = True
            return
        super().consume_effect(names, key)
        if key[0].startswith(("restore", "reverse")):
            _require(self.stage == "rollback", "conversion bookkeeping cannot restore workloads")
            self._check("EXTERNAL")
            if key[0] == "reverse":
                evidence = self._mode.evidence
                name = evidence.snapshot["full_name"]
                facts = optimization.finalize_facts(evidence.history.values(), {name: evidence.proof})
                fact = facts.get(name, {}).get(key[1], {})
                _require(key == ("reverse", key[1], name) and "before" in fact
                         and not fact.get("reversal_attempted"), "missing or previously reversed finalize delta")

    def advance(self, updates, columns):
        raise lc.ClaimConflict("Recovery already owns the intermediate state")

    def finish(self, updates, columns):
        updates = list(updates)
        target = "CONVERTED" if self.stage == "convert" else "ROLLED_BACK"
        _require(len(updates) == 1 and updates[0].get("state") == target
                 and not set(columns).intersection(lc._GUARDS), "invalid recovery publication")
        self._check("MANAGED" if self.stage == "convert" else "EXTERNAL")
        return super().finish(updates, columns)


def acquire(spark, catalog, schema, *, row, proof, operation_id, mode, operator) -> lc.Claim:
    """Audit first, then atomically exchange only the inspected owner and revision.

    The CAS itself sets ROLLING_BACK, even for the claim → intent → advance
    gap. A lost acknowledgement keeps the new claim for inspection.
    """
    _require(type(mode) is _Prepared, "pass the original prepared permit")

    def recheck():
        current = prepare(spark, catalog, schema, mode.workspace, row=row, proof=proof,
                          operation_id=operation_id, now=_now(), operator=operator)
        _require(current == mode and current.evidence == mode.evidence, "reviewed evidence changed")
        return current

    fresh = recheck()
    evidence = fresh.evidence
    before = evidence.snapshot
    name = before["full_name"]
    claim = _RecoveryClaim(spark, catalog, schema, fresh, operator)
    target = "CONVERTING" if mode == RECONCILE_CONVERT else "ROLLING_BACK"
    now = _now()
    record = audit.build_audit_row(
        full_name=name, action=audit.ACTION_LIFECYCLE_CLAIM, phase=audit.PHASE_STARTED,
        from_state=before["state"], to_state=target, operation_id=claim.operation_id,
        operator=operator, created_at=now, start_time=now,
        conversion_cycle_id=before["conversion_cycle_id"], uc_table_id=evidence.proof["uc_table_id"],
        plan_run_id=evidence.proof["plan_run_id"], wave_id=evidence.proof["wave_id"],
        detail=json.dumps(dict(kind="recovery_requested", mode=str(mode), prior_operation_id=operation_id,
                               expected_revision=before["state_revision"], workspace_id=evidence.origin)))
    _require(_worker(record) == evidence.reviewer, "reviewing Jobs run changed")
    claim.receipts.claims[name] = dict(record)
    audit.append_audit_rows(spark, catalog, schema, [record])
    recheck()  # the append itself can wait; never exchange on pre-append evidence
    claim.receipts.verify(name, claim.operation_id, "claimed")
    update = dict(state=target, updated_at=now)
    if before["state"] == "BLOCKED":
        update["blockers"] = None  # exact sole stage marker, checked again inside MERGE
    claim._held = lc._write(spark, claim.fqn, {name: before}, {name: update}, list(update), claim.operation_id)
    if not claim._held:
        claim._refuse([name], "stale_recovery_snapshot")
    claim._check("EXTERNAL" if mode == FINISH_ROLLBACK else "MANAGED", "claimed")
    return claim
