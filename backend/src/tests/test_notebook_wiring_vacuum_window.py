"""Exercise the cockpit widget and ACT cells locally, with a recording Jobs API."""
import html
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import ANY, Mock, call
from uuid import UUID

import pytest
import yaml
from databricks.sdk.service.jobs import JobsAPI

BACKEND = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(BACKEND / "src"))

from migration import conductor as cd, install as ins, parallelism as pl  # noqa: E402

WINDOW = "confirm_vacuum_window"
SINGLE = "09_cockpit"
BULK = "11_bulk_cockpit"
WAVE_DIGEST = "a" * 64
BATCH_DIGEST = "b" * 64
APPROVE = {"confirm_convert": "true", WINDOW: "true"}


@pytest.mark.parametrize("job,task,notebook", [
    ("job_04_convert", "convert_waves", "04_convert"),
    ("job_11_bulk_convert", "convert_batch", "04_convert"),
    ("job_11e_bulk_cockpit", "bulk_cockpit", BULK),
])
def test_job_passes_a_separate_default_false_window(job, task, notebook):
    spec = yaml.safe_load((BACKEND / "resources" / f"{job}.yml").read_text())["resources"]["jobs"][job]
    assert [p["default"] for p in spec["parameters"] if p["name"] == WINDOW] == ["false"]
    outer = next(t for t in spec["tasks"] if t["task_key"] == task)
    inner = outer.get("for_each_task", {}).get("task", outer)["notebook_task"]
    assert inner["notebook_path"] == f"../notebooks/{notebook}.py"
    assert inner["base_parameters"][WINDOW] == "{{job.parameters.confirm_vacuum_window}}"


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
def test_cockpits_never_prefill_the_attestation(notebook):
    source = (BACKEND / "notebooks" / f"{notebook}.py").read_text()
    assert 'dbutils.widgets.dropdown("confirm_vacuum_window", "false"' in source
    assert "confirm_vacuum_window=true" not in source
    assert '"confirm_vacuum_window": "true"' not in source


def _wave(resume=False):
    return dict(plan_run_id="p", wave_id="wave_01", bucket="normal", scope_digest=WAVE_DIGEST,
                members=[dict(full_name="cat.sch.café", eligibility="ELIGIBLE",
                              state="DRY_RUN_OK", state_revision=7),
                         dict(full_name="cat.sch.finished", eligibility="ELIGIBLE",
                              state="VALIDATED", state_revision=11)],
                actionable=["cat.sch.café"])


def _batch(resume=False):
    peer = dict(_wave(), wave_id="wave_02", scope_digest="c" * 64,
                members=[dict(full_name="cat.peer.𐀀", eligibility="ELIGIBLE", state="DRY_RUN_OK",
                              state_revision=0)], actionable=["cat.peer.𐀀"])
    return dict(plan_run_id="p", batch_id="b", batch_digest=BATCH_DIGEST, waves=[_wave(resume), peer])


