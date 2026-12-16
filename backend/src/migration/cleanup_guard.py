"""Stage 07: bind irreversible cleanup and permission handback to one bounded scope."""

from __future__ import annotations

import re
from collections import Counter, defaultdict

from . import audit, cleanup, executor, ownership, provision


def selector(raw, *, allow_estate, scheduled):
    """An empty selector is reserved for an intentionally enabled scheduled job."""
    if raw == "" and allow_estate is True and scheduled is True:
        return ""
    name = raw.strip() if isinstance(raw, str) else ""
    if not re.fullmatch(r"[\w-]+\.[\w-]+\.[\w-]+", name):
        raise ValueError("Specify one exact full_name (catalog.schema.table); no implicit estate cleanup")
    return name


def is_scheduled(dbutils, workspace, job_id, run_id) -> bool:
    """Use the actual notebook context and Jobs run, not a caller-provided trigger widget."""
    try:
        tags = dbutils.notebook.entry_point.getDbutils().notebook().getContext().tags()
        if tags.get("jobId").get() != job_id or tags.get("jobRunId").get() != run_id:
            return False
        run = workspace.jobs.get_run(run_id=int(run_id), include_history=True)
        trigger = getattr(run.trigger, "value", run.trigger)
        state = run.state.life_cycle_state
        return (str(run.job_id) == job_id and str(run.run_id) == run_id
                and trigger == "PERIODIC" and getattr(state, "value", state) == "RUNNING"
                and not run.repair_history)
    except Exception:  # Missing context, SDK fields or Jobs visibility cannot authorize the estate.
        return False


def managed_effective_po(table, name, proof):
    """Read identity and inherited PO from one UC TableInfo, never two name lookups."""
    kind = getattr(table.table_type, "value", table.table_type)
    if (kind != "MANAGED" or table.full_name != name or proof.get("full_name") != name
            or not isinstance(table.table_id, str) or not table.table_id.strip()
            or table.table_id != proof.get("uc_table_id")):
        raise ValueError("live managed UC identity does not match the conversion")
    return executor.po_effective_from_api_flag(getattr(table, "effective_predictive_optimization_flag", None))


def require_po_off(effective, ledger, resource):
    """An explicitly resolved UC DISABLE is necessary but not sufficient mid-freeze."""
    if effective is not False:
        raise ValueError("effective Predictive Optimization is enabled or unknown")
    if not executor.valid_coverage_ledger(ledger) or len(ledger) > 1:
        raise ValueError("ambiguous schema PO ledger")
    released = {executor.LEDGER_UNFROZEN, executor.LEDGER_ROLLED_BACK}
    if resource is not None and (resource.get("status") not in released or not ledger):
        raise ValueError("schema PO resource release is not proven")
    for row in ledger:
        if row["op_kind"] != executor.OP_DISABLE_PO or row["status"] not in released | {executor.LEDGER_PLANNED}:
            raise ValueError("schema PO freeze unresolved; live DISABLE may be temporary")
        if not row["dry_run"] and (row.get("resource_key") or resource is not None):
            if (not resource or resource["status"] != row["status"]
                    or row.get("resource_key") != resource.get("resource_key")
                    or row.get("operation_id") != resource.get("operation_id")
                    or resource.get("ledger_keys") != [row["ledger_key"]]):
                raise ValueError("conflicting schema PO release evidence")


def _check_rollback(row, proof):
    """06 may refuse before dispatch or reconcile an interrupted conversion.

    All other current-cycle rollback evidence, including an unpaired intent or
    a reconciliation to EXTERNAL, contradicts an unclaimed VALIDATED snapshot.
    """
    cycle = row.get("conversion_cycle_id")
    if not isinstance(cycle, str) or not cycle or cycle != cycle.strip():
        raise ValueError("rollback history lacks a proven cycle")
    if cycle.casefold() != proof["conversion_cycle_id"].casefold():
        return
    if (cycle != proof["conversion_cycle_id"] or row.get("uc_table_id") != proof["uc_table_id"]
            or row.get("full_name") != proof.get("full_name") or not row.get("operation_id")):
        raise ValueError("contradictory rollback identity")
    before, after = row.get("from_state"), row.get("to_state")
    if (row["action"] == audit.ACTION_ROLLBACK and row.get("phase") == audit.PHASE_SKIPPED
            and before == after and before in (audit.STATE_VALIDATED, audit.STATE_CONVERTED)
            and not row.get("sql_command")):
        return
    if (row["action"] == audit.ACTION_RECONCILE and row.get("phase") == audit.PHASE_SUCCESS
            and before == audit.STATE_CONVERTING and after == audit.STATE_CONVERTED):
        return
    raise ValueError("rollback or conflicting recovery on this conversion cycle; inspect audit_log")


