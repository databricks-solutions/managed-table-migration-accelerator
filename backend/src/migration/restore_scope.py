"""Select recoverable obligations without treating a wave plan as a freeze snapshot."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from types import SimpleNamespace

from . import actions, audit, compaction, convert, coverage, executor as ex, lifecycle, manifest
from . import producer_evidence as pe, resource_claims as rc, scoping, streaming, workload_platform, writers


_STREAM = (ex.OP_STOP_PIPELINE, ex.OP_STOP_STREAM_JOB)
_IDENTITY = ("conversion_cycle_id", "uc_table_id", "operation_id")


def check_identity(workspace_id, job_id, job_run_id, *, execute):
    # Schema PO keys do not contain a workspace, but their original worker still does.
    for value in ([workspace_id, job_id, job_run_id] if execute else [workspace_id]):
        if (type(value) not in (str, int) or not str(value).isascii() or not str(value).isdigit()
                or not 0 < int(value) < 2**63 or str(int(value)) != str(value)):
            raise rc.ResourceConflict("Missing or invalid workspace / Jobs run identity")


def _utc(value):
    if not isinstance(value, datetime) or value.utcoffset() is None:
        raise rc.ResourceConflict("Missing or ambiguous conversion or workload timestamp")
    return value.astimezone(timezone.utc)


def _binding(row, name, proof):
    """A current plan alone is insufficient: the verified freeze must bracket this attempt."""
    schema_po = row["op_kind"] == ex.OP_DISABLE_PO
    if (not proof or proof.get("full_name") != name
            or not all(proof.get(k) for k in (*_IDENTITY, "plan_run_id", "wave_id"))
            or row["plan_run_id"] != proof["plan_run_id"]
            or (not schema_po and (row["full_name"] != name or row["wave_id"] != proof["wave_id"]))
            or (schema_po and name.rpartition(".")[0] != f"{row['catalog']}.{row['schema']}")
            or not _utc(row["verified_at"]) <= _utc(proof["start_time"]) <= _utc(proof["end_time"])):
        raise rc.ResourceConflict(f"Cannot match {name} to this freeze and conversion cycle")
    return {k: proof[k] for k in _IDENTITY}


def restore_bindings(row, proofs, *, exact):
    """One table per ledger key, except for a schema PO setting shared across tables."""
    if row["op_kind"] == ex.OP_DISABLE_PO:
        names = [n for n in proofs if n.rpartition(".")[0] == f"{row['catalog']}.{row['schema']}"]
    else:
        names = [row["full_name"]]
    if not names or any(n not in proofs or (exact and not proofs[n]) for n in names):
        raise rc.ResourceConflict("Missing conversion cycle for restore")
    bindings = {n: _binding(row, n, proofs[n]) for n in names if proofs[n]}
    if row["restore_started_at"] is not None:
        evidence = json.loads(row["evidence"])
        if (evidence.get("conversion_cycles") != bindings
                or any(proofs[n] and _utc(proofs[n]["end_time"]) >= _utc(row["restore_started_at"])
                       for n in names)):
            raise rc.ResourceConflict("Restore intent predates or belongs to another conversion cycle")
    return bindings


def matches_restore_cycle(row, proof):
    """Validation treats an unavailable or contradictory restart receipt as unknown."""
    try:
        return (row["restore_started_at"] is not None
                and bool(restore_bindings(row, {proof["full_name"]: proof}, exact=True)))
    except (AttributeError, KeyError, TypeError, ValueError, rc.ResourceConflict):
        return False


def exact_proofs(spark, catalog, schema, successful, converted_at):
    from . import cycles

    proofs = cycles.read_cycles(spark, catalog, schema, sorted(successful))
    for name in successful:
        proof = proofs.get(name)
        if (not proof or proof["full_name"] != name
                or _utc(proof["end_time"]) != _utc(converted_at.get(name))):
            raise rc.ResourceConflict(f"Unproven or superseded rollback cycle for {name}")
    return {name: dict(proofs[name]) for name in successful}


def claimed_proofs(spark, catalog, schema, workspace, group):
    """Resolve 06's already scoped, owned ROLLING_BACK rows, never today's wave plan."""
    from . import cycles

    rows, required = _dependents(spark, catalog, schema, group)
    held = [r for r in rows if r["state"] == audit.STATE_ROLLING_BACK]
    names = {r["full_name"] for r in held}
    owners = {r["operation_id"] for r in held}
    if not names or not required <= names or len(names) != len(held) or len(owners) != 1 or not all(owners):
        raise lifecycle.ClaimConflict("Missing or ambiguous rollback ownership")
    proofs = cycles.read_cycles(spark, catalog, schema, sorted(names))
    if proofs.keys() != names:
        raise rc.ResourceConflict("Missing conversion proof during rollback")
    for name in names:
        cycles.require_live(workspace, name, proofs[name], "EXTERNAL")
    return proofs


def rollback_targets(row, successful):
    """Only EXTERNAL-verified tables can authorize a rollback effect."""
    pair = row.get("catalog"), row.get("schema")
    name = row.get("full_name")
    if row.get("op_kind") == ex.OP_DISABLE_PO:
        names = {n for n, parts in successful.items() if parts == pair}
    else:
        names = {name} if name in successful and successful[name] == pair else set()
    if not names or not ex.valid_coverage_ledger([row]) or not ex.paired_action_key(row):
        raise lifecycle.ClaimConflict("Restore ledger key does not match a successful rollback")
    ref = name or ".".join(pair)
    if not any(row.get("action_key") == actions.action_key(pre, ref, row["target_id"])
               and ex.paired_action_key(row) == actions.action_key(post, ref, row["target_id"])
               for pre, post in actions.FREEZE_KIND_PAIRS.items()):
        raise lifecycle.ClaimConflict("Restore bracket does not match ledger target")
    return names


def obligations(spark, catalog, schema, predicate, *, successful=None, converted_at=None):
    """Select by member identity, never by the mutable plan stamp.

    Include a terminal ledger publication whose claim closeout was interrupted.
    A completed forward restore can be reversed only for the conversion it followed.
    """
    store = rc.ResourceStore(spark, catalog, schema)
    exact = successful is not None
    fqn = ex.freeze_ledger_fqn(catalog, schema)
    # Exact rollback uses the same real-work reader as other rollback consumers.
    # Also surface failed, malformed and interrupted terminal rows it excludes.
    extra = f"({predicate}) AND NOT (status <=> 'PLANNED' AND dry_run <=> true)"
    rows = []
    if exact:
        rows = ex.read_restorable_ledger_rows(spark, catalog, schema, where_predicate=predicate)
        for row in rows:
            rollback_targets(row, successful)
        extra += (" AND NOT (dry_run <=> false AND coalesce(status, '') IN "
                  "('FROZEN', 'UNFROZEN', 'FREEZE_PENDING', 'RESTORE_PENDING'))")
    rows.extend(ex.select_ledger_rows(spark, fqn, extra))
    proofs = exact_proofs(spark, catalog, schema, successful, converted_at) if exact and rows else {}
    selected = []
    for row in rows:
        status = row["status"]
        if status == ex.LEDGER_ROLLED_BACK and not exact:
            continue
        terminal = ex.LEDGER_ROLLED_BACK if exact else ex.LEDGER_UNFROZEN
        if status == terminal:
            if not row["resource_key"] or not row["restore_verified_at"]:
                selected.append(row)  # unverified legacy completion needs inspection
                continue
            claim = store.read(row["resource_key"])
            if (not claim or claim["status"] != ex.LEDGER_RESTORE_PENDING
                    or claim["operation_id"] != row["operation_id"]):
                continue
        if exact:
            names = rollback_targets(row, successful)
            if (status == ex.LEDGER_UNFROZEN and _utc(row["restore_verified_at"])
                    < min(_utc(proofs[n]["start_time"]) for n in names)):
                print(f"Skipping completed earlier restore {row['ledger_key']}")
                continue
            restore_bindings(row, proofs, exact=True)
        selected.append(row)
    return selected


def pending_keys(spark, catalog, schema, rows):
    """Report persisted pending claims even when a worker raised after publishing intent."""
    pending = (ex.LEDGER_FREEZE_PENDING, ex.LEDGER_RESTORE_PENDING)
    keys = {row["ledger_key"] for row in rows if row["status"] in pending}
    store = rc.ResourceStore(spark, catalog, schema)
    for key in {r["resource_key"] for r in rows if r["resource_key"]}:
        try:
            claim = store.read(key)
        except Exception:
            continue  # Reporting must not mask the original failure.
        if claim and claim["status"] in pending:
            keys.update(r["ledger_key"] for r in rows if r["resource_key"] == key
                        and r["operation_id"] == claim["operation_id"])
    return keys


def groups(spark, catalog, schema, rows, workspace_id, *, exact):
    """Forward follows the original claim across a replan; rollback must never widen."""
    if not ex.valid_coverage_ledger(rows):
        raise rc.ResourceConflict("Malformed or duplicate ledger obligations")
    store = rc.ResourceStore(spark, catalog, schema)
    by_resource = {}
    for row in rows:
        key = row["resource_key"]
        if not key or key != rc.resource_key(row, workspace_id):
            raise rc.ResourceConflict("Legacy or foreign workload; inspect resource identity")
        by_resource.setdefault(key, []).append(row)
    for key, group in by_resource.items():
        claim = store.read(key)
        if not claim or claim["pins"] or any(r["operation_id"] != claim["operation_id"] for r in group):
            raise rc.ResourceConflict("Missing, pinned or stale claim; inspect migration_resource_claims")
        missing = set(claim["ledger_keys"]) - {r["ledger_key"] for r in group}
        if missing and not exact:
            group.extend(ex.select_ledger_rows(spark, ex.freeze_ledger_fqn(catalog, schema),
                                               f"ledger_key IN ({','.join('?' for _ in missing)})", sorted(missing)))
        if (sorted(r["ledger_key"] for r in group) != claim["ledger_keys"]
                or any(r["resource_key"] != key or r["operation_id"] != claim["operation_id"]
                       or not r["action_id"] or not r["freeze_run_id"]
                       or (r["full_name"] and r["table_name"] != r["full_name"].rpartition(".")[2])
                       for r in group)):
            raise rc.ResourceConflict("Incomplete physical group; inspect the original claim and all ledger keys")
    # Restore schema settings first. Retirement needs effective table PO, not a
    # promise that a subsequent schema operation will eventually succeed.
    return sorted(by_resource.values(), key=lambda group: group[0]["op_kind"] != ex.OP_DISABLE_PO)


def _maintenance_only(spark, catalog, schema, names, target, workspace_id):
    # Missing/replaced detail is not a negative observation. Check the
    # published identity multisets, including verified empty inputs, before
    # accepting absence of this job from other waves.
    receipts = [r.asDict() for r in spark.sql(
        f"SELECT full_name, operation_id, {', '.join(pe.COLUMNS)} "
        f"FROM {manifest.manifest_fqn(catalog, schema)}").collect()]
    estate = {r["full_name"] for r in receipts}
    if not names <= estate or not pe.proven(receipts, estate, "actions"):
        return False
    maintained = set()
    for kind, table, unit_for in (
        ("compaction", compaction.compaction_sources_fqn, ex.required_freeze_unit),
        ("writer", writers.writer_sources_fqn, ex.required_writer_stop_unit),
        ("stream", streaming.streaming_plan_fqn, ex.required_stream_stop_unit),
    ):
        details = [r.asDict() for r in spark.sql(
            f"SELECT {', '.join(pe.DETAIL_KEYS[kind])} FROM {table(catalog, schema)}").collect()]
        if not coverage._published_details_match(receipts, estate, kind, details):
            return False
        for detail in details:
            if not coverage._valid_source(detail, kind):
                return False
            unit = unit_for(detail)
            if not unit or unit["target_id"] != target or unit["op_kind"] == ex.OP_STOP_PIPELINE:
                continue
            if kind == "compaction":
                maintained.add(detail["full_name"])
            elif writers.same_workspace(detail["actor_workspace_id"], workspace_id):
                return False
    return maintained == names


def retirement_isolated(spark, catalog, schema, group, workspace_id) -> bool:
    """Prove one local job has only the selected maintenance duties.

    The claim bounds *restore*, not the job's other duties. A different wave
    need not have frozen yet. Cross-estate evidence can veto retirement but
    never adds targets. The caller separately proves conversion and live PO.
    """
    try:
        rows = list(group)
        if not rows or not ex.valid_coverage_ledger(rows):
            return False
        first = rows[0]
        key = rc.resource_key(first, workspace_id)
        target = first["target_id"]
        if any(r["op_kind"] != ex.OP_PAUSE_JOB or r["resource_key"] != key
               or r["prior_pause_status"] != ex.PAUSE_UNPAUSED or r["dry_run"] is not False
               or r["operation_id"] != first["operation_id"] for r in rows):
            return False
        claim = rc.ResourceStore(spark, catalog, schema).read(key)
        if (not claim or claim["pins"] or claim["operation_id"] != first["operation_id"]
                or claim["restore_from"] == ex.LEDGER_UNFROZEN or claim["status"] == ex.LEDGER_ROLLED_BACK
                or claim["ledger_keys"] != sorted(r["ledger_key"] for r in rows)):
            return False

        # Even a preview or an older completed bracket can identify another
        # duty. A pipeline with the same numeric ID is not a job.
        ledger = ex.select_ledger_rows(
            spark, ex.freeze_ledger_fqn(catalog, schema),
            "resource_key = ? OR (target_id = ? AND coalesce(target_kind, '') <> 'PIPELINE')", [key, target])
        if sorted(r["ledger_key"] for r in ledger) != claim["ledger_keys"]:
            return False
        ex._validate_ledger_group(ledger)
        selected = {r["ledger_key"]: r for r in rows}
        stable = ex.LEDGER_IDENTITY_COLUMNS | {"operation_id", "resource_key", "original_json", "freeze_run_id"}
        for current in ledger:
            prior = selected[current["ledger_key"]]
            # 05b rechecks the original freeze after publishing restore intent.
            # A completed restore supplied by 08c must still match exactly.
            if (current["restore_operation_id"] != claim["restore_operation_id"]
                    or any(current[c] != prior[c] for c in stable)
                    or (prior["status"] == ex.LEDGER_UNFROZEN and current != prior)):
                return False
        ids = {r["action_key"]: r["action_id"] for r in rows}
        expected = {k for r in rows for k in (r["action_key"], ex.paired_action_key(r))}
        names = {r["full_name"] for r in rows}
        queue = spark.sql(
            "SELECT action_key, action_id, action_kind, full_name, scope, target_kind "
            f"FROM {actions.actions_fqn(catalog, schema)} WHERE target_id = ? "
            "AND coalesce(target_kind, '') NOT IN ('PIPELINE', 'SHARE', 'CLUSTER', 'SOURCE_FILE', 'TABLE')",
            args=[target]).collect()
        for action in queue:
            kind, name = action["action_kind"], action["full_name"]
            action_key = action["action_key"]
            if (action["target_kind"] != actions.TARGET_JOB or action["scope"] != actions.SCOPE_TABLE
                    or name not in names or action_key != actions.action_key(kind, name, target)
                    or not action["action_id"] or (action_key in ids and action["action_id"] != ids[action_key])):
                return False
            if kind != actions.KIND_RETIRE_MAINTENANCE_JOB:
                if action_key not in expected:
                    return False
                expected.remove(action_key)
        return not expected and _maintenance_only(spark, catalog, schema, names, target, workspace_id)
    except Exception as exc:
        print(f"Cannot prove maintenance isolation ({type(exc).__name__}); no retirement.")
        return False


def _dependents(spark, catalog, schema, group, members=()):
    """Read exactly the table dependents, or the entire schema for a PO setting."""
    first = group[0]
    po = first["op_kind"] == ex.OP_DISABLE_PO
    if po:
        args = [first["catalog"], first["schema"]]
        predicate = "catalog = ? AND schema = ?"
        required = {name for name in members if name.rpartition(".")[0] == ".".join(args)}
    else:
        required = {row["full_name"] for row in group}
        args = sorted(required)
        predicate = f"full_name IN ({','.join('?' for _ in args)})"
    fqn = manifest.manifest_fqn(catalog, schema)
    rows = spark.sql(f"SELECT full_name, catalog, schema, table_name, state, operation_id, state_revision "
                     f"FROM {fqn} WHERE {predicate}", args=args).collect()
    return rows, required


def table_snapshot(spark, catalog, schema, group, *, members=(), successful=None, owner=None):
    """Hold dependent state stable across the effect, including 06's original cycle identity."""
    rows, required = _dependents(spark, catalog, schema, group, members)
    snapshot = {}
    for row in rows:
        name = row["full_name"]
        state = row["state"]
        parts = row["catalog"], row["schema"], row["table_name"]
        if not all(parts) or name != manifest.plain_full_name(*parts) or name in snapshot:
            raise rc.ResourceConflict("Duplicate or ambiguous manifest identity")
        if successful is not None and name in successful:
            if not owner or row["operation_id"] != owner or state != audit.STATE_ROLLING_BACK:
                raise lifecycle.ClaimConflict("Lost rollback ownership")
        elif (row["operation_id"] is not None or state not in audit._TRANSITIONS
              or state in (audit.STATE_CONVERTING, audit.STATE_ROLLING_BACK)):
            raise rc.ResourceConflict(f"Dependent table {name} has an active or ambiguous operation")
        snapshot[name] = state, row["state_revision"]
    if not snapshot or not required <= snapshot.keys():
        raise rc.ResourceConflict("Missing dependent manifest identity")
    if successful is not None:
        from . import cycles

        names = snapshot.keys() & successful.keys()
        proofs = cycles.read_cycles(spark, catalog, schema, sorted(names))
        if not names or proofs.keys() != names:
            raise rc.ResourceConflict("Lost conversion evidence for a rollback dependent")
        for name in names:
            snapshot[name] = (*snapshot[name], dict(proofs[name]))
    return snapshot


