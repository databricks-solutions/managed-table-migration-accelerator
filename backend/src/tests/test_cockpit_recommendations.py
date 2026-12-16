"""H6.2: exercise 09's snapshot, briefing and ACT cells with actual conductor rows."""
from datetime import datetime
import html
import json
from pathlib import Path
import sqlite3
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from migration import conductor as cd, focus as fx


NOTEBOOK = Path(__file__).resolve().parents[2] / "notebooks/09_cockpit.py"
SOURCE = NOTEBOOK.read_text()
NOW = datetime(2026, 12, 1)


def _publish(*, state="converted", bucket="streaming", held=0, no_plan=False, assessed=False, eligible=0,
             **wave_fields):
    rows = [] if no_plan else [dict(
        group_key="cat.sch", bucket=bucket, wave_id="w", wave_order=0, plan_run_id="p",
        wave_state={"validated": "DONE", "pending": "AWAITING_ACTIONS"}.get(state, "IN_PROGRESS"),
        total_tables=1, converted=int(state == "converted"), converting=int(state == "converting"),
        validated=int(state in ("validated", "pending")), remaining_tables=int(state == "converting"),
        open_lease=0, pending_restore=int(state == "pending"), open_post_convert=int(state == "pending"),
        open_post_convert_holding=int(state == "pending"),
    )]
    if rows:
        rows[0].update(wave_fields)
    plan = "p" if rows else None
    planned = sum(w["total_tables"] for w in rows)
    key = wave_fields.get("group_key", "cat.sch")
    extras = {key: dict(discovered_tables=planned + held + eligible, ineligible_tables=held)}
    estate = dict(cd.summarize_estate([fx.scope_progress_row(rows)] if rows else [], **extras[key]),
                  evidence_complete=True, assessed_empty=assessed, unplanned_tables=eligible)
    observation = dict(estate=estate, waves=rows, extras=extras, plan_run_id=plan)
    extras[key]["unplanned_tables"] = eligible
    scopes = fx.resolve_scoped_steps(rows, extras=extras, has_plan=bool(rows), evidence_complete=True)
    d = fx.resolve_with_pins(estate, rows, [], has_plan=bool(rows), scoped=scopes)
    wave, kind = d["wave"], d["kind"]
    common = dict(as_of=NOW, snapshot_id="run", plan_run_id=plan)
    row = cd.build_next_action_row(
        **common, estate={**estate, **d}, next_step_kind=kind, next_wave=wave, blockers=[], prev_summary="",
        implications=cd.build_implications(kind, wave, [], []), focus_pins=[],
        exact_command=cd.build_exact_command(dict(kind=kind, target_schema=key, plan_run_id=plan,
                                                 wave_id="w" if rows else None,
                                                 needs_profile=d["disposition"] == "NOT_ASSESSED")),
        directive=cd.build_directive({**estate, **d}, kind, wave, {}, []))
    return [row], fx.build_scoped_rows(scopes, rows, **common), observation


def _cockpit(estate, scoped, observation, *, focus=False, before_launch=None, action="advance"):
    def sql(query, args=None):
        if "wave_status" in query:
            return SimpleNamespace(collect=lambda: [])
        if "migration_next_actions_by_scope" in query:
            rows = scoped
        else:
            assert "migration_next_actions" in query
            stamps = dict(last_changed=None, last_profile=None, last_action=None, last_freeze=None,
                          last_optimization=None, last_audit=None, last_started=None, last_ended=None)
            rows = [{"claims": 0, **stamps, **r} for r in estate]
        return SimpleNamespace(collect=lambda: [SimpleNamespace(asDict=lambda r=r, **_: dict(r)) for r in rows])

    widgets = dict(action=action, target_schema="cat.sch" if focus else "")
    jobs = Mock()
    jobs.get_run.return_value = SimpleNamespace(run_id=9, state=None, run_page_url="")

    def list_runs(**kwargs):
        if before_launch:
            before_launch()
        return []

    jobs.list_runs.side_effect = list_runs
    env = dict(spark=SimpleNamespace(sql=sql), pg=SimpleNamespace(read_recommendation_snapshot=lambda *_: observation),
               w=SimpleNamespace(jobs=jobs), html=html, json=json, cd=cd, fx=fx,
               dbutils=SimpleNamespace(widgets=SimpleNamespace(text=lambda k, d, *_: widgets.setdefault(k, d),
                                                             dropdown=lambda k, d, *_: widgets.setdefault(k, d),
                                                             get=widgets.__getitem__)),
               next_actions_fqn="migration_next_actions", wave_status_fqn="wave_status",
               displayHTML=Mock(), _run_link=Mock(),
               JOB_IDS={"00_profiler": 1, "02_wave_planner": 2, "08_conductor": 8,
                        "05_validate": 5, "05b_unfreeze_verify": 55})

    def cell(marker):
        return next(c for c in SOURCE.split("# COMMAND ----------") if marker in c)

    reader = SOURCE[SOURCE.index("def _read_latest_next_action("):SOURCE.index("# Repaint the location widgets")]
    for part in (cell('dbutils.widgets.dropdown("action"'), reader, cell("def _reco_card_html(")):
        exec(compile(part, str(NOTEBOOK), "exec"), env)
    card = env["displayHTML"].call_args.args[0]
    exec(compile(cell("def _launch("), str(NOTEBOOK), "exec"), env)
    return card, jobs.run_now