def require_history_clear(rows, proof, operation_id=None):
    """Only a durable STARTED/SKIPPED pair proves an earlier intent did not dispatch.

    At dispatch, also require the one STARTED we just wrote for this operation.
    Neither a missing owner nor a FAILED row proves an earlier call had no effect.
    """
    expected = (proof.get("conversion_cycle_id"), proof.get("uc_table_id"))
    if not all(isinstance(v, str) and v.strip() for v in expected):
        raise ValueError("missing conversion cycle or UC identity")
    phases = defaultdict(list)
    for row in rows:
        if row.get("action") in (audit.ACTION_ROLLBACK, audit.ACTION_RECONCILE):
            _check_rollback(row, proof)
            continue
        if row.get("action") != audit.ACTION_CLEANUP or row.get("full_name") != proof.get("full_name"):
            raise ValueError("ambiguous cleanup history")
        op = row.get("operation_id")
        identity = (row.get("conversion_cycle_id"), row.get("uc_table_id"))
        if not isinstance(op, str) or not op.strip() or identity != expected:
            raise ValueError("ambiguous prior cleanup; inspect audit_log")
        phases[op].append(row.get("phase"))
    if operation_id is not None and phases.pop(operation_id, []) != [audit.PHASE_STARTED]:
        raise ValueError("missing or conflicting cleanup intent")
    for values in phases.values():
        if len(values) != 2 or set(values) != {audit.PHASE_STARTED, audit.PHASE_SKIPPED}:
            raise ValueError("prior cleanup may have dispatched; inspect audit_log, do not retry")


def _index(rows, key):
    indexed = {}
    seen = set()
    for row in rows:
        name = row.get(key)
        if not isinstance(name, str) or not name.strip() or name.casefold() in seen:
            raise ValueError(f"Missing or duplicate cleanup {key}")
        seen.add(name.casefold())
        indexed[name] = row
    return indexed


def _table_name(row):
    parts = (row.get("catalog"), row.get("schema"), row.get("table_name"))
    if (not all(isinstance(p, str) and p and "." not in p and p == p.strip() for p in parts)
            or row.get("full_name") != ".".join(parts)):
        raise ValueError("Inconsistent cleanup table identity")
    return row["full_name"]