def _refusal_detail(event):
    """An explicit unknown or contradictory marker must never fall back to legacy prose."""
    raw = event["detail"] or ""
    detail = json.loads(raw) if raw.lstrip().startswith("{") else {"message": raw}
    if detail.keys() & {"dispatched", "gate", "blockers"} and detail.get("dispatched") is not False:
        return None
    if not isinstance(detail.get("message"), str) or detail["message"].startswith("Already MANAGED"):
        return None
    if "blockers" in detail:
        blockers = detail["blockers"]
        if (not isinstance(blockers, list) or not blockers or "already_managed_at_dispatch" in blockers
                or not all(isinstance(b, str) and b.strip() for b in blockers)):
            return None
    return detail


def _pre_intent_skip(event, table_id):
    """04 either skipped before intent or refused the whole wave before claiming."""
    if (event["action"] != audit.ACTION_CONVERT or event["phase"] != audit.PHASE_SKIPPED
            or any(event[k] is not None for k in ("sql_command", "conversion_cycle_id"))
            or event["from_state"] not in (None, audit.STATE_DRY_RUN_OK)
            or event["to_state"] not in (None, audit.STATE_DRY_RUN_OK, audit.STATE_BLOCKED)):
        return False
    detail = _refusal_detail(event)
    if not detail or (event.get("error_message") or "").startswith("Original object or Delta snapshot unproven:"):
        return False
    marked = detail.get("dispatched") is False
    if event["start_time"] is None and event["end_time"] is None:
        if not marked:
            return event["uc_table_id"] is None
        if event["uc_table_id"] is not None:
            return event["uc_table_id"] == table_id
        return bool(detail.get("blockers")) and "conversion_evidence_unavailable" not in detail["blockers"]
    # _refusal stamps both boundaries with the same evaluation instant. A
    # timestamped SKIPPED alone is not proof that nothing was dispatched.
    if (event["operation_id"] is not None or event["uc_table_id"] is not None
            or event["from_state"] != audit.STATE_DRY_RUN_OK or event["to_state"] is not None
            or not event["plan_run_id"] or not event["wave_id"] or event["start_time"] != event["end_time"]):
        return False
    if marked:
        return isinstance(detail.get("gate"), str) and bool(detail["gate"].strip())
    gate, _, reason = detail["message"].partition(": ")
    return bool(gate) and reason.startswith(f"refusing wave {event['wave_id']} plan={event['plan_run_id']}: ")