def _run(notebook, *, resume=False, repeat=False, fail_launch=False, before_act=None,
         snapshot=None, rejected=None, recommendation=None, focus=False, rollup=None,
         recorded=None, during_capability=None, conductor_id=83, **params):
    echo = ({"expected_plan_run_id": "p", "expected_scope_digest": WAVE_DIGEST}
            if notebook == SINGLE else {"plan_run_id": "p", "batch_id": "b",
                                        "expected_batch_digest": BATCH_DIGEST})
    values = {"action": "advance", **echo, **params}
    widgets = SimpleNamespace(text=lambda k, default, *_: values.setdefault(k, default),
                              dropdown=lambda k, default, *_: values.setdefault(k, default),
                              get=values.__getitem__)
    recorded = recorded or Mock()
    jobs, review = recorded.jobs, recorded.review
    from migration.lineage import needs_inspection
    review.needs_inspection = needs_inspection
    jobs.list_runs.return_value = []
    jobs.get_run.return_value = SimpleNamespace(run_id=1, state=None, run_page_url="")
    if fail_launch:
        jobs.run_now.side_effect = TimeoutError("unknown child launch")
    review.read_wave.return_value = _wave(resume) if snapshot is None else snapshot
    review.read_batch.return_value = _batch(resume) if snapshot is None else snapshot
    if rejected == "read":
        review.read_wave.side_effect = review.read_batch.side_effect = ValueError("missing manifest row")
    elif rejected == "deployment":
        review.require_capability.side_effect = ValueError("old job")
    elif rejected == "runs":
        jobs.list_runs.side_effect = PermissionError("unknown active runs")
    if during_capability:
        review.require_capability.side_effect = lambda *_, **kw: values.update(during_capability)
    summary = dict(plan_run_id="p", batch_id="b", member_wave_ids=["wave_01", "wave_02"],
                   disposition="ACTIVE", next_step="bulk_convert", evidence_complete=True,
                   table_count=3, convert_ready=not resume, resume_convert=resume)
    summary.update(rollup or {})
    env = dict(dbutils=SimpleNamespace(widgets=widgets, notebook=recorded.notebook), w=SimpleNamespace(jobs=jobs),
               spark=Mock(), review=review, json=json, wave_status_fqn="wave_status",
               JOB_IDS={"04_convert": 4, "11_bulk_convert": 11, "06_rollback": 6, "07_cleanup": 7,
                        "08_conductor": conductor_id,
                        "03c_freeze": 3, "03d_lease_ownership": 30, "05b_unfreeze_verify": 5},
               html=html, displayHTML=Mock(), _run_link=Mock(), cd=cd, pl=pl,
               NXT={"next_step_kind": cd.STEP_RESUME if resume else cd.STEP_CONVERT,
                    "disposition": "ACTIVE", "evidence_complete": True, "remaining_reasons": '["CONVERT"]',
                    "as_of": "now", "snapshot_id": "snapshot", "plan_finished": False,
                    "scope_key": "cat.sch" if focus else "*",
                    "next_selector": "cat.sch", "next_bucket": "normal",
                    "plan_run_id": "p", "next_wave_id": "wave_01", **(recommendation or {})},
               FOCUS_ROW=focus, RECO_STEP=None, ROLLUP_BY_BATCH={"b": summary},
               _fresh_decision=lambda r: recorded.current.return_value is not False,
               TM=Mock(), tm=Mock(), ROLLUPS=[summary], LEASE_NOTE="",
               JOINED_ROWS=[dict(plan_run_id="p", batch_id="b", wave_id=wid, wave_state="READY")
                            for wid in summary["member_wave_ids"]])
    env["spark"].table.side_effect = PermissionError("advisory unavailable")
    path = BACKEND / "notebooks" / f"{notebook}.py"
    cells = path.read_text().split("# COMMAND ----------")
    for _ in range(2 if repeat else 1):
        for marker in ('dbutils.widgets.dropdown("action"', 'if ACTION == "show":'):
            cell, = [c for c in cells if marker in c]
            if before_act and marker == 'if ACTION == "show":':
                values.update(before_act)
            try:
                exec(compile(cell, str(path), "exec"), env)
            except TimeoutError:
                assert fail_launch
    if notebook == BULK and not fail_launch:
        exit_cell, = [c for c in cells if "dbutils.notebook.exit(" in c]
        exec(compile(exit_cell, str(path), "exec"), env)
    return jobs.run_now


def test_bulk_advance_rechecks_the_published_decision_before_launch():
    recorded = Mock()
    recorded.current.return_value = False
    _run(BULK, confirm_convert="true", confirm_vacuum_window="true", recorded=recorded).assert_not_called()


@pytest.mark.parametrize("skew", [
    {"disposition": "UNKNOWN"}, {"disposition": "REVIEW", "remaining_reasons": '["RECOVERY"]'},
    {"disposition": None}, {"evidence_complete": None}, {"evidence_complete": "true"},
    {"snapshot_id": None}, {"as_of": None}, {"next_step_kind": cd.STEP_RESUME},
])
def test_single_cached_act_never_launches_legacy_or_review_rows(skew):
    _run(SINGLE, recommendation=skew, **APPROVE).assert_not_called()


