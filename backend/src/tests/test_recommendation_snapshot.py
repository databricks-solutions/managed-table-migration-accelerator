"""H6.2 exact joined evidence, including the absence of a wave or action."""
from collections import Counter
from datetime import datetime, timezone
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from migration import conductor as cd, focus as fx, progress as pg, producer_evidence as pe


NOW = datetime(2026, 12, 1, tzinfo=timezone.utc)


def table(name="c.s.t", state="VALIDATED", **overrides):
    catalog, schema, table_name = name.split(".")
    return dict(dict(full_name=name, catalog=catalog, schema=schema, table_name=table_name,
                     state=state, state_revision=1, deferred_count=0, valid_deferrals=0,
                     operation_id=None, table_type="MANAGED", validation_operation_id="validate:1",
                     validation_failed=False, eligibility="ELIGIBLE", conversion_cycle_id=name,
                     validation_cycles=1, validation_verdicts=1, validation_successes=1,
                     validation_uc_id="uc", validation_conversion_op="op",
                     producer_stream=pe.receipt("a" * 32, True, kind="stream", details=[]),
                     has_streaming_writer=False, has_streaming=False, is_delta_shared=False,
                     needs_compatibility_mode=False, optimize_run_at=NOW, planned_name=name,
                     planned_catalog=catalog, planned_schema=schema, wave_id="w", wave_order=0,
                     bucket="normal", group_key=f"{catalog}.{schema}", plan_run_id="p",
                     wave_seq_in_group=1, wave_count_in_group=1, planned_table_count=1), **overrides)


def unplanned(name, **overrides):
    return table(name, planned_name=None, plan_run_id=None, wave_id=None, group_key=None, bucket=None,
                 wave_order=None, planned_table_count=None, state="ASSESSED", **overrides)


def counts(**states):
    values = Counter(dry_run_ok=0, converting=0, converted=0, converted_external=0,
                     validated=0, blocked=0, cleaned=0, rolled_back=0, dropped=0)
    values.update(states)
    total = sum(values.values()) - values["dropped"]
    migrated = sum(values[k] for k in ("validated", "cleaned", "converted", "converted_external"))
    return dict(values, total_tables=total, remaining_tables=total - migrated)


def facts():
    return dict(inventory=[table()],
                progress=[dict(catalog="c", schema="s", migrated_tables=1, **counts(validated=1))],
                waves=[dict(plan_run_id="p", wave_id="w", bucket="normal", wave_order=0, wave_state="DONE",
                            plan_stale=False, open_post_convert=0, open_post_convert_holding=0, open_compat=0,
                            open_reshare=0, open_pre_convert=0, open_pre_convert_auto=0,
                            open_pre_convert_manual=0, open_pre_convert_lease_unverified=0,
                            open_lease=0, deferred_post_convert=0,
                            fully_migrated=True, optimize_pending=False, **counts(validated=1))],
                ledger=[], streams={}, proofs={"c.s.t": dict(full_name="c.s.t", conversion_cycle_id="c.s.t",
                                                           uc_table_id="uc", operation_id="op")},
                profiles=[])


def decision(data):
    from migration import recommendations as rec

    snapshot = rec.snapshot(**data)
    estate, rows = snapshot["estate"], snapshot["waves"]
    has_plan = bool(snapshot["plan_run_id"])
    scopes = fx.resolve_scoped_steps(rows, has_plan=has_plan, extras=snapshot["extras"],
                                     evidence_complete=estate["evidence_complete"])
    d = fx.resolve_with_pins(estate, rows, [], has_plan=has_plan, scoped=scopes)
    estate.update(d)
    selected = d["wave"] or {}
    command = cd.build_exact_command(dict(kind=d["kind"], target_schema=selected.get("group_key"),
                                          wave_id=selected.get("wave_id"), plan_run_id=snapshot["plan_run_id"],
                                          needs_profile=cd.needs_profile(d["kind"], estate)))
    row = cd.build_next_action_row(
        snapshot_id="run", as_of=NOW, plan_run_id=snapshot["plan_run_id"], estate=estate,
        next_step_kind=d["kind"], next_wave=d["wave"], implications={}, blockers=[], prev_summary="",
        exact_command=command, directive=cd.build_directive(estate, d["kind"], d["wave"], {}, []))
    focused = fx.build_scoped_rows(scopes, rows, as_of=NOW, snapshot_id="run",
                                   plan_run_id=snapshot["plan_run_id"], held_by_scope=snapshot["held"])
    return row, {r["scope_key"]: r for r in focused}