def _refused_intent(row, events):
    """Return only a released 04 attempt whose worker explicitly refused before dispatch."""
    if (row["state"] != audit.STATE_BLOCKED or len(events) != 2
            or {e["phase"] for e in events} != {audit.PHASE_STARTED, audit.PHASE_SKIPPED}):
        return None
    intent, skipped = sorted(events, key=lambda event: event["phase"] != audit.PHASE_STARTED)
    match = (*_IDENTITY, "plan_run_id", "wave_id", "runtime_version", "sql_command", "job_id", "job_run_id")
    snapshot = ("pre_convert_version", "pre_convert_num_files", "pre_convert_size_bytes")
    detail = _refusal_detail(skipped)
    if not detail:
        return None
    message, _, blockers = detail["message"].partition(": ")
    if detail.get("dispatched") is False:
        if not detail.get("blockers"):
            return None
    elif message != "Not dispatched" or not blockers.strip():
        return None
    target = manifest.make_full_name(*row["full_name"].split("."))
    if (any(e["action"] != audit.ACTION_CONVERT for e in events)
            or not all(isinstance(intent[k], str) and intent[k].strip() and intent[k] == skipped[k] for k in match)
            or not intent["operation_id"].startswith("convert:")
            or row["conversion_cycle_id"] != intent["conversion_cycle_id"]
            or row["last_operation_id"] != intent["operation_id"]
            or intent["sql_command"] not in {convert.build_convert_command(target, flag) for flag in (False, True)}
            or not all(type(intent[k]) is int and intent[k] >= 0 for k in snapshot)
            or (intent["from_state"], intent["to_state"]) != (audit.STATE_DRY_RUN_OK, audit.STATE_CONVERTING)
            or (skipped["from_state"], skipped["to_state"]) != (audit.STATE_CONVERTING, audit.STATE_BLOCKED)
            or "already_managed_at_dispatch" in blockers
            or intent["end_time"] is not None
            or not _utc(intent["start_time"]) <= _utc(skipped["start_time"]) <= _utc(skipped["end_time"])):
        return None
    return dict(intent, end_time=skipped["end_time"])


