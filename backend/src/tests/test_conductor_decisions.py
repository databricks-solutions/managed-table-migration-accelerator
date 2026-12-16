"""H6.2: recommendation regressions. The orchestrator does not authorize execution."""

import json

import pytest

from migration import conductor as cd, focus as fx


def wave(**changes):
    return dict(dict(plan_run_id="p", wave_id="w", wave_order=0, group_key="c.s",
                     bucket="streaming", total_tables=1, wave_state="IN_PROGRESS",
                     open_lease=0, open_post_convert_holding=0, optimize_pending=False,
                     plan_stale=False), **changes)


@pytest.mark.parametrize("opted_in", [False, True])
def test_d01_interrupted_stream_never_offers_resume(opted_in):
    rows = [wave(converting=1)]
    estate = fx.scope_estate(rows)
    kind, selected = cd.resolve_next_step(estate, rows, has_plan=True, include_streaming=opted_in)
    assert kind == cd.STEP_BLOCKED
    assert selected["wave_id"] == "w"
    text = cd.build_directive(estate, kind, selected, {}, []).lower()
    assert "inspect" in text and "stream" in text and "retry" not in text
    assert not cd.schema_go_decision(rows, "c.s", include_streaming=opted_in)["go"]


def test_d01_opt_out_does_not_hide_validation_or_start_other_streams():
    rows = [wave(converted=1, dry_run_ok=1, total_tables=2)]
    kind, selected = cd.resolve_next_step(fx.scope_estate(rows), rows, has_plan=True)
    assert (kind, selected["wave_id"]) == (cd.STEP_VALIDATE, "w")
    assert "validat" in cd.build_directive({}, kind, selected, {}, []).lower()


def test_d02_rounded_percent_is_never_completion_or_a_done_narrative():
    progress = [dict(catalog="c", schema="s", total_tables=3000, validated=2999,
                     migrated_tables=2999, remaining_tables=1, blocked=1, pct_validated=100.0)]
    estate = cd.summarize_estate(progress)
    assert estate["pct_validated"] == 100.0
    rows = [wave(bucket="normal", wave_state="BLOCKED", blocked=1, total_tables=3000, validated=2999)]
    assert cd.resolve_next_step(estate, rows, has_plan=True)[0] == cd.STEP_BLOCKED
    assert (estate["schemas_done"], estate["schemas_blocked"]) == (0, 1)
    assert "Done:" not in cd.build_activity_summary(progress)
    assert cd.classify_next_step({"total_schemas": 1, "pct_validated": 100}, None,
                                 has_plan=True) != cd.STEP_DONE


@pytest.mark.parametrize("planned", [False, True])
def test_d03_held_only_never_plans_or_declares_completion(planned):
    rows = [wave(wave_state="DONE", validated=1)] if planned else []
    estate = cd.summarize_estate([fx.scope_progress_row(rows)] if rows else [],
                                 discovered_tables=len(rows) + 4, ineligible_tables=4)
    kind, selected = cd.resolve_next_step(estate, rows, has_plan=planned)
    assert kind == cd.STEP_BLOCKED
    assert "held" in cd.build_directive(estate, kind, selected, {}, []).lower()


def test_d04_partly_blocked_wave_still_owes_restore_before_a_pin():
    rows = [wave(bucket="normal", wave_state="BLOCKED", blocked=1, total_tables=2, validated=1,
                 open_post_convert_holding=1, open_post_convert=1),
            wave(bucket="normal", wave_state="READY", dry_run_ok=1, group_key="c.x", wave_id="x")]
    decision = fx.resolve_with_pins(fx.scope_estate(rows), rows, [{"scope_key": "c.x"}], has_plan=True)
    assert decision["kind"] == cd.STEP_UNFREEZE and decision["wave"]["wave_id"] == "w"
    assert decision["pin_applied_scope"] is None