def test_single_rechecks_even_after_capability_lookup():
    recorded = Mock()
    recorded.current.return_value = False
    _run(SINGLE, recorded=recorded, **APPROVE).assert_not_called()


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
@pytest.mark.parametrize("resume", [False, True])
@pytest.mark.parametrize("revoked", ["false", "", "True", " true "])
def test_cockpit_cannot_combine_old_convert_consent_with_new_window(notebook, resume, revoked):
    launch = _run(notebook, resume=resume, confirm_convert="true", confirm_vacuum_window="false",
                  before_act={"confirm_convert": revoked, WINDOW: "true"})
    launch.assert_not_called()


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
@pytest.mark.parametrize("fail_launch", [False, True])
def test_cockpit_cannot_replay_a_consumed_confirmation(notebook, fail_launch):
    launch = _run(notebook, repeat=True, fail_launch=fail_launch,
                  confirm_convert="true", confirm_vacuum_window="true")
    assert launch.call_count == 1
    token = launch.call_args.kwargs["idempotency_token"]
    assert UUID(token).version == 4 and UUID(token).hex == token


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
def test_each_approval_sends_one_fresh_token_in_the_sdk_request(notebook):
    transport = Mock()
    transport.do.return_value = {"run_id": 1}
    sdk = JobsAPI(transport)
    for _ in range(2):
        recorded = Mock()
        recorded.jobs.run_now.side_effect = sdk.run_now
        _run(notebook, recorded=recorded, **APPROVE).assert_called_once()
    assert transport.do.call_count == 2
    tokens = set()
    for args, kwargs in transport.do.call_args_list:
        assert args[0] == "POST" and args[1].endswith("/jobs/run-now")
        body = kwargs["body"]
        assert "idempotency_token" not in body["job_parameters"]
        token = body["idempotency_token"]
        assert UUID(token).version == 4 and UUID(token).hex == token
        tokens.add(token)
    assert len(tokens) == 2


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
@pytest.mark.parametrize("conductor_id", [None, 84])
def test_conversion_refuses_unresolved_or_mismatched_conductor(notebook, conductor_id):
    recorded = Mock()
    check = recorded.review.require_capability
    check.side_effect = ValueError("wrong conductor")
    _run(notebook, recorded=recorded, conductor_id=conductor_id, **APPROVE).assert_not_called()
    if conductor_id is None:
        check.assert_not_called()
    else:
        check.assert_called_once()
        assert check.call_args.kwargs["conductor_id"] == conductor_id


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
def test_cockpit_resolves_only_the_deployments_conductor(notebook):
    path = BACKEND / "notebooks" / f"{notebook}.py"
    src = path.read_text()
    start = "STAGE_SUFFIXES =" if notebook == SINGLE else "BULK_STAGE_SUFFIXES ="
    resolver = src[src.index(start):src.index("JOB_IDS = _resolve_job_ids()")]
    dbutils = Mock()
    ctx = dbutils.notebook.entry_point.getDbutils().notebook().getContext()
    ctx.notebookPath().get.return_value = "/Workspace/.bundle/mtm/dev/files/backend/notebooks/cockpit"
    w = Mock()
    env = dict(w=w, ins=ins, dbutils=dbutils)
    exec(compile(resolver, str(path), "exec"), env)
    w.jobs.list.return_value = [
        SimpleNamespace(job_id=84, settings=SimpleNamespace(name="[prod] mtm :: 08 conductor")),
        SimpleNamespace(job_id=83, settings=SimpleNamespace(name="[dev] mtm :: 08 conductor")),
    ]
    assert env["_resolve_job_ids"]().get("08_conductor") == 83
    w.jobs.list.return_value.pop()
    assert env["_resolve_job_ids"]().get("08_conductor") is None