def _require_abort(spark, catalog, schema, workspace, group, snapshot, names):
    from .cycles import live_identity, read_events

    rows = spark.sql(
        f"SELECT full_name, state, state_revision, operation_id, last_operation_id, conversion_cycle_id "
        f"FROM {manifest.manifest_fqn(catalog, schema)} WHERE full_name IN ({','.join('?' for _ in names)})",
        args=names).collect()
    history = {n: [] for n in names}
    if sorted(row["full_name"] for row in rows) != sorted(names):
        raise rc.ResourceConflict("Missing or duplicate abort manifest evidence")
    for event in read_events(spark, catalog, schema, names):
        history[event["full_name"]].append(event)
    for row in rows:
        name = row["full_name"]
        if row["operation_id"] is not None or (row["state"], row["state_revision"]) != snapshot[name]:
            raise rc.ResourceConflict("Abort manifest changed while inspecting conversion evidence")
        table_id = live_identity(workspace, name, "EXTERNAL")
        owner = row["last_operation_id"]
        attempts = [e for e in history[name] if not _pre_intent_skip(e, table_id)
                    or (row["conversion_cycle_id"] is not None and e["operation_id"] == owner)]
        if row["conversion_cycle_id"] is None and not attempts:
            # A never-launched table can have no conversion rows. A BLOCKED
            # result or a released convert owner needs positive refusal evidence.
            if (owner or "").startswith("convert:"):
                if sum(e["operation_id"] == owner for e in history[name]) == 1:
                    continue
            elif row["state"] != audit.STATE_BLOCKED or history[name]:
                continue
        refused = _refused_intent(row, attempts)
        if not refused or refused["uc_table_id"] != table_id:
            raise rc.ResourceConflict(f"Conversion may have started for {name}; inspect before abort recovery")
        for ledger in group:
            if ledger["full_name"] == name or ledger["op_kind"] == ex.OP_DISABLE_PO:
                _binding(ledger, name, refused)


