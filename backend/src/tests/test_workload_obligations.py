"""W01–03: exercise queue, validator, advisory and cockpit cells with recorded reads."""
import ast
import html
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from migration import actions as ax, audit, compaction as cp, eligibility as elig, executor as ex
from migration import producer_evidence as pe, resource_claims as rc, scoping as sc, streaming as st
from migration import maintenance, restore_scope as rs, verifier as vf, workload_platform as wp, writers as wr
from migration import lifecycle as lc
from .test_ancillary_lifecycle import _cells
from .test_check_publication import Row, frame
from .test_ledger_publication import ledger_projection
from .test_producer_evidence import FN, _cell, _rescan, _success, edge, producer  # noqa: F401
from .test_workload_platform import MS, REF, SCHEDULE, _job, _pipeline
from .test_workload_recovery import Control, PIPE, PO, STREAM, op, origins


@pytest.mark.parametrize("stage", ["00", "03b"])
@pytest.mark.parametrize("status", ["FREEZE_PENDING", "RESTORE_PENDING", "FAILED", "FROZEN"])
def test_scan_protects_both_halves_only_for_exact_obligations(producer, stage, status):
    ns, current, _ = producer
    row = _success(producer)
    row["state"] = "CONVERTED"
    # Same job id, same table, different role. PO has no target id at all.
    writer = op("STOP_WRITER_JOB")
    unrelated = op("FREEZE_COMPACTION")
    ledger = [dict(o, status=status, dry_run=None if status == "FROZEN" else False)
              for o in (writer, PO)]
    brackets = [Row(o, action_key=k, action_kind=k.split("|")[0], status="OPEN")
                for o in (writer, PO, unrelated)
                for k in (o["action_key"], ex.paired_action_key(o))]
    ns["tables"][ax.actions_fqn("ops", "control")] = frame(brackets)
    ax.read_open_bracket_actions.return_value = brackets
    ns["ex"].read_frozen_ledger_rows.return_value = ledger
    ns["ex"].frozen_target_ids.side_effect = ex.frozen_target_ids
    ax.mark_obsolete.reset_mock()
    if stage == "00":
        exec(_cell("if not REFRESH_ACTIONS:"), ns)
    else:
        _rescan(ns)
    retired = {key for call in ax.mark_obsolete.call_args_list for key in call.args[3]}
    assert retired == {unrelated["action_key"], ex.paired_action_key(unrelated)}
    assert current[FN]["operation_id"] is None


@pytest.mark.parametrize("stage", ["00", "03b"])
def test_bracket_read_failure_leaves_queue_untouched(producer, stage):
    ns, current, _ = producer
    _success(producer)
    ax.read_open_bracket_actions.side_effect = PermissionError()
    ax.merge_action_rows.reset_mock()
    ax.mark_obsolete.reset_mock()
    if stage == "00":
        exec(_cell("if not REFRESH_ACTIONS:"), ns)
    else:
        _rescan(ns)
    ax.merge_action_rows.assert_not_called()
    ax.mark_obsolete.assert_not_called()
    assert not pe.proven([current[FN]], [FN], "actions")


def test_inconsistent_queue_reads_cannot_bypass_bracket_protection():
    spark = Mock()
    spark.sql.return_value.collect.return_value = []
    with pytest.raises(ValueError, match="bracket"):
        ax.read_open_bracket_actions(spark, "ops", "control", expected_actions=[
            dict(action_kind="STOP_STREAM", action_key=STREAM["action_key"])])


def test_explicit_new_bracket_intent_does_not_display_prior_completion():
    db = Control()
    db.seed([STREAM])
    keys = [STREAM["action_key"], ex.paired_action_key(STREAM)]
    ax.set_action_progress(db, "c", "s", keys, status=ax.STATUS_DONE, completed_by="first", updated_at=REF)
    ax.set_action_progress(db, "c", "s", keys, status=ax.STATUS_IN_PROGRESS,
                           resolution="awaiting platform verification", updated_at=REF + timedelta(hours=1))
    assert [tuple(row) for row in db.db.execute(
        "SELECT status, completed_by, completed_at FROM migration_actions")] == [("IN_PROGRESS", None, None)] * 2


PROOF = dict(full_name=FN, uc_table_id="table-id", conversion_cycle_id="cycle",
             operation_id="convert:attempt", plan_run_id="plan", wave_id="wave",
             start_time=REF - timedelta(minutes=2), end_time=REF - timedelta(minutes=1))