@pytest.mark.parametrize("blocked", [0, 1])
def test_d02_exactly_three_thousand(blocked):
    data = facts()
    data["inventory"] = [table(f"c.s.t{i}", state="BLOCKED" if i < blocked else "VALIDATED",
                               planned_table_count=3000) for i in range(3000)]
    data["proofs"] = {r["full_name"]: dict(r, uc_table_id="uc", operation_id="op") for r in data["inventory"]}
    rollup = counts(validated=3000-blocked, blocked=blocked)
    data["waves"][0].update(rollup, fully_migrated=not blocked, wave_state="BLOCKED" if blocked else "DONE")
    data["progress"][0].update(rollup, migrated_tables=3000-blocked)
    estate, scopes = decision(data)
    for row in (estate, scopes["c.s"]):
        assert row["estate_pct_validated"] == 100.0 and row["evidence_complete"]
        assert row["disposition"] == ("REVIEW" if blocked else "FINISHED")
        assert row["plan_finished"] is (not blocked)
        assert row["schemas_done"] == 1 - blocked
        assert json.loads(row["remaining_reasons"]) == (["BLOCKED"] if blocked else [])


@pytest.mark.parametrize("with_plan", [True, False])
def test_d03_plan_finished_is_not_estate_finished(with_plan):
    data = facts()
    if not with_plan:
        data.update(inventory=[], waves=[], progress=[], proofs={})
    data["inventory"].extend(unplanned(f"c.s.h{i}", eligibility="NEEDS_REVIEW") for i in range(4))
    estate, scopes = decision(data)
    assert estate["scope_key"] == "*" and set(scopes) == {"c.s"}
    for row in (estate, scopes["c.s"]):
        assert row["plan_finished"] is with_plan and row["evidence_complete"]
        assert row["snapshot_id"] == "run" and row["as_of"] == NOW
        assert row["estate_discovered_tables"] == 4 + int(with_plan)
        assert row["estate_ineligible_tables"] == 4
        assert row["disposition"] == "REVIEW" and "held" in row["directive"]
        assert not row["exact_command"] and not row["next_job_alias"]
    assert scopes["c.s"]["scope_status"] != "DONE" and scopes["c.s"]["held_review_tables"] == 4


@pytest.mark.parametrize("profile,disposition", [
    (None, "NOT_ASSESSED"), ({}, "EMPTY"), ({"system_information_schema_ok": False}, "UNKNOWN"),
    ({"finished_at": None}, "UNKNOWN"), ({"tables_discovered": 1}, "UNKNOWN"),
])
def test_d03_empty_requires_a_successful_empty_discovery(profile, disposition):
    data = facts()
    data.update(inventory=[], waves=[], progress=[], proofs={})
    if profile is not None:
        data["profiles"] = [dict(dict(run_id="r", started_at=NOW, finished_at=NOW,
                                      tables_discovered=0, system_information_schema_ok=True), **profile)]
    row, _ = decision(data)
    assert row["disposition"] == disposition and not row["plan_finished"]
    if disposition == "NOT_ASSESSED":
        assert row["next_job_alias"] == "profiler"
    else:
        assert not row["next_job_alias"] and not row["exact_command"]
    assert "converted and validated" not in row["directive"]