def test_bulk_launcher_cannot_automatically_replay_approval():
    job = "job_11e_bulk_cockpit"
    spec = yaml.safe_load((BACKEND / "resources" / f"{job}.yml").read_text())["resources"]["jobs"][job]
    task = next(t for t in spec["tasks"] if t["task_key"] == "bulk_cockpit")
    assert task.get("max_retries") == 0 and task.get("disable_auto_optimization") is True


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
@pytest.mark.parametrize("resume", [False, True])
def test_only_literal_window_confirmation_permits_convert_or_resume(notebook, resume):
    for window in ({}, {WINDOW: "false"}, {WINDOW: ""}, {WINDOW: "True"}, {WINDOW: " true "},
                   {WINDOW: "1"}, {WINDOW: "yes"}, {WINDOW: True}):
        _run(notebook, resume=resume, confirm_convert="true", confirm_execute="true",
             confirm_compaction_paused="true", **window).assert_not_called()
    _run(notebook, resume=resume, confirm_vacuum_window="true").assert_not_called()
    launch = _run(notebook, resume=resume, confirm_convert="true", confirm_vacuum_window="true")
    if notebook == SINGLE and resume:
        launch.assert_not_called()  # even a complete review cannot authorize a legacy resume
        return
    scope = ({"wave_ids": "wave_01", "include_streaming": "false", "expected_plan_run_id": "p",
              "expected_scope_digest": WAVE_DIGEST} if notebook == SINGLE
             else {"plan_run_id": "p", "batch_id": "b", "expected_batch_digest": BATCH_DIGEST})
    launch.assert_called_once_with(job_id=4 if notebook == SINGLE else 11, idempotency_token=ANY, job_parameters={
        **scope, "confirm_compaction_paused": "true", WINDOW: "true"})


@pytest.mark.parametrize("manual", ["rollback", "cleanup"])
@pytest.mark.parametrize("legacy_inputs", [{}, {"plan_run_id": "old", "wave_id": "wave_01",
                                               "reason": "private operator notes"}])
def test_manual_recovery_is_guidance_only_even_with_legacy_approvals(manual, legacy_inputs, capsys):
    recorded = Mock()
    _run(SINGLE, action="advanced", manual=manual, recorded=recorded, confirm_execute="true",
         **APPROVE, **legacy_inputs).assert_not_called()
    assert not recorded.jobs.mock_calls
    message = capsys.readouterr().out
    assert "Nothing launched" in message and "mtm_recovery=cycle-v1" in message
    assert "private operator notes" not in message
    if manual == "rollback":
        for term in ("job_06_rollback", "reason", "full_name", "plan_run_id", "wave_id",
                     "expected_recovery_digest", "preview only", "recover_operation_id", "interrupted"):
            assert term in message
        assert message.index("mtm_recovery=cycle-v1") < message.index("preview only")
    else:
        for term in ("job_07_post_convert_cleanup", "full_name", "never blank", "confirm_vacuum",
                     "confirm_execute", "handback", "confirm_vacuum_window"):
            assert term in message


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
@pytest.mark.parametrize("resume", [False, True])
def test_complete_review_precedes_launch_and_only_show_offers_echoes(notebook, resume, capsys):
    snapshot = _wave(resume) if notebook == SINGLE else _batch(resume)
    displayed = _run(notebook, resume=resume, action="show", **{
        "expected_scope_digest": "", "expected_plan_run_id": "", "expected_batch_digest": ""})
    displayed.assert_not_called()
    output = capsys.readouterr().out
    if notebook == SINGLE and resume:
        assert "expected_scope_digest=" not in output
        return
    expected = (["wave_ids=wave_01", "expected_plan_run_id=p", f"expected_scope_digest={WAVE_DIGEST}"]
                if notebook == SINGLE else ["plan_run_id=p", "batch_id=b", f"expected_batch_digest={BATCH_DIGEST}"])
    assert all(token in output for token in expected)
    assert json.dumps(snapshot, ensure_ascii=False, indent=2) in output

    recorded = Mock()

    def observe(**kwargs):
        assert json.dumps(snapshot, ensure_ascii=False, indent=2) in capsys.readouterr().out
        return SimpleNamespace(run_id=1)

    recorded.jobs.run_now.side_effect = observe
    launch = _run(notebook, resume=resume, recorded=recorded,
                  manifest_catalog="review_catalog", manifest_schema="review_schema", **APPROVE)
    assert launch.call_count == 1
    reader = recorded.review.read_wave if notebook == SINGLE else recorded.review.read_batch
    assert reader.call_count == 1
    assert reader.call_args.args[3:] == ("p", "wave_01" if notebook == SINGLE else "b")
    cap = recorded.review.require_capability
    assert cap.call_count == 1 and cap.call_args.args[0].jobs is recorded.jobs
    assert cap.call_args.args[1] == (4 if notebook == SINGLE else 11)
    assert cap.call_args.kwargs.get("bulk", False) is (notebook == BULK)
    assert cap.call_args.kwargs.get("conductor_id") == 83
    assert (cap.call_args.kwargs.get("manifest_catalog"),
            cap.call_args.kwargs.get("manifest_schema")) == reader.call_args.args[1:3] == ("review_catalog", "review_schema")
    events = [c[0] for c in recorded.mock_calls]
    assert events.index("review.require_capability") < events.index("jobs.run_now")


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
def test_unowned_interruption_remains_inspectable_but_is_not_a_resume_permit(notebook, capsys):
    snapshot = _wave() if notebook == SINGLE else _batch()
    wave = snapshot if notebook == SINGLE else snapshot["waves"][0]
    wave["members"][0]["state"] = "CONVERTING"
    _run(notebook, resume=notebook == BULK, snapshot=snapshot, **APPROVE).assert_not_called()
    output = capsys.readouterr().out
    assert "CONVERTING" in output and "inspect" in output.lower()