def _restored(o, w):
    original = wp.snapshot(None, w, [o])
    detail = dict(ledger_key=o["ledger_key"], workspace_id="7", origin=origins([o])[o["ledger_key"]],
                  restore_started_at=REF.isoformat(), restore=dict(policy=ex.POLICY_PREFER_PO,
                                                                  effective_po_enabled=False))
    detail["conversion_cycles"] = {FN: {k: PROOF[k] for k in ("conversion_cycle_id", "uc_table_id", "operation_id")}}
    return ex.build_ledger_row(
        dict(o, plan_run_id="plan", wave_id="wave"), status="UNFROZEN", dry_run=False,
        operation_id="freeze", restore_operation_id="restore",
        resource_key=rc.resource_key(o, "7"), verified_at=REF - timedelta(minutes=5),
        restore_started_at=REF, restore_verified_at=REF + timedelta(seconds=5),
        original_json=json.dumps(original), evidence=json.dumps(detail),
        prior_pause_status=original["prior_pause_status"], prior_run_id=original["prior_run_id"],
        trigger_type=original["trigger_type"], restart_id="31" if o == STREAM else None)


def _validate(monkeypatch, w, streams, ledger, *, fault=None):
    manifest = Row(full_name=FN, producer_stream=pe.receipt(
        "a" * 32, True, kind="stream", details=streams), has_streaming_writer=st.has_streaming_writer(streams))
    if fault == "legacy":
        manifest["producer_stream"] = None
    tables = {"manifest": [manifest],
              "streams": streams, "ops.control.freeze_ledger": ledger}

    def table(name):
        if name == fault:
            raise PermissionError()
        rows = tables[name]
        if name != "ops.control.freeze_ledger":
            return frame([Row(r) for r in rows])
        # SQL sees instants, raw driver-local timestamp collection loses the offset.
        local = frame([Row({k: (v - timedelta(hours=7)).replace(tzinfo=None) if isinstance(v, datetime) else v
                            for k, v in row.items()}) for row in rows])
        local.selectExpr.side_effect = lambda *exprs: frame(ledger_projection(rows, exprs))
        return local

    spark = Mock(table=Mock(side_effect=table))
    monkeypatch.setattr("databricks.sdk.WorkspaceClient", lambda: w)
    monkeypatch.setattr(ex, "workspace_client", lambda: w)
    ns = dict(globals(), spark=spark, F=MagicMock(), lc=lc, manifest_fqn="manifest", audit_fqn="audit",
              streaming_plan_fqn="streams", CATALOG_FILTER="*", SCHEMA_FILTER="*", CONFIRM_STREAMING=True,
              MANIFEST_CATALOG="ops", MANIFEST_SCHEMA="control", _bulk=False)
    _cells(ns, "05_validate", "targets = (", "def _streaming_restart_flags(")
    return ns["_streaming_restart_flags"](FN, PROOF)


@pytest.mark.parametrize("fault", ["streams", "ops.control.freeze_ledger", "legacy"])
def test_unavailable_stream_inputs_are_not_empty(monkeypatch, fault):
    assert _validate(monkeypatch, Mock(), [], [], fault=fault) == [None]


def test_empty_published_stream_inputs_differ_from_unresolved_obligations(monkeypatch):
    assert _validate(monkeypatch, Mock(), [], []) == []
    pending = dict(STREAM, status="FREEZE_PENDING", dry_run=False)
    assert _validate(monkeypatch, Mock(), [], [pending]) == [None]
    assert _validate(monkeypatch, Mock(), [], [dict(pending, status="UNFROZEN")]) == [None]


def test_stream_proof_cannot_come_from_a_sibling_table():
    stream = dict(full_name=FN, type="STRUCTURED_STREAMING", role="WRITE", entity_type="JOB",
                  job_or_pipeline_id="42", actor_workspace_id="7")
    table = dict(full_name=FN, has_streaming_writer=True,
                 producer_stream=pe.receipt("a" * 32, True, kind="stream", details=[stream]))
    sibling = _restored(op(name="u"), _job({"schedule": SCHEDULE}))
    assert ax.stream_restart_obligations(table, [stream], [sibling]) is None


@pytest.mark.parametrize("field", ["verified_at", "restore_started_at", "restore_verified_at"])
def test_unprojected_naive_restore_timestamps_cannot_verify(field):
    row = _restored(STREAM, _job({"schedule": SCHEDULE}))
    row[field] = row[field].replace(tzinfo=None)
    assert ax.verified_local_restore(row, "7", conversion_end=PROOF["end_time"]) is None


