"""E01: producer failures must not become verified empty scopes."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
import sys
from unittest.mock import MagicMock, Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from migration import actions as ax, compaction as cp, job_schedule, manifest as mf, producer_evidence as pe, writers as wr
from .test_profile_lifecycle import NOW, Row, _assess, _cell, _row, edge


FN = "c.s.t"
KINDS = ("compaction", "stream", "writer", "actions", "access")
RESCAN = (Path(__file__).parents[2] / "notebooks/03b_compaction_scan.py").read_text()


def _prior(**values):
    return _row(has_streaming_writer=True, history_scanned_at=NOW, writer_scanned_at=NOW,
                compaction_scanned_at=NOW, **values)


@pytest.fixture
def producer(edge, monkeypatch):
    ns, current, events = edge
    current[FN] = _prior()
    ns.update(cp=cp, sc=ns["scp"], audit=ns["au"], OPERATOR="caller", PARALLELISM=1,
              SCOPE_PRED="TRUE", HISTORY_LIMIT=200, RECENT_OPTIMIZE_MINUTES=120,
              compaction_sources_fqn="actors", writer_sources_fqn="writers", consumer_runtime_fqn="consumers",
              REFRESH_ACTIONS=True, OWNER_ASSIGNEE_MAP={}, control_fqns={}, SCAN_WRITER_SCHEDULE=False,
              ThreadPoolExecutor=ThreadPoolExecutor, as_completed=as_completed,
              SCAN_HISTORY=True, SCAN_COMPACTION=True, PREDICT_WRITE_WINDOW=False,
              streaming_events={}, streaming_lineage_ok=True, ex=Mock(), cand_by_name={FN: Row(current[FN])})
    ns["ex"].frozen_target_ids.return_value = set()
    ns["ex"].read_frozen_ledger_rows.return_value = []
    for attr in ("ensure_actions_table", "merge_action_rows",
                 "read_open_bracket_actions", "mark_obsolete"):
        monkeypatch.setattr(ax, attr, Mock(return_value=[]))
    monkeypatch.setattr(wr, "ensure_writer_sources_table", lambda *_: "writers")
    empty = Mock(columns=["operation", "timestamp", "job"])
    empty.schema.fieldNames.return_value = ["entity_type", "entity_id", "workspace_id"]
    empty.where.return_value = empty.select.return_value = empty
    empty.collect.return_value = []
    tables = {"manifest": ns["spark"].table.return_value}
    ns["spark"].table.side_effect = lambda name: tables.get(name, empty)
    ns["spark"].sql.return_value = empty
    ns.update(tables=tables, empty=empty)
    return ns, current, events


def _rescan(ns):
    for marker in ("in_scope = [", "if not REFRESH_ACTIONS:"):
        cell, = [c for c in RESCAN.split("# COMMAND ----------") if marker in c]
        exec(cell, ns)


def _deletes(ns):
    return [args.args[0] for args in ns["spark"].sql.call_args_list if args.args[0].startswith("DELETE")]


def _check(row, kind, ok):
    assert pe.proven([row], [FN], kind) is ok


@pytest.mark.parametrize("failure", ["history", "lineage", "malformed", "disabled", "none"])
def test_stream_and_compaction_are_independent(producer, failure):
    ns, current, _ = producer
    ns.update(streaming_lineage_ok=failure != "lineage", SCAN_HISTORY=failure != "disabled")
    if failure == "history":
        ns["empty"].collect.side_effect = PermissionError("history")
    if failure == "malformed":
        ns["empty"].collect.return_value = [Row(operation=None, timestamp=None)]
    ns["_write_batch"]([ns["_scan_one"](FN)])
    stream = failure == "none"
    compaction = failure in ("none", "lineage")
    assert any("streams" in s for s in _deletes(ns)) == stream
    assert any("actors" in s for s in _deletes(ns)) == compaction
    assert current[FN]["has_streaming_writer"] is not stream
    _check(current[FN], "stream", stream)
    _check(current[FN], "compaction", compaction)
    _check(current[FN], "actions", False)


@pytest.mark.parametrize("failure", ["unknown", "lineage", "actors", "none"])
def test_writer_requires_complete_classification_and_readable_compaction(producer, failure):
    ns, current, _ = producer
    ns["_write_batch"]([ns["_scan_one"](FN)])
    ns["spark"].sql.reset_mock()
    if failure == "unknown":
        ns["empty"].collect.return_value = [
            Row(full_name=FN, entity_type="UNCLASSIFIED", entity_id="x", workspace_id=11, direct_sql=False)]
    if failure == "lineage":
        ns["spark"].sql.side_effect = PermissionError("writer lineage")
    if failure == "actors":
        ns["tables"]["actors"] = Mock(where=Mock(side_effect=TimeoutError("actors")))
    exec(_cell("writer_sources_fqn = "), ns)
    assert bool(_deletes(ns)) == (failure == "none")
    _check(current[FN], "writer", failure == "none")
    assert current[FN]["operation_id"] is None


@pytest.mark.parametrize("lineage,native", [(True, False), (False, True), (False, False), (True, True)])
def test_access_receipt_needs_both_resolvers(edge, lineage, native):
    ns, current, _ = edge
    current[FN] = _prior()
    _assess(ns, Row(current[FN]), available=lineage, native=native)
    _check(current[FN], "access", lineage and native)
    _check(current[FN], "actions", False)


def _success(producer):
    ns, current, _ = producer
    _assess(ns, Row(current[FN]))
    ns["spark"].table.return_value.select.side_effect = None
    ns["spark"].sql.side_effect = None
    ns["cand_by_name"] = {FN: Row(current[FN])}
    ns["_write_batch"]([ns["_scan_one"](FN)])
    exec(_cell("writer_sources_fqn = "), ns)
    exec(_cell("if not REFRESH_ACTIONS:"), ns)
    return current[FN]


def _frame(rows):
    frame = Mock()
    frame.where.return_value = frame.select.return_value = frame
    frame.collect.return_value = rows
    return frame


@pytest.mark.parametrize("extra_unknown", [False, True])
def test_direct_statement_does_not_mask_a_second_unknown_write(producer, monkeypatch, extra_unknown):
    ns, current, _ = producer
    _success(producer)
    lineage = MagicMock()
    lineage.schema.fieldNames.return_value = ["entity_type", "entity_id", "entity_run_id", "entity_metadata",
                                              "direct_access", "statement_id", "workspace_id"]
    lineage.schema["entity_metadata"].dataType.fieldNames.return_value = [
        "job_info", "dashboard_id", "legacy_dashboard_id", "notebook_id", "sql_query_id",
        "dlt_pipeline_info", "genie_space_id", "alert_id", "app_id"]
    ns["tables"]["system.access.table_lineage"] = lineage
    ns["ex"].workspace_client.return_value.get_workspace_id.return_value = 11
    ns["ex"].deleted_job_ids.return_value = set()
    direct = Row(full_name=FN, entity_type=None, entity_id=None, workspace_id=11, direct_sql=True)
    rows = [direct, Row(full_name=FN, entity_type="JOB", entity_id="42", workspace_id=11, direct_sql=False)]
    if extra_unknown:
        rows.append(Row(direct, direct_sql=False))
    ns["spark"].sql.side_effect = lambda q: _frame(rows) if "system.access.table_lineage" in q else ns["empty"]
    ns["spark"].sql.reset_mock()
    monkeypatch.setattr(wr, "writer_sources_struct_type", lambda: "schema")
    exec(_cell("writer_sources_fqn = "), ns)
    assert "to_json(l.entity_metadata" in ns["_writer_sql"] and "AS direct_sql" in ns["_writer_sql"]
    _check(current[FN], "writer", not extra_unknown)
    assert bool(_deletes(ns)) is not extra_unknown
    if not extra_unknown:
        assert current[FN]["has_adhoc_writer"] is True
        assert [r["writer_class"] for r in ns["_writer_detail_rows"]] == ["USER", "SCHEDULED_JOB"]


@pytest.mark.parametrize("workspace", [11, None, PermissionError("workspace lookup")])
def test_profiler_exclusions_and_schedule_use_only_sdk_local_writer_rows(producer, monkeypatch, workspace):
    ns, current, _ = producer
    _success(producer)
    ns.update(SCAN_WRITER_SCHEDULE=True, WRITER_SCHEDULE_SAFETY_MARGIN_MIN=15, WORKSPACE_ID="22")
    client = ns["ex"].workspace_client.return_value
    client.get_workspace_id.side_effect = [workspace]
    # Include collisions with a local deletion, maintenance job and live schedule.
    rows = [Row(full_name=FN, entity_type="JOB", entity_id=job, workspace_id=ws, direct_sql=False)
            for job, ws in [("1", 11), ("1", 22), ("2", 11), ("2", None),
                            ("3", 11), ("3", 22), ("4", 22)]]
    rows += [Row(full_name=FN, entity_type="PIPELINE", entity_id="5", workspace_id=11, direct_sql=False)]
    actors = [Row(full_name=FN, catalog="c", schema="s", actor_kind="JOB", actor_id="2")]
    current[FN]["producer_compaction"] = pe.receipt("a" * 32, True, kind="compaction", details=actors)
    ns["tables"]["actors"] = _frame(actors)
    ns["spark"].sql.side_effect = lambda q: _frame(rows) if "system.access.table_lineage" in q else ns["empty"]
    ns["ex"].deleted_job_ids.return_value = {"1"}
    monkeypatch.setattr(wr, "writer_sources_struct_type", lambda: "schema")
    monkeypatch.setitem(sys.modules, "databricks.sdk", Mock(WorkspaceClient=lambda: client))
    read = Mock(return_value=dict(trigger_type="MANUAL", pause_status=None, quartz_cron=None, timezone_id=None))
    monkeypatch.setattr(job_schedule, "read_job_schedule", read)
    monkeypatch.setattr(job_schedule, "next_run_from_schedule", lambda *_: NOW)
    monkeypatch.setattr(ns["scp"], "read_detail_by_full_name", lambda *_: {})
    exec(_cell("writer_sources_fqn = "), ns)
    assert "l.workspace_id" in ns["_writer_sql"]
    published = ns["_writer_detail_rows"]
    if workspace == 11:
        ns["ex"].probe_job_existence.assert_called_once_with(client, ["1", "2", "3"])
        rows = [r for r in rows if r["workspace_id"] != 11 or r["entity_id"] not in ("1", "2")]
        assert wr.NOTE_WRITER_JOB_DELETED in current[FN]["writer_notes"]
        assert read.called and all(call.args == (client, "3") for call in read.call_args_list)
        assert [(r["entity_id"], r["actor_workspace_id"]) for r in published
                if r["next_scheduled_run_at"]] == [("3", "11")]
    else:
        ns["ex"].probe_job_existence.assert_not_called()
        read.assert_not_called()
    assert [(r["entity_id"], r["actor_workspace_id"]) for r in published] == [
        (r["entity_id"], str(r["workspace_id"]) if r["workspace_id"] else None) for r in rows
    ]
    assert current[FN]["writer_schedule_verdict"] != "SAFE_NOW"


def test_rescan_exclusion_preserves_foreign_and_unknown_same_id(producer, monkeypatch):
    ns, _, _ = producer
    _success(producer)
    ns["ex"].workspace_client.return_value.get_workspace_id.return_value = 11
    rows = [Row(full_name=FN, entity_type="JOB", entity_id="2", writer_class="SCHEDULED_JOB",
                actor_workspace_id=ws) for ws in ("11", "22", None)]
    actors = [Row(full_name=FN, catalog="c", schema="s", actor_kind="JOB", actor_id="2")]
    monkeypatch.setattr(pe, "action_inputs", lambda *_: ({}, {FN: actors}, {FN: rows}))
    monkeypatch.setattr(ax, "generate_actions", Mock(return_value=[]))
    _rescan(ns)
    assert ax.generate_actions.call_args.kwargs["writer_by_table"][FN] == rows[1:]


def test_schedule_failure_is_isolated_to_one_local_job(producer, monkeypatch):
    ns, _, _ = producer
    _success(producer)
    ns.update(SCAN_WRITER_SCHEDULE=True, WRITER_SCHEDULE_SAFETY_MARGIN_MIN=15)
    ns["ex"].workspace_client.return_value.get_workspace_id.return_value = 11
    ns["ex"].deleted_job_ids.return_value = set()
    rows = [Row(full_name=FN, entity_type="JOB", entity_id=job, workspace_id=11, direct_sql=False)
            for job in ("1", "2")]
    ns["spark"].sql.side_effect = lambda q: _frame(rows) if "system.access.table_lineage" in q else ns["empty"]
    monkeypatch.setattr(wr, "writer_sources_struct_type", lambda: "schema")
    monkeypatch.setattr(job_schedule, "read_job_schedule", Mock(return_value=dict(
        trigger_type="MANUAL", pause_status=None, quartz_cron=None, timezone_id=None)))
    monkeypatch.setattr(job_schedule, "next_run_from_schedule", Mock(side_effect=[ValueError("cron"), NOW]))
    exec(_cell("writer_sources_fqn = "), ns)
    assert [r["next_scheduled_run_at"] for r in ns["_writer_detail_rows"]] == [None, NOW]


def test_action_projections_include_lineage_identity(producer):
    ns, _, _ = producer
    streams, writers = _frame([]), _frame([])
    ns["tables"].update(streams=streams, writers=writers)
    pe.action_inputs(ns["spark"], [FN], "streams", "actors", "writers")
    for frame in (streams, writers):
        selected = frame.select.call_args.args
        assert len(selected) == len(set(selected))
        assert {"entity_type", "actor_workspace_id"} <= set(selected)


@pytest.mark.parametrize("stage", ["profiler", "rescan"])
@pytest.mark.parametrize("replacement", [None, "different"])
def test_missing_or_substituted_published_stream_cannot_retire_obligations(producer, stage, replacement):
    ns, current, _ = producer
    row = _success(producer)
    ns.update(cand_by_name={FN: Row(row)},
              streaming_events={FN: [dict(entity_type="DLT", entity_id="original", role="WRITE", workspace_id=11)]})
    ns["_write_batch"]([ns["_scan_one"](FN)])
    published, = ns["spark"].createDataFrame.call_args.args[0]
    assert published["job_or_pipeline_id"] == "original"
    ns["tables"]["streams"] = _frame([Row(published)])
    exec(_cell("if not REFRESH_ACTIONS:"), ns)
    _check(row, "actions", True)
    ax.mark_obsolete.reset_mock()
    ns["tables"]["streams"] = _frame(
        [] if replacement is None else [Row(published, job_or_pipeline_id=replacement)])
    ns["tables"][ax.actions_fqn("ops", "control")] = _frame([
        Row(full_name=FN, scope="TABLE", action_kind="STOP_STREAM", action_key=f"STOP_STREAM|{FN}|original"),
        Row(full_name=None, scope="SCHEMA", catalog="c", schema="s", action_kind="FREEZE_COMPACTION",
            action_key="FREEZE_COMPACTION|c.s|-"),
    ])
    if stage == "rescan":
        _rescan(ns)
    else:
        exec(_cell("if not REFRESH_ACTIONS:"), ns)
    ax.mark_obsolete.assert_not_called()
    _check(current[FN], "actions", False)
    assert row["operation_id"] is None


@pytest.mark.parametrize("stage", ["profiler", "rescan"])
def test_missing_non_job_actor_cannot_clear_schema_bracket(producer, monkeypatch, stage):
    ns, current, _ = producer
    _success(producer)
    history = _frame([Row(operation="OPTIMIZE", timestamp=NOW, userName="system-user")])
    history.columns = ["operation", "timestamp", "userName"]
    ns["spark"].sql.side_effect = lambda q: history if q.startswith("DESCRIBE HISTORY") else ns["empty"]
    ns["tables"][ax.actions_fqn("ops", "control")] = _frame([
        Row(full_name=None, scope="SCHEMA", catalog="c", schema="s", action_kind="FREEZE_COMPACTION",
            action_key="FREEZE_COMPACTION|c.s|-")])
    monkeypatch.setattr(cp, "compaction_sources_struct_type", lambda: "schema")
    if stage == "rescan":
        _rescan(ns)
    else:
        ns["cand_by_name"] = {FN: Row(current[FN])}
        ns["_write_batch"]([ns["_scan_one"](FN)])
        ns["spark"].sql.reset_mock()
        exec(_cell("writer_sources_fqn = "), ns)
        assert not _deletes(ns)
        _check(current[FN], "writer", False)
        exec(_cell("if not REFRESH_ACTIONS:"), ns)
    published, = next(call.args[0] for call in reversed(ns["spark"].createDataFrame.call_args_list)
                      if call.kwargs.get("schema") == "schema")
    assert published["actor_kind"] == "PREDICTIVE_OPTIMIZATION"
    ax.mark_obsolete.assert_not_called()
    _check(current[FN], "actions", False)
    assert pe.details_match(current[FN], "compaction", [published])
    assert not pe.details_match(current[FN], "compaction", [])


def test_published_writer_missing_from_successful_read_does_not_certify_actions(producer, monkeypatch):
    ns, current, _ = producer
    _success(producer)
    lineage = _frame([Row(full_name=FN, entity_type="PIPELINE", entity_id="p", workspace_id=11, direct_sql=False)])
    ns["spark"].sql.side_effect = lambda q: lineage if "system.access.table_lineage" in q else ns["empty"]
    monkeypatch.setattr(wr, "writer_sources_struct_type", lambda: "schema")
    exec(_cell("writer_sources_fqn = "), ns)
    published, = ns["spark"].createDataFrame.call_args.args[0]
    assert published["entity_id"] == "p"
    _rescan(ns)
    _check(current[FN], "actions", False)
    assert pe.details_match(current[FN], "writer", [published])
    assert not pe.details_match(current[FN], "writer", [])


def test_late_augmentation_rejects_missing_prior_stream(producer):
    ns, current, _ = producer
    row = _success(producer)
    ns.update(cand_by_name={FN: Row(row)},
              streaming_events={FN: [dict(entity_type="DLT", entity_id="original", role="WRITE", workspace_id=11)]})
    ns["_write_batch"]([ns["_scan_one"](FN)])
    ns.update(cand_by_name={FN: Row(row)}, already_scanned={FN}, _invalid={},
              streaming_events={FN: [dict(entity_type="DLT", entity_id="additional", role="READ")]})
    ns["spark"].sql.reset_mock()
    exec(_cell("_reeval_triggers = "), ns)
    assert not _deletes(ns)
    _check(row, "stream", False)


DETAILS = {
    "stream": dict(full_name=FN, type="DLT", job_or_pipeline_id="1", role="WRITE",
                   entity_type="DLT", actor_workspace_id="11"),
    "writer": dict(full_name=FN, writer_class="EVENT_JOB", entity_type="PIPELINE", entity_id="1",
                   actor_workspace_id="11"),
    "compaction": dict(full_name=FN, actor_kind="PIPELINE", actor_id="1", catalog="c", schema="s"),
}


@pytest.mark.parametrize("kind", DETAILS)
def test_detail_binding_is_typed_scoped_and_preserves_multiplicity(kind):
    op = "a" * 32
    item = DETAILS[kind]
    id_col, = [key for key in item if key.endswith("_id") and key != "actor_workspace_id"]
    second = dict(item, **{id_col: None})
    receipt = pe.receipt(op, True, kind=kind, actors=[], details=[item, second, item])
    row = _row(producer_compaction=pe.receipt(op, True, kind="compaction", actors=[], details=[]))
    row[f"producer_{kind}"] = receipt
    assert pe.details_match(row, kind, [second, dict(item, scanned_at=NOW), item])
    assert pe.receipt(op, True, kind=kind, actors=[], details=[item, item, second]) == receipt
    for invalid in (None, [], [item, second], [item, second, second], [item] * 3,
                    [item, second, dict(item, full_name="c.s.u")],
                    [item, second, dict(item, **{id_col: 1})], [item, second, None]):
        assert not pe.details_match(row, kind, invalid)
    for key in item:
        assert not pe.details_match(row, kind, [item, second, {k: v for k, v in item.items() if k != key}])
    assert not pe.details_match(dict(row, full_name="c.s.u"), kind, [item, second, item])
    row[f"producer_{kind}"] = pe.receipt(op, True, kind=kind, actors=[], details=[])
    assert pe.details_match(row, kind, [])
    assert not pe.details_match(row, kind, [item])
    legacy = f"OK:{op}" if kind == "stream" else f"OK:{op}:{pe.basis([])}"
    for invalid in (legacy, pe.receipt(op, True, kind=kind, actors=[])):
        row[f"producer_{kind}"] = invalid
        _check(row, kind, False)
        assert not pe.details_match(row, kind, [])


def test_late_lineage_keeps_prior_multiplicity_without_duplicating_new_events():
    prior = [DETAILS["stream"]] * 2
    events = [dict(entity_type="DLT", entity_id=jid, role="WRITE", workspace_id=11) for jid in ("1", "2", "2")]
    updated = pe.augment_streams(FN, events, prior)
    assert [r["job_or_pipeline_id"] for r in updated] == ["1", "1", "2"]
    assert pe.augment_streams(FN, events, updated) == updated


def test_late_lineage_keeps_workspace_and_namespace_collisions():
    prior = [dict(DETAILS["stream"], type="STRUCTURED_STREAMING", entity_type="JOB")]
    events = [dict(role="WRITE", entity_type=kind, entity_id="1", workspace_id=ws)
              for kind, ws in [("JOB", 22), ("NOTEBOOK", 11), ("JOB", None)]]
    updated = pe.augment_streams(FN, events, prior)
    assert [(r["entity_type"], r["actor_workspace_id"]) for r in updated] == [
        ("JOB", "11"), ("JOB", "22"), ("NOTEBOOK", "11"), ("JOB", None)]
    assert pe.augment_streams(FN, events, updated) == updated


@pytest.mark.parametrize("kind", ["stream", "writer"])
def test_pre_workspace_receipts_never_certify_resume_or_retirement(kind):
    op = "a" * 32
    row = _row(producer_compaction=pe.receipt(op, True, kind="compaction", details=[]))
    old = f"OK:{op}:{kind}:" + "a" * 64 + (f":{pe.basis([])}" if kind == "writer" else "")
    row[f"producer_{kind}"] = old
    _check(row, kind, False)
    for change in (dict(actor_workspace_id=None), dict(actor_workspace_id="011"), dict(entity_type=None)):
        detail = dict(DETAILS[kind], **change)
        assert pe.receipt(op, True, kind=kind, actors=[], details=[detail]) == f"FAILED:{op}"


def test_advisory_unattributed_history_publishes_with_explicit_nulls(producer):
    ns, current, _ = producer
    ns["empty"].collect.return_value = [Row(operation="STREAMING UPDATE", timestamp=NOW, job=None)]
    ns["_write_batch"]([ns["_scan_one"](FN)])
    published, = ns["spark"].createDataFrame.call_args.args[0]
    assert published["job_or_pipeline_id"] is published["entity_type"] is published["actor_workspace_id"] is None
    assert pe.details_match(current[FN], "stream", [published])
    assert not pe.details_match(current[FN], "stream", [{k: v for k, v in published.items()
                                                         if k != "actor_workspace_id"}])


@pytest.mark.parametrize("kind,changed", [
    ("stream", {"role": "READ"}), ("stream", {"type": "STRUCTURED_STREAMING"}),
    ("stream", {"actor_workspace_id": "22"}), ("stream", {"entity_type": "NOTEBOOK"}),
    ("writer", {"actor_workspace_id": "22"}),
    ("compaction", {"actor_kind": "NOTEBOOK"}), ("compaction", {"schema": "other"}),
    ("compaction", {"catalog": "other"}), ("writer", {"entity_type": "JOB"}),
    ("writer", {"writer_class": "SCHEDULED_JOB"}),
])
def test_same_id_changed_identity_is_not_covered(kind, changed):
    op = "a" * 32
    row = _row(producer_compaction=pe.receipt(op, True, kind="compaction", actors=[], details=[]))
    row[f"producer_{kind}"] = pe.receipt(op, True, kind=kind, actors=[], details=[DETAILS[kind]])
    assert pe.details_match(row, kind, [DETAILS[kind]])
    assert not pe.details_match(row, kind, [dict(DETAILS[kind], **changed)])


def test_only_exact_unique_members_with_positive_evidence_count(producer):
    row = _success(producer)
    for kind in KINDS:
        _check(row, kind, True)
        _check(_prior(), kind, False)
        for rows, names in (([], []), ([row, row], [FN]), ([row], [FN, FN]),
                            ([row], [FN, "other"]), ([row], ["other"]), ([None], [FN]),
                            ([row, dict(row, full_name="other")], [FN])):
            assert not pe.proven(rows, names, kind)
        assert not pe.proven([dict(row, **{f"producer_{kind}": "OK"})], [FN], kind)
    assert not pe.proven([row], [FN], "typo")


def test_interrupted_publication_does_not_expose_prior_proof(producer):
    ns, current, _ = producer
    row = _success(producer)
    ns["cand_by_name"] = {FN: Row(row)}
    result = ns["_scan_one"](FN)
    ns["spark"].sql.side_effect = RuntimeError("interrupted replacement")
    with pytest.raises(RuntimeError, match="interrupted"):
        ns["_write_batch"]([result])
    assert current[FN]["operation_id"].startswith("profile:")
    _check(current[FN], "stream", False)
    _check(current[FN], "actions", False)
    # Coverage previews project receipts only, not lifecycle fields.
    projected = {k: current[FN][k] for k in ("full_name", *pe.COLUMNS)}
    _check(projected, "stream", False)
    _check(projected, "actions", False)


@pytest.mark.parametrize("fail_second", [False, True])
def test_streaming_lineage_distinguishes_completed_empty_from_partial(producer, monkeypatch, fail_second):
    ns, _, _ = producer
    sql = MagicMock()
    sql.functions.col.return_value = MagicMock()
    sql.functions.date_sub.return_value = MagicMock()
    sql.functions.col.return_value.__ge__.return_value = True
    monkeypatch.setitem(sys.modules, "pyspark.sql", sql)
    frame = ns["empty"]
    frame.distinct.return_value = frame
    first = [Row(full_name=FN, entity_type="DLT", entity_id="p", created_by="caller", workspace_id=11)] if fail_second else []
    frame.collect.side_effect = [first, PermissionError("READ side") if fail_second else []]
    assert ns["_streaming_lineage_events"]() == ({}, not fail_second)
    assert frame.collect.call_count == 2


def test_streaming_lineage_projects_both_workspaces_before_distinct(producer, monkeypatch):
    ns, _, _ = producer
    sql = MagicMock()
    sql.functions.col.return_value.__ge__.return_value = True
    monkeypatch.setitem(sys.modules, "pyspark.sql", sql)
    frame = ns["empty"]
    frame.distinct.return_value = frame
    frame.collect.side_effect = [[Row(full_name=FN, entity_type="PIPELINE", entity_id="1",
                                     created_by="caller", workspace_id=ws)] for ws in (11, 22)]
    events, ok = ns["_streaming_lineage_events"]()
    assert ok and all("workspace_id" in call.args for call in frame.select.call_args_list)
    plan = ns["st"].streaming_plan_for_table(full_name=FN, lineage_events=events[FN])
    assert [(r["role"], r["actor_workspace_id"]) for r in plan] == [("WRITE", "11"), ("READ", "22")]


@pytest.mark.parametrize("reason", ["lineage", "disabled", "compaction", "legacy", "late", "unchanged"])
def test_history_resume_never_masks_failures(producer, monkeypatch, reason):
    ns, current, _ = producer
    row = _success(producer)
    previous = row["producer_stream"]
    if reason == "legacy":
        row["producer_stream"] = None
    ns.update(SCAN_HISTORY=reason != "disabled", SCAN_COMPACTION=reason != "compaction",
              FORCE_RESCAN=False, MAX_HISTORY_TABLES=10, HISTORY_BATCH_SIZE=10, HISTORY_PARALLELISM=1)
    events = {FN: [dict(role="READ", entity_type="DLT", entity_id="7", workspace_id=11)]} if reason == "late" else {}
    ns["_streaming_lineage_events"] = lambda: (events, reason != "lineage")
    monkeypatch.setattr(ns["st"], "ensure_streaming_plan_table", lambda *_: "streams")
    monkeypatch.setattr(ns["st"], "streaming_plan_fqn", lambda *_: "streams")
    monkeypatch.setattr(cp, "ensure_compaction_sources_table", lambda *_: "actors")
    ns["spark"].sql.reset_mock()
    exec(_cell("cand_by_name = _detail_snapshot(" + "\n"), ns)
    exec(_cell("_reeval_triggers = "), ns)
    _check(row, "stream", reason not in ("lineage", "disabled"))
    _check(row, "compaction", reason not in ("disabled", "compaction"))
    if reason == "legacy":
        assert ns["scan_targets"] == [FN] and row["producer_stream"] != previous
    elif reason == "late":
        assert row["producer_stream"] != previous
        assert pe.details_match(row, "stream", ns["reeval_results"][0]["plan"])
        assert not pe.details_match(row, "stream", [])
        assert ns["reeval_results"] and row["producer_actions"].startswith("PENDING:")
    else:
        assert not _deletes(ns)
    assert row["operation_id"] is None


def test_mixed_history_only_replaces_proven_detail(producer):
    ns, current, _ = producer
    current["c.s.bad"] = _row("bad", has_streaming_writer=True)
    ns["cand_by_name"]["c.s.bad"] = Row(current["c.s.bad"])
    good = ns["_scan_one"](FN)
    ns["empty"].collect.side_effect = PermissionError("history")
    bad = ns["_scan_one"]("c.s.bad")
    ns["_write_batch"]([good, bad])
    assert len(_deletes(ns)) == 2 and all("c.s.bad" not in sql for sql in _deletes(ns))
    assert current["c.s.bad"]["has_streaming_writer"] is True
    for kind in ("stream", "compaction"):
        _check(current[FN], kind, True)
        assert not pe.proven(current.values(), current.keys(), kind)


def test_late_pipeline_addition_does_not_drop_an_existing_attributed_stream(producer):
    ns, current, _ = producer
    row = _success(producer)
    prior = [
        Row(full_name=FN, type="STRUCTURED_STREAMING", role="WRITE", job_or_pipeline_id="prior",
            entity_type="JOB", actor_workspace_id="11", owner="caller", confidence="high",
            restart_action="restart", next_scheduled_run_at=None)]
    row["producer_stream"] = pe.receipt("a" * 32, True, kind="stream", details=prior)
    ns.update(cand_by_name={FN: Row(row)}, already_scanned={FN}, _invalid={},
              streaming_events={FN: [dict(role="READ", entity_type="DLT", entity_id="new", workspace_id=22)]})
    ns["tables"]["streams"] = _frame(prior)
    exec(_cell("_reeval_triggers = "), ns)
    published = ns["spark"].createDataFrame.call_args.args[0]
    assert {"actor_workspace_id", "entity_type"} <= set(ns["tables"]["streams"].select.call_args.args)
    assert {r["job_or_pipeline_id"] for r in published} == {"prior", "new"}
    assert pe.details_match(row, "stream", published)
    assert not pe.details_match(row, "stream", prior)


def test_no_fresh_proof_on_failed_stream_detection(producer, monkeypatch):
    ns, current, _ = producer
    monkeypatch.setattr(ns["st"], "microbatch_cadence", Mock(side_effect=ValueError("bad cadence")))
    ns["_write_batch"]([ns["_scan_one"](FN)])
    assert not any("streams" in s for s in _deletes(ns))
    _check(current[FN], "compaction", True)
    _check(current[FN], "stream", False)


@pytest.mark.parametrize("change", [True, False])
def test_rescan_rechecks_writer_exclusion_basis(producer, monkeypatch, change):
    ns, current, _ = producer
    row = _success(producer)
    original = row["producer_compaction"]
    if change:
        history = Mock(columns=["operation", "timestamp", "job"])
        history.select.return_value.collect.return_value = [
            Row(operation="OPTIMIZE", timestamp=NOW, job={"jobId": "42"})]
        ns["spark"].sql.side_effect = lambda q: history if q.startswith("DESCRIBE HISTORY") else ns["empty"]
        actors = Mock()
        actors.where.return_value.select.return_value.collect.return_value = [
            Row(full_name=FN, catalog="c", schema="s", actor_kind="JOB", actor_id="42",
                actor_name=None, cluster_id=None, confidence="high")]
        ns["tables"]["actors"] = actors
        monkeypatch.setattr(cp, "compaction_sources_struct_type", lambda: "schema")
    _rescan(ns)
    assert row["producer_compaction"] != original
    _check(row, "compaction", True)
    _check(row, "writer", not change)
    _check(row, "actions", not change)


@pytest.mark.parametrize("stage", ["profiler", "rescan"])
@pytest.mark.parametrize("failure", ["streams", "writers", "actors", "disabled", "ledger", "queue", "malformed"])
def test_incomplete_actions_keep_all_obligations_and_invalidate_old_proof(producer, stage, failure):
    ns, current, _ = producer
    row = _success(producer)
    _check(row, "actions", True)
    ax.mark_obsolete.reset_mock()
    stale = "STOP_STREAM|c.s.t|1"
    queue = Mock()
    queue.where.return_value = queue.select.return_value = queue
    queue.collect.return_value = [Row(action_key=stale, action_kind="STOP_STREAM", full_name=FN,
                                      scope="TABLE", catalog="c", schema="s")]
    ns["tables"][ax.actions_fqn("ops", "control")] = queue
    if failure == "disabled":
        ns["REFRESH_ACTIONS"] = False
    elif failure == "ledger":
        ns["ex"].read_frozen_ledger_rows.side_effect = TimeoutError("ledger")
    elif failure == "queue":
        queue.collect.side_effect = PermissionError("actions")
    elif failure == "malformed":
        queue.collect.return_value = [Row(action_key=None)]
    else:
        ns["tables"]["ops.control.writer_sources" if stage == "rescan" and failure == "writers" else failure] = (
            Mock(where=Mock(side_effect=PermissionError(failure))))
    if stage == "profiler":
        exec(_cell("if not REFRESH_ACTIONS:"), ns)
    else:
        _rescan(ns)
    ax.mark_obsolete.assert_not_called()
    _check(current[FN], "actions", False)
    assert current[FN]["operation_id"] is None


def test_rescan_failure_does_not_reuse_old_summary_or_clear_actions(producer):
    ns, current, _ = producer
    _success(producer)
    ns["spark"].sql.reset_mock()
    ns["spark"].sql.side_effect = PermissionError("history")
    queue = Mock()
    queue.where.return_value = queue.select.return_value = queue
    queue.collect.return_value = [Row(action_key="FREEZE_COMPACTION|c.s.t|1", action_kind="FREEZE_COMPACTION",
                                      full_name=FN, scope="TABLE", catalog="c", schema="s")]
    ns["tables"][ax.actions_fqn("ops", "control")] = queue
    _rescan(ns)
    assert not _deletes(ns)
    ax.mark_obsolete.assert_not_called()
    for kind in ("compaction", "actions", "writer"):
        _check(current[FN], kind, False)
    for kind in ("stream", "access"):
        _check(current[FN], kind, True)


def test_retirement_requires_actual_generator_inputs_and_unfrozen_obligations(producer):
    row = _success(producer)
    actions = [dict(full_name=FN, scope="TABLE", action_key=kind, action_kind=kind) for kind in (
        ax.KIND_LEASE_OWNERSHIP, ax.KIND_RESTORE_OWNERSHIP, ax.KIND_ENABLE_AUTO_LIQUID,
        ax.KIND_RESTART_STREAM, ax.KIND_STOP_WRITER_JOB, ax.KIND_UPGRADE_CONSUMER_DBR,
    )]
    frozen = [dict(action_key=ax.KIND_RESTART_STREAM, target_id="7")]
    assert pe.retirable_keys(actions, {FN}, set(), frozen, {"7"}, [row]) == [ax.KIND_STOP_WRITER_JOB]


def test_partial_table_never_clears_schema_bracket(producer):
    row = _success(producer)
    other = dict(row, full_name="c.s.other", producer_stream=None)
    assert pe.retirement_scope([row, other], {}, {}, {}) == ({FN}, set())
    assert pe.retirement_scope([row], {}, {}, {}) == ({FN}, {("c", "s")})


@pytest.mark.parametrize("kind", KINDS)
def test_receipts_are_deferred_and_guarded(kind):
    col = f"producer_{kind}"
    assert col in mf.MANIFEST_COLUMN_NAMES and mf._DEFERRED_DEFAULTS[col] is None
    assert col not in mf.manifest_update_columns()
    with pytest.raises(ValueError, match="claim"):
        mf.merge_manifest_columns(Mock(), "c", "s", [_row()], [col])