@pytest.mark.parametrize("skew", ["old_scope", "old_time", "old_plan", "missing", "duplicate", "legacy",
                                  "unknown", "incomplete", "wrong_scope", "tied_estate", "no_estate",
                                  "old_estate", "stale_live_plan", "stale_live_counts", "unreadable",
                                  "stale_count", "missing_directive", "legacy_resume", "stale_group"])
def test_focus_never_falls_back_or_shows_a_stale_directive(skew):
    estate, scoped, live = _publish()
    for row in estate + scoped:
        row.update(directive="do not relay this", exact_command="unsafe command")
    if skew == "missing":
        scoped.clear()
    elif skew == "duplicate":
        scoped *= 2
    elif skew == "tied_estate":
        estate *= 2
    elif skew == "no_estate":
        estate.clear()
    elif skew == "legacy":
        scoped[0].pop("disposition")
    elif skew == "old_estate":
        estate[0]["snapshot_id"] = None
    elif skew == "stale_live_plan":
        live["plan_run_id"] = "new"
    elif skew == "stale_live_counts":
        live = _publish(state="pending")[2]
    elif skew == "unreadable":
        live["estate"]["evidence_complete"] = False
    else:
        scoped[0].update({"old_scope": dict(snapshot_id="other"), "old_time": dict(as_of=datetime(2025, 1, 1)),
                          "old_plan": dict(plan_run_id="different"), "incomplete": dict(evidence_complete="true"),
                          "stale_count": dict(plan_stale_waves=1), "missing_directive": dict(directive=None),
                          "legacy_resume": dict(resume_needed=True), "stale_group": dict(next_group_key="cat.old"),
                          "unknown": dict(disposition="UNKNOWN"), "wrong_scope": dict(scope_key="cat.other")}[skew])
    card, launch = _cockpit(estate, scoped, live, focus=True)
    assert "UNKNOWN" in card and "action=advance" not in card
    assert "do not relay" not in card and "unsafe" not in card
    launch.assert_not_called()


@pytest.mark.parametrize("focus", [False, True])
@pytest.mark.parametrize("state,reason,job", [("converted", "VALIDATION", 5), ("pending", "PENDING_RESTART", 55)])
def test_opt_out_preserves_streaming_followup_on_exact_scope(focus, state, reason, job):
    card, launch = _cockpit(*_publish(state=state), focus=focus)
    assert "ACTIVE" in card and reason in card and "STREAMING" in card
    launch.assert_called_once()
    assert launch.call_args.kwargs["job_id"] == job
    params = launch.call_args.kwargs["job_parameters"]
    assert params == (dict(catalog_filter="cat", schema_filter="sch") if job == 5 else
                      dict(plan_run_id="p", wave_id="w", confirm_execute="false"))


@pytest.mark.parametrize("focus", [False, True])
def test_act_rechecks_after_the_jobs_read(focus):
    data = _publish()

    def publish_new():
        for row in data[0] + data[1]:
            row["snapshot_id"] = "newer"

    _, launch = _cockpit(*data, focus=focus, before_launch=publish_new)
    launch.assert_not_called()


@pytest.mark.parametrize("field", ["last_changed", "last_profile", "last_action", "last_freeze",
                                   "last_optimization", "last_audit", "last_started", "last_ended"])
@pytest.mark.parametrize("focus", [False, True])
def test_later_evidence_invalidates_snapshot_even_when_counts_match(focus, field):
    estate, scoped, live = _publish()
    estate[0][field] = datetime(2026, 12, 2)
    card, launch = _cockpit(estate, scoped, live, focus=focus)
    assert "UNKNOWN" in card
    launch.assert_not_called()


