"""Exercise the reviewed rollback scope and abort path on the local workload store."""
from contextlib import nullcontext
from datetime import timedelta
import json
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest

from migration import audit, convert, cycles, rollback_guard as rg, restore_scope as rs, workload_recovery as wr
from .test_operation_dispatch import driver  # noqa: F401
from .test_workload_recovery import MAINT, OTHER, STREAM, WRITER, local  # noqa: F401
from .test_workload_restore_edges import NOW, REF, edge  # noqa: F401


def _guard(edge, monkeypatch, names):
    rows = [dict(row) for row in edge.db.db.execute("SELECT * FROM table_manifest") if row["full_name"] in names]
    impact = dict(complete=True, recovery_digest="review", members=[
        dict(row, proof=dict(edge.proofs[row["full_name"]]), disposition="ELIGIBLE",
             uc_table_id=edge.proofs[row["full_name"]]["uc_table_id"]) for row in rows])
    monkeypatch.setattr(rg.rollback_impact, "read_impact", Mock(return_value=impact))
    monkeypatch.setattr(rg.convert, "verify_managed", Mock(return_value=True))
    monkeypatch.setattr(cycles, "read_cycles", Mock(side_effect=lambda *a: {n: edge.proofs[n] for n in a[-1]}))
    edge.live.side_effect = cycles.require_live
    external = set()
    edge.ws.tables.get = lambda full_name: NS(
        full_name=full_name, table_id=edge.proofs[full_name]["uc_table_id"],
        table_type="EXTERNAL" if full_name in external else "MANAGED")
    guard = rg.RollbackGuard(edge.db, "c", "s", edge.ws, selector=rg.selector(plan_run_id="old", wave_id="wave"),
                             impact=impact, now=lambda: NOW, actor="runner", operator="reviewer",
                             job_id="11", run_id="12", workspace_id="7")
    guard._authority = Mock()
    return guard, rows, external


@pytest.mark.parametrize("ops", [(MAINT, OTHER), (MAINT, WRITER), (STREAM, WRITER)])
def test_partial_physical_group_refused_before_claim(edge, monkeypatch, ops):
    edge.freeze(*ops)
    guard, rows, _ = _guard(edge, monkeypatch, [ops[0]["full_name"]])
    with pytest.raises(RuntimeError, match="Incomplete physical group"):
        guard.before_claim(rows)
    assert not edge.ws.jobs.effects


@pytest.mark.parametrize("ops", [(MAINT, OTHER), (STREAM, WRITER)])
@pytest.mark.parametrize("drift", [None, "owner", "cycle", "active", "resource", "vanished"])
def test_second_dispatch_after_first_external_still_fences_whole_group(edge, monkeypatch, ops, drift):
    edge.freeze(*ops)
    a, b = names = [op["full_name"] for op in ops]
    guard, rows, external = _guard(edge, monkeypatch, names)
    guard.before_claim(rows)
    for name in names:
        edge.state(name, "ROLLING_BACK", "rollback:ours")
    edge.db.db.execute("UPDATE table_manifest SET state_revision=5 WHERE state='ROLLING_BACK'")
    guard.before_dispatch(a)
    external.add(a)
    guard.external(a)
    if drift == "owner":
        edge.state(a, "ROLLING_BACK", "rollback:other")
    if drift == "cycle":
        edge.proofs[b]["operation_id"] = "convert:another"
    if drift == "active":
        edge.ws.jobs.ids = (99,)
    if drift == "resource":
        edge.db.resources.db.execute("UPDATE claims SET operation_id='other'")
    if drift == "vanished":
        edge.db.db.execute("UPDATE ledger SET status='PLANNED', dry_run=true")
    cycles.read_cycles.reset_mock()
    with pytest.raises((RuntimeError, ValueError)) if drift else nullcontext():
        guard.before_dispatch(b)
    if drift is None:
        assert cycles.read_cycles.called
        assert all(list(call.args[-1]) == [b] for call in cycles.read_cycles.call_args_list)
    assert not edge.ws.jobs.effects


