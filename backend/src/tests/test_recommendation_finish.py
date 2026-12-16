"""The queue is keyed by table, not conversion cycle. DONE alone is not a receipt."""

import json
from types import SimpleNamespace

import pytest

from migration import actions, audit, cycles, executor, producer_evidence, progress, verifier
from .test_recommendation_snapshot import NOW, decision, facts


SHARE = actions.KIND_RESHARE_D2D
COMPAT = actions.KIND_ENABLE_COMPAT
US = int(NOW.timestamp()) * 1_000_000


def finish(kind, status="DONE"):
    data = facts()
    m, w = data["inventory"][0], data["waves"][0]
    share = kind == SHARE
    m["bucket"] = w["bucket"] = "share" if share else "compat"
    m["is_delta_shared" if share else "needs_compatibility_mode"] = True
    data["proofs"][m["full_name"]].update(end_time=NOW, plan_run_id="p", wave_id="w")
    key = actions.action_key(kind, m["full_name"], None)
    a = dict(action_key=key, action_kind=kind, scope="TABLE", phase="POST_CONVERT",
             target_kind="SHARE" if share else "TABLE", target_id=None, status=status,
             resolution=verifier.resolve_action(kind, True)[1], completed_by="operator", completed_us=US)
    m["finish_actions"] = [a]
    m["finish_events"] = []
    if status in ("OPEN", "IN_PROGRESS"):
        w.update(open_post_convert=1, open_post_convert_holding=1, wave_state="AWAITING_ACTIONS")
        w["open_reshare" if share else "open_compat"] = 1
    elif status == "DEFERRED":
        m.update(valid_deferrals=1, deferred_count=1)
        w.update(deferred_post_convert=1)
        a.update(completed_us=None, completed_by=None, resolution="deferred: business choice")
        m["finish_events"].append(dict(audit_id="defer", action=audit.ACTION_DEFER_ACTION,
                                       phase="SUCCESS", operator="operator", created_us=US-1,
                                       detail=f"{key}: {a['resolution']}"))
    elif status == "DONE":
        m["finish_events"].append(dict(
            audit_id="receipt", action=audit.ACTION_RESHARE if share else audit.ACTION_ENABLE_COMPAT,
            phase="SUCCESS", operator="operator", created_us=US+1, end_us=US+1,
            detail=("re-shared to partner verified=True :: present_in_share=True after re-add to partner"
                    if share else "Compatibility Mode enabled verified=True :: enabledFormats='compatibility'")))
    return data


def assert_unproven(data):
    estate, scopes = decision(data)
    for row in (estate, scopes["c.s"]):
        assert row["disposition"] in ("UNKNOWN", "REVIEW") and not row["plan_finished"]
        assert row["plan_run_id"] == "p"
        reason = "RESHARE" if data["inventory"][0]["is_delta_shared"] else "COMPAT"
        assert reason in json.loads(row["remaining_reasons"])
        assert not row["exact_command"] and not row["next_job_alias"]


@pytest.mark.parametrize("kind", [SHARE, COMPAT])
@pytest.mark.parametrize("bad", [
    "no_action", "no_audit", "old_cycle", "same_instant", "wrong_action", "unverified",
    "wrong_queue_key", "wrong_operator", "wrong_resolution", "old_completion", "duplicate", "wrong_cycle",
    "wrong_plan", "wrong_wave", "error", "future", "missing_end", "ambiguous_audit_id", "missing_conversion_end",
])
def test_stale_or_missing_finish_is_not_completion(kind, bad):
    data = finish(kind)
    m = data["inventory"][0]
    a, e = m["finish_actions"][0], m["finish_events"][0]
    if bad == "no_action":
        m["finish_actions"] = []
    elif bad == "no_audit":
        m["finish_events"] = []
    elif bad in ("old_cycle", "same_instant"):
        instant = US - (1_000_000 if bad == "old_cycle" else 0)
        e.update(created_us=instant, end_us=instant)
        a.update(completed_us=instant)
    elif bad == "wrong_action":
        e["action"] = "VALIDATE"
    elif bad == "unverified":
        e["detail"] = e["detail"].replace("verified=True", "verified=False")
    elif bad == "wrong_queue_key":
        a["action_key"] = actions.action_key(kind, "c.s.other", None)
    elif bad == "wrong_operator":
        e["operator"] = "someone else"
    elif bad == "wrong_resolution":
        a["resolution"] = "manual"
    elif bad == "old_completion":
        a["completed_us"] -= 1_000_000
    elif bad == "duplicate":
        m["finish_events"].append(dict(e))
    elif bad == "wrong_cycle":
        e["conversion_cycle_id"] = "old"
    elif bad == "wrong_plan":
        e["plan_run_id"] = "old"
    elif bad == "wrong_wave":
        e["wave_id"] = "other"
    elif bad == "error":
        e["has_error"] = True
    elif bad == "future":
        e["in_future"] = True
    elif bad == "missing_end":
        e["end_us"] = None
    elif bad == "ambiguous_audit_id":
        e["audit_id_count"] = 2
    elif bad == "missing_conversion_end":
        del data["proofs"][m["full_name"]]["end_time"]
    assert_unproven(data)