def forward_proofs(spark, catalog, schema, workspace, group, snapshot):
    """An absent proof is not evidence of a refused launch. Check the abort path separately."""
    from . import cycles

    current = cycles.read_cycles(spark, catalog, schema, sorted(snapshot))
    proofs = {}
    unstarted = []
    first = group[0]
    for name, (state, _) in snapshot.items():
        proof = current.get(name)
        if state in actions.MIGRATED_STATES:
            if state == audit.STATE_CONVERTED_EXTERNAL or not proof or proof["full_name"] != name:
                raise rc.ResourceConflict(f"Unproven conversion for {name}; inspect before restore")
            if (first["op_kind"] == ex.OP_DISABLE_PO and first["verified_at"] is not None
                    and _utc(proof["end_time"]) < _utc(first["verified_at"])):
                # An older migration in the same schema did not use this PO bracket.
                proofs[name] = None
                continue
            cycles.require_live(workspace, name, proof, "MANAGED")
            proofs[name] = dict(proof)
        else:
            if proof or state in (audit.STATE_DROPPED, audit.STATE_ROLLED_BACK):
                raise rc.ResourceConflict(f"Ambiguous conversion for {name}; inspect before restore")
            unstarted.append(name)
            proofs[name] = None
    if unstarted:
        _require_abort(spark, catalog, schema, workspace, group, snapshot, unstarted)
    for row in group:
        restore_bindings(row, proofs, exact=False)
    return proofs