@pytest.mark.parametrize("notebook,field", [
    (SINGLE, "expected_plan_run_id"), (SINGLE, "expected_scope_digest"),
    (BULK, "plan_run_id"), (BULK, "batch_id"), (BULK, "expected_batch_digest"),
])
@pytest.mark.parametrize("wrong", ["", "other", " p ", " " + WAVE_DIGEST, " " + BATCH_DIGEST])
def test_stale_or_missing_launch_echo_never_submits(notebook, field, wrong):
    _run(notebook, before_act={field: wrong}, **APPROVE).assert_not_called()


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
@pytest.mark.parametrize("rejected", ["read", "deployment", "runs"])
def test_unavailable_scope_deployment_or_active_runs_refuses(notebook, rejected):
    _run(notebook, rejected=rejected, **APPROVE).assert_not_called()


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
def test_changed_membership_never_refreshes_approval(notebook, capsys):
    current = _wave() if notebook == SINGLE else _batch()
    changed = current if notebook == SINGLE else current["waves"][0]
    changed["members"][0]["full_name"] = "cat.sch.substituted"
    changed["actionable"] = ["cat.sch.substituted"]
    changed["scope_digest"] = "d" * 64
    if notebook == BULK:
        current["batch_digest"] = "d" * 64
    _run(notebook, snapshot=current, **APPROVE).assert_not_called()
    assert "d" * 64 not in capsys.readouterr().out


@pytest.mark.parametrize("recommendation", [
    {"plan_run_id": None}, {"plan_run_id": "other"}, {"next_wave_id": ""},
    {"next_wave_id": "wave_01,wave_02"}, {"next_wave_id": "wave_02"}, {"next_bucket": "pilot"},
    {"next_step_kind": cd.STEP_FREEZE},
])
def test_wave_cannot_fall_back_to_schema_or_a_different_recommendation(recommendation):
    _run(SINGLE, recommendation=recommendation, **APPROVE).assert_not_called()


def test_explicit_focus_requires_a_matching_recommendation():
    _run(SINGLE, target_schema="cat.other", **APPROVE).assert_not_called()
    _run(SINGLE, focus=True, target_schema="cat.other", **APPROVE).assert_not_called()
    _run(SINGLE, focus=True, target_schema="cat.sch", before_act={"target_schema": "cat.other"},
         **APPROVE).assert_not_called()
    launch = _run(SINGLE, focus=True, target_schema="cat.sch", **APPROVE)
    assert launch.call_args.kwargs["job_parameters"]["wave_ids"] == "wave_01"
    assert "target_schema" not in launch.call_args.kwargs["job_parameters"]