def test_dlt_writer_generates_only_the_pipeline_bracket():
    stream = dict(full_name=FN, type="DLT", role="WRITE", entity_type="PIPELINE",
                  job_or_pipeline_id="42", actor_workspace_id="7")
    writer = dict(full_name=FN, writer_class="EVENT_JOB", entity_type="PIPELINE",
                  entity_id="42", actor_workspace_id="7")
    rows = ax.actions_from_manifest_row(dict(full_name=FN, catalog="c", schema="s", table_name="t"),
                                        streaming_rows=[stream], writer_rows=[writer])
    assert [(r["action_kind"], r["target_kind"]) for r in rows] == [
        ("STOP_STREAM", "PIPELINE"), ("RESTART_STREAM", "PIPELINE")]
    assert [o["op_kind"] for o in ex.plan_freeze(rows)[0]] == ["STOP_PIPELINE"]


@pytest.mark.parametrize("defect", ["missing", "other_restore", "other_resource", "other_cycle", None])
def test_verified_stream_in_a_shared_writer_job_keeps_the_original_group(monkeypatch, defect):
    w = _job({"schedule": SCHEDULE})
    w.get_workspace_id = Mock(return_value=7)
    writer = op("STOP_WRITER_JOB")
    original = wp.snapshot(None, w, [STREAM, writer])
    ledger = [_restored(o, w) for o in (STREAM, writer)]
    for row in ledger:
        row.update(original_json=json.dumps(original), restart_id="31")
    if defect == "missing":
        ledger.pop()
    if defect == "other_restore":
        ledger[1]["restore_operation_id"] = "other"
    if defect == "other_resource":
        ledger[1]["resource_key"] = '["8","JOB","42"]'
    if defect == "other_cycle":
        evidence = json.loads(ledger[1]["evidence"])
        evidence["conversion_cycles"][FN]["conversion_cycle_id"] = "old"
        ledger[1]["evidence"] = json.dumps(evidence)
    w.jobs.ids = (31,)
    stream = dict(full_name=FN, type="STRUCTURED_STREAMING", role="WRITE", entity_type="JOB",
                  job_or_pipeline_id="42", actor_workspace_id="7")
    assert _validate(monkeypatch, w, [stream], ledger) == ([True] if not defect else [None])
    assert not w.jobs.effects


@pytest.mark.parametrize("fault", ["old", "wrong_pipeline", "full_refresh", None])
def test_pipeline_read_requires_specific_incremental_update_after_convert(monkeypatch, fault):
    w = _pipeline()
    w.get_workspace_id = Mock(return_value=7)
    row = dict(_restored(PIPE, w), restart_id="new")
    w.pipelines.get.return_value.latest_updates[0].update_id = "new"
    update = w.pipelines.get_update.return_value.update
    if fault == "old":
        update.creation_time = MS - 120000
    if fault == "wrong_pipeline":
        update.pipeline_id = "other"
    if fault == "full_refresh":
        update.full_refresh = True
    stream = dict(full_name=FN, type="DLT", role="READ", entity_type="PIPELINE",
                  job_or_pipeline_id="pipe", actor_workspace_id="7")
    assert _validate(monkeypatch, w, [stream], [row]) == ([True] if fault is None else [None])
    w.pipelines.start_update.assert_not_called()


@pytest.mark.parametrize("pipeline", [False, True])
def test_unrelated_latest_run_or_old_pipeline_event_cannot_confirm_restart(monkeypatch, pipeline):
    w = Mock()
    w.get_workspace_id.return_value = 7
    w.jobs.list_runs.return_value = [SimpleNamespace(start_time=MS + 1)]
    w.pipelines.list_pipeline_events.return_value = [{"timestamp": 1}]
    stream = dict(full_name=FN, type="DLT" if pipeline else "STRUCTURED_STREAMING", role="READ",
                  entity_type="PIPELINE" if pipeline else "JOB", job_or_pipeline_id="42", actor_workspace_id="7")
    assert _validate(monkeypatch, w, [stream], []) == [None]
    w.jobs.list_runs.assert_not_called()
    w.pipelines.list_pipeline_events.assert_not_called()


@pytest.mark.parametrize("fault", ["pending", "foreign", "unknown", "wrong_table", "duplicate", "legacy",
                                   "no_cycle", "other_cycle", "other_table_id", "other_attempt", "other_wave",
                                   "stale", "wrong_run", "stopped", "wrong_job", "missing_verify", None])