def require_quiescent(spark, catalog, schema, workspace, successful, converted_at, *, reviewed_proofs=None):
    """Read-only pre-reversal gate. Return the complete physical selection for dispatch fencing.

    A worker rechecks the same workloads against the reviewed bindings. Its caller
    verifies the table claims and re-reads live conversion proof for the dispatch
    target only: other workers can already have verified EXTERNAL.
    """
    from . import cycles
    from .workload_recovery import Workloads

    if not successful:
        return {}
    predicate = scoping.wave_member_predicate(successful, sorted(set(successful.values())))
    # Do not apply exact restore's historical skip here: an older restart
    # is not authority to reverse while that same stream is still running.
    rows = ex.select_ledger_rows(spark, ex.freeze_ledger_fqn(catalog, schema),
                                 f"({predicate}) AND NOT (status <=> 'PLANNED' AND dry_run <=> true)")
    if not ex.valid_coverage_ledger(rows):
        raise rc.ResourceConflict("Malformed or duplicate workload obligations before rollback")
    if not rows:
        return {}
    workspace_id = workspace.get_workspace_id()
    check_identity(workspace_id, None, None, execute=False)
    worker = Workloads(spark, workspace, catalog, schema, workspace_id=workspace_id, operator=None)
    proofs = reviewed_proofs
    if proofs is None:
        proofs = exact_proofs(spark, catalog, schema, successful, converted_at)
    if proofs.keys() != successful.keys():
        raise rc.ResourceConflict("Rollback workload scope differs from reviewed conversions")
    for row in rows:
        rollback_targets(row, successful)
    selection = {}
    for group in groups(spark, catalog, schema, rows, workspace_id, exact=True):
        first = group[0]
        claim = worker.store.read(first["resource_key"])
        worker._check_selection(claim, group)
        if (first["status"] not in (ex.LEDGER_FROZEN, ex.LEDGER_UNFROZEN)
                or claim["status"] != first["status"]):
            raise rc.ResourceConflict("Resolve pending workload obligations before rollback")
        ex._validate_ledger_group(group)
        for row in group:
            restore_bindings(row, proofs, exact=True)
        if first["status"] == ex.LEDGER_UNFROZEN and any(r["op_kind"] in _STREAM for r in group):
            worker._forward_restart(group)
        original = json.loads(first["original_json"])
        if workload_platform.verify_frozen(spark, workspace, group, original) is not True:
            raise rc.ResourceConflict(
                f"Manually stop {first['resource_key']} and pause launch settings before rollback; "
                "preserve the checkpoint and verify quiescence")
        worker._check_selection(claim, group)
        worker.store.verify(claim)
        selection[first["resource_key"]] = (claim, {r["ledger_key"]: r for r in group})
    if reviewed_proofs is None:
        if exact_proofs(spark, catalog, schema, successful, converted_at) != proofs:
            raise rc.ResourceConflict("Conversion changed while verifying workload quiescence")
        for name in sorted(successful):
            cycles.require_live(workspace, name, proofs[name], "MANAGED")
    return selection