def test_d03_catalog_grain_does_not_absorb_its_pilot_or_include_dropped():
    data = facts()
    data["inventory"][0]["bucket"] = data["waves"][0]["bucket"] = "pilot"
    data["inventory"] += [table("c.s.x", state="CONVERTED_EXTERNAL", wave_id="x", group_key="c",
                                wave_order=1, planned_table_count=2),
                          table("c.s.y", state="DROPPED", wave_id="x", group_key="c",
                                wave_order=1, planned_table_count=2)]
    data["waves"].append(dict(data["waves"][0], **counts(converted_external=1, dropped=1),
                              wave_id="x", wave_order=1, bucket="normal"))
    data["progress"][0].update(counts(validated=1, converted_external=1, dropped=1), migrated_tables=2)
    estate, scopes = decision(data)
    assert estate["disposition"] == "FINISHED" and estate["estate_total_tables"] == 2
    assert estate["estate_validated_tables"] == 1 and estate["estate_migrated_tables"] == 2
    assert set(scopes) == {"c", "c.s"}
    assert [s["estate_discovered_tables"] for s in scopes.values()] == [1, 1]


@pytest.mark.parametrize("key,change", [
    ("inventory", {"full_name": None}), ("inventory", {"planned_table_count": 2}),
    ("inventory", {"table_name": "stale"}), ("inventory", {"deferred_count": 1}),
    ("waves", {"deferred_post_convert": 1}), ("waves", {"open_pre_convert_lease_unverified": 1}),
    ("inventory", {"group_key": "other"}), ("inventory", {"wave_id": None}),
    ("inventory", {"wave_count_in_group": 2}), ("inventory", {"plan_run_id": None}),
    ("inventory", {"state": "INVALID"}), ("inventory", {"validation_operation_id": None}),
    ("inventory", {"validation_failed": True}), ("inventory", {"conversion_cycle_id": "other"}),
    ("inventory", {"validation_cycles": None}), ("inventory", {"validation_uc_id": "another"}),
    ("inventory", {"validation_conversion_op": "stale"}), ("inventory", {"validation_successes": 0}),
    ("inventory", {"validation_verdicts": 2}),
    ("inventory", {"producer_stream": None}), ("inventory", {"optimize_run_at": None}),
    ("waves", {"validated": None}), ("waves", {"plan_stale": True}),
    ("waves", {"plan_run_id": "stale"}), ("waves", {"open_post_convert_holding": None}),
    ("waves", {"optimize_pending": None}), ("waves", {"wave_state": "READY"}),
    ("progress", {"total_tables": 10}), ("progress", {"validated": True}),
    ("progress", {"catalog": "other"}), ("progress", {"remaining_tables": -1}),
])
def test_d04_incomplete_or_stale_evidence_never_finishes(key, change):
    data = facts()
    data[key][0].update(change)
    row, scoped = decision(data)
    for r in [row, *scoped.values()]:
        assert r["disposition"] == "UNKNOWN" and r["evidence_complete"] is False
        assert not r["plan_finished"] and not r["exact_command"] and not r["next_job_alias"]
        assert r["next_step_kind"] == "blocked" and "unknown" in r["directive"].lower()


@pytest.mark.parametrize("key", ["inventory", "waves", "progress"])
@pytest.mark.parametrize("copies", [0, 2])
def test_d04_bijection_of_joins_and_rollups(key, copies):
    data = facts()
    data[key] *= copies
    assert decision(data)[0]["disposition"] == "UNKNOWN"


