"""The single-wave rehearsal must never enter the old population/maintenance path."""
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / ".e2e"))
import e2e_all


def test_pilot_without_explicit_stage_and_consent_cannot_spawn_population(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["e2e_all.py", "pilot", "--profile", "test", "seed"])
    monkeypatch.setattr(e2e_all, "_run_step", lambda *_: pytest.fail("entered legacy layers"))
    with pytest.raises(SystemExit, match="2"):
        e2e_all.main()


def test_pilot_is_disjoint_from_legacy_layers(monkeypatch):
    import e2e_aws_pilot as pilot

    monkeypatch.setattr(sys, "argv", ["e2e_all.py", "pilot", "--profile", "test", "seed", "--confirm-execute"])
    runner = Mock()
    monkeypatch.setattr(pilot, "Pilot", runner)
    monkeypatch.setattr(e2e_all, "_run_step", lambda *_: pytest.fail("entered legacy layers"))
    assert e2e_all.main() == 0
    runner.return_value.seed.assert_called_once_with()


@pytest.mark.parametrize("base", ["s3://sample/prod", "s3://sample/mtm_e2e_other",
                                   "s3://sample/mtm_e2e/../other", "s3://sample/mtm_e2e/o'ops"])
def test_only_fresh_synthetic_paths(base):
    import e2e_aws_pilot as pilot

    with pytest.raises(ValueError):
        pilot.fresh_path(base)


@pytest.mark.parametrize("writers", [[], [SimpleNamespace(job_id=23)]])
def test_seed_never_replaces_an_existing_table_or_writer(writers):
    import e2e_aws_pilot as pilot

    base = "s3://sample/mtm_e2e/v42"
    assert pilot.fresh_path(base).startswith(base + "/uxpilot/")
    assert pilot.fresh_path(base) != pilot.fresh_path(base)
    p = pilot.Pilot.__new__(pilot.Pilot)
    p.writer_name = "test writer"
    p.schema = "e2e_uxpilot"
    p.j = Mock(catalog="sample")
    p.w = Mock()
    p.w.jobs.list.return_value = writers
    p.j.sql.return_value = [{"matches": "1"}]
    with pytest.raises(ValueError):
        p.seed()
    p.w.jobs.create.assert_not_called()
    p.w.jobs.run_now.assert_not_called()
    assert all(c.args[0].lower().startswith("select") for c in p.j.sql.call_args_list)


def test_prepare_stops_before_freeze_and_requires_lineage():
    from e2e_aws_pilot import Pilot

    p = Pilot.__new__(Pilot)
    p.j = Mock(catalog="sample")
    p.fixture = Mock(return_value="42")
    p.workspace = "7"
    p.schema = "e2e_uxpilot"
    p.name = "sample.e2e_uxpilot.writer_probe"
    p.stage = Mock()
    p.wave = Mock()
    p.check_actions = Mock()
    p.j.sql.return_value = []
    with pytest.raises(ValueError, match="lineage"):
        p.prepare()
    p.stage.assert_not_called()
    p.j.sql.return_value = [{"entity_id": "42", "workspace_id": "7"}]
    p.prepare()
    assert [c.args[0] for c in p.stage.call_args_list] == ["profiler", "wave_planner", "dry_run"]
    assert p.stage.call_args_list[0].args[1] == p.stage.call_args_list[2].args[1] == {
        "catalog_filter": "sample", "schema_filter": "e2e_uxpilot"}
    assert p.stage.call_args_list[1].args[1] == {"pilot_schema": "sample.e2e_uxpilot"}
    p.check_actions.assert_called_once_with("42", "OPEN", "OPEN")
    p.stage.reset_mock()
    p.check_actions.side_effect = ValueError("missing writer")
    with pytest.raises(ValueError, match="missing writer"):
        p.prepare()
    p.stage.assert_called_once_with("profiler", p.filters)


@pytest.mark.parametrize("field,wrong", [("full_name", "sample.other.data"), ("state", "CONVERTING"),
                                          ("operation_id", "owner"), ("planned_table_count", "2"),
                                          ("eligibility", "BLOCKED"), ("bucket", "streaming")])