def pending_guard(worker, selected):
    """Bind subsequent writes to the worker's just-published pending intent.

    The worker invokes before_effect once, then may read live state and make
    multiple writes. Reuse its full selection check, including legacy siblings,
    without treating a different pending operation as our own.
    """
    key = selected[0]["resource_key"]
    claim = worker.store.read(key)
    pending = worker._current(key, selected)
    before = {r["ledger_key"]: r for r in selected}
    stable = ex.LEDGER_IDENTITY_COLUMNS | {
        "operation_id", "resource_key", "original_json", "freeze_run_id", "plan_run_id", "wave_id",
    }
    if (not claim or claim["status"] != ex.LEDGER_RESTORE_PENDING
            or claim["ledger_keys"] != sorted(before)
            or sorted(r["ledger_key"] for r in pending) != sorted(before)
            or any(r["status"] != ex.LEDGER_RESTORE_PENDING or r["restart_id"] is not None
                   or any(r[k] != before[r["ledger_key"]][k] for k in stable) for r in pending)):
        raise lifecycle.ClaimConflict("Restore intent does not match selected workload")

    def verify():
        # Keep the pre-dispatch snapshot. Only the worker knows its exact
        # checkpoint (including updated_at) for this restore_operation_id.
        worker._check_selection(claim, pending)
        worker.store.verify(claim)

    return verify


class RollbackSpark:
    """Fence schema PO writes after the last live schema read."""

    def __init__(self, spark, verify):
        self._spark = spark
        self._verify = verify

    def __getattr__(self, name):
        return getattr(self._spark, name)

    def sql(self, statement, *args, **kwargs):
        if statement.lstrip().upper().startswith("ALTER SCHEMA"):
            self._verify()
        return self._spark.sql(statement, *args, **kwargs)


class RollbackWorkspace:
    """Recheck H1 and H3 between the worker's run-now and trigger-update POSTs."""

    def __init__(self, workspace, verify):
        self._workspace = workspace
        self._verify = verify
        if getattr(workspace, "api_client", None) is not None:
            self.api_client = SimpleNamespace(do=self._request)

    def __getattr__(self, name):
        return getattr(self._workspace, name)

    def _request(self, method, *args, **kwargs):
        if method == "POST":
            self._verify()
        return self._workspace.api_client.do(method, *args, **kwargs)