@pytest.mark.parametrize("status", ["FREEZE_PENDING", "FROZEN", "RESTORE_PENDING", "FAILED", "UNFROZEN"])
def test_d04_unverified_real_ledger_obligation_survives_missing_action(status):
    data = facts()
    data["ledger"] = [dict(status=status, dry_run=False, op_kind="PAUSE_JOB",
                           scope="TABLE", full_name="c.s.t", catalog="c", schema="s",
                           target_id="7", ledger_key="PAUSE_JOB|c.s.t|7")]
    row, scopes = decision(data)
    for r in (row, scopes["c.s"]):
        assert not r["plan_finished"] and r["schemas_done"] == 0
        assert "PENDING_RESTART" in json.loads(r["remaining_reasons"])
        assert r["next_step_kind"] in ("blocked", "unfreeze")
        assert r["disposition"] in ("REVIEW", "ACTIVE") and "restart" in r["directive"].lower()


def test_d01_no_actions_or_ledger_do_not_erase_an_attributed_restart():
    data = facts()
    detail = dict(full_name="c.s.t", type="STRUCTURED_STREAMING", job_or_pipeline_id="7",
                  role="READ", entity_type="JOB", actor_workspace_id="1")
    data["inventory"][0].update(bucket="streaming", has_streaming=True, producer_stream=pe.receipt(
        "a" * 32, True, kind="stream", details=[detail]))
    data["waves"][0]["bucket"] = "streaming"
    data["streams"] = {"c.s.t": [detail]}
    row, scopes = decision(data)
    for r in (row, scopes["c.s"]):
        assert r["disposition"] == "REVIEW" and not r["plan_finished"]
        assert "PENDING_RESTART" in json.loads(r["remaining_reasons"])
        assert "restart" in r["directive"].lower() and not r["next_job_alias"]


def test_d04_advisory_deferral_and_dry_run_do_not_hold():
    data = facts()
    data["waves"][0].update(deferred_post_convert=1)
    data["inventory"][0].update(deferred_count=1, valid_deferrals=1)
    data["ledger"] = [dict(status="PLANNED", dry_run=True, op_kind="PAUSE_JOB",
                           scope="TABLE", full_name="c.s.t", catalog="c", schema="s",
                           target_id="7", ledger_key="PAUSE_JOB|c.s.t|7")]
    estate, scopes = decision(data)
    for row in (estate, scopes["c.s"]):
        assert row["disposition"] == "FINISHED" and "deferred" in row["directive"].lower()
    data["inventory"][0]["valid_deferrals"] = 0
    assert decision(data)[0]["disposition"] == "UNKNOWN"


@pytest.mark.parametrize("claim_state", [None, "FROZEN", "RESTORE_PENDING"])
def test_a_frozen_label_without_a_matching_physical_claim_is_inspection_only(claim_state):
    data = facts()
    key = '["11","JOB","7"]'
    ledger_key = "PAUSE_JOB|c.s.t|7"
    data["ledger"] = [dict(status="FROZEN", dry_run=False, op_kind="PAUSE_JOB", operation_id="freeze",
                           scope="TABLE", full_name="c.s.t", catalog="c", schema="s", verified_at=NOW,
                           action_key="FREEZE_COMPACTION|c.s.t|7", target_kind="JOB", original_json="{}",
                           resource_key=key, target_id="7", ledger_key=ledger_key)]
    if claim_state:
        restoring = claim_state == "RESTORE_PENDING"
        data["claims"] = [dict(resource_key=key, operation_id="freeze", ledger_keys=[ledger_key],
                               status=claim_state, revision=1, pins=[], write_id="id",
                               restore_operation_id="restore" if restoring else None,
                               restore_from="FROZEN" if restoring else None)]
    estate, scopes = decision(data)
    for row in (estate, scopes["c.s"]):
        assert not row["plan_finished"]
        if claim_state == "FROZEN":
            assert row["next_step_kind"] == "unfreeze" and "confirm_execute=false" in row["exact_command"]
        else:
            assert row["next_step_kind"] == "blocked" and not row["exact_command"]


def test_read_failure_is_not_an_empty_estate():
    def denied(*args, **kwargs):
        raise PermissionError("inventory denied")

    result = pg.read_recommendation_snapshot(SimpleNamespace(table=denied, sql=denied), "c", "s")
    assert result["estate"]["evidence_complete"] is False
    assert not result["waves"] and not result["plan_run_id"]


