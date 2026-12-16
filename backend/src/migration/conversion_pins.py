"""Keep the exact freezes admitted by 04 reserved until safe publication.

One instance per conversion attempt. Only acquisition is known to precede all
table effects. A worker failure later must never implicitly release its pins.
"""

from __future__ import annotations

import json
from collections import defaultdict
from datetime import datetime, timezone
from hashlib import sha256

from . import coverage, executor as ex, lineage, resource_claims as rc, workload_platform, writers
from .actor_origin import local_decision


_UNITS = {
    "compaction": ex.required_freeze_unit,
    "stream": ex.required_stream_stop_unit,
    "writer": ex.required_writer_stop_unit,
}
_PRIOR = ("prior_pause_status", "prior_po_enabled", "prior_run_id", "trigger_type")


def _check(condition, reason):
    if not condition:
        raise rc.ResourceConflict(reason)


def _text(value):
    return isinstance(value, str) and bool(value) and value == value.strip()


def _timestamp(value):
    if not isinstance(value, datetime) or value.utcoffset() is None:
        raise TypeError("Expected an unambiguous ledger timestamp")
    return value.astimezone(timezone.utc).isoformat()


def _digest(value):
    encoded = json.dumps(value, sort_keys=True, default=_timestamp, allow_nan=False)
    return sha256(encoded.encode()).digest()


def _admission(row, workspace_id):
    """Validate and bind just the coverage projection, not mutable caller objects."""
    _check(ex.verified_freeze(row, workspace_id) and row.get("plan_run_id") and row.get("wave_id")
           and row.get("original_json") and row.get("target_kind"),
           "Unverified or unplanned freeze; inspect the original obligation")
    try:
        evidence = json.loads(row["evidence"])
        origin = evidence["origin"]
        _check(evidence["ledger_key"] == row["ledger_key"] and evidence["workspace_id"] == workspace_id
               and local_decision(origin, workspace_id)
               and "restore" not in evidence and rc.resource_key(row, workspace_id) == row["resource_key"],
               "Freeze origin, logical identity or workspace mismatch")
        return _digest({field: row[field] for field in coverage._LEDGER_FIELDS})
    except (KeyError, ValueError, TypeError, AttributeError) as exc:
        raise rc.ResourceConflict("Missing or malformed freeze evidence") from exc