def test_pilot_cannot_expand_resume_or_take_over(field, wrong):
    from e2e_aws_pilot import Pilot

    p = Pilot.__new__(Pilot)
    p.name = "sample.e2e_uxpilot.writer_probe"
    p.j = Mock()
    p.j.t.side_effect = str
    row = dict(full_name=p.name, bucket="pilot", state="DRY_RUN_OK", eligibility="ELIGIBLE",
               operation_id=None, planned_table_count="1", state_revision="15", plan_run_id="plan", wave_id="wave")
    p.j.sql.return_value = [row]
    assert p.wave("DRY_RUN_OK")["actionable"] == [p.name]
    for wrong_rows in ([], [row, row], [{**row, field: wrong}]):
        p.j.sql.return_value = wrong_rows
        with pytest.raises(ValueError):
            p.wave("DRY_RUN_OK")


def test_wrong_deployment_is_rejected_before_launch():
    from e2e_aws_pilot import Pilot

    p = Pilot.__new__(Pilot)
    p.ids = {"profiler": 1}
    p.w = Mock()
    p.w.jobs.get.return_value.settings.name = "[legacy] managed-table-migration :: 00 profiler"
    p.run = Mock()
    with pytest.raises(ValueError):
        p.stage("profiler", {})
    p.run.assert_not_called()


@pytest.mark.parametrize("change", ["valid", "wrong_id", "name", "root", "schema", "pin_catalog", "pin_action",
                                    "extra_task", "pushed_scope", "truncated", "tail_override"])
def test_conductor_bound_by_both_app_and_stage_must_itself_be_local(monkeypatch, change):
    import e2e_aws_pilot as pilot

    monkeypatch.setattr(pilot.env, "deployment", lambda: "[pilot] test")
    p = pilot.Pilot.__new__(pilot.Pilot)
    p.ids, p.root = {"validate": 21, "conductor": 22}, "/pilot/files/backend/notebooks/"
    p.j, p.w, p.run = SimpleNamespace(catalog="sample", ctl="control"), Mock(), Mock()
    tail = dict(job_id=22)
    ref = Mock(job_id=22)
    ref.as_dict.return_value = tail
    parent = SimpleNamespace(name="[pilot] test :: 05 validate",
                             tasks=[SimpleNamespace(run_job_task=ref, notebook_task=None)])
    pins = dict(manifest_catalog="sample", manifest_schema="control")
    main = dict(notebook_path=p.root + "08_conductor", base_parameters=pins.copy())
    decision = dict(notebook_path=p.root + "08a_focus_pins", base_parameters=pins.copy())
    tasks = [dict(task_key="conductor", notebook_task=main), dict(task_key="pin_decision", notebook_task=decision),
             dict(task_key="gate_pin", condition_task=dict(op="NOT_EQUAL", left="{{job.parameters.pin_action}}",
                                                          right="none"))]
    params = [dict(name=k, default=v) for k, v in dict(pin_action="none", pin_scope="", pin_rank="",
                                                      pin_reason="", operator="").items()]
    settings = dict(name="[pilot] test :: 08 conductor", tasks=tasks, parameters=params)
    job = dict(job_id=22, settings=settings)
    conductor = Mock()
    conductor.as_dict.return_value = job
    p.w.jobs.get.side_effect = lambda job_id: {21: SimpleNamespace(settings=parent), 22: conductor}[job_id]
    if change == "valid":
        p.stage("validate", {})
        p.run.assert_called_once_with(21, "validate", {})
        return
    if change == "wrong_id":
        job["job_id"] = 23
    elif change == "name":
        settings["name"] = "[other] test :: 08 conductor"
    elif change == "root":
        main["notebook_path"] = "/other/08_conductor"
    elif change == "schema":
        main["base_parameters"]["manifest_schema"] = "other"
    elif change == "pin_catalog":
        decision["base_parameters"]["manifest_catalog"] = "other"
    elif change == "pin_action":
        params[0]["default"] = "clear"
    elif change == "extra_task":
        tasks.append(dict(task_key="foreign", run_job_task={"job_id": 99}))
    elif change == "pushed_scope":
        params.append(dict(name="manifest_schema", default="other"))
    elif change == "truncated":
        job["has_more"] = True
    elif change == "tail_override":
        tail["job_parameters"] = {"pin_action": "clear"}
    with pytest.raises(ValueError):
        p.stage("validate", {})
    p.run.assert_not_called()