def test_restart_requires_exact_local_verified_restore_and_live_run(monkeypatch, fault):
    w = _job({"schedule": SCHEDULE})
    w.get_workspace_id = Mock(return_value=7)
    row = _restored(STREAM, w)
    w.jobs.ids = (31,)
    stream = dict(full_name=FN, type="STRUCTURED_STREAMING", role="WRITE", entity_type="JOB",
                  job_or_pipeline_id="42", actor_workspace_id="7")
    if fault == "pending":
        row.update(status="RESTORE_PENDING", restore_verified_at=None)
    if fault in ("foreign", "unknown"):
        stream["actor_workspace_id"] = "8" if fault == "foreign" else None
    if fault == "legacy":
        row.update(operation_id=None, resource_key=None)
    if fault == "other_wave":
        row.update(wave_id="other")
    if fault == "no_cycle":
        detail = json.loads(row["evidence"])
        detail.pop("conversion_cycles")
        row["evidence"] = json.dumps(detail)
    if fault in ("other_cycle", "other_table_id", "other_attempt"):
        detail = json.loads(row["evidence"])
        key = {"other_cycle": "conversion_cycle_id", "other_table_id": "uc_table_id",
               "other_attempt": "operation_id"}[fault]
        detail["conversion_cycles"][FN][key] = "stale"
        row["evidence"] = json.dumps(detail)
    if fault == "wrong_table":
        row.update(full_name="c.s.u")
    if fault == "missing_verify":
        row.update(restore_verified_at=None)
    if fault == "stale":
        row.update(restore_started_at=REF - timedelta(days=1))
    if fault == "wrong_run":
        w.jobs.run.run_id = 33
    if fault == "wrong_job":
        w.jobs.run.job_id = 43
    if fault == "stopped":
        w.jobs.run.status.state = "TERMINATED"
    ledger = [row, row] if fault == "duplicate" else [row]
    flags = _validate(monkeypatch, w, [stream], ledger)
    assert flags == ([True] if fault is None else [None])
    assert not w.jobs.effects


@pytest.mark.parametrize("fault", ["foreign", "unknown", "legacy", "missing_verify", "pending", "duplicate",
                                   "wrong_role", "sibling", "unreadable", "identity_denied", "changed_client",
                                   "unattributed", "malformed_digest", "active", "triggers", "runs_unknown",
                                   "shared_writer", "partial_po", None])
def test_08c_retirement_requires_local_restoration_before_looking_up_job(monkeypatch, fault):
    w = _job({"schedule": SCHEDULE})
    w.get_workspace_id = Mock(return_value={"foreign": 8, "unknown": None}.get(fault, 7))
    if fault == "identity_denied":
        w.get_workspace_id.side_effect = PermissionError()
    if fault == "changed_client":
        w.get_workspace_id.side_effect = [7, 8]
    lr = _restored(op("FREEZE_COMPACTION", name="u" if fault == "sibling" else "t"), w)
    if fault in ("unattributed", "malformed_digest"):
        evidence = json.loads(lr["evidence"])
        if fault == "unattributed":
            evidence["origin"]["workspace_decision"] = "unknown"
        else:
            evidence["origin"]["origin_digest"] = ["not a digest"]
        lr["evidence"] = json.dumps(evidence)
    if fault == "legacy":
        lr.update(operation_id=None, resource_key=None)
    if fault == "missing_verify":
        lr.update(restore_verified_at=None)
    if fault == "pending":
        lr.update(status="RESTORE_PENDING")
    if fault == "wrong_role":
        lr = _restored(STREAM, w)
    ledger = Mock(return_value=[lr, lr] if fault == "duplicate" else [lr])
    if fault == "unreadable":
        ledger.side_effect = PermissionError()
    monkeypatch.setattr(ex, "read_restorable_ledger_rows", ledger)
    monkeypatch.setattr(rs, "retirement_isolated", Mock(return_value=fault != "shared_writer"))
    live = fault in ("active", "triggers", "runs_unknown")
    if live:
        w.jobs.blocks = {"triggers": [{"pause_status": "UNPAUSED"}]} if fault == "triggers" else {}
        w.jobs.ids = (31, 32) if fault == "active" else ()
        if fault == "runs_unknown":
            w.jobs.list_runs = Mock(side_effect=PermissionError())
        monkeypatch.setattr(ex, "read_job_retire_state", Mock(wraps=ex.read_job_retire_state))
    else:
        monkeypatch.setattr(ex, "read_job_retire_state", Mock(return_value=ex.RETIRE_JOB_ABSENT))
    action = ax.build_retire_maintenance_job_action(full_name=FN, catalog="c", schema="s",
                                                   table_name="t", job_id="42")
    monkeypatch.setattr(ax, "read_open_actions_of_kind", Mock(return_value=[action]))
    monkeypatch.setattr(ax, "merge_action_rows", Mock())
    monkeypatch.setattr(ax, "set_action_progress", Mock())
    monkeypatch.setattr(audit, "append_audit_rows", Mock())
    monkeypatch.setattr(sc, "read_detail_by_full_name", Mock(return_value={}))
    ns = dict(globals(), W=w, spark=Mock(), now=REF, optimize_claim=Mock(), operation_id="opt", ENABLE_PO=True,
              OPERATOR="operator", converted=[dict(full_name=FN)], results=[], al_results=[], _by_fn={FN: {}},
              _failed_fns=[], stamp_rows=[], skip=[dict(full_name=FN, po_enabled=True)],
              MANIFEST_CATALOG="ops", MANIFEST_SCHEMA="control")
    if fault == "partial_po":
        second = _restored(op("FREEZE_COMPACTION", name="u"), w)
        ledger.return_value = [lr, second]
        ns["converted"].append(dict(full_name="c.s.u"))
    _cells(ns, "08c_enable_optimization", "retire_rows = []", "_open_retire = ax.")
    assert ex.read_job_retire_state.called is (fault is None or live)
    assert ax.merge_action_rows.called is (fault in (None, "changed_client") or live)
    assert ax.set_action_progress.called is (fault is None)
    assert audit.append_audit_rows.called is (fault is None)
    assert len(ns["_still_open"]) == int(fault is not None)
    if fault is not None:
        assert ns["_still_open"][0][1] == (ex.RETIRE_JOB_ACTIVE if fault == "active" else ex.RETIRE_JOB_UNKNOWN)