def test_d04_unplanned_rolled_back_is_reassessment_not_planning():
    data = facts()
    data["inventory"].append(dict(unplanned("c.s.u"), state="ROLLED_BACK"))
    row, scopes = decision(data)
    for d in (row, scopes["c.s"]):
        assert d["plan_finished"] and d["disposition"] == "REVIEW"
        assert "ROLLED_BACK" in json.loads(d["remaining_reasons"])
        assert "reassess" in d["directive"].lower()


def test_d04_ready_for_planning_after_empty_plan():
    data = dict(facts(), inventory=[unplanned("c.s.u")], waves=[], progress=[], proofs={})
    row, scopes = decision(data)
    assert row["disposition"] == scopes["c.s"]["disposition"] == "NEEDS_PLAN"
    assert row["next_job_alias"] == "wave_planner"


@pytest.mark.parametrize("skew", [False, True])
def test_offline_reader_rechecks_membership_even_after_same_size_replacement(skew):
    seen = []
    facts_for_run = dict(facts(), inventory=[unplanned("c.s.u")], waves=[], progress=[], proofs={})

    def frame(rows):
        return SimpleNamespace(collect=lambda: [SimpleNamespace(asDict=lambda **kw: d) for d in rows])

    def query(sql):
        if "FULL OUTER JOIN" in sql:
            changed = skew and bool(seen)
            seen.append(sql)
            return frame([unplanned("c.s.other")] if changed else facts_for_run["inventory"])
        assert "freeze_ledger" in sql
        return frame([])

    result = pg.read_recommendation_snapshot(
        SimpleNamespace(sql=query, table=lambda _: frame([])), "c", "s")
    assert len(seen) == 2 and result["estate"]["evidence_complete"] is not skew


NOTEBOOKS = Path(__file__).resolve().parents[2] / "notebooks"


@pytest.mark.parametrize("trusted,drift", [(True, False), (False, False), (True, True)])
def test_conductor_publishes_only_matching_estate_and_scope(monkeypatch, trusted, drift):
    from migration import recommendations as rec

    snapshot = rec.snapshot(**facts()) if trusted else rec.unknown()
    estate, scopes = [], []
    monkeypatch.setattr(pg, "read_recommendation_snapshot", lambda *args: snapshot)
    monkeypatch.setattr(cd, "ensure_next_actions_table", lambda *args: "c.s.migration_next_actions")
    monkeypatch.setattr(cd, "reconcile_read_views", lambda *args: None)
    monkeypatch.setattr(cd, "append_next_action_row", lambda *args: estate.append(args[-1]))
    monkeypatch.setattr(fx, "ensure_focus_tables", lambda *args: True)
    monkeypatch.setattr(fx, "read_pin_events", lambda *args: [])
    monkeypatch.setattr(fx, "append_scoped_rows", lambda *args: scopes.extend(args[-1]))
    monkeypatch.setattr(fx, "prune_scoped_rows", lambda *args: None)
    import os
    from migration import authority, lineage
    def refresh(_spark, catalog, schema, waves, **kw):
        # Changing membership between the initial observation and authority lookup.
        waves[0]["lease_total"] = int(drift)

    monkeypatch.setattr(authority, "refresh_waves", refresh)
    source = (NOTEBOOKS / "08_conductor.py").read_text()
    exec(source[source.index("from datetime import datetime"):], dict(
        MANIFEST_CATALOG="c", MANIFEST_SCHEMA="s", INCLUDE_STREAMING=False, CONVERT_RUN_AS="user",
        PARALLELISM=4, os=os, ln=lineage, display=lambda _: None,
        spark=SimpleNamespace(sql=lambda *args, **kw: SimpleNamespace(collect=lambda: []))))
    assert len(estate) == 1 and estate[0]["snapshot_id"]
    assert estate[0]["disposition"] == ("FINISHED" if trusted and not drift else "UNKNOWN")
    assert len(scopes) == int(trusted and not drift)
    if scopes:
        for k in ("snapshot_id", "as_of", "plan_run_id", "disposition", "plan_finished", "remaining_reasons"):
            assert scopes[0][k] == estate[0][k]