@pytest.fixture
def bracket():
    from e2e_aws_pilot import Pilot

    p = Pilot.__new__(Pilot)
    p.name = "sample.e2e_uxpilot.writer_probe"
    p.workspace = "7"
    p.fixture = Mock(return_value="42")
    p.wave = Mock(return_value={"plan_run_id": "plan", "wave_id": "wave", "scope_digest": "a" * 64})
    p.stage = Mock(return_value=11)
    p.j = Mock()
    p.j.t.side_effect = str
    return p


def test_freeze_checks_both_sides_of_writer_transition(bracket):
    p = bracket
    p.j.sql.return_value = []
    p.check_actions = Mock()
    p.check_ledger = Mock()
    p.freeze()
    p.stage.assert_called_once_with("freeze", {"plan_run_id": "plan", "wave_id": "wave", "confirm_execute": "true"})
    assert [c.args for c in p.fixture.call_args_list] == [("EXTERNAL", "UNPAUSED"), ("EXTERNAL", "PAUSED")]
    p.check_ledger.assert_called_once_with("42", "FROZEN")


@pytest.mark.parametrize("change", ["extra", "foreign", "missing", "wrong", "stale_ledger"])
def test_never_pause_another_resource(bracket, change):
    p = bracket
    actions = [dict(full_name=p.name, action_kind=k, target_id="42", status="OPEN")
               for k in ("STOP_WRITER_JOB", "RESTART_WRITER_JOB")]
    jobs = [dict(full_name=p.name, entity_id="42", actor_workspace_id="7", writer_class="SCHEDULED_JOB")]
    if change == "extra":
        actions.append({**actions[0], "target_id": "43"})
    elif change == "foreign":
        jobs[0]["actor_workspace_id"] = "8"
    elif change == "missing":
        jobs.clear()
    elif change == "wrong":
        actions[0]["target_id"] = "43"
    p.j.sql.side_effect = lambda q: (actions if "migration_actions" in q else jobs if "writer_sources" in q
                                     else [{}] if change == "stale_ledger" else [])
    with pytest.raises(ValueError):
        p.freeze()
    p.stage.assert_not_called()


@pytest.mark.parametrize("wrong", [{"status": "FREEZE_PENDING"}, {"target_id": "91"}, {"dry_run": "true"},
                                   {"op_kind": "PAUSE_JOB"}, {"prior_pause_status": "PAUSED"}])
def test_unverified_freeze_is_not_ready(bracket, wrong):
    p = bracket
    row = dict(full_name=p.name, target_id="42", op_kind="PAUSE_WRITER_JOB", dry_run="false",
               prior_pause_status="UNPAUSED", status="FROZEN")
    p.j.sql.return_value = [row]
    p.check_ledger("42", "FROZEN")
    p.j.sql.return_value = [{**row, **wrong}]
    with pytest.raises(ValueError):
        p.check_ledger("42", "FROZEN")


@pytest.mark.parametrize("omit", ["--confirm-execute", "--confirm-compaction-paused", "--confirm-vacuum-window",
                                  "--plan", "--wave", "--digest"])
def test_no_implicit_approval_or_unpinned_conversion(monkeypatch, omit):
    import e2e_aws_pilot as pilot

    runner = Mock()
    monkeypatch.setattr(pilot, "Pilot", runner)
    flags = {"--confirm-execute": [], "--confirm-compaction-paused": [], "--confirm-vacuum-window": [],
             "--plan": ["plan"], "--wave": ["wave"], "--digest": ["a" * 64]}
    args = [v for k, vs in flags.items() if k != omit for v in [k, *vs]]
    with pytest.raises(SystemExit, match="2"):
        pilot.main(["convert", "--profile", "test", *args])
    runner.assert_not_called()