class Handback:
    """Evaluate dependencies before narrowing either ledger or manifest to the selector.

    A parent grant may also be used by a table with no grant row of its own.
    Conversely a ledger member missing from the manifest is NOT terminal.
    """

    def __init__(self, manifest, ledger, stored_scopes=()):
        self.tables = _index(manifest, "full_name")
        self.ledger = _index(ledger, "ledger_key")
        self.stored_scopes = set(stored_scopes)
        self.terminal = set()
        self.members = defaultdict(set)
        self.peers = defaultdict(set)
        for row in self.tables.values():
            name = _table_name(row)
            self._record_member(name)
            if "operation_id" in row and row["operation_id"] is None and cleanup.revoke_eligible(row.get("state")):
                self.terminal.add(name)
        for key, row in self.ledger.items():
            if row.get("status") in (ownership.LEDGER_REVOKED, ownership.LEDGER_RESTORED):
                continue
            if row.get("dry_run") is True and row.get("status") == ownership.LEDGER_PLANNED:
                continue
            if provision.is_installer_ledger_row(row):
                # A removed migration_scope does not release a still-recorded schema grant.
                if row.get("securable_type") == "SCHEMA":
                    self.stored_scopes.add(row.get("securable_name"))
            else:
                self._record_member(_table_name(row))
            if row.get("op_kind") == ownership.OP_GRANT:
                self.peers[ownership.grant_identity(row)].add(key)
        if any(not isinstance(s, str) or s.count(".") != 1 or not all(s.split("."))
               for s in self.stored_scopes):
            raise ValueError("incomplete cleanup schema scope")

    def _record_member(self, name):
        cat, sch, _ = name.split(".")
        for scope in (cat, f"{cat}.{sch}", name):
            self.members[scope.casefold()].add(name)

    def _dependencies(self, row):
        """Return every affected name, or no permission on ambiguous evidence."""
        if self.ledger.get(row.get("ledger_key")) != row or row.get("dry_run") is not False:
            return set()
        name = row.get("full_name")
        if row.get("op_kind") == ownership.OP_LEASE:
            if (name in self.terminal and row.get("status") == ownership.LEDGER_LEASED
                    and row.get("scope") == "TABLE" and row["ledger_key"] == ownership.ledger_key(name)
                    and cleanup.restore_eligible(self.tables[name]["state"])):
                return {name}
            return set()
        level, target = row.get("securable_type"), row.get("securable_name")
        if (row.get("op_kind") != ownership.OP_GRANT or not target or not row.get("grantee")
                or row.get("added") is not True or row.get("prior_held") is not False):
            return set()
        if provision.is_installer_ledger_row(row):
            if (row.get("status") not in (provision.LEDGER_STATUS_GRANTED, provision.LEDGER_STATUS_HANDBACK_READY)
                    or level not in ("SCHEMA", "CATALOG") or row.get("scope") != level
                    or row.get("privilege") != "MANAGE" or name is not None):
                return set()
        else:
            if (row.get("status") != ownership.LEDGER_GRANTED or row.get("scope") != "TABLE"
                    or row["ledger_key"] != ownership.grant_ledger_key(name, row)
                    or row.get("privilege") not in {"USE CATALOG", "USE SCHEMA", "SELECT", "MODIFY", "MANAGE"}
                    or name not in self.members.get(target.casefold(), set())):
                return set()
        return self._grant_members(level, target)

    def _grant_members(self, level, target):
        if level == "CATALOG" and any(
            s.casefold().startswith(target.casefold() + ".") and not s.endswith(".*")
            and s.casefold() not in self.members for s in self.stored_scopes
        ):
            return set()
        members = self.members.get(target.casefold(), set())
        if (len(target.split(".")) != {"CATALOG": 1, "SCHEMA": 2, "TABLE": 3}.get(level)
                or not members <= self.terminal):
            return set()
        return members

    def reconciliation_candidates(self, pending_action_keys):
        """Completed grants are evidence for action closure only, never permission work."""
        if not pending_action_keys or not provision.schema_states(self.tables.values(), self.stored_scopes):
            return {}
        counts = Counter(pending_action_keys)
        candidates = {}
        for row in provision.revoked_handbacks(self.ledger.values()):
            if counts[provision.handback_action_key(row)] == 1:
                members = self._grant_members(row["securable_type"], row["securable_name"])
                if members:
                    candidates[row["ledger_key"]] = members
        return candidates

    def allowed(self, row, scope):
        members = self._dependencies(row)
        return bool(members) and members <= scope

    def allows_revoke(self, grant, scope):
        keys = set(grant["ledger_keys"])
        return (bool(keys) and self.peers.get(ownership.grant_identity(grant)) == keys
                and {self.ledger[k]["full_name"] for k in keys} == set(grant["full_names"])
                and all(self.allowed(self.ledger[k], scope) for k in keys))

    def pending_lease_actions(self):
        """GRANT and legacy LEASE share a per-table RESTORE_OWNERSHIP action."""
        return {ownership.paired_action_key(row) for row in self.ledger.values()
                if row.get("status") == ownership.LEDGER_LEASED and row.get("dry_run") is not True}

    def capped_scope(self, name, cap, vacuum_names, *, pending_action_keys=()):
        """Reserve one table budget for all effects; never split a shared grant."""
        if type(cap) is not int or cap < 1:
            raise ValueError("max_tables must be a positive integer")
        if name:
            if name not in self.tables:
                raise ValueError(f"Unknown cleanup full_name: {name}")
            return frozenset({name})
        selected = set(sorted(vacuum_names)[:cap])
        pending = self.reconciliation_candidates(pending_action_keys)
        # A manual-only legacy lease must not starve a revocable grant on every run.
        for key in sorted(self.ledger, key=lambda k: (self.ledger[k].get("op_kind") == ownership.OP_LEASE, k)):
            if len(selected) == cap:
                break
            members = pending.get(key) or self._dependencies(self.ledger[key])
            if len(selected | members) <= cap:
                selected.update(members)
        return frozenset(selected)