def _blocked(edge):
    edge.freeze(WRITER)
    edge.members = ["c.s.u"]
    edge.not_started("c.s.u", "BLOCKED")
    edge.db.db.execute("UPDATE table_manifest SET last_operation_id='convert:op', conversion_cycle_id='cycle-u' "
                       "WHERE full_name='c.s.u'")
    base = dict(full_name="c.s.u", action="CONVERT", operation_id="convert:op", uc_table_id="id-u",
                conversion_cycle_id="cycle-u", plan_run_id="old", wave_id="wave", job_id="11", job_run_id="13",
                runtime_version="serverless", sql_command="ALTER TABLE `c`.`s`.`u` SET MANAGED;")
    intent = dict(base, phase="STARTED", from_state="DRY_RUN_OK", to_state="CONVERTING", start_time=REF,
                  pre_convert_version=7, pre_convert_num_files=2, pre_convert_size_bytes=10)
    skipped = dict(base, phase="SKIPPED", from_state="CONVERTING", to_state="BLOCKED",
                   start_time=REF + timedelta(seconds=1), end_time=REF + timedelta(seconds=2),
                   detail="Not dispatched: recent_vacuum_activity")
    return intent, skipped


@pytest.mark.parametrize("shape", ["legacy", "window", "marked"])
def test_proven_late_no_dispatch_can_restore_once_without_conversion_credit(edge, shape):
    intent, skipped = _blocked(edge)
    if shape == "window":
        skipped["detail"] = json.dumps(dict(message=skipped["detail"], vacuum_window={}))
    if shape == "marked":
        skipped["detail"] = json.dumps(dict(message="Gate refused", dispatched=False,
                                            blockers=["recent_vacuum_activity"], vacuum_window={}))
    edge.db.insert("audit_log", [intent, skipped])
    edge.forward()
    assert edge.db.claim()["status"] == "UNFROZEN"
    assert json.loads(edge.db.read()[0]["evidence"])["conversion_cycles"] == {}
    assert len(edge.ws.jobs.effects) == 1


@pytest.mark.parametrize("fault", [None, "snapshot_swap", "queued_swap", "replacement"])
def test_real_04_refusal_can_only_restore_the_original_external_table(driver, edge, monkeypatch, fault):
    name = "c.s.u"
    # Route the dispatch harness's audit hooks to the 05b SQLite store for workload events.
    edge.db.stage = "restore"
    edge.db.append = lambda rows: edge.db.insert("audit_log", rows)
    edge.freeze(WRITER)
    edge.members = [name]
    edge.not_started(name, "BLOCKED")
    db = driver("convert", "u")
    db.uc[name] = "id-u"
    if fault == "snapshot_swap":
        snapshot = convert.snapshot_pre_convert

        def swap(*args):
            result = snapshot(*args)
            db.uc[name] = "replacement"
            return result

        monkeypatch.setattr(convert, "snapshot_pre_convert", swap)
    elif fault == "queued_swap":
        db.on_audit = lambda row: db.uc.update({name: "replacement"}) if row["action"] == "CONVERT" else None
    else:
        db.authority[name] = "other"
    audit.set_run_context(job_id="11", job_run_id="13")
    db.run(PLAN_RUN_ID="old", WAVE_ID="wave", _now=lambda: REF + timedelta(seconds=1),
           _gate_context=dict(plan_run_id="old", wave_id="wave", group_key="c.s",
                              job_run_id="run", source="04_convert", operator="operator"))
    assert not db.dispatched
    state = db.current[name]
    assert state["state"] == "BLOCKED" and state["operation_id"] is None
    edge.db.db.execute("UPDATE table_manifest SET last_operation_id=?, conversion_cycle_id=? WHERE full_name=?",
                       (state["last_operation_id"], state["conversion_cycle_id"], name))
    edge.db.insert("audit_log", db.audit)
    if fault:
        edge.ws.tables.get = lambda full_name: NS(full_name=full_name, table_id="replacement", table_type="EXTERNAL")
        with pytest.raises(RuntimeError):
            edge.forward()
        assert edge.db.claim()["status"] == "FROZEN" and not edge.ws.jobs.effects
    else:
        intent, skipped = [r for r in db.audit if r["action"] == "CONVERT"]
        assert "dispatched" not in json.loads(intent["detail"])
        detail = json.loads(skipped["detail"])
        assert detail["dispatched"] is False and detail["message"] == "Not dispatched: convert_authority_denied"
        edge.forward()
        assert edge.db.claim()["status"] == "UNFROZEN" and len(edge.ws.jobs.effects) == 1
        assert json.loads(edge.db.read()[0]["evidence"])["conversion_cycles"] == {}