def test_convert_only_submits_the_reviewed_wave_once(bracket):
    p = bracket
    p.review = Mock(return_value=p.wave.return_value)
    for pins in [("old", "wave", "a" * 64), ("plan", "other", "a" * 64), ("plan", "wave", "b" * 64)]:
        with pytest.raises(ValueError):
            p.convert(*pins)
    p.stage.assert_not_called()
    p.convert("plan", "wave", "a" * 64)
    p.stage.assert_called_once_with("convert", {
        "expected_plan_run_id": "plan", "wave_ids": "wave", "expected_scope_digest": "a" * 64,
        "confirm_compaction_paused": "true", "confirm_vacuum_window": "true"})


def test_validate_never_launches_restore(bracket):
    p = bracket
    p.j.catalog, p.schema = "sample", "e2e_uxpilot"
    p.validate()
    p.stage.assert_called_once_with("validate", p.filters)
    assert [c.args for c in p.wave.call_args_list] == [("CONVERTED",), ("VALIDATED",)]


def test_restore_requires_paused_writer_and_verified_resume(bracket):
    p = bracket
    p.check_ledger, p.check_actions = Mock(), Mock()
    p.restore()
    p.stage.assert_called_once_with("unfreeze_verify", {"plan_run_id": "plan", "wave_id": "wave",
                                                       "confirm_execute": "true"})
    assert [c.args for c in p.fixture.call_args_list] == [("MANAGED", "PAUSED"), ("MANAGED", "UNPAUSED")]
    assert [c.args for c in p.check_ledger.call_args_list] == [("42", "FROZEN"), ("42", "UNFROZEN")]
    p.check_actions.assert_called_with("42", "DONE", "DONE")


def test_unknown_submission_does_not_relaunch(bracket):
    p = bracket
    p.w = Mock()
    p.w.jobs.run_now.side_effect = TimeoutError("lost response")
    with pytest.raises(TimeoutError):
        p.run(1, "convert", {"wave_ids": "wave"})
    assert p.w.jobs.run_now.call_count == 1


@pytest.mark.parametrize("stage", ["review", "verify"])
def test_read_only_never_accepts_confirm(monkeypatch, stage):
    import e2e_aws_pilot as pilot

    runner = Mock()
    monkeypatch.setattr(pilot, "Pilot", runner)
    with pytest.raises(SystemExit, match="2"):
        pilot.main(["--profile", "test", stage, "--confirm-execute"])
    runner.assert_not_called()


def test_verify_needs_exact_runs_and_original_digest(monkeypatch):
    import e2e_aws_pilot as pilot

    runner = Mock()
    monkeypatch.setattr(pilot, "Pilot", runner)
    flags = {"--convert-run": "1", "--validate-run": "2", "--restore-run": "3", "--digest": "a" * 64}
    for omit in flags:
        with pytest.raises(SystemExit, match="2"):
            pilot.main(["verify", "--profile", "test", *[x for k, v in flags.items() if k != omit for x in (k, v)]])
    runner.assert_not_called()
    pilot.main(["verify", "--profile", "test", *[x for pair in flags.items() for x in pair]])
    runner.return_value.verify.assert_called_once_with("a" * 64, 1, 2, 3)


@pytest.fixture
def executed(bracket):
    from .test_cycles import NAME, event
    from migration.reviewed_scope import wave_snapshot

    p = bracket
    p.name, p.ids, p.w = NAME, {"convert": 21}, Mock()
    p.w.tables.get.return_value = SimpleNamespace(full_name=NAME, table_type="MANAGED", table_id="uc:1")
    member = dict(full_name=NAME, plan_run_id="p", wave_id="w", bucket="pilot", state="DRY_RUN_OK",
                  eligibility="ELIGIBLE", state_revision="38", operation_id=None)
    snap = wave_snapshot("p", "w", [member])
    inputs = dict(expected_plan_run_id="p", wave_ids="w", expected_scope_digest=snap["scope_digest"],
                  confirm_compaction_paused="true", confirm_vacuum_window="true")
    params = [dict(name=k, value=v, default="") for k, v in inputs.items()]
    params += [dict(name=k, default=v) for k, v in dict(allow_unreviewed="false", target_schema="", bucket="").items()]
    run = dict(job_id=21, run_id=31, job_run_id=31, job_parameters=params, repair_history=[{"type": "ORIGINAL"}],
               state=dict(life_cycle_state="TERMINATED", result_state="SUCCESS"))
    p.w.jobs.get_run.return_value.as_dict.return_value = run
    detail = dict(kind="claim_requested", workspace_id="7", expected_revision=38)
    claim = dict(action="LIFECYCLE_CLAIM", phase="STARTED", full_name=NAME, from_state="DRY_RUN_OK",
                 job_id="21", job_run_id="31", operation_id="convert:1", detail=json.dumps(detail))
    claims = [claim]
    events = [dict(event(phase), job_run_id="31", job_id="21", audit_id_count="1", pre_convert_version="1",
                   start_us="100", end_us="120" if phase == "SUCCESS" else None)
              for phase in ("STARTED", "SUCCESS")]
    p.j.sql.side_effect = lambda sql: ([{"conversion_cycle_id": "cycle:1"}] if "table_manifest" in sql
                                      else events + (claims if "LIFECYCLE_CLAIM" in sql else []))
    return p, snap, run, claims


