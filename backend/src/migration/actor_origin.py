"""Bind workload decisions to the SDK workspace, never the discovery widget.

Delta history's job id is workspace-local. A singleton account inventory is
an accelerator policy signal, not a Databricks guarantee about past activity.
Lineage can disprove locality; a same-numbered local writer cannot prove it.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections import defaultdict

from . import audit, compaction, coverage, executor as ex, manifest, producer_evidence as pe
from . import run_ledger, streaming, writers


def _check(condition, message):
    if not condition:
        raise RuntimeError(message)


def local_decision(value, workspace_id):
    """A pending preview is not a permit, even if it has a well-formed digest."""
    return (isinstance(value, dict) and value.get("workspace_decision") == "local"
            and writers.same_workspace(value.get("workspace_id"), workspace_id)
            and value.get("requires_confirmation") is False
            and isinstance(value.get("origin_digest"), str)
            and re.fullmatch("[0-9a-f]{64}", value["origin_digest"]) is not None)


def _single_workspace(spark, catalog, schema, local):
    """Optional positive evidence only. Never infer singleton from deployment logs."""
    try:
        inventory = spark.sql(
            "SELECT workspace_id, status FROM system.access.workspaces_latest LIMIT 2"
        ).collect()
        if (len(inventory) != 1 or inventory[0]["status"] != "RUNNING"
                or not writers.same_workspace(inventory[0]["workspace_id"], local)):
            return False
        seen = spark.sql(
            f"SELECT DISTINCT workspace_id FROM {run_ledger.run_ledger_fqn(catalog, schema)} "
            "WHERE workspace_id IS NOT NULL UNION "
            f"SELECT DISTINCT discovered_in_workspace_id AS workspace_id FROM {manifest.manifest_fqn(catalog, schema)} "
            "WHERE discovered_in_workspace_id IS NOT NULL"
        ).collect()
        return all(writers.same_workspace(row["workspace_id"], local) for row in seen)
    except Exception:
        return False


def _select(spark, table, columns, names):
    rows = spark.sql(f"SELECT {', '.join(columns)} FROM {table} "
                     f"WHERE full_name IN ({','.join('?' for _ in names)})", args=sorted(names)).collect()
    return [row.asDict() for row in rows]


def _sources(spark, catalog, schema, names):
    """Read the sealed actor relationships, including coexisting roles and collisions."""
    receipts = _select(spark, manifest.manifest_fqn(catalog, schema),
                       ["full_name", "operation_id", *pe.COLUMNS], names)
    _check(pe.proven(receipts, names, "actions"), "Re-profile: incomplete or stale workload publication")
    by_name = {r["full_name"]: r for r in receipts}
    units = defaultdict(list)
    for kind, table, unit_for in (
        ("compaction", compaction.compaction_sources_fqn, ex.required_freeze_unit),
        ("writer", writers.writer_sources_fqn, ex.required_writer_stop_unit),
        ("stream", streaming.streaming_plan_fqn, ex.required_stream_stop_unit),
    ):
        rows = _select(spark, table(catalog, schema), pe.DETAIL_KEYS[kind], names)
        _check(coverage._published_details_match(receipts, names, kind, rows)
               and all(coverage._valid_source(r, kind) for r in rows),
               f"Re-profile: missing, malformed or changed {kind} evidence")
        for row in rows:
            unit = unit_for(row)
            if unit:
                units[row["full_name"], unit["target_id"]].append(
                    (unit["op_kind"], row.get("actor_workspace_id")))
    return by_name, units


def _source_names(op):
    if op["op_kind"] != ex.OP_DISABLE_PO:
        return (op["full_name"],)
    ref = f'{op["catalog"]}.{op["schema"]}'
    members = op.get("po_members")
    _check(op["ledger_key"] == ex.ledger_key(ex.OP_DISABLE_PO, ref, None)
           and op.get("full_name") is None and op.get("target_id") is None
           and members and all(isinstance(n, str) and n.rpartition(".")[0] == ref for n in members),
           "Invalid schema PO identity or missing selected members")
    return members


def _digest(local, op, publication):
    fields = [local, op["ledger_key"], op.get("plan_run_id"), op.get("wave_id"), publication]
    return hashlib.sha256(json.dumps(fields, separators=(",", ":")).encode()).hexdigest()


def _decisions(spark, catalog, schema, ops, workspace_id):
    local = writers.canonical_workspace_id(workspace_id)
    _check(local, "Cannot establish the workload client's workspace")
    names = {name for op in ops for name in _source_names(op)}
    receipts, units = _sources(spark, catalog, schema, names) if names else ({}, {})
    single = any(o["op_kind"] == ex.OP_PAUSE_JOB for o in ops) and _single_workspace(
        spark, catalog, schema, local)
    decisions = {}
    for op in ops:
        kind, key = op["op_kind"], op["ledger_key"]
        _check(key not in decisions, "Duplicate workload obligation")
        if kind == ex.OP_DISABLE_PO:
            # The generator deduplicates PO across tables. One selected PO actor
            # suffices, but bind the whole selected publication to every recheck.
            members = op["po_members"]
            _check(any(role == kind for name in members for role, _ in units[name, None]),
                   f"Re-profile: no selected member has current PO attribution for {key}")
            basis = "schema"
            publication = [[name, [receipts[name][k] for k in pe.COLUMNS]] for name in members]
        else:
            name, target = op["full_name"], op["target_id"]
            roles = units[name, target]
            _check(key == ex.ledger_key(kind, name, target) and any(k == kind for k, _ in roles),
                   f"Re-profile: action no longer matches current workload evidence for {key}")
            for other, ws in roles:
                if other == ex.OP_PAUSE_JOB or (other == ex.OP_STOP_PIPELINE) != (kind == ex.OP_STOP_PIPELINE):
                    continue
                _check(writers.same_workspace(ws, local),
                       f"Foreign or unknown actor for {key}. Coordinate with the owning workspace; "
                       "a local Jobs lookup or confirmation cannot exempt it.")
            publication = [receipts[name][k] for k in pe.COLUMNS]
            basis = ("single_workspace" if single else "operator") if kind == ex.OP_PAUSE_JOB else "lineage"
        decisions[key] = dict(workspace_decision="local", workspace_id=local, basis=basis,
                              origin_digest=_digest(local, op, publication), requires_confirmation=False)
    return decisions


def freeze_origins(spark, catalog, schema, ops, *, workspace_id, confirmation, execute, logger=print):
    """Resolve the entire selection before lookup. A bulk run can carry several exact digests."""
    if not ops:
        return {}
    decisions = _decisions(spark, catalog, schema, ops, workspace_id)
    tokens = confirmation.split(";") if confirmation else []
    _check(all(re.fullmatch("[0-9a-f]{64}", token) for token in tokens),
           "confirm_maintenance_workspace requires exact preview digests separated by semicolons")
    pending = []
    for key, proof in decisions.items():
        if proof["basis"] != "operator" or (execute and proof["origin_digest"] in tokens):
            continue
        proof.update(workspace_decision="pending", requires_confirmation=True)
        pending.append(proof["origin_digest"])
        logger(f"{key}: verify that workspace {workspace_id} owns this maintenance job. "
               f"Preview digest: {proof['origin_digest']}")
    if pending:
        logger("Only after verifying each owner, supply confirm_maintenance_workspace=" + ";".join(sorted(pending)))
        _check(not execute, "Missing or stale confirm_maintenance_workspace. Preview freeze and verify ownership.")
    return decisions


def _recorded(evidence, op, expected):
    try:
        parsed = json.loads(evidence)
        return (parsed["ledger_key"] == op["ledger_key"] and parsed["origin"] == expected
                and parsed.get("target_id", op["target_id"]) == op["target_id"])
    except (KeyError, ValueError, TypeError):
        return False


def local_maintenance(spark, catalog, schema, sources, ledger, *, workspace_id, plan, wave):
    """Require current positive locality or a matching executed confirmation before Jobs GET.

    A typed deletion has no freeze row. Its audited decision authorizes a
    fresh existence probe only; absence must still be independently observed.
    """
    ops = {}
    for row in sources:
        unit = ex.required_freeze_unit(row)
        if unit and unit["op_kind"] == ex.OP_PAUSE_JOB:
            name, target = row["full_name"], unit["target_id"]
            key = ex.ledger_key(ex.OP_PAUSE_JOB, name, target)
            ops[key] = dict(full_name=name, target_id=target, op_kind=ex.OP_PAUSE_JOB,
                            ledger_key=key, plan_run_id=plan, wave_id=wave)
    if not ops:
        return set()
    decisions = _decisions(spark, catalog, schema, list(ops.values()), workspace_id)
    unresolved = {key for key, proof in decisions.items() if proof["basis"] == "operator"}
    for row in ledger:
        key = row["ledger_key"]
        if (key in unresolved and ex.verified_freeze(row, workspace_id)
                and (row["plan_run_id"], row["wave_id"]) == (plan, wave)
                and _recorded(row.get("evidence"), ops[key], decisions[key])):
            unresolved.remove(key)
    if unresolved:
        names = sorted({ops[key]["full_name"] for key in unresolved})
        rows = spark.sql(
            f"SELECT full_name, detail FROM {audit.audit_log_fqn(catalog, schema)} "
            "WHERE action = ? AND phase = ? AND plan_run_id = ? AND wave_id = ? "
            f"AND full_name IN ({','.join('?' for _ in names)})",
            args=[audit.ACTION_SKIP_DELETED_JOB, audit.PHASE_SUCCESS, plan, wave, *names]).collect()
        for row in rows:
            for key in list(unresolved):
                if row["full_name"] == ops[key]["full_name"] and _recorded(row["detail"], ops[key], decisions[key]):
                    unresolved.remove(key)
    _check(not unresolved, "Unconfirmed maintenance workspace. Preview 03c freeze for the current wave: "
           + ", ".join(sorted(unresolved)))
    return {op["target_id"] for op in ops.values()}
