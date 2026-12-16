"""Validate one conductor observation before ranking any part of it.

The joined inventory is the denominator. The two views are independent cross-checks,
not a way to manufacture missing members, and a queue is not a restore receipt.
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from datetime import datetime

from . import actions, audit, conductor as cd, cycles, executor as ex, lineage, resource_claims as rc, restore_scope, verifier


_FINISHED = {"VALIDATED", "CLEANED", "CONVERTED_EXTERNAL"}
_COUNTS = ("dry_run_ok", "converting", "converted", "converted_external", "validated",
           "cleaned", "blocked", "rolled_back", "dropped")
_OPEN = ("open_pre_convert", "open_pre_convert_auto", "open_pre_convert_manual", "open_pre_convert_lease_unverified",
         "open_post_convert", "open_post_convert_holding", "open_compat", "open_reshare",
         "open_lease", "deferred_post_convert")


def unknown(reason="INCOMPLETE_EVIDENCE"):
    return dict(plan_run_id=None, waves=[], progress=[], members={}, extras={}, held={},
                estate=dict(cd.summarize_estate([]), evidence_complete=False, extra_reasons=[reason]))


def _require(ok):
    if not ok:
        raise ValueError("Incomplete or stale recommendation evidence")


def _text(value):
    return isinstance(value, str) and value and value.strip() == value


def _count(value):
    return type(value) is int and value >= 0


def _check_counts(row, members, *, wave=False):
    counts = Counter(m["state"].lower() for m in members)
    total = len(members) - counts["dropped"]
    migrated = sum(counts[k] for k in ("converted", "validated", "cleaned", "converted_external"))
    required = {k: counts[k] for k in _COUNTS}
    required.update(total_tables=total, remaining_tables=total - migrated)
    if not wave:
        required.update(migrated_tables=migrated)
    _require(all(_count(row[k]) and row[k] == n for k, n in required.items()))


def _check_wave(wave, members):
    _check_counts(wave, members, wave=True)
    _require(all(_count(wave[k]) for k in _OPEN))
    _require(wave["open_compat"] + wave["open_reshare"] <= wave["open_post_convert_holding"]
             <= wave["open_post_convert"])
    _require(wave["open_pre_convert_auto"] + wave["open_pre_convert_manual"]
             + wave["open_pre_convert_lease_unverified"] <= wave["open_pre_convert"])
    _require(wave["deferred_post_convert"] == sum(m["valid_deferrals"] for m in members))
    first = members[0]
    _require(wave.get("group_key", first["group_key"]) == first["group_key"])
    wave["group_key"] = first["group_key"]
    _require(wave["plan_stale"] is False and _count(wave["wave_order"]))
    for m in members:
        _require(all(m[k] == wave[k] for k in ("plan_run_id", "wave_id", "wave_order", "bucket", "group_key")))
        _require(_count(m["planned_table_count"]) and m["planned_table_count"] == len(members)
                 and m["wave_seq_in_group"] == first["wave_seq_in_group"]
                 and m["wave_count_in_group"] == first["wave_count_in_group"])
    done = cd.is_fully_migrated(wave)
    needs_optimize = done and any(m["optimize_run_at"] is None for m in members if m["state"] != "DROPPED")
    _require(wave["fully_migrated"] is done and wave["optimize_pending"] is needs_optimize)
    # Match the ordered wave_status CASE. A valid state label with stale counts is still stale.
    if done or not wave["total_tables"]:
        expected = "AWAITING_ACTIONS" if needs_optimize or wave["open_post_convert_holding"] else "DONE"
    elif wave["rolled_back"] == wave["total_tables"]:
        expected = "ROLLED_BACK"
    elif wave["blocked"] and not (wave["converting"] or wave["converted"] or wave["converted_external"]):
        expected = "BLOCKED"
    elif cd.wave_started(wave):
        expected = "IN_PROGRESS"
    elif wave["dry_run_ok"]:
        expected = "AWAITING_ACTIONS" if wave["open_pre_convert"] else "READY"
    else:
        expected = "PLANNED"
    _require(wave["wave_state"] == expected)
    wave["rolling_back"] = sum(m["state"] == "ROLLING_BACK" for m in members)
    wave["claimed"] = sum(m["operation_id"] is not None for m in members)


def _index(inventory, progress, waves):
    by_name, by_wave, by_schema = {}, defaultdict(list), defaultdict(list)
    seen_names = set()
    for m in inventory:
        name = m["full_name"]
        _require(_text(name) and len(name.split(".")) == 3 and all(map(_text, name.split(".")))
                 and name.split(".") == [m["catalog"], m["schema"], m["table_name"]]
                 and name.lower() not in seen_names and m["state"] in audit._TRANSITIONS
                 and m["eligibility"] in ("ELIGIBLE", "BLOCKED", "NEEDS_REVIEW")
                 and _count(m["deferred_count"]) and m["deferred_count"] == m["valid_deferrals"]
                 and (m["state"] != "CONVERTED" or _text(m["conversion_cycle_id"]))
                 and (m["state_revision"] is None or _count(m["state_revision"])))
        seen_names.add(name.lower())
        by_name[name] = m
        if m["planned_name"] is None:
            _require(m["wave_id"] is m["plan_run_id"] is None)
            continue
        _require(m["planned_name"] == name and m["planned_catalog"] == m["catalog"]
                 and m["planned_schema"] == m["schema"]
                 and m["group_key"] in (m["catalog"], name.rpartition(".")[0])
                 and _count(m["wave_order"]) and _count(m["wave_seq_in_group"])
                 and _count(m["wave_count_in_group"])
                 and m["has_streaming"] is (m["bucket"] == "streaming"))
        if m["state"] != "DROPPED":
            _require(not lineage.live_flags_outrank_bucket(
                m["bucket"], has_streaming_writer=m["has_streaming_writer"],
                needs_compatibility_mode=m["needs_compatibility_mode"], is_delta_shared=m["is_delta_shared"]))
            _require(m["eligibility"] == "ELIGIBLE" or m["state"] in _FINISHED | {"BLOCKED", "ROLLED_BACK"})
        by_wave[m["wave_id"]].append(m)
        by_schema[(m["catalog"], m["schema"])].append(m)
    _require(len(progress) == len(by_schema) and {(p["catalog"], p["schema"]) for p in progress} == by_schema.keys())
    for p in progress:
        _check_counts(p, by_schema[(p["catalog"], p["schema"])])
    _require(len(waves) == len(by_wave) and {w["wave_id"] for w in waves} == by_wave.keys())
    chunks = defaultdict(list)
    for w in waves:
        members = by_wave[w["wave_id"]]
        _check_wave(w, members)
        chunks[(w["group_key"], w["bucket"])].append(members[0])
    for group in chunks.values():
        _require(all(m["wave_count_in_group"] == len(group) for m in group)
                 and sorted(m["wave_seq_in_group"] for m in group) == list(range(1, len(group) + 1)))
    _require(cd.valid_wave_set(waves) and sorted(w["wave_order"] for w in waves) == list(range(len(waves))))
    return by_name, by_wave


def _verified_group(group, claim):
    """Unconfirmed physical writes are inspection work even when the queue is empty."""
    try:
        ex._validate_ledger_group(group)
        first = group[0]
        return (claim and not claim["pins"]
                and claim["ledger_keys"] == sorted(r["ledger_key"] for r in group)
                and all(first.get(k) == claim[k] for k in ("status", "operation_id", "restore_operation_id")))
    except (KeyError, ValueError, TypeError):
        return False


def _restored(row, proof):
    if row["status"] not in ("UNFROZEN", "ROLLED_BACK"):
        return False
    if row["scope"] == "TABLE" and proof and (
            row["status"] != "UNFROZEN" or not restore_scope.matches_restore_cycle(row, proof)):
        return False
    return (row["verified_at"] <= row["restore_started_at"] <= row["restore_verified_at"]
            and (row["op_kind"] not in (ex.OP_STOP_PIPELINE, ex.OP_STOP_STREAM_JOB) or _text(row["restart_id"])))


def _success(event):
    return (_text(event.get("audit_id")) and event.get("audit_id_count", 1) == 1
            and _text(event.get("operator")) and event["phase"] == audit.PHASE_SUCCESS
            and not event.get("has_error") and not event.get("in_future"))


def _deferred(action, events):
    """A deliberate reader decision may predate conversion. Regeneration changes updated_at."""
    prefix = action["action_key"] + ": "
    resolution = action["resolution"] or ""
    decisions = [e for e in events if e["action"] in (audit.ACTION_DEFER_ACTION, audit.ACTION_REOPEN_ACTION)
                 and (e["detail"] or "").startswith(prefix)]
    if (not decisions or not all(_count(e.get("created_us")) for e in decisions)
            or not resolution.startswith("deferred: ") or not _text(resolution.removeprefix("deferred: "))):
        return False
    latest = max(e["created_us"] for e in decisions)
    matches = [e for e in decisions if e["created_us"] == latest]
    return (len(matches) == 1 and _success(matches[0]) and matches[0]["action"] == audit.ACTION_DEFER_ACTION
            and matches[0]["detail"] == prefix + resolution)


def _verified_finish(action, events, proof):
    """08 records one audit per share at one instant; even SUCCESS may be unverified."""
    kind = action["action_kind"]
    share = kind == actions.KIND_RESHARE_D2D
    expected = audit.ACTION_RESHARE if share else audit.ACTION_ENABLE_COMPAT
    attempts = [e for e in events if e["action"] == expected and e["phase"] != audit.PHASE_SKIPPED]
    if (not attempts or not proof or not proof.get("end_time") or not _text(action["completed_by"])
            or not all(_count(e.get("end_us")) for e in attempts)
            or action["resolution"] != verifier.resolve_action(kind, True)[1]):
        return False
    latest = max(e["end_us"] for e in attempts)
    # set_action_progress persists whole seconds; the audit preserves the exact UTC instant.
    verified_at = cycles.instant(latest)
    if (not verified_at or verified_at <= proof["end_time"]
            or action["completed_us"] != latest - latest % 1_000_000):
        return False
    receipts = [e for e in attempts if e["end_us"] == latest]
    if len({e["audit_id"] for e in receipts}) != len(receipts) or (not share and len(receipts) != 1):
        return False
    shares = set()
    for e in receipts:
        if (not _success(e) or e["created_us"] != latest
                or e["operator"] != action["completed_by"]
                or any(e.get(k) is not None and e[k] != proof.get(k)
                       for k in ("conversion_cycle_id", "uc_table_id", "plan_run_id", "wave_id"))):
            return False
        detail = e["detail"] or ""
        if share:
            match = re.fullmatch(r"re-shared to (.+) verified=True :: present_in_share=True after re-add to \1", detail)
            if not match or not _text(match[1]) or match[1] in shares:
                return False
            shares.add(match[1])
        else:
            match = re.fullmatch(r"Compatibility Mode enabled verified=True :: enabledFormats='([^']+)'", detail)
            if not match or "compatibility" not in {s.strip().lower() for s in match[1].split(",")}:
                return False
    return True


def _finish_accounted_for(m, proof, kind):
    """Check only explicit post-conversion obligations. Never infer one from the bucket."""
    share = kind == actions.KIND_RESHARE_D2D
    queue = [a for a in m.get("finish_actions") or [] if a["action_kind"] == kind]
    if len(queue) != 1:
        return False
    a = queue[0]
    if (a["action_key"] != actions.action_key(kind, m["full_name"], None)
            or a["scope"] != actions.SCOPE_TABLE or a["phase"] != actions.PHASE_POST_CONVERT
            or a["target_kind"] != (actions.TARGET_SHARE if share else actions.TARGET_TABLE)
            or a["target_id"] is not None):
        return False
    if a["status"] in (actions.STATUS_OPEN, actions.STATUS_IN_PROGRESS):
        return True  # the wave must also account for every open action below
    events = m.get("finish_events") or []
    if a["status"] == actions.STATUS_DEFERRED:
        return m["valid_deferrals"] > 0 and _deferred(a, events)
    return a["status"] == actions.STATUS_DONE and _verified_finish(a, events, proof)


def _workloads(by_name, ledger, streams, proofs, claims):
    """Index pending and manual obligations by current identity, never by a recycled wave id."""
    _require(ex.valid_coverage_ledger(ledger))
    by_table, groups = defaultdict(list), defaultdict(list)
    pending, inspect = set(), set()
    by_schema = defaultdict(list)
    for name in by_name:
        by_schema[name.rpartition(".")[0]].append(name)
    for row in ledger:
        if not row["dry_run"]:
            groups[row.get("resource_key")].append(row)
    owners = {}
    for claim in claims:
        key = claim["resource_key"]
        if key == rc._REGISTRAR:
            continue
        rc._validate_record(claim)
        _require(key not in owners and (key in groups or claim["status"] in ("UNFROZEN", "ROLLED_BACK")))
        owners[key] = claim
    verified = {key for key, group in groups.items() if _verified_group(group, owners.get(key))}
    for row in ledger:
        if row["dry_run"]:
            continue
        targets = ([row["full_name"]] if row["scope"] == "TABLE"
                   else by_schema[f"{row['catalog']}.{row['schema']}"])
        trusted = row.get("resource_key") in verified
        restored = trusted and _restored(row, proofs.get(row.get("full_name")))
        frozen = trusted and ex.verified_freeze(row)
        _require(restored or (targets and all(n in by_name for n in targets)))
        for name in targets:
            if row["scope"] == "TABLE":
                by_table[name].append(row)
            if not restored and (not frozen or by_name[name]["state"] not in ("DRY_RUN_OK", "ELIGIBLE", "ASSESSED")):
                pending.add(name)
                if not frozen:
                    inspect.add(name)
    for name, m in by_name.items():
        if m["state"] not in _FINISHED:
            continue
        proof = proofs.get(name)
        if m["state"] == "CONVERTED_EXTERNAL":
            _require(m["table_type"] == "MANAGED")
        else:
            _require(proof and proof["full_name"] == name and _text(m["conversion_cycle_id"])
                     and proof["conversion_cycle_id"] == m["conversion_cycle_id"]
                     and _text(m["validation_operation_id"]) and m["validation_failed"] is False
                     and all(_count(m[k]) and m[k] == 1 for k in (
                         "validation_cycles", "validation_verdicts", "validation_successes"))
                     and m["validation_uc_id"] == proof["uc_table_id"]
                     and m["validation_conversion_op"] == proof["operation_id"])
        pairs = actions.stream_restart_obligations(m, streams.get(name, []), by_table[name])
        _require(pairs is not None)
        if m["has_streaming"] and not pairs:
            pending.add(name)
            inspect.add(name)
        for stream, receipt in pairs:
            if not receipt or not proof:
                pending.add(name)
                inspect.add(name)
            elif receipt["status"] == "UNFROZEN" and not (
                    actions.verified_local_restore(receipt, stream["actor_workspace_id"],
                                                   conversion_end=proof["end_time"],
                                                   group=groups[receipt["resource_key"]])):
                pending.add(name)
                inspect.add(name)
    return pending, inspect


def snapshot(*, inventory, progress, waves, profiles, ledger, streams, proofs, claims=()):
    """Construct a whole-estate recommendation input, or an explicit unknown on any bad join."""
    try:
        _require(all(x is not None for x in (inventory, progress, waves, profiles, ledger, streams, proofs)))
        waves = [dict(w) for w in waves]
        progress = [dict(p) for p in progress]
        by_name, members = _index(inventory, progress, waves)
        pending, inspect = _workloads(by_name, ledger, streams, proofs, claims)
        by_id = {w["wave_id"]: w for w in waves}
        missing = defaultdict(set)
        for wid, rows in members.items():
            w = by_id[wid]
            w["pending_restore"] = sum(m["full_name"] in pending for m in rows)
            w["manual_restart"] = sum(m["full_name"] in inspect for m in rows)
            for signal, kind, reason in (("is_delta_shared", actions.KIND_RESHARE_D2D, "RESHARE"),
                                         ("needs_compatibility_mode", actions.KIND_ENABLE_COMPAT, "COMPAT")):
                required = [m for m in rows if m["state"] in _FINISHED and m[signal] is True]
                open_count = sum(1 for m in required for a in m.get("finish_actions") or []
                                 if a["action_kind"] == kind and a["status"] in (actions.STATUS_OPEN, actions.STATUS_IN_PROGRESS))
                if (open_count > w["open_" + reason.lower()]
                        or any(not _finish_accounted_for(m, proofs.get(m["full_name"]), kind) for m in required)):
                    missing[w["group_key"]].add(reason)
        keys = {w["group_key"] for w in waves}
        extras, held = {}, {}
        unfinished = set()
        for name, m in by_name.items():
            wave = by_id.get(m["wave_id"])
            schema = name.rpartition(".")[0]
            if wave and (wave["group_key"] in missing or cd.post_convert_step(wave) or cd.needs_inspection(wave)):
                unfinished.add(schema)
            if m["state"] == "DROPPED" and name not in pending:
                continue
            key = m["group_key"] if wave else (m["catalog"] if schema not in keys and m["catalog"] in keys else schema)
            exts = extras.setdefault(key, dict(discovered_tables=0, ineligible_tables=0,
                                               unplanned_tables=0, extra_reasons=set()))
            exts["discovered_tables"] += int(m["state"] != "DROPPED")
            if wave:
                exts["extra_reasons"].update(missing.get(key, ()))
                continue
            if name in pending:
                exts["extra_reasons"].add("PENDING_RESTART")
            if m["operation_id"] is not None or m["state"] in ("CONVERTING", "ROLLING_BACK"):
                exts["extra_reasons"].add("RECOVERY")
            if m["state"] == "ROLLED_BACK":
                exts["extra_reasons"].add("ROLLED_BACK")
            if m["state"] == "CONVERTED":
                exts["extra_reasons"].add("VALIDATION")
            # Outside the plan there is no wave_action_status to prove finish work is clear.
            _require(m["state"] not in _FINISHED)
            if m["state"] == "BLOCKED" or m["eligibility"] != "ELIGIBLE":
                blocked = m["state"] == "BLOCKED" or m["eligibility"] == "BLOCKED"
                if blocked:
                    exts["extra_reasons"].add("BLOCKED")
                h = held.setdefault(key, {"blocked": 0, "review": 0})
                h["blocked" if blocked else "review"] += 1
                exts["ineligible_tables"] += 1
            elif m["state"] != "DROPPED":
                exts["unplanned_tables"] += 1
        for p in progress:
            p["pending_finish"] = f"{p['catalog']}.{p['schema']}" in unfinished
        for e in extras.values():
            e["recovery"] = bool(e["extra_reasons"] - {"BLOCKED"})
        reasons = set().union(*(e["extra_reasons"] for e in extras.values()))
        estate = cd.summarize_estate(
            progress, discovered_tables=sum(e["discovered_tables"] for e in extras.values()),
            ineligible_tables=sum(e["ineligible_tables"] for e in extras.values()),
            open_pre_convert=sum(w["open_pre_convert"] for w in waves))
        estate.update(evidence_complete=not missing, extra_reasons=reasons,
                      recovery=any(e["recovery"] for e in extras.values()),
                      unplanned_tables=sum(e["unplanned_tables"] for e in extras.values()))
        if not estate["discovered_tables"] and not inventory and profiles:
            _require(len(profiles) == 1)
            p = profiles[0]
            _require(_text(p["run_id"]) and isinstance(p["started_at"], datetime)
                     and isinstance(p["finished_at"], datetime) and p["started_at"] <= p["finished_at"]
                     and _count(p["tables_discovered"]) and p["tables_discovered"] == 0
                     and p["system_information_schema_ok"] is True)
        estate["assessed_empty"] = not estate["discovered_tables"] and bool(inventory or profiles)
        return dict(estate=estate, waves=waves, progress=progress, members=dict(members),
                    plan_run_id=waves[0]["plan_run_id"] if waves else None, extras=extras, held=held)
    except (AttributeError, TypeError, KeyError, IndexError, ValueError, OverflowError):
        return unknown()
