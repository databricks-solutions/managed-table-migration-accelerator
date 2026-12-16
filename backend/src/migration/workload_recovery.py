"""Coordinate a single physical workload across all its logical obligations.

Only the call that obtained a new resource claim may dispatch. Pending rows are
verification work, not a retry queue. A claim without its matching intent needs
inspection, as do legacy rows with no attributable original.
"""

from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from uuid import uuid4

from . import actions, audit, executor as ex, resource_claims as rc, restore_scope, workload_platform as platform
from .actor_origin import local_decision


_PRIOR = ("prior_pause_status", "prior_po_enabled", "prior_run_id", "trigger_type")
_STREAM = (ex.OP_STOP_PIPELINE, ex.OP_STOP_STREAM_JOB)
_TERMINAL = (ex.LEDGER_UNFROZEN, ex.LEDGER_ROLLED_BACK)


class _ReceiptError(RuntimeError):
    """A control-plane failure inside the platform's synchronous receipt callback."""


def _json(data):
    return json.dumps(data, sort_keys=True, allow_nan=False, separators=(",", ":"))


def _require(ok, reason):
    if not ok:
        raise rc.ResourceConflict(reason)


def _keys(rows):
    return sorted(r["ledger_key"] for r in rows)


def _utc(ts):
    return restore_scope._utc(ts)


def _selection(rows):
    return {row["ledger_key"]: {k: _utc(v) if isinstance(v, datetime) else v for k, v in row.items()}
            for row in rows}


def _result(row, status, *, op=None, restore=None, error=None):
    return dict(ledger_row=row, status=status, verified=status in ("FROZEN", "RESTORED"),
                op=op, restore=restore, error=error)


def _action(row, restoring):
    if row["op_kind"] in _STREAM:
        return audit.ACTION_RESTART_STREAM if restoring else audit.ACTION_STOP_STREAM
    return audit.ACTION_UNFREEZE if restoring else audit.ACTION_FREEZE


def _scope(row):
    return row["full_name"] or f"{row['catalog']}.{row['schema']}"


def _same_cycle(event, row):
    binding = json.loads(row["evidence"]).get("conversion_cycles", {}).get(row["full_name"]) or {}
    return all(event[k] == binding.get(k) for k in ("conversion_cycle_id", "uc_table_id"))


def _retire(rows, policy, effective_po):
    return (policy == ex.POLICY_PREFER_PO
            and all(r["op_kind"] == ex.OP_PAUSE_JOB and r["prior_pause_status"] == ex.PAUSE_UNPAUSED
                    for r in rows)
            and all(effective_po(r) is True for r in rows))


def _terminal_run(run, run_id, job_id):
    modern = getattr(getattr(run, "status", None), "state", None)
    legacy = getattr(getattr(run, "state", None), "life_cycle_state", None)
    states = {getattr(s, "value", s) for s in (modern, legacy) if s is not None}
    return (type(run.run_id) is int and str(run.run_id) == run_id
            and (job_id is None or str(run.job_id) == job_id)
            and bool(states) and states <= {"TERMINATED", "SKIPPED", "INTERNAL_ERROR"})