def test_cockpit_reader_queries_material_changes_and_only_blocks_claimed_completion():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript("""
        CREATE TABLE migration_next_actions(as_of, disposition);
        INSERT INTO migration_next_actions VALUES (2,'FINISHED');
        CREATE TABLE table_manifest(updated_at, optimize_run_at, operation_id);
        INSERT INTO table_manifest VALUES (1,1,NULL);
        CREATE TABLE profiler_run_ledger(finished_at);
        CREATE TABLE migration_actions(updated_at);
        CREATE TABLE freeze_ledger(updated_at);
        CREATE TABLE audit_log(action,created_at,start_time,end_time);
        INSERT INTO audit_log VALUES ('PIN_AUTO_CLEARED',3,NULL,NULL),('CONVERT_AUTHORITY',3,NULL,NULL);
    """)

    def sql(query):
        rows = db.execute(query.replace("c.s.", "")).fetchall()
        return SimpleNamespace(collect=lambda: [SimpleNamespace(asDict=lambda r=r, **_: dict(r)) for r in rows])

    env = dict(spark=SimpleNamespace(sql=sql), MANIFEST_CATALOG="c", MANIFEST_SCHEMA="s",
               next_actions_fqn="migration_next_actions", TARGET_SCHEMA_OVERRIDE="")
    code = SOURCE[SOURCE.index("def _read_latest_next_action("):SOURCE.index("def _matches_decision(")]
    exec(compile(code, str(NOTEBOOK), "exec"), env)
    read = env["_read_latest_next_action"]
    assert read()[0]["disposition"] == "FINISHED"
    for statement in ("INSERT INTO migration_actions VALUES (3)", "INSERT INTO freeze_ledger VALUES (3)",
                      "INSERT INTO audit_log VALUES ('REOPEN_ACTION',3,NULL,NULL)",
                      "INSERT INTO audit_log VALUES ('ENABLE_AUTO_LIQUID',1,1,3)",
                      "UPDATE table_manifest SET optimize_run_at=3"):
        db.execute("SAVEPOINT check_clock")
        db.execute(statement)
        with pytest.raises(ValueError, match="newer"):
            read()
        db.execute("ROLLBACK TO check_clock")
        db.execute("RELEASE check_clock")
    db.execute("UPDATE table_manifest SET operation_id='busy'")
    with pytest.raises(ValueError, match="claim"):
        read()
    db.execute("UPDATE migration_next_actions SET disposition='REVIEW'")
    assert read()[0]["disposition"] == "REVIEW"
    db.close()


@pytest.mark.parametrize("focus", [False, True])
def test_no_optimize_after_08c_or_reopened_finish_work(focus):
    data = _publish(state="validated", wave_state="AWAITING_ACTIONS", optimize_pending=True)
    assert data[0][0]["next_step_kind"] == "optimize"
    for live in (_publish(state="validated")[2],
                 _publish(state="pending", open_reshare=1, optimize_pending=True)[2]):
        card, launch = _cockpit(*data[:2], live, focus=focus)
        assert "UNKNOWN" in card
        launch.assert_not_called()


@pytest.mark.parametrize("focus", [False, True])
def test_eligible_without_plan_still_uses_planner(focus):
    card, launch = _cockpit(*_publish(no_plan=True, eligible=2), focus=focus)
    assert "NEEDS_PLAN" in card
    assert launch.call_args.kwargs["job_id"] == 2


@pytest.mark.parametrize("options,disposition,reason", [
    (dict(state="converting"), "REVIEW", "RECOVERY"),
    (dict(held=4, state="validated"), "REVIEW", "HELD"),
    (dict(no_plan=True, held=4), "REVIEW", "HELD"),
    (dict(no_plan=True, assessed=True), "EMPTY", "no active tables"),
    (dict(state="validated"), "FINISHED", "no outstanding migration"),
])
def test_display_only_rows_have_no_command_or_advance_hint(options, disposition, reason, capsys):
    estate, scopes, live = _publish(**options)
    estate[0]["exact_command"] = "unsafe command"
    card, launch = _cockpit(estate, scopes, live)
    assert disposition in card and reason in card and "action=advance" not in card
    assert "unsafe command" not in card and "every in-scope schema" not in capsys.readouterr().out
    if options.get("held") and not options.get("no_plan"):
        assert "Plan finished: yes" in card
    launch.assert_not_called()


def test_profile_is_no_longer_suggested_after_successful_empty_profile():
    estate, scopes, live = _publish(no_plan=True)
    card, launch = _cockpit(estate, scopes, live)
    assert "NOT_ASSESSED" in card and launch.call_args.kwargs["job_id"] == 1
    card, launch = _cockpit(estate, scopes, _publish(no_plan=True, assessed=True)[2])
    assert "UNKNOWN" in card
    launch.assert_not_called()


@pytest.mark.parametrize("focus", [False, True])
def test_rounded_progress_and_blockers_do_not_hide_restarts(focus):
    options = dict(state="validated", bucket="normal", total_tables=3000, validated=2999,
                   remaining_tables=1, blocked=1, wave_state="BLOCKED")
    data = _publish(**options)
    assert data[0][0]["estate_pct_validated"] == 100.0
    card, launch = _cockpit(*data, focus=focus)
    assert "REVIEW" in card and "BLOCKED" in card
    launch.assert_not_called()
    card, launch = _cockpit(*_publish(**options, pending_restore=1), focus=focus)
    assert "PENDING_RESTART" in card and "BLOCKED" in card
    assert launch.call_args.kwargs["job_id"] == 55


@pytest.mark.parametrize("focus", [False, True])
def test_advisory_deferrals_remain_visible_but_do_not_hold_completion(focus):
    card, launch = _cockpit(*_publish(state="validated", deferred_post_convert=1), focus=focus)
    assert "FINISHED" in card and "deferred" in card
    launch.assert_not_called()


def test_validate_does_not_expand_literal_names_into_like_patterns():
    _, launch = _cockpit(*_publish(group_key="cat_a.sch%1"))
    assert launch.call_args.kwargs["job_parameters"] == dict(catalog_filter=r"cat\_a", schema_filter=r"sch\%1")
    _, launch = _cockpit(*_publish(group_key="cat.sch*"))
    launch.assert_not_called()