@pytest.mark.parametrize("change", [
    {"plan_stale": True}, {"plan_run_id": None}, {"plan_run_id": "other"},
    {"wave_id": "w"}, {"wave_id": ""}, {"group_key": ""}, {"bucket": "invalid"},
])
def test_d04_untrusted_plan_has_no_dispatch_or_auto_clear(change):
    rows = [wave(wave_state="DONE", validated=1),
            {**wave(wave_id="x", group_key="c.x", wave_state="READY", bucket="normal",
                    dry_run_ok=1), **change}]
    decision = fx.resolve_with_pins(fx.scope_estate(rows), rows, [{"scope_key": "c.x"}], has_plan=True)
    assert decision["kind"] == cd.STEP_BLOCKED
    assert decision["pin_applied_scope"] is None
    assert not fx.auto_clear_candidates([{"scope_key": "c.s"}], rows, has_plan=True)


@pytest.mark.parametrize("kind", cd.ALL_STEP_KINDS)
def test_no_command_preconfirms_or_offers_a_bypass(kind):
    command = cd.build_exact_command(dict(kind=kind, target_schema="c.s", wave_id="w",
                                          plan_run_id="p", pin_wave=True))
    assert "job_04_convert" not in command
    assert "confirm_execute=true" not in command
    assert "require_" not in command
    if kind in (cd.STEP_CONVERT, cd.STEP_RESUME, cd.STEP_BLOCKED, cd.STEP_DONE):
        assert command == ""
    text = cd.build_directive({}, kind, wave(), {}, [])
    assert "confirm_convert=true" not in text and "require_" not in text
    if kind == cd.STEP_CONVERT:
        assert "review" in text.lower() and "confirm_vacuum_window" in text


@pytest.mark.parametrize("changes", [
    {"converting": 1}, {"blocked": 1}, {"plan_stale": True}, {"rolled_back": 1},
    {"open_pre_convert": 1}, {"open_lease": 1}, {"wave_state": "AWAITING_ACTIONS"},
])
def test_campaign_is_preparation_only_and_cannot_greenlight_uncertainty(changes):
    r = wave(bucket="normal", wave_state="READY", dry_run_ok=1, remaining_tables=1,
             open_pre_convert=0, blocked=0, rolled_back=0, converting=0, converted=0)
    assert cd.schema_go_decision([r], "c.s")["go"]
    assert not cd.schema_go_decision([{**r, **changes}], "c.s")["go"]


def test_scoped_and_estate_schema_share_safety_fields():
    required = {"as_of": "TIMESTAMP", "plan_run_id": "STRING", "scope_key": "STRING",
                "disposition": "STRING", "remaining_reasons": "STRING", "snapshot_id": "STRING",
                "plan_finished": "BOOLEAN", "evidence_complete": "BOOLEAN"}
    for declared in (cd.NEXT_ACTIONS_COLUMNS, fx.BY_SCOPE_COLUMNS):
        assert required.items() <= dict(declared).items()
        assert len(declared) == len(dict(declared))
    row = cd.build_next_action_row(as_of="T", plan_run_id="p", estate={},
                                   next_step_kind=cd.STEP_DONE, next_wave=None, implications={},
                                   blockers=[], prev_summary="", exact_command="", directive="done")
    assert row["disposition"] == "UNKNOWN" and row["evidence_complete"] is False
    assert json.loads(row["remaining_reasons"]) and "done" not in row["directive"]


def test_manual_gate_never_looks_like_conversion_is_the_only_work_left():
    rows = [wave(bucket="normal", wave_state="AWAITING_ACTIONS", dry_run_ok=1,
                 open_pre_convert=1, open_pre_convert_auto=0, open_pre_convert_manual=1)]
    d = fx.resolve_scoped_steps(rows, has_plan=True, evidence_complete=True)["c.s"]
    assert d["kind"] == cd.STEP_ACTIONS and d["disposition"] == "REVIEW"
    assert "ACTIONS" in d["remaining_reasons"] and "CONVERT" not in d["remaining_reasons"]


def test_a_legacy_or_partial_publication_does_not_authorize_a_profile():
    legacy = dict(as_of="T", next_step_kind=cd.STEP_REPLAN, estate_total_schemas=0, estate_discovered_tables=0)
    assert not cd.row_needs_profile(legacy)
    assert not cd.row_needs_profile(dict(legacy, snapshot_id="run", disposition="NOT_ASSESSED",
                                         evidence_complete=False))