def test_explicit_wave_pin_cannot_implicitly_opt_into_streaming():
    args = dict(snapshot=dict(_wave(), bucket="streaming"), recommendation={"next_bucket": "streaming"})
    _run(SINGLE, **args, **APPROVE).assert_not_called()
    _run(SINGLE, **args, include_streaming="true", before_act={"include_streaming": "false"},
         **APPROVE).assert_not_called()
    launch = _run(SINGLE, **args, include_streaming="true", **APPROVE)
    assert launch.call_args.kwargs["job_parameters"]["include_streaming"] == "true"


@pytest.mark.parametrize("rollup", [
    {"plan_run_id": "other"}, {"batch_id": "other"}, {"member_wave_ids": ["wave_01"]},
    {"member_wave_ids": ["wave_01", "wave_03"]}, {"table_count": 4},
])
def test_batch_rollup_must_match_full_review(rollup):
    _run(BULK, rollup=rollup, **APPROVE).assert_not_called()


@pytest.mark.parametrize("kind,job_id", [
    (cd.STEP_LEASE, 30), (cd.STEP_FREEZE, 3), (cd.STEP_UNFREEZE, 5),
])
@pytest.mark.parametrize("confirmation", ["true", "false", "True", " true "])
def test_wave_workload_and_authorize_need_explicit_execution(kind, job_id, confirmation):
    launch = _run(SINGLE, recommendation={"next_step_kind": kind}, expected_plan_run_id="",
                  expected_scope_digest="", confirm_execute="true", before_act={"confirm_execute": confirmation})
    assert launch.call_args_list == [call(job_id=job_id, idempotency_token=ANY, job_parameters={
        "plan_run_id": "p", "wave_id": "wave_01",
        "confirm_execute": "true" if confirmation == "true" else "false"})]


def test_bulk_cockpit_forwards_blank_by_default_digest():
    job = "job_11e_bulk_cockpit"
    spec = yaml.safe_load((BACKEND / "resources" / f"{job}.yml").read_text())["resources"]["jobs"][job]
    assert [p["default"] for p in spec["parameters"] if p["name"] == "expected_batch_digest"] == [""]
    task = next(t for t in spec["tasks"] if t["task_key"] == "bulk_cockpit")
    base = task["notebook_task"]["base_parameters"]
    assert base["expected_batch_digest"] == "{{job.parameters.expected_batch_digest}}"


def test_bulk_job_show_output_contains_the_same_complete_review_and_keeps_summary():
    recorded = Mock()
    _run(BULK, action="show", expected_batch_digest="", recorded=recorded).assert_not_called()
    result = json.loads(recorded.notebook.exit.call_args.args[0])
    assert result["next_step"] == pl.STEP_BULK_CONVERT and len(result["batches"]) == 1
    assert result.get("conversion_review") == _batch()


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
def test_changing_action_after_widget_cell_revokes_launch(notebook):
    _run(notebook, before_act={"action": "show"}, **APPROVE).assert_not_called()


@pytest.mark.parametrize("notebook,field", [
    (SINGLE, "expected_plan_run_id"), (SINGLE, "expected_scope_digest"), (SINGLE, "include_streaming"),
    (BULK, "plan_run_id"), (BULK, "batch_id"), (BULK, "expected_batch_digest"),
    (SINGLE, "confirm_convert"), (SINGLE, WINDOW), (BULK, "confirm_convert"), (BULK, WINDOW),
])
def test_revoked_approval_during_capability_check_stops_launch(notebook, field):
    _run(notebook, during_capability={field: ""}, **APPROVE).assert_not_called()


@pytest.mark.parametrize("notebook", [SINGLE, BULK])
def test_oversized_review_cannot_be_presented_as_complete(notebook):
    snapshot = _wave() if notebook == SINGLE else _batch()
    wave = snapshot if notebook == SINGLE else snapshot["waves"][0]
    wave["members"][0]["full_name"] = "cat.sch." + "é" * 600_000
    wave["actionable"] = [wave["members"][0]["full_name"]]
    _run(notebook, snapshot=snapshot, **APPROVE).assert_not_called()