@pytest.mark.parametrize("outcome", ["failed", "success", "managed"])
def test_no_refusal_marker_on_effect_or_ambiguous_ownership(driver, monkeypatch, outcome):
    monkeypatch.setattr(audit, "_RUN_CONTEXT", {"job_id": "11", "job_run_id": "13"})
    db = driver("convert", "u")
    if outcome == "failed":
        db.after_dispatch = Mock(side_effect=TimeoutError("uncertain effect"))
    if outcome == "managed":
        db.managed.add("c.s.u")
    with pytest.raises(RuntimeError, match="already MANAGED") if outcome == "managed" else nullcontext():
        db.run()
    for event in db.audit:
        if event["action"] == "CONVERT":
            assert json.loads(event["detail"]).get("dispatched") is not False


@pytest.mark.parametrize("marker", [True, None, 0, "false"])
def test_invalid_marker_never_falls_back_to_legacy_message(edge, marker):
    intent, skipped = _blocked(edge)
    skipped["detail"] = json.dumps(dict(message=skipped["detail"], dispatched=marker))
    edge.db.insert("audit_log", [intent, skipped])
    with pytest.raises(RuntimeError):
        edge.forward()
    assert edge.db.claim()["status"] == "FROZEN" and not edge.ws.jobs.effects


@pytest.mark.parametrize("fault", ["missing_pair", "intent_only", "skip_only", "duplicate", "failed", "owner",
                                   "cycle", "uc", "command", "time", "detail", "snapshot", "state", "wave",
                                   "operation", "run", "live", "prior_success", "late_freeze", "managed",
                                   "extra_skip", "no_job", "wrong_target"])
def test_any_ambiguity_keeps_frozen_workload(edge, fault):
    intent, skipped = _blocked(edge)
    rows = [intent, skipped]
    if fault in ("missing_pair", "intent_only", "skip_only", "duplicate", "prior_success"):
        rows = {"missing_pair": [], "intent_only": [intent], "skip_only": [skipped], "duplicate": rows + [intent],
                "prior_success": rows + [dict(skipped, phase="SUCCESS", conversion_cycle_id="prior")]}[fault]
    elif fault == "owner":
        edge.db.db.execute("UPDATE table_manifest SET last_operation_id='convert:stale'")
    elif fault == "snapshot":
        intent["pre_convert_version"] = None
    elif fault == "late_freeze":
        intent["start_time"] = REF - timedelta(seconds=5)
    elif fault == "managed":
        skipped["detail"] = "Not dispatched: already_managed_at_dispatch"
    elif fault == "extra_skip":
        rows.append(dict(full_name="c.s.u", action="CONVERT", phase="SKIPPED", operation_id="convert:op"))
    elif fault == "no_job":
        intent["job_id"] = skipped["job_id"] = None
    elif fault == "wrong_target":
        intent["sql_command"] = skipped["sql_command"] = "ALTER TABLE `c`.`s`.`m` SET MANAGED;"
    elif fault == "live":
        edge.ws.tables.get = lambda full_name: NS(full_name=full_name, table_id="new", table_type="EXTERNAL")
    else:
        skipped.update({"failed": dict(phase="FAILED"), "cycle": dict(conversion_cycle_id="other"),
                        "uc": dict(uc_table_id="other"), "command": dict(sql_command=None),
                        "time": dict(end_time=REF), "detail": dict(detail=None), "state": dict(to_state="ELIGIBLE"),
                        "wave": dict(wave_id="other"), "operation": dict(operation_id="other"),
                        "run": dict(job_run_id="14")}[fault])
    edge.db.insert("audit_log", rows)
    with pytest.raises(RuntimeError):
        edge.forward()
    assert edge.db.claim()["status"] == "FROZEN" and not edge.ws.jobs.effects