def test_warehouse_digest_matches_cockpit_without_driver_wall_time():
    from migration import digest

    # Run only the reader definitions: the E2E entry point creates a live client at import.
    path = Path(__file__).resolve().parents[2] / ".e2e" / "e2e_notify.py"
    tree = ast.parse(path.read_text())
    tree.body = [node for node in tree.body if isinstance(node, ast.FunctionDef)
                 and node.name in ("_scope_pred", "_read_builder_inputs")]
    old = REF - timedelta(days=4, microseconds=7)
    proof = dict(STREAM, status="FROZEN", dry_run=False, frozen_at=old, verified_at=old,
                 resource_key=rc.resource_key(STREAM, "7"), operation_id="owner")

    def read(query):
        if "freeze_ledger" not in query:
            return []
        assert "WHERE `catalog` = 'c' AND `schema` = 's'" in query
        row = {col: proof.get(col) for col in ex.LEDGER_COLUMN_NAMES}
        projection = query.removeprefix("SELECT ").split(" FROM ")[0]
        row, = ledger_projection([row], projection.split(", "))
        return [{k: None if v is None else str(v) for k, v in row.items()}]

    ns = dict(ax=ax, ex=ex, CATALOG="ops", CONTROL_SCHEMA="control", sql_dicts=read, warn=pytest.fail)
    exec(compile(tree, str(path), "exec"), ns)
    _, ledger, _ = ns["_read_builder_inputs"]("c.s")
    assert ledger[0]["frozen_at"] == ledger[0]["verified_at"] == old
    assert digest.stale_freezes(ledger, now=REF) == digest.stale_freezes([proof], now=REF) != []