def test_only_exact_reviewed_attempt_proves_conversion(executed):
    p, snap, _, _ = executed
    assert p.proof(snap, 31) == "cycle:1"
    p.w.jobs.get_run.assert_called_once_with(run_id=31, include_history=True)
    p.w.jobs.run_now.assert_not_called()


@pytest.mark.parametrize("key,value", [
    ("expected_scope_digest", "0" * 64), ("expected_plan_run_id", "old"), ("wave_ids", "w,other"),
    ("allow_unreviewed", "true"), ("target_schema", "c.s"), ("bucket", "normal"),
    ("confirm_compaction_paused", "false"), ("confirm_vacuum_window", "false"),
])
def test_same_wave_cannot_substitute_another_launch_or_default(executed, key, value):
    p, snap, run, _ = executed
    param = next(v for v in run["job_parameters"] if v["name"] == key)
    param["value"] = value
    with pytest.raises(ValueError):
        p.proof(snap, 31)


@pytest.mark.parametrize("operator,creator,ok", [
    ("op@example.invalid", "op@example.invalid", True),   # app/MCP server stamp for the launching user
    ("other@example.invalid", "op@example.invalid", False),
    ("op@example.invalid", None, False),
    ("", "op@example.invalid", True),                      # blank = the job default
])
def test_server_injected_operator_must_name_the_run_creator(executed, operator, creator, ok):
    # A UI or MCP launch adds `operator` server-side (jobs.md). It attributes the run; it may only
    # name the identity Jobs records as the run creator, never another person.
    p, snap, run, _ = executed
    run["job_parameters"].append(dict(name="operator", default="", **({"value": operator} if operator else {})))
    if creator:
        run["creator_user_name"] = creator
    if ok:
        assert p.proof(snap, 31) == "cycle:1"
    else:
        with pytest.raises(ValueError):
            p.proof(snap, 31)


@pytest.mark.parametrize("change", ["duplicate", "missing", "default_only", "revision", "owner", "workspace",
                                    "absent_claim", "two_claims", "other_job", "other_run", "repair", "partial"])
def test_pilot_requires_both_job_inputs_and_exact_claim(executed, change):
    p, snap, run, claims = executed
    params, claim = run["job_parameters"], claims[0]
    if change == "duplicate":
        params.append(params[0])
    elif change == "missing":
        params.pop(0)
    elif change == "default_only":
        params[4]["default"] = params[4].pop("value")
    elif change in ("revision", "workspace"):
        field = {"revision": "expected_revision", "workspace": "workspace_id"}[change]
        claim["detail"] = json.dumps({**json.loads(claim["detail"]), field: 39 if change == "revision" else "8"})
    elif change == "owner":
        claim["operation_id"] = "convert:2"
    elif change == "absent_claim":
        claims.clear()
    elif change == "two_claims":
        claims.append(claim)
    elif change == "other_job":
        run["job_id"] = 22
    elif change == "other_run":
        run["run_id"] = 32
    elif change == "repair":
        run["repair_history"].append({"type": "REPAIR"})
    elif change == "partial":
        run["next_page_token"] = "more"
    with pytest.raises(ValueError):
        p.proof(snap, 31)