@pytest.mark.parametrize("trusted", [True, False])
def test_campaign_decide_never_publishes_a_worker_command(monkeypatch, capsys, trusted):
    from migration import gate_eval as ge, run_ledger, stage_ledger
    rows = [dict(facts()["waves"][0], wave_state="READY", dry_run_ok=1, validated=0,
                 fully_migrated=False, remaining_tables=1, group_key="c.s")]
    monkeypatch.setattr(pg, "read_recommendation_snapshot", lambda *args: dict(
        waves=rows, estate=dict(evidence_complete=trusted), extras={}, plan_run_id="p"))
    evaluations, values = [], {}
    monkeypatch.setattr(ge, "ensure_gate_eval_table", lambda *args: None)
    monkeypatch.setattr(ge, "try_append_gate_eval_rows", lambda *args: evaluations.extend(args[-1]))
    monkeypatch.setattr(stage_ledger, "append_stage_run_ledger_row", lambda *args: None)
    monkeypatch.setattr(run_ledger, "resolve_workspace_id", lambda *args: None)
    src = (NOTEBOOKS / "08_campaign_gate.py").read_text()
    exec(src[src.index("import json"):], dict(
        MODE="decide", MANIFEST_CATALOG="c", MANIFEST_SCHEMA="s", TARGET_SCHEMA="c.s",
        INCLUDE_STREAMING=False, spark=object(), dbutils=SimpleNamespace(jobs=SimpleNamespace(
            taskValues=SimpleNamespace(set=lambda key, value: values.update({key: value}))))))
    assert values == {"schema_go": trusted} and evaluations[0]["passed"] is trusted
    output = capsys.readouterr().out + evaluations[0]["detail"]
    assert all(s not in output for s in ("job_04_convert", "confirm_", "command"))
    assert "review" in output.lower()


@pytest.mark.parametrize("state,step,reason", [
    ("CONVERTING", "blocked", "RECOVERY"), ("CONVERTED", "validate", "VALIDATION"),
    ("ROLLED_BACK", "blocked", "ROLLED_BACK"),
])
def test_full_stream_snapshot_preserves_mandatory_work(state, step, reason):
    data = facts()
    data["inventory"][0].update(state=state, bucket="streaming", has_streaming=True, optimize_run_at=None)
    rollup = counts(**{state.lower(): 1})
    data["progress"][0].update(rollup, migrated_tables=int(state == "CONVERTED"))
    data["waves"][0].update(rollup, fully_migrated=False, bucket="streaming",
                            wave_state="ROLLED_BACK" if state == "ROLLED_BACK" else "IN_PROGRESS")
    estate, scopes = decision(data)
    for r in (estate, scopes["c.s"]):
        assert r["next_step_kind"] == step and r["evidence_complete"] and not r["plan_finished"]
        assert {reason, "STREAMING"} <= set(json.loads(r["remaining_reasons"]))
        assert r["disposition"] == ("ACTIVE" if step == "validate" else "REVIEW")
        assert not r["resume_needed"]
        if step == "blocked":
            assert not r["next_job_alias"] and not r["exact_command"]


@pytest.mark.parametrize("bad_state", ["IN_PROGRESS", "READY", "AWAITING_ACTIONS", "ROLLED_BACK", "BLOCKED"])
def test_nonterminal_wave_state_must_agree_with_counts(bad_state):
    data = facts()
    data["inventory"][0].update(state="ELIGIBLE", optimize_run_at=None)
    data["progress"][0].update(counts(eligible=1), migrated_tables=0)
    data["waves"][0].update(counts(eligible=1), fully_migrated=False, wave_state=bad_state)
    assert decision(data)[0]["disposition"] == "UNKNOWN"