@pytest.mark.parametrize("fault", ["missing_audit", "was_managed", "lost_owner_evidence", None])
def test_no_cycle_is_not_sufficient_for_abort(edge, fault):
    edge.freeze(WRITER)
    edge.members = ["c.s.u"]
    edge.not_started("c.s.u", "DRY_RUN_OK" if fault is None else "BLOCKED")
    edge.db.db.execute("UPDATE audit_log SET action='OTHER' WHERE action='CONVERT' AND full_name='c.s.u'")
    if fault == "was_managed":
        edge.db.insert("audit_log", [dict(full_name="c.s.u", action="CONVERT", phase="SKIPPED",
                                          from_state="DRY_RUN_OK", to_state="DRY_RUN_OK",
                                          detail="Already MANAGED; inspect live state and audit history before recovery.")])
    if fault == "lost_owner_evidence":
        edge.db.db.execute("UPDATE table_manifest SET last_operation_id='convert:missing', state='DRY_RUN_OK'")
    with pytest.raises(RuntimeError) if fault else nullcontext():
        edge.forward()
    assert len(edge.ws.jobs.effects) == (0 if fault else 1)


@pytest.mark.parametrize("fault", [None, "marked", "unknown", "command", "elapsed", "contradiction"])
def test_timed_preclaim_refusal_must_match_wave_refusal_shape(edge, fault):
    edge.freeze(WRITER)
    edge.members = ["c.s.u"]
    edge.not_started("c.s.u", "DRY_RUN_OK")
    event = dict(full_name="c.s.u", action="CONVERT", phase="SKIPPED", from_state="DRY_RUN_OK",
                 plan_run_id="old", wave_id="wave", start_time=REF, end_time=REF, created_at=REF,
                 detail="VACUUM_WINDOW: refusing wave wave plan=old: confirmation required")
    if fault in ("marked", "contradiction"):
        event["detail"] = json.dumps(dict(gate="VACUUM_WINDOW", dispatched=fault == "contradiction",
                                          message="Gate refused" if fault == "marked" else event["detail"]))
    else:
        event.update({None: {}, "unknown": dict(detail=None), "command": dict(sql_command="unknown"),
                      "elapsed": dict(end_time=NOW)}[fault])
    edge.db.insert("audit_log", [event])
    allowed = fault in (None, "marked")
    with nullcontext() if allowed else pytest.raises(RuntimeError):
        edge.forward()
    assert len(edge.ws.jobs.effects) == int(allowed)


@pytest.mark.parametrize("fault", [None, "replaced", "legacy_identity_failure"])
def test_pre_intent_refusal_never_discards_known_identity_evidence(edge, fault):
    edge.freeze(WRITER)
    edge.members = ["c.s.u"]
    edge.not_started("c.s.u", "DRY_RUN_OK")
    event = dict(full_name="c.s.u", action="CONVERT", phase="SKIPPED", from_state="DRY_RUN_OK",
                 to_state="DRY_RUN_OK", uc_table_id="old" if fault == "replaced" else "id-u",
                 detail=json.dumps(dict(dispatched=False, message="Workload claim refused: conflict")))
    if fault == "legacy_identity_failure":
        event.update(uc_table_id=None, to_state="BLOCKED",
                     detail="pre-flight re-assert failed: conversion_evidence_unavailable",
                     error_message="Original object or Delta snapshot unproven: UC identity changed during snapshot")
    edge.db.insert("audit_log", [event])
    with pytest.raises(RuntimeError) if fault else nullcontext():
        edge.forward()
    assert len(edge.ws.jobs.effects) == (0 if fault else 1)


@pytest.mark.parametrize("utc", [rs._utc, wr._utc])
def test_naive_ledger_timestamp_never_assumed_utc(utc):
    with pytest.raises(RuntimeError):
        utc(REF.replace(tzinfo=None))