class Workloads:
    """One notebook worker. Input groups must contain the complete selected obligations.

    Platform failures return FAILED rows; control-plane ambiguity raises and retains
    the claim. Only this instance knows when its own dispatch has returned.
    """

    def __init__(self, spark, workspace, catalog, schema, *, workspace_id, operator, job_run_id=None,
                 now=lambda: datetime.now(timezone.utc), sleep=time.sleep, attempts=6):
        if type(attempts) is not int or attempts < 1:
            raise ValueError("Expected a positive number of verification attempts")
        self.spark, self.workspace = spark, workspace
        self.catalog, self.schema = catalog, schema
        self.workspace_id, self.operator = workspace_id, operator
        self.job_run_id = str(job_run_id) if job_run_id else None
        self.now, self.sleep, self.attempts = now, sleep, attempts
        self.store = rc.ResourceStore(spark, catalog, schema)
        self._drained = set()
        self._checkpoints = {}

    def _groups(self, rows, execute):
        if type(execute) is not bool:
            raise ValueError("execute must be boolean")
        groups, seen = {}, set()
        for row in rows:
            key = rc.resource_key(row, self.workspace_id)
            kind = (row.get("action_key") or "").partition("|")[0]
            canonical = ex.freeze_op_for_action(dict(row, action_kind=kind))
            _require(canonical and canonical["ledger_key"] == row["ledger_key"]
                     and row["action_key"] == actions.action_key(kind, _scope(row), row["target_id"])
                     and row["ledger_key"] not in seen and row.get("resource_key", key) == key,
                     "Duplicate obligation or logical/resource/workspace mismatch")
            seen.add(row["ledger_key"])
            groups.setdefault(key, []).append(row)
        return groups

    def freeze(self, ops, *, freeze_run_id, origin_evidence, execute):
        """Return one result per input operation, preserving order across physical groups."""
        groups = self._groups(ops, execute)
        for op in ops:
            _require(local_decision(origin_evidence.get(op["ledger_key"]), self.workspace_id),
                     "Missing or unconfirmed local workspace decision")
        results = {}
        for key, group in groups.items():
            for result in self._freeze(key, group, freeze_run_id, origin_evidence, execute):
                results[result["op"]["ledger_key"]] = result
        return [results[op["ledger_key"]] for op in ops]

    def restore(self, rows, *, policy, effective_po, execute, proofs=None, before_effect=None, before_complete=None):
        """Guard dispatch and verified closeout separately, both against the selected rows."""
        if policy not in (ex.POLICY_PREFER_PO, ex.POLICY_ROLLBACK_EXACT):
            raise ValueError("Unsupported restore policy")
        results = {}
        for key, group in self._groups(rows, execute).items():
            for result in self._restore(key, group, policy, effective_po, execute, before_effect, before_complete,
                                        proofs):
                results[result["ledger_row"]["ledger_key"]] = result
        return [results[row["ledger_key"]] for row in rows]

    def _freeze(self, key, ops, run, origins, execute):
        if execute:
            claim = self.store.read(key)
            current = self._current(key, ops)
            if claim and claim["status"] not in _TERMINAL:
                self._match(claim, current)
                _require(claim["status"] in (ex.LEDGER_FREEZE_PENDING, ex.LEDGER_FROZEN)
                         and claim["ledger_keys"] == _keys(ops), "Conflicting freeze obligations")
                by_key = {r["ledger_key"]: r for r in current}
                rows = [by_key[o["ledger_key"]] for o in ops]
                for row, op in zip(rows, ops):
                    old = json.loads(row["evidence"])["origin"]
                    new = origins[op["ledger_key"]]
                    _require(all(row[k] == op.get(k) for k in ex.LEDGER_IDENTITY_COLUMNS)
                             and old["origin_digest"] == new["origin_digest"]
                             and old["workspace_decision"] == new["workspace_decision"],
                             "Freeze identity or origin changed; inspect the original obligation")
                return self._finish_freeze(ops, claim, rows, fresh=False)
            _require(all(r["status"] in _TERMINAL and r["resource_key"] == key for r in current),
                     "Unowned or legacy freeze obligation; inspect before starting a new cycle")

        now = self.now()
        rows = [ex.build_ledger_row(
            op, status=ex.LEDGER_FREEZE_PENDING if execute else ex.LEDGER_PLANNED,
            dry_run=not execute, freeze_run_id=run, resource_key=key, updated_at=now,
            evidence=_json(dict(origin=origins[op["ledger_key"]], ledger_key=op["ledger_key"],
                                workspace_id=str(self.workspace_id), freeze_job_run_id=self.job_run_id,
                                statement=ex.statement_text(ex.op_statement(op))))) for op in ops]
        try:
            original = platform.snapshot(self.spark, self.workspace, ops)
        except Exception as exc:
            error = f"{type(exc).__name__}: {exc}"
            self._audit(rows, audit.PHASE_FAILED, error=error)
            return [_result(None, "FAILED", op=o, error=error) for o in ops]
        for row in rows:
            row.update({k: original[k] for k in _PRIOR})
        if not execute:
            self._audit(rows, audit.PHASE_SKIPPED)
            ex.merge_ledger_rows(self.spark, self.catalog, self.schema, rows)
            return [_result(row, "PLANNED", op=op) for row, op in zip(rows, ops)]

        # A replay of a completed action must not overwrite the UNFROZEN
        # before-image needed by a subsequent rollback.
        self._check_actions(rows, [r["action_key"] for r in rows],
                            {actions.STATUS_OPEN, actions.STATUS_IN_PROGRESS})
        owner, snapshot = uuid4().hex, _json(original)
        for row in rows:
            row.update(operation_id=owner, original_json=snapshot)
        _require(ex.valid_coverage_ledger(rows), "Invalid freeze group or incomplete plan identity")
        claim = self.store.acquire(key, owner, _keys(rows))
        self._publish(claim, rows)
        return self._finish_freeze(ops, claim, rows, fresh=True)

    def _finish_freeze(self, ops, claim, rows, *, fresh):
        rows, error = self._run(claim, rows, fresh=fresh)
        return [_result(row, "FAILED" if error else "FROZEN", op=op, error=error)
                for row, op in zip(rows, ops)]

    def _restore(self, key, rows, policy, effective_po, execute, before_effect, before_complete, proofs):
        claim = self.store.read(key)
        self._check_selection(claim, rows)
        rollback = policy == ex.POLICY_ROLLBACK_EXACT
        if proofs is None and rollback:
            proofs = restore_scope.claimed_proofs(self.spark, self.catalog, self.schema, self.workspace, rows)
        _require(proofs is not None, "Missing conversion or verified abort evidence")
        bindings = {r["ledger_key"]: restore_scope.restore_bindings(r, proofs, exact=rollback) for r in rows}
        ends = [proofs[n]["end_time"] for group in bindings.values() for n in group if proofs[n]]
        _require(not ends or max(ends) < _utc(self.now()), "Conversion has not provably ended")
        retire = _retire(rows, policy, effective_po)
        options = dict(policy=policy, effective_po_enabled=retire)
        decisions = [ex.restore_op_from_ledger(r, **options) for r in rows]
        status = rows[0]["status"]
        target = ex.LEDGER_ROLLED_BACK if rollback else ex.LEDGER_UNFROZEN
        fresh = status == ex.LEDGER_FROZEN or (rollback and status == ex.LEDGER_UNFROZEN
                                              and claim["status"] == ex.LEDGER_UNFROZEN)
        if not fresh and status != ex.LEDGER_FREEZE_PENDING:
            _require(status in (ex.LEDGER_RESTORE_PENDING, target) and all(
                json.loads(r["evidence"]).get("restore") == options for r in rows),
                "Restore policy or retirement evidence changed; verify the original intent first")

        if not execute:
            self._audit(rows, audit.PHASE_SKIPPED, options=options, bindings=bindings)
            return [_result(r, "DRY_RUN", restore=d) for r, d in zip(rows, decisions)]

        selected = rows
        if claim["status"] == ex.LEDGER_FREEZE_PENDING:
            # A refused conversion can still need its freeze bracket reversed.
            rows, error = self._run(claim, rows, fresh=False)
            if error:
                return [_result(r, "FAILED", restore=d, error=error) for r, d in zip(rows, decisions)]
            claim = self.store.read(key)
            self._match(claim, rows)
            fresh = True
        if fresh:
            # Preserve 05b proof for history. A stream active before rollback
            # is not a restart after rollback. Do not launch a second copy or
            # take over the owner's stop decision.
            prior = {}
            if rows[0]["status"] == ex.LEDGER_UNFROZEN and any(r["op_kind"] in _STREAM for r in rows):
                prior["forward_restart"] = self._forward_restart(rows)
                if not platform.verify_frozen(self.spark, self.workspace, rows, json.loads(rows[0]["original_json"])):
                    error = "Verify the stream is stopped before a fresh post-rollback restart; preserve its checkpoint"
                    self._audit(rows, audit.PHASE_SKIPPED, options=options, error=error, bindings=bindings)
                    return [_result(r, "FAILED", restore=d, error=error) for r, d in zip(rows, decisions)]
            owner = uuid4().hex
            claim = self.store.transition(claim, ex.LEDGER_RESTORE_PENDING, restore_operation_id=owner)
            started = self.now()  # after the pin fence; never shift this boundary during recovery
            _require(not ends or max(ends) < _utc(started), "Restore intent predates conversion")
            pending = [dict(r, status=ex.LEDGER_RESTORE_PENDING, restore_operation_id=owner,
                            restore_started_at=started, restart_id=None, restore_verified_at=None,
                            updated_at=started, evidence=_json(dict(
                                json.loads(r["evidence"]), **prior, restore=options, restore_job_run_id=self.job_run_id,
                                conversion_cycles=bindings[r["ledger_key"]],
                                restore_started_at=_utc(started).isoformat(),
                                statement=ex.statement_text(ex.restore_statement(d)))))
                       for r, d in zip(rows, decisions)]
            self._publish(claim, pending, rows[0])
            rows = pending
        rows, error = self._run(claim, rows, fresh=fresh, options=options,
                                before_effect=before_effect, before_complete=before_complete, selected=selected)
        return [_result(r, "FAILED" if error else "RESTORED", restore=d, error=error)
                for r, d in zip(rows, decisions)]

    def _forward_restart(self, rows):
        """Bind a completed 05b stream to its original verified run/update, not the latest run."""
        first = rows[0]
        owner = first["restore_operation_id"]
        rid = first["restart_id"]
        started, verified = _utc(first["restore_started_at"]), _utc(first["restore_verified_at"])
        _require(isinstance(rid, str) and rid.strip() and _utc(first["verified_at"]) <= started <= verified,
                 "Missing or invalid forward restart receipt; inspect the original restore")
        fqn = audit.audit_log_fqn(self.catalog, self.schema)
        events = self.spark.sql(
            f"SELECT full_name, action, detail, conversion_cycle_id, uc_table_id FROM {fqn} "
            "WHERE operation_id = ? AND phase = 'SUCCESS'",
            args=[owner]).collect()
        expected = {r["ledger_key"]: r for r in rows}
        confirmed = set()
        for event in events:
            detail = json.loads(event["detail"])
            row = expected.get(detail["ledger_key"])
            _require(row and event["full_name"] == _scope(row) and event["action"] == _action(row, True)
                     and _same_cycle(event, row)
                     and detail["resource_key"] == row["resource_key"] and detail["restart_id"] == rid
                     and detail["freeze_owner"] == row["operation_id"]
                     and detail["original_digest"] == json.loads(row["original_json"])["digest"]
                     and detail["restore"]["policy"] == ex.POLICY_PREFER_PO
                     and all(detail.get(k) == v for k, v in json.loads(row["evidence"]).items()),
                     "Forward restart contradicts the verified receipt")
            confirmed.add(row["ledger_key"])
        _require(confirmed == expected.keys(), "Missing forward restart verification audit")
        return dict(restart_id=rid, restore_operation_id=owner, restore_started_at=started.isoformat(),
                    restore_verified_at=verified.isoformat(),
                    restore_job_run_id=json.loads(first["evidence"])["restore_job_run_id"])

    def _current(self, key, group):
        """Also detect unclaimed legacy siblings whose logical keys aren't in this selection."""
        first = group[0]
        if first["op_kind"] == ex.OP_DISABLE_PO:
            sibling = "catalog = ? AND schema = ? AND op_kind = 'DISABLE_PO'"
            args = [first["catalog"], first["schema"]]
        else:
            sibling = "target_id = ? AND (target_kind = ? OR target_kind IS NULL)"
            args = [first["target_id"], first["target_kind"]]
        fqn = ex.freeze_ledger_fqn(self.catalog, self.schema)
        predicate = f"""NOT (coalesce(status, '') = 'PLANNED' AND coalesce(dry_run, false))
              AND (ledger_key IN ({','.join('?' for _ in group)})
                   OR (coalesce(status, '') NOT IN ('UNFROZEN', 'ROLLED_BACK')
                       AND (resource_key = ? OR (resource_key IS NULL AND {sibling}))))"""
        return ex.select_ledger_rows(self.spark, fqn, predicate, [*_keys(group), key, *args])

    def _check_selection(self, claim, rows):
        _require(claim, "Missing resource claim; inspect legacy obligations")
        current = self._current(claim["resource_key"], rows)
        self._match(claim, current)
        expected = _selection(rows)
        # pending_guard captured the intent before run-now. During this call
        # only, allow its exact successor, including our receipt timestamp.
        checkpoint = self._checkpoints.get(claim["restore_operation_id"])
        if checkpoint:
            _require(expected in checkpoint, "Unexpected selection after restart receipt")
            expected = checkpoint[1]
        _require(_selection(current) == expected, "Incomplete or stale ledger selection")

    def _match(self, claim, rows):
        _require(claim and not claim["pins"] and claim["ledger_keys"] == _keys(rows)
                 and ex.valid_coverage_ledger(rows), "Missing, incomplete, pinned or ambiguous resource claim")
        first = rows[0]
        status = first["status"]
        allowed = {claim["status"]}
        if claim["status"] == ex.LEDGER_FREEZE_PENDING:
            allowed.add(ex.LEDGER_FROZEN)
        elif claim["status"] == ex.LEDGER_RESTORE_PENDING:
            allowed.update(_TERMINAL)  # ledger publication can precede claim closeout
        _require(status in allowed and first["original_json"], "Orphan preparation claim; inspect before recovery")
        original = json.loads(first["original_json"])
        for row in rows:
            _require(row["resource_key"] == claim["resource_key"] and row["status"] == status
                     and row["operation_id"] == claim["operation_id"]
                     and row["restore_operation_id"] == claim["restore_operation_id"]
                     and all(row[k] == first[k] for k in ("original_json", "restart_id", "restore_started_at",
                                                          "freeze_run_id", "verified_at", "restore_verified_at"))
                     and all(row[k] == original[k] for k in _PRIOR)
                     and (status == ex.LEDGER_FREEZE_PENDING or row["verified_at"] is not None)
                     and (status not in _TERMINAL or row["restore_verified_at"] is not None),
                     "Stale resource, mixed owners or incomplete before-image")
            evidence = json.loads(row["evidence"])
            _require(local_decision(evidence.get("origin"), self.workspace_id),
                     "Invalid recorded workspace decision")
            _require(evidence["ledger_key"] == row["ledger_key"]
                     and evidence["workspace_id"] == str(self.workspace_id), "Workspace or origin mismatch")
            if row["restore_operation_id"]:
                _require(evidence["restore_started_at"] == _utc(row["restore_started_at"]).isoformat(),
                         "Restore time differs from original intent")

    def _publish(self, claim, rows, previous=None):
        self.store.verify(claim)
        ex.publish_ledger_rows(self.spark, self.catalog, self.schema, rows,
                               expected_status=previous and previous["status"],
                               expected_operation_id=previous and previous["operation_id"],
                               expected_restore_operation_id=previous and previous["restore_operation_id"])

    def _audit(self, rows, phase, *, options=None, error=None, bindings=None):
        events = []
        now = self.now()
        for row in rows:
            detail = json.loads(row["evidence"])
            if bindings is not None:
                detail["conversion_cycles"] = bindings[row["ledger_key"]]
            cycle = detail.get("conversion_cycles", {}).get(row["full_name"]) or {}
            if options:
                decision = ex.restore_op_from_ledger(row, **options)
                detail.update(restore=options, statement=ex.statement_text(ex.restore_statement(decision)),
                              should_act=decision["should_act"], reason=decision["reason"])
            detail.update(resource_key=row["resource_key"], freeze_run_id=row["freeze_run_id"],
                          freeze_owner=row["operation_id"], restart_id=row["restart_id"],
                          original_digest=json.loads(row["original_json"] or "{}").get("digest"))
            events.append(audit.build_audit_row(
                full_name=_scope(row), action=_action(row, options is not None), phase=phase,
                operator=self.operator, plan_run_id=row["plan_run_id"], wave_id=row["wave_id"],
                job_run_id=self.job_run_id, operation_id=row["restore_operation_id" if options else "operation_id"],
                conversion_cycle_id=cycle.get("conversion_cycle_id"), uc_table_id=cycle.get("uc_table_id"),
                start_time=now if phase == audit.PHASE_STARTED else None, created_at=now,
                end_time=None if phase == audit.PHASE_STARTED else now, detail=_json(detail),
                sql_command=detail["statement"], error_message=error))
        audit.append_audit_rows(self.spark, self.catalog, self.schema, events)

    def _check_dispatch(self, rows, owner, restoring, *, fresh):
        """Confirm all STARTED receipts. Only the original worker can skip the drain check."""
        fqn = audit.audit_log_fqn(self.catalog, self.schema)
        events = self.spark.sql(
            f"SELECT full_name, action, job_id, job_run_id, detail, conversion_cycle_id, uc_table_id FROM {fqn} "
            "WHERE operation_id = ? AND phase = 'STARTED'", args=[owner]).collect()
        expected = {r["ledger_key"]: r for r in rows}
        workers = set()
        for event in events:
            detail = json.loads(event["detail"])
            row = expected.pop(detail["ledger_key"], None)
            recorded_run = detail["restore_job_run_id" if restoring else "freeze_job_run_id"]
            _require(row and event["action"] == _action(row, restoring) and event["full_name"] == _scope(row)
                     and _same_cycle(event, row)
                     and detail["resource_key"] == row["resource_key"]
                     and detail["freeze_owner"] == row["operation_id"]
                     and detail["original_digest"] == json.loads(row["original_json"])["digest"]
                     and all(detail.get(k) == v for k, v in json.loads(row["evidence"]).items())
                     and (recorded_run is None or event["job_run_id"] == recorded_run),
                     "Missing or inconsistent dispatch audit")
            workers.add((event["job_id"], event["job_run_id"]))
        _require(not expected and len(workers) == 1, "Missing or ambiguous original worker")
        if fresh or owner in self._drained:
            return
        job_id, run_id = workers.pop()
        _require(run_id and run_id.isascii() and run_id.isdigit() and 0 < int(run_id) < 2**63
                 and run_id != self.job_run_id and self.workspace_id,
                 "Original Jobs run unavailable or still active; inspect pending work")
        run = self.workspace.jobs.get_run(run_id=int(run_id))
        _require(_terminal_run(run, run_id, job_id), "Original Jobs run not proven terminal")

    def _check_actions(self, rows, keys, allowed):
        # Both action helpers return input counts even for a zero-row UPDATE.
        fqn = actions.actions_fqn(self.catalog, self.schema)
        found = self.spark.sql(f"SELECT action_key, action_id, status FROM {fqn} "
                               f"WHERE action_key IN ({','.join('?' for _ in keys)})", args=keys).collect()
        ids = {r["action_key"]: r["action_id"] for r in rows}
        _require(sorted(r["action_key"] for r in found) == sorted(keys)
                 and all(r["status"] in allowed and
                         (r["action_key"] not in ids or r["action_id"] == ids[r["action_key"]]) for r in found),
                 "Action progress could not be verified")

    def _progress(self, rows, options, done):
        keys = [ex.paired_action_key(r) if options else r["action_key"] for r in rows]
        rollback = options and options["policy"] == ex.POLICY_ROLLBACK_EXACT
        if not options and not done:
            self._check_actions(rows, keys, {actions.STATUS_OPEN, actions.STATUS_IN_PROGRESS})
        if rollback and done:
            keys.extend(r["action_key"] for r in rows)
            actions.mark_obsolete(self.spark, self.catalog, self.schema, keys, updated_at=self.now())
            allowed = {actions.STATUS_OBSOLETE, actions.STATUS_DONE}
        else:
            status = actions.STATUS_DONE if done else actions.STATUS_IN_PROGRESS
            actions.set_action_progress(
                self.spark, self.catalog, self.schema, keys, status=status, updated_at=self.now(),
                resolution="verified against platform state" if done else "awaiting platform verification",
                completed_by=self.operator if done else None)
            allowed = {status}
        self._check_actions(rows, keys, allowed)

    def _run(self, claim, rows, *, fresh, options=None, before_effect=None, before_complete=None, selected=None):
        restoring = options is not None
        owner = claim["restore_operation_id" if restoring else "operation_id"]
        target = ex.LEDGER_FROZEN
        if restoring:
            target = (ex.LEDGER_ROLLED_BACK if options["policy"] == ex.POLICY_ROLLBACK_EXACT
                      else ex.LEDGER_UNFROZEN)
        original = json.loads(rows[0]["original_json"])
        forward = None
        if claim["restore_from"] == ex.LEDGER_UNFROZEN and any(r["op_kind"] in _STREAM for r in rows):
            forward = json.loads(rows[0]["evidence"]).get("forward_restart")
            _require(forward and target == ex.LEDGER_ROLLED_BACK
                     and all(json.loads(r["evidence"]).get("forward_restart") == forward
                             and r["restart_id"] != forward["restart_id"] for r in rows),
                     "Missing or inconsistent forward restart; inspect before recovery")

        def verified():
            if not restoring:
                return platform.verify_frozen(self.spark, self.workspace, rows, original)
            return platform.verify_restored(
                self.spark, self.workspace, rows, original, **options, restart_id=rows[0]["restart_id"],
                not_before=_utc(rows[0]["restore_started_at"]))

        def checkpoint(restart):
            nonlocal rows
            _require(not forward or restart != forward["restart_id"], "Restart reused the pre-rollback identity")
            stamp = self.now()
            receipt = [dict(r, restart_id=restart, updated_at=stamp) for r in rows]
            try:
                self._publish(claim, receipt, rows[0])
            except Exception as exc:
                raise _ReceiptError(f"Cannot persist restart receipt: {exc}") from exc
            self._checkpoints[owner] = _selection(rows), _selection(receipt)
            rows = receipt

        def failed(message):
            self._audit(rows, audit.PHASE_FAILED, options=options, error=message)
            return rows, message

        if fresh:
            self._audit(rows, audit.PHASE_STARTED, options=options)
        if claim["status"] != target:
            self._check_dispatch(rows, owner, restoring, fresh=fresh)
        if fresh:
            self._progress(rows, options, done=False)
            self._check_selection(claim, rows)
        try:
            if fresh and not (claim["restore_from"] == ex.LEDGER_UNFROZEN and not forward and verified()):
                if restoring and before_effect is not None:
                    _require(before_effect(selected) is not False, "Restore guard refused the effect")
                self.store.verify(claim)
                try:
                    if restoring:
                        restart = platform.apply_restore(self.spark, self.workspace, rows, original,
                                                         **options, on_restart=checkpoint)
                    else:
                        platform.apply_freeze(self.spark, self.workspace, rows, original)
                        restart = None
                except _ReceiptError:
                    raise
                except Exception as exc:
                    return failed(f"{type(exc).__name__}: {exc}")
                if restart is not None and rows[0]["restart_id"] is None:
                    checkpoint(restart)  # adapters returning an ID without invoking the callback

            for attempt in range(self.attempts):
                if attempt:
                    self.sleep(2)
                if verified() is True:
                    break
            else:
                return failed("Platform verification incomplete; inspect current workload and original intent")

            if restoring and before_complete is not None:
                _require(before_complete(selected) is not False, "Restore guard refused completion")
            if restoring:
                self._check_selection(claim, rows)
            self.store.verify(claim)
            if claim["status"] == target:
                return rows, None
            self._audit(rows, audit.PHASE_SUCCESS, options=options)
            self.store.verify(claim)
            self._progress(rows, options, done=True)
            if rows[0]["status"] != target:
                now = self.now()
                proof = (dict(unfrozen_at=now, unfrozen_by=self.operator, restore_verified_at=now) if restoring
                         else dict(frozen_at=now, frozen_by=self.operator, verified_at=now))
                terminal = [dict(r, status=target, updated_at=now, **proof) for r in rows]
                self._publish(claim, terminal, rows[0])
                rows = terminal
            self.store.transition(claim, target)
            return rows, None
        finally:
            self._checkpoints.pop(owner, None)
            if fresh:
                self._drained.add(owner)