class ConversionPins:
    """Register successful coverage projections, pin once, then recheck per table."""

    def __init__(self, spark, workspace, catalog, schema, *, workspace_id):
        self.spark, self.workspace = spark, workspace
        self.workspace_id = writers.canonical_workspace_id(workspace_id)
        self.store = rc.ResourceStore(spark, catalog, schema)
        self.ledger = ex.freeze_ledger_fqn(catalog, schema)
        self.plan = lineage.wave_plan_fqn(catalog, schema)
        self._required = defaultdict(dict)  # resource -> exact logical keys and admission digests
        self._owners = {}
        self._scopes = defaultdict(set)
        self._po_sources = defaultdict(set)
        self._deleted = defaultdict(set)
        self._pins = {}
        self._groups = {}
        self._token = self._uncertain = None
        self._state = "collecting"

    def require(self, kind, sources, ledger, deleted):
        """Called only after the corresponding receipt-checked coverage gate passed."""
        _check(self._state == "collecting", "Invalid or late coverage registration")
        self._state = "incomplete"  # A rejected gate cannot leave a usable partial registration.
        _check(kind in _UNITS and isinstance(deleted, (set, frozenset, list, tuple)),
               "Invalid coverage kind or deletion proof")
        sources, ledger, valid = coverage._validated_inputs(kind, sources, ledger, True)
        _check(valid, "Malformed coverage input or ambiguous freeze ledger")
        by_key = {row["ledger_key"]: row for row in ledger}
        for source in sources:
            unit = _UNITS[kind](source)
            if unit is None:
                continue  # Genuine manual actors remain with the action gate.
            _check(self.workspace_id and (kind == "compaction" or
                   writers.same_workspace(source.get("actor_workspace_id"), self.workspace_id)),
                   "Unknown or foreign workload origin")
            name = source["full_name"]
            op, target = unit["op_kind"], unit["target_id"]
            if op not in (ex.OP_DISABLE_PO, ex.OP_STOP_PIPELINE) and target in deleted:
                self._deleted[name].add(target)
                continue

            scope = name.rpartition(".")[0] if op == ex.OP_DISABLE_PO else name
            # The stronger writer stop covers maintenance only on the same table.
            allowed = (op, ex.OP_PAUSE_WRITER_JOB) if op == ex.OP_PAUSE_JOB else (op,)
            matches = [by_key.get(ex.ledger_key(candidate, scope, target)) for candidate in allowed]
            row = next((r for r in matches if ex.verified_freeze(r, self.workspace_id)), None)
            _check(row, f"Missing exact {op} freeze for {scope}")
            proof = _admission(row, self.workspace_id)
            key, logical = row["resource_key"], row["ledger_key"]
            _check(self._owners.setdefault(key, row["operation_id"]) == row["operation_id"]
                   and self._required[key].setdefault(logical, proof) == proof, "Freeze changed between gates")
            self._scopes[scope].add(key)
            if op == ex.OP_DISABLE_PO:
                self._po_sources[key].add(name)
        self._state = "collecting"

    def acquire(self, token):
        """Pin the whole set before lifecycle advance. Never adopt an existing token."""
        _check(self._state == "collecting" and _text(token), "Incomplete registration or invalid token")
        self._state = "acquiring"
        self._token = token
        try:
            for key in sorted(self._required):
                claim = self.store.read(key)
                _check(claim and claim["status"] == ex.LEDGER_FROZEN
                       and claim["operation_id"] == self._owners[key]
                       and self._required[key].keys() <= set(claim["ledger_keys"]),
                       "Missing or incomplete frozen resource claim")
                # Only the returned per-pin nonce proves we own the write. A lost
                # acknowledgement cannot authorize removing someone else's pin.
                self._uncertain = key
                self._pins[key] = self.store.pin(claim, token)
                self._uncertain = None
            for key in self._pins:
                self._groups[key] = self._verify_group(key, None)
            self._state = "held"
        except Exception:
            self.release()
            raise

    def _held(self, key):
        """Other converters can change the claim revision without changing our pin."""
        pinned = self._pins[key]
        current = self.store.read(key)
        own = [p for p in pinned["pins"] if p["token"] == self._token]
        _check(current and len(own) == 1 and own[0] in current["pins"]
               and current["status"] == ex.LEDGER_FROZEN
               and current["operation_id"] == pinned["operation_id"]
               and current["ledger_keys"] == pinned["ledger_keys"]
               and (current == pinned or current["revision"] > pinned["revision"]),
               "Lost conversion pin or changed freeze claim")
        return current

    def _current(self, claim):
        """Include every claimed key and any unclaimed live physical siblings."""
        key, keys = claim["resource_key"], claim["ledger_keys"]
        first, kind, target = json.loads(key)
        if first == "PO":
            sibling = "op_kind = 'DISABLE_PO' AND catalog = ? AND schema = ?"
            args = [kind, target]
        else:
            sibling = "target_id = ? AND (target_kind = ? OR target_kind IS NULL)"
            args = [target, kind]
        predicate = f"""ledger_key IN ({','.join('?' for _ in keys)})
               OR (coalesce(status, '') NOT IN ('UNFROZEN', 'ROLLED_BACK')
                   AND NOT (status <=> 'PLANNED' AND dry_run <=> true)
                   AND (resource_key = ? OR ({sibling})))"""
        rows = ex.select_ledger_rows(self.spark, self.ledger, predicate, [*keys, key, *args])
        _check(ex.valid_coverage_ledger(rows), "Malformed or duplicate physical freeze obligations")
        # Only a canonical foreign key distinguishes another workspace's same-id
        # job/pipeline. Unknown legacy ownership must surface as an extra obligation.
        rows = [r for r in rows if r["ledger_key"] in keys or r["resource_key"] in (None, key)]
        _check(sorted(r["ledger_key"] for r in rows) == keys,
               "Missing, duplicate or unclaimed physical freeze obligations")
        return rows

    def _check_plan(self, rows, target):
        """A durable claim survives replan for recovery, not fresh admission."""
        first = rows[0]
        po = first["op_kind"] == ex.OP_DISABLE_PO
        if po:
            predicate = "catalog = ? AND schema = ?"
            args = [first["catalog"], first["schema"]]
        else:
            args = sorted({r["full_name"] for r in rows})
            predicate = f"full_name IN ({','.join('?' for _ in args)})"
        sql = f"SELECT full_name, plan_run_id, wave_id FROM {self.plan} WHERE {predicate}"
        members = self.spark.sql(sql, args=args).collect()
        waves = {m["full_name"]: m["wave_id"] for m in members}
        _check(len(waves) == len(members) and members
               and all(m["plan_run_id"] == first["plan_run_id"] and _text(m["wave_id"]) for m in members)
               and all(r["plan_run_id"] == first["plan_run_id"] for r in rows)
               and (first["wave_id"] in waves.values() and (target is None or target in waves)
                    if po else all(waves.get(r["full_name"]) == r["wave_id"] for r in rows)),
               "Freeze belongs to a missing, ambiguous or superseded wave plan")

    def _verify_group(self, key, target):
        claim = self._held(key)
        rows = self._current(claim)
        first = rows[0]
        try:
            ex._validate_ledger_group(rows)
            original = json.loads(first["original_json"])
            for row in rows:
                proof = _admission(row, self.workspace_id)
                _check(row["resource_key"] == key and row["operation_id"] == claim["operation_id"]
                       and self._required[key].get(row["ledger_key"], proof) == proof
                       and _text(row["action_id"]) and _text(row["freeze_run_id"])
                       and isinstance(row["frozen_at"], datetime) and _text(row["frozen_by"])
                       and (not row["full_name"] or row["table_name"] == row["full_name"].rpartition(".")[2])
                       and all(row[k] == first[k] for k in ("freeze_run_id", "verified_at", "frozen_at"))
                       and all(row[k] == original[k] for k in _PRIOR),
                       "Freeze owner, original state or admitted proof changed")
        except (KeyError, TypeError, ValueError) as exc:
            raise rc.ResourceConflict("Incomplete freeze or inconsistent original state") from exc
        digest = _digest({r["ledger_key"]: r for r in rows})
        _check(target is None or digest == self._groups[key], "Pinned ledger group changed")
        self._check_plan(rows, target)
        _check(workload_platform.verify_frozen(self.spark, self.workspace, rows, original) is True,
               "Live workload suspension could not be verified")
        if key in self._po_sources:
            names = self._po_sources[key] | ({target} if target else set())
            for name in sorted(names):
                _check(ex.read_effective_po_for_table(self.workspace, name) is False,
                       f"Effective predictive optimization not proven disabled for {name}")
        return digest

    def verify(self, full_name):
        """Recheck this worker's table and schema after the conversion pool wait."""
        _check(self._state == "held" and _text(full_name), "Conversion pins not acquired or already released")
        schema = full_name.rpartition(".")[0]
        for key in sorted(self._scopes.get(full_name, set()) | self._scopes.get(schema, set())):
            self._verify_group(key, full_name)
        deleted = self._deleted.get(full_name)
        if deleted:
            probe = ex.probe_job_existence(self.workspace, sorted(deleted))
            _check(ex.deleted_job_ids(probe) == deleted, "Job deletion no longer proven")

    def release(self):
        """Caller has confirmed safe terminal publication or no dispatch."""
        self._state = "released"
        errors = []
        for key in list(self._pins):
            try:
                claim = self._held(key)
                self.store.unpin(key, claim["operation_id"], self._token)
                del self._pins[key]
            except Exception as exc:
                errors.append(exc)
        if errors or self._uncertain:
            keys = list(self._pins) + ([self._uncertain] if self._uncertain else [])
            raise rc.ResourceConflict(
                f"Inspect migration_resource_claims for unresolved conversion pin {self._token}: {keys}"
            ) from (errors[0] if errors else None)