@pytest.mark.parametrize("kind", [SHARE, COMPAT])
@pytest.mark.parametrize("status", ["DONE", "DEFERRED", "OPEN", "IN_PROGRESS"])
def test_verified_finish_deferral_and_open_routing(kind, status):
    data = finish(kind, status)
    estate, scopes = decision(data)
    for row in (estate, scopes["c.s"]):
        if status in ("DONE", "DEFERRED"):
            assert row["disposition"] == "FINISHED" and row["plan_finished"]
        else:
            assert row["disposition"] == "ACTIVE" and not row["plan_finished"]
            assert row["next_step_kind"] == ("reshare" if kind == SHARE else "compat")


@pytest.mark.parametrize("kind", [SHARE, COMPAT])
def test_open_count_cannot_cover_two_members(kind):
    data = finish(kind, "OPEN")
    [m] = data["inventory"]
    m["planned_table_count"] = 2
    name = "c.s.u"
    action = dict(m["finish_actions"][0], action_key=actions.action_key(kind, name, None))
    data["inventory"].append(dict(m, full_name=name, planned_name=name, table_name="u",
                                  conversion_cycle_id=name, finish_actions=[action]))
    data["proofs"][name] = dict(data["proofs"]["c.s.t"], full_name=name, conversion_cycle_id=name)
    data["progress"][0].update(total_tables=2, validated=2, migrated_tables=2)
    data["waves"][0].update(total_tables=2, validated=2)
    assert_unproven(data)


@pytest.mark.parametrize("kind", [SHARE, COMPAT])
def test_deferral_needs_the_matching_decision_and_cannot_survive_reopen(kind):
    data = finish(kind, "DEFERRED")
    m = data["inventory"][0]
    [event] = m["finish_events"]
    m["finish_events"] = []
    assert_unproven(data)
    m["finish_events"] = [dict(event, detail=event["detail"] + " altered")]
    assert_unproven(data)
    m["finish_events"] = [event, dict(event, action="REOPEN_ACTION", audit_id="new", created_us=US,
                                      detail=f"{m['finish_actions'][0]['action_key']}: reopened")]
    assert_unproven(data)


def test_multi_share_mixed_results_do_not_close_the_table():
    data = finish(SHARE)
    events = data["inventory"][0]["finish_events"]
    events.append(dict(events[0], audit_id="second", detail=events[0]["detail"].replace("partner", "another")))
    assert decision(data)[0]["disposition"] == "FINISHED"
    events[1].update(detail=events[0]["detail"])
    assert_unproven(data)
    events[1].update(phase="FAILED", detail="re-share to another failed")
    assert_unproven(data)
    events[1].update(phase="SUCCESS", detail=events[0]["detail"].replace("to partner verified", "to another verified"))
    assert_unproven(data)


def test_compat_needs_the_actual_format_and_not_a_substring():
    data = finish(COMPAT)
    [event] = data["inventory"][0]["finish_events"]
    event["detail"] = event["detail"].replace("'compatibility'", "'incompatibility'")
    assert_unproven(data)


@pytest.mark.parametrize("source", ["ledger", "claims", "stream", "waves", "proof", "queue", "audit", "stable"])
def test_reader_rejects_changed_workload_sources(monkeypatch, source):
    data = finish(SHARE)
    seen = set()

    def observed(which, value, replacement):
        changed = which in seen and which == source
        seen.add(which)
        return replacement if changed else value

    def frame(rows):
        return SimpleNamespace(collect=lambda: [SimpleNamespace(asDict=lambda **kw: r) for r in rows])

    def read_table(fqn):
        if fqn.endswith("migration_progress"):
            return frame(data["progress"])
        if fqn.endswith("wave_status"):
            return frame(observed("waves", data["waves"], [dict(data["waves"][0], open_post_convert=1)]))
        assert fqn.endswith("migration_resource_claims")
        return frame(observed("claims", [], [{"resource_key": "job", "status": "RESTORE_PENDING"}]))

    def read_inventory(query):
        assert "unix_micros(completed_at)" in query and "unix_micros(end_time)" in query
        assert "q.full_name = i.full_name" in query and "a.full_name = i.full_name" in query
        rows = observed("queue", data["inventory"], [dict(data["inventory"][0], finish_actions=[])])
        return frame(observed("audit", rows, [dict(data["inventory"][0], finish_events=[])]))

    ledger = [{"ledger_key": "job", "status": "FROZEN"}]
    monkeypatch.setattr(executor, "select_ledger_rows", lambda *args: observed("ledger", [], ledger))
    monkeypatch.setattr(cycles, "read_cycles", lambda *args: observed("proof", data["proofs"], {}))
    stream = dict(type="DLT", job_or_pipeline_id="job", role="READ", entity_type="PIPELINE", actor_workspace_id="1")
    monkeypatch.setattr(producer_evidence, "read_detail", lambda *args: observed("stream", {}, {"c.s.t": [stream]}))
    spark = SimpleNamespace(sql=read_inventory, table=read_table)
    snap = progress.read_recommendation_snapshot(spark, "c", "s")
    assert snap["estate"]["evidence_complete"] is (source == "stable")
    if source != "stable":
        assert snap["estate"]["extra_reasons"] == [
            "STALE_MEMBERSHIP" if source in {"queue", "audit"} else "STALE_EVIDENCE"]