def test_no_plan_does_not_mistake_an_unplanned_blocker_for_a_plannable_table():
    data = dict(facts(), inventory=[dict(unplanned("c.s.u"), state="BLOCKED")], waves=[], progress=[], proofs={})
    estate, scopes = decision(data)
    for r in (estate, scopes["c.s"]):
        assert r["disposition"] == "REVIEW" and not r["next_job_alias"]
        assert "BLOCKED" in json.loads(r["remaining_reasons"])


def test_missing_profile_read_does_not_prove_no_prior_assessment():
    data = dict(facts(), inventory=[], waves=[], progress=[], profiles=None)
    assert decision(data)[0]["disposition"] == "UNKNOWN"


def test_malformed_scope_or_noncontiguous_wave_order_is_unknown():
    data = facts()
    data["waves"][0]["group_key"] = "other"
    assert decision(data)[0]["disposition"] == "UNKNOWN"
    data = facts()
    data["waves"][0]["wave_order"] = data["inventory"][0]["wave_order"] = 7
    assert decision(data)[0]["disposition"] == "UNKNOWN"


def test_a_completed_unplanned_table_cannot_silently_escape_finish_obligations():
    data = facts()
    data["inventory"].append(dict(unplanned("c.s.u"), state="VALIDATED"))
    data["proofs"]["c.s.u"] = dict(data["proofs"]["c.s.t"], full_name="c.s.u", conversion_cycle_id="c.s.u")
    assert decision(data)[0]["disposition"] == "UNKNOWN"


def test_scoped_publication_cannot_relabel_an_old_plan():
    rows = [dict(facts()["waves"][0], group_key="c.s")]
    scopes = fx.resolve_scoped_steps(rows, has_plan=True, evidence_complete=True)
    [r] = fx.build_scoped_rows(scopes, rows, as_of=NOW, snapshot_id="run", plan_run_id="different")
    assert r["disposition"] == "UNKNOWN" and not r["plan_finished"] and not r["exact_command"]


def test_only_dropped_members_leave_an_empty_active_inventory_in_both_rows():
    data = facts()
    data["inventory"][0]["state"] = "DROPPED"
    data["progress"][0].update(counts(dropped=1), migrated_tables=0)
    data["waves"][0].update(counts(dropped=1), fully_migrated=False)
    estate, scopes = decision(data)
    for row in (estate, scopes["c.s"]):
        assert row["disposition"] == "EMPTY" and not row["estate_discovered_tables"]
        assert "no active tables" in row["directive"].lower()


def test_upgrade_adds_only_missing_fields_including_legacy_scope_key():
    fields = {"snapshot_id", "scope_key", "disposition", "evidence_complete", "remaining_reasons", "plan_finished"}
    for table, columns in (("estate", cd.NEXT_ACTIONS_COLUMNS), ("scope", fx.BY_SCOPE_COLUMNS)):
        missing = fields - ({"scope_key"} if table == "scope" else set())
        existing = set(dict(columns)) - missing
        statements = []

        def sql(query):
            if query.startswith("DESCRIBE"):
                return SimpleNamespace(collect=lambda: [{"col_name": n} for n in existing])
            statements.append(query)

        def reconcile():
            spark = SimpleNamespace(sql=sql)
            if table == "scope":
                return fx._reconcile(spark, table, columns)
            return cd._reconcile_next_actions_columns(spark, table)

        assert set(reconcile()) == missing
        existing.update(missing)
        assert not reconcile()
        assert statements == [f"ALTER TABLE {table} ADD COLUMNS (" +
                              ", ".join(f"{n} {t}" for n, t in columns if n in missing) + ")"]