def _cockpit(monkeypatch, ledger, *, unavailable=None):
    """Execute the display and manual digest cells with recorded reads and a fake Volume."""
    monkeypatch.setitem(sys.modules, "pyspark.sql", SimpleNamespace(functions=MagicMock()))

    def read(query, args=None):
        if unavailable and unavailable in query:
            raise PermissionError("private detail")
        if "migration_actions" in query:
            return frame([Row(open_pre=2, open_post=1, open_blocking=1)])
        if "freeze_ledger" in query:
            assert "unix_micros(frozen_at)" in query
            if args is not None:
                assert "WHERE catalog = ? AND schema = ?" in query and args == ["c", "s"]
            rows = [{col: r.get(col) for col in ex.LEDGER_COLUMN_NAMES} for r in ledger]
            expressions = query.removeprefix("SELECT ").split(" FROM ")[0].split(", ")
            return frame(ledger_projection(rows, expressions))
        return frame([])

    spark = Mock(sql=Mock(side_effect=read), table=Mock(side_effect=read))
    ns = dict(html=html, displayHTML=Mock(), spark=spark, dbutils=Mock(),
              _kpi=lambda label, value, color: f"{label}: {value};",
              MANIFEST_CATALOG="ops", MANIFEST_SCHEMA="control", ACTION="advanced", MANUAL="digest",
              RUNBOOK_SCOPE="c.s", RUNBOOK_VOLUME_PATH="/Volumes/c/s/out")
    _cells(ns, "09_cockpit", "def _papercut_panel_html(", 'elif MANUAL == "digest":')
    ns["dbutils"].fs.put.assert_called_once()
    assert all(call.args[0].strip().startswith("SELECT") for call in spark.sql.call_args_list)
    assert any(call.kwargs.get("args") == ["c", "s"] for call in spark.sql.call_args_list)
    return ns["displayHTML"].call_args.args[0], ns["dbutils"].fs.put.call_args.args[1]


def test_09_cockpit_and_digest_only_age_verified_obligations(monkeypatch, capsys):
    now = datetime.now(timezone.utc)
    old = now - timedelta(days=5)
    verified = dict(STREAM, status="FROZEN", dry_run=False, frozen_at=old, verified_at=old,
                    resource_key=rc.resource_key(STREAM, "7"), operation_id="owner")
    ledger = [verified, dict(PO, status="FROZEN", dry_run=False, frozen_at=now, verified_at=now,
                             resource_key=rc.resource_key(PO, "7"), operation_id="po"),
              dict(verified, **op(name="legacy"), dry_run=None, verified_at=None),
              dict(verified, **op(name="wrong"), resource_key='["7","JOB","8"]'),
              dict(verified, **op(name="<pending>"), status="FREEZE_PENDING", verified_at=None),
              dict(verified, **op(name="restore"), status="RESTORE_PENDING"),
              dict(verified, **op(name="failed"), status="FAILED"),
              dict(verified, **op(name="preview"), status="PLANNED", dry_run=True),
              dict(verified, **op(name="done"), status="UNFROZEN")]
    panel, text = _cockpit(monkeypatch, ledger)
    assert "verified freezes: 2" in panel and "1 STALE freeze" in panel
    assert "workloads to inspect: 5" in panel
    assert "verified freezes: 2" in text and "stale freezes       : 1" in text
    assert "workloads to inspect: 5" in text and text in capsys.readouterr().out
    for state in ("LEGACY_FROZEN", "UNKNOWN", "FREEZE_PENDING", "RESTORE_PENDING", "FAILED"):
        assert state in panel and state in text
    assert "&lt;pending&gt;" in panel and "<pending>" not in panel


@pytest.mark.parametrize("unavailable", ["freeze_ledger", "action_queue_open", "table_manifest"])
def test_09_cockpit_unknown_input_never_exports_an_all_clear(monkeypatch, unavailable):
    panel, text = _cockpit(monkeypatch, [], unavailable=unavailable)
    if unavailable == "freeze_ledger":
        assert "pre-convert open: 2" in panel and "verified freezes: 0" not in panel
        assert "UNKNOWN" in panel and "PermissionError" in panel
    assert "UNKNOWN" in text and unavailable in text and "PermissionError" in text
    assert "nothing blocking" not in text and "private detail" not in text + panel


def test_09_cockpit_queue_failure_keeps_ledger_visible(monkeypatch):
    panel, _ = _cockpit(monkeypatch, [dict(PO, status="RESTORE_PENDING", dry_run=False)],
                         unavailable="migration_actions")
    assert "PermissionError" in panel and "RESTORE_PENDING" in panel


def test_09_cockpit_partial_digest_keeps_known_obligations(monkeypatch):
    _, text = _cockpit(monkeypatch, [dict(PO, status="RESTORE_PENDING", dry_run=False)],
                       unavailable="action_queue_open")
    assert "UNKNOWN" in text and "RESTORE_PENDING" in text and "c.s:" in text
    assert "blocking statements : 0" not in text


def test_09_cockpit_successful_empty_reads_are_not_unknown(monkeypatch):
    panel, text = _cockpit(monkeypatch, [])
    assert "verified freezes: 0" in panel and "workloads to inspect: 0" in panel
    assert "nothing blocking" in text and "UNKNOWN" not in panel + text
