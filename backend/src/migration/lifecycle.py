"""Conditional manifest ownership. Only the Delta statement, never the effect, is retried.

All cooperating writers must use the snapshot from *before* their decision. A
claim is not a lease: a lost acknowledgement leaves an inspectable owner, not a
timeout after which another driver may repeat the operation.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime, timezone
from threading import Lock
from uuid import uuid4

from . import audit, concurrency, eligibility, manifest


class ClaimConflict(RuntimeError):
    """The complete requested set cannot be proved to belong to this attempt."""


_STABLE = set(audit._TRANSITIONS) - {"CONVERTING", "ROLLING_BACK"}
_START = {
    "convert": {"DRY_RUN_OK"},
    "rollback": {"CONVERTED", "VALIDATED"},
    "cleanup": {"VALIDATED"},
    "validate": {"CONVERTED"},
    "dry_run": eligibility.DRY_RUN_RESTATE_STATES,
    "reconcile": _STABLE - {"CLEANED", "DROPPED", "CONVERTED_EXTERNAL"},
    "profile": _STABLE,
    "scan": _STABLE,
    "redirect": _STABLE,
    "plan": _STABLE,
    "optimize": {"CONVERTED", "VALIDATED", "CLEANED", "CONVERTED_EXTERNAL"},
}
_TERMINAL = {
    "convert": {"CONVERTED", "BLOCKED"},
    "rollback": {"ROLLED_BACK", "BLOCKED"},
    "cleanup": {"CLEANED"},
    "validate": {"CONVERTED", "VALIDATED"},
    "dry_run": {"DRY_RUN_OK", "BLOCKED"},
    "reconcile": {"CONVERTED_EXTERNAL", "DROPPED", "ASSESSED"},
}
_INTERMEDIATE = {"convert": "CONVERTING", "rollback": "ROLLING_BACK"}
_DISPATCH = {**_INTERMEDIATE, "cleanup": "VALIDATED", "validate": "CONVERTED"}
_POINTER = {"dry_run": "dry_run_operation_id", "validate": "validation_operation_id"}
_KEYS = ("state", "state_revision", "operation_id")
# Only explicitly pinned snapshots get the extra matched predicates. In
# particular, an unowned BLOCKED row must still have the same releasing owner.
_GUARDS = ("conversion_cycle_id", "last_operation_id", "blockers", "catalog", "schema", "table_name")
_SOURCE_TYPES = dict(manifest.MANIFEST_COLUMNS)
_SOURCE_TYPES.update({f"expected_{k}": _SOURCE_TYPES[k] for k in (*_KEYS, *_GUARDS)})


def _index(rows):
    result = {}
    for row in rows:
        row = row.asDict() if hasattr(row, "asDict") else row
        name = row["full_name"]
        if not name or not name.strip() or name in result:
            raise ValueError("Missing or duplicate lifecycle key")
        result[name] = row
    return result


def _snapshot(row):
    # Missing projection != an explicitly NULL legacy value.
    state, rev, owner = (row[k] for k in _KEYS)
    if rev is None:
        rev = 0
    if type(rev) is not int or not 0 <= rev < 2**63 - 1:
        raise ValueError("Invalid lifecycle revision")
    return {"state": state, "state_revision": rev, "operation_id": owner}


def matches_snapshot(current, expected):
    return (_snapshot(current) == _snapshot(expected)
            and all(k in current and current[k] == expected[k] for k in _GUARDS if k in expected))


def _read(spark, fqn, names):
    from pyspark.sql import functions as F

    return (spark.table(fqn).where(F.col("full_name").isin(list(names)))
            .select("full_name", *_KEYS, *_GUARDS).collect())


def _merge(spark, source, sql, view):
    schema = ", ".join(f"`{c}` {_SOURCE_TYPES[c]}" for c in source[0])
    spark.createDataFrame(source, schema=schema).createOrReplaceTempView(view)
    try:
        result = concurrency.run_with_conflict_retry(lambda: spark.sql(sql))
        # Not all runtimes expose MERGE metrics. Only use the exact update count.
        if result is not None and "num_updated_rows" in result.columns:
            metrics = result.collect()
            if len(metrics) == 1 and type(metrics[0]["num_updated_rows"]) is int:
                return metrics[0]["num_updated_rows"]
    finally:
        spark.catalog.dropTempView(view)


def _write(spark, fqn, expected, changes, columns, owner):
    """Returns only keys with confirmed successor state, revision and owner."""
    if not changes:
        return {}
    # The recommendation watermark belongs to this write, not to an earlier
    # notebook observation. This also covers claims and no-state-change releases.
    columns = [k for k in columns if k != "updated_at"]
    source, after = [], {}
    guards = tuple(k for k in _GUARDS if k in expected[next(iter(changes))])
    for name, update in changes.items():
        old = expected[name]
        if any((k in old) != (k in guards) for k in _GUARDS):
            raise ValueError("Inconsistent lifecycle guards")
        new = dict(state=update.get("state", old["state"]),
                   state_revision=old["state_revision"] + 1, operation_id=owner)
        source.append({"full_name": name, **{f"expected_{k}": old[k] for k in (*_KEYS, *guards)},
                       **{k: update[k] for k in columns}, **new})
        if owner is None:
            source[-1]["last_operation_id"] = old["operation_id"]
        after[name] = {**new, **{k: source[-1].get(k, old[k]) for k in guards}}
    view = f"_lifecycle_{uuid4().hex}"
    fields = dict.fromkeys((*_KEYS, *columns))
    if owner is None:
        fields["last_operation_id"] = None
    assignments = ", ".join(f"t.{k} = s.{k}" for k in fields)
    guarded = "".join(f"AND t.{k} <=> s.expected_{k} " for k in guards)
    sql = (
        f"MERGE INTO {fqn} AS t USING {view} AS s ON t.full_name = s.full_name "
        "WHEN MATCHED AND t.state <=> s.expected_state "
        "AND coalesce(t.state_revision, 0) = s.expected_state_revision "
        "AND t.operation_id <=> s.expected_operation_id "
        f"{guarded}THEN UPDATE SET {assignments}, t.updated_at = CURRENT_TIMESTAMP"
    )
    updated = _merge(spark, source, sql, view)
    # A terminal release can immediately be followed by another valid claim.
    # Claims and advances always need readback, even with exact metrics.
    if owner is None and updated == len(changes):
        return after
    if owner is None and updated == 0:
        return {}
    current = _index(_read(spark, fqn, changes))
    return {k: v for k, v in after.items() if k in current and matches_snapshot(current[k], v)
            and (owner is not None or current[k].get("last_operation_id") == expected[k]["operation_id"])}


@dataclass
class Claim:
    spark: object
    catalog: str
    schema: str
    stage: str
    operation_id: str
    operator: str | None
    _held: dict
    _dispatched: set = field(default_factory=set, init=False)
    _lock: Lock = field(default_factory=Lock, init=False)

    @property
    def fqn(self):
        return manifest.manifest_fqn(self.catalog, self.schema)

    def _record(self, names, phase, detail):
        now = datetime.now(timezone.utc)
        audit.append_audit_rows(self.spark, self.catalog, self.schema, [
            audit.build_audit_row(full_name=name, action=audit.ACTION_LIFECYCLE_CLAIM,
                                  phase=phase, operation_id=self.operation_id,
                                  operator=self.operator, detail=detail, created_at=now)
            for name in sorted(names)
        ])

    def _refuse(self, names, reason):
        self._record(names, audit.PHASE_SKIPPED, reason)
        raise ClaimConflict(f"{self.stage}: {reason} ({len(names)} tables); inspect {self.operation_id}")

    def verify(self):
        """Re-check the outstanding claim set before dispatch, including after waits."""
        if not self._held:
            raise ClaimConflict("No outstanding lifecycle claim")
        current = _index(_read(self.spark, self.fqn, self._held))
        missing = {k for k, v in self._held.items()
                   if k not in current or not matches_snapshot(current[k], v)}
        if missing:
            self._refuse(missing, "lost_lifecycle_claim")

    def consume_dispatch(self, name):
        """An external call gets one permit, even if the task cell is re-executed."""
        if self.stage not in _DISPATCH or self._held.get(name, {}).get("state") != _DISPATCH[self.stage]:
            raise ClaimConflict(f"{self.stage}: no dispatch permit for {name}")
        self.consume_effect([name], ("dispatch", name))

    def verify_targets(self, names):
        targets = set(names)
        if not targets or not targets <= self._held.keys():
            raise ClaimConflict(f"{self.stage}: target outside outstanding claim")
        self.verify()

    def consume_effect(self, names, key):
        """Reserve one logical effect before the last readback, including follow-up work."""
        with self._lock:
            if key in self._dispatched:
                raise ClaimConflict(f"{self.stage}: effect already dispatched")
            self._dispatched.add(key)
        self.verify_targets(names)

    def _publish(self, updates, columns, *, terminal):
        changes = _index(updates)
        if not changes:
            return 0
        if (not set(columns) <= set(manifest.MANIFEST_COLUMN_NAMES)
                or set(columns) & {"operation_id", "last_operation_id", "full_name", "state_revision"}):
            raise ValueError("Invalid lifecycle publication columns")
        if self.stage == "cleanup" and "conversion_cycle_id" in columns:
            raise ValueError("Cleanup cannot change the claimed conversion cycle")
        if changes.keys() - self._held.keys():
            raise ClaimConflict("Cannot publish outside the outstanding claim")
        for name, row in changes.items():
            old = self._held[name]["state"]
            if terminal and old in _INTERMEDIATE.values() and "state" not in columns:
                raise ClaimConflict("Cannot release an unfinished operation")
            if self.stage == "dry_run":
                old = (old or "").strip().upper() or "DISCOVERED"
            if ("state" in row) != ("state" in columns):
                raise ValueError("State must be explicitly projected")
            pointer = _POINTER.get(self.stage)
            if set(columns).intersection(_POINTER.values()) and (
                not pointer or terminal or "state" not in columns or row.get(pointer) != self.operation_id
                or set(columns).intersection(_POINTER.values()) != {pointer}
            ):
                raise ValueError("Check acceptance requires this operation's stage and pointer")
            if "state" in columns:
                target = row["state"]
                allowed = (_TERMINAL.get(self.stage, set()) if terminal or pointer in columns else
                           {_INTERMEDIATE[self.stage]} if self.stage in _INTERMEDIATE else set())
                if target not in allowed or not audit.is_valid_transition(old, target):
                    raise ValueError(f"Illegal {self.stage} transition: {old} -> {target}")
        accepted = _write(self.spark, self.fqn, self._held, changes, columns,
                          None if terminal else self.operation_id)
        for key, snapshot in accepted.items():
            if terminal:
                del self._held[key]
            else:
                self._held[key] = snapshot
        rejected = changes.keys() - accepted.keys()
        if rejected:
            self._refuse(rejected, "stale_lifecycle_snapshot")
        return len(accepted)

    def advance(self, updates, columns):
        return self._publish(updates, columns, terminal=False)

    def finish(self, updates, columns):
        """Call only after durable terminal evidence. Unknown effects retain ownership."""
        return self._publish(updates, columns, terminal=True)

    def release(self):
        """Explicitly release unused claims; never call from a blanket finally."""
        if any(r["state"] in _INTERMEDIATE.values() for r in self._held.values()):
            raise ClaimConflict("Inspect interrupted operation before releasing ownership")
        return self.finish([{"full_name": name} for name in self._held], [])


def claim(spark, catalog, schema, snapshots, *, stage, operator=None, workspace=None):
    """Acquire all or dispatch nothing. No path accepts a caller-provided owner.

    Pass the SDK workspace for 04/06: only a workspace-bound claim can later
    be inspected for deliberate recovery. The old cycle is pinned until 04
    advances to its new cycle or 06 completes on that same cycle.
    """
    rows = _index(snapshots)
    if stage not in _START:
        raise ValueError(f"Unknown lifecycle stage: {stage}")
    op = Claim(spark, catalog, schema, stage, f"{stage}:{uuid4().hex}", operator, {})
    if not rows:
        return op
    expected = {k: _snapshot(r) for k, r in rows.items()}
    bind_worker = workspace is not None and stage in _INTERMEDIATE
    # 07 must pin its proven cycle even though it has no retry/recovery worker.
    # _write carries this predicate through readback, dispatch and terminal release.
    if bind_worker or stage == "cleanup":
        for name, row in rows.items():
            if stage == "cleanup":
                cycle = row.get("conversion_cycle_id")
                if not isinstance(cycle, str) or not cycle or cycle != cycle.strip():
                    op._refuse([name], "missing_cleanup_cycle")
            expected[name]["conversion_cycle_id"] = row["conversion_cycle_id"]

    def eligible(state):
        if stage in {"dry_run", "profile", "plan"} and eligibility.dry_run_may_restate(state):
            return True
        return state in _START[stage]

    invalid = {k for k, s in expected.items() if not eligible(s["state"]) or s["operation_id"] is not None}
    if invalid:
        op._refuse(invalid, "owned_or_ineligible_lifecycle")
    try:
        current = _index(_read(spark, op.fqn, rows))
    except ValueError:
        op._refuse(rows, "duplicate_manifest_key")
    stale = {k for k, s in expected.items() if k not in current or not matches_snapshot(current[k], s)}
    if stale:
        op._refuse(stale, "stale_lifecycle_snapshot")
    if bind_worker:
        # Jobs IDs are local to a workspace. Bind the actual SDK origin, not
        # the discovery workspace or a widget, for a later drain check.
        from .writers import canonical_workspace_id

        origin = canonical_workspace_id(workspace.get_workspace_id())
        if not origin:
            op._refuse(rows, "missing_lifecycle_workspace")
        now = datetime.now(timezone.utc)
        audit.append_audit_rows(spark, catalog, schema, [
            audit.build_audit_row(
                full_name=name, action=audit.ACTION_LIFECYCLE_CLAIM, phase=audit.PHASE_STARTED,
                operator=operator, operation_id=op.operation_id, from_state=row["state"],
                conversion_cycle_id=row.get("conversion_cycle_id") if stage == "rollback" else None,
                created_at=now, start_time=now,
                detail=json.dumps(dict(kind="claim_requested", workspace_id=origin,
                                       expected_revision=expected[name]["state_revision"])))
            for name, row in rows.items()
        ])
    else:
        op._record(rows, audit.PHASE_STARTED, "claim_requested")
    op._held = _write(spark, op.fqn, expected, {k: {} for k in rows}, [], op.operation_id)
    rejected = rows.keys() - op._held.keys()
    if rejected:
        op.release()
        op._refuse(rejected, "incomplete_lifecycle_claim")
    return op
