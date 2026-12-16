"""W03: conversion workers pin the exact, still-verified freeze they admitted."""

import json
from datetime import timedelta, timezone
from types import SimpleNamespace as NS
from unittest.mock import Mock, call

import pytest

from migration import coverage as cov, resource_claims as rc
from .test_workload_platform import _schema
from .test_workload_recovery import MAINT, OTHER, PIPE, PO, STREAM, WRITER, freeze, local, worker  # noqa: F401


JOB = dict(full_name="c.s.m", actor_kind="JOB", actor_id="42", catalog="c", schema="s")
OPT = dict(JOB, actor_kind="PREDICTIVE_OPTIMIZATION", actor_id=None)
WRITE = dict(full_name="c.s.u", writer_class="EVENT_JOB", entity_type="JOB", entity_id="42",
             actor_workspace_id="7")
READ = dict(full_name="c.s.t", type="STRUCTURED_STREAMING", role="READ", entity_type="JOB",
            job_or_pipeline_id="42", actor_workspace_id="7")
DLT = dict(READ, type="DLT", entity_type="PIPELINE", job_or_pipeline_id="pipe")


def pins(db, ws, workspace_id="7"):
    from migration.conversion_pins import ConversionPins

    return ConversionPins(db, ws, "c", "s", workspace_id=workspace_id)


@pytest.fixture
def estate(local):
    """Real freeze worker, SQLite-backed control tables and recording SDK fakes."""
    db, ws = local
    db.db.execute("CREATE TABLE wave_plan (catalog, schema, full_name, plan_run_id, wave_id)")
    for table in ("m", "n", "u", "t"):
        db.db.execute("INSERT INTO wave_plan VALUES ('c','s',?,'plan',?)",
                      ("c.s." + table, "other" if table == "n" else "wave"))
    sql = db.sql
    db.sql = lambda statement, *a, **kw: sql(statement.replace("c.s.wave_plan", "wave_plan"), *a, **kw)
    ws.schemas = NS(get=Mock(return_value=_schema("DISABLE", "DISABLE")))
    ws.tables = NS(get=Mock(return_value=NS(effective_predictive_optimization_flag=NS(value="DISABLE"))))
    pipeline = ws.pipelines.get.return_value
    pipeline.state, pipeline.latest_updates = "IDLE", []
    return db, ws


def publish(estate, *ops):
    db, ws = estate
    rows = [dict(o, plan_run_id="plan", wave_id="other" if o == OTHER else "wave") for o in ops]
    assert all(r["verified"] for r in freeze(worker(estate), *rows))
    ws.jobs.effects.clear()
    # Use only what the coverage reader returned, not the backing ledger.
    return [{key: row[key] for key in set(cov._LEDGER_FIELDS) | {"evidence"}} for row in db.read()]


def test_no_obligations_need_no_workspace_or_control_reads():
    db = Mock()
    p = pins(db, None, None)
    p.require("stream", [dict(READ, job_or_pipeline_id=None, actor_workspace_id=None)], [], set())
    p.require("compaction", [dict(JOB, actor_kind="USER")], [], set())
    p.require("writer", [], [], set())
    p.acquire("convert")
    p.verify("c.s.t")
    p.release()
    assert not db.mock_calls


def test_one_pin_for_shared_roles_and_dependent_workers_can_overlap(estate):
    db, ws = estate
    rows = publish(estate, WRITER, STREAM, MAINT, OTHER)
    first, second = pins(*estate), pins(*estate)
    # Writer pause covers maintenance for u, not for a different table.
    first.require("compaction", [dict(JOB, full_name="c.s.u")], rows, set())
    first.require("writer", [WRITE], rows, set())
    first.require("stream", [READ, READ], rows, set())
    first.acquire("one")
    second.require("compaction", [dict(JOB, full_name="c.s.n")],
                   [r for r in rows if r["full_name"] == "c.s.n"], set())
    second.acquire("two")
    assert [r["token"] for r in db.claim()["pins"]] == ["one", "two"]
    with pytest.raises(rc.ResourceConflict):
        rc.ResourceStore(db, "c", "s").transition(db.claim(), "RESTORE_PENDING", restore_operation_id="r")
    first.verify("c.s.u")
    first.verify("c.s.t")
    first.release()
    second.verify("c.s.n")
    assert [r["token"] for r in db.claim()["pins"]] == ["two"]
    second.release()
    second.release()
    assert not db.claim()["pins"] and not ws.jobs.effects


@pytest.mark.parametrize("kind,source,wrong", [
    ("compaction", JOB, OTHER), ("compaction", JOB, WRITER),
    ("writer", dict(WRITE, full_name="c.s.m"), MAINT),
    ("stream", dict(READ, full_name="c.s.u"), WRITER),
    ("writer", dict(WRITE, full_name="c.s.t"), STREAM),
    ("compaction", dict(OPT, schema="b", full_name="c.b.t"), PO),
])
def test_wrong_table_schema_or_role_cannot_substitute(estate, kind, source, wrong):
    with pytest.raises(rc.ResourceConflict):
        pins(*estate).require(kind, [source], publish(estate, wrong), set())


@pytest.mark.parametrize("kind,source", [
    ("stream", READ), ("writer", WRITE), ("stream", DLT),
    ("writer", dict(WRITE, entity_type="PIPELINE", entity_id="pipe")),
])
@pytest.mark.parametrize("origin", [None, "8", "07"])
def test_local_proof_and_deletion_cannot_exempt_other_origins(estate, kind, source, origin):
    rows = publish(estate, STREAM, WRITER, PIPE)
    with pytest.raises(rc.ResourceConflict):
        pins(*estate).require(kind, [dict(source, actor_workspace_id=origin)], rows, {"42", "pipe"})


@pytest.mark.parametrize("kind,source", [
    ("stream", dict(READ, type="UNKNOWN")), ("writer", dict(WRITE, writer_class="USER")),
    ("stream", dict(DLT, job_or_pipeline_id="42")),
    ("writer", dict(WRITE, entity_type="PIPELINE")),
])
def test_no_manual_relabel_or_deleted_job_exemption_for_a_pipeline(kind, source):
    with pytest.raises(rc.ResourceConflict):
        pins(None, None).require(kind, [source], [], {"42"})


@pytest.mark.parametrize("kind,source", [("stream", READ), ("writer", WRITE), ("compaction", JOB)])
def test_deletion_requires_a_fresh_typed_local_absence_for_this_table(kind, source):
    class NotFound(Exception):
        pass

    ws = NS(jobs=NS(get=Mock(side_effect=[NotFound(), PermissionError("not found"), object()])))
    p = pins(None, ws)
    p.require(kind, [source], [], {"42"})
    p.acquire("convert")
    p.verify("c.s.other")
    ws.jobs.get.assert_not_called()
    p.verify(source["full_name"])
    for _ in range(2):
        with pytest.raises(rc.ResourceConflict):
            p.verify(source["full_name"])
    assert ws.jobs.get.call_args_list == [call(job_id=42)] * 3
    p.release()


@pytest.mark.parametrize("change", [
    dict(status="FREEZE_PENDING"), dict(verified_at=None), dict(dry_run=True), dict(resource_key=None),
    dict(operation_id=None), dict(original_json=None), dict(plan_run_id=None, wave_id=None),
    dict(evidence=None), dict(evidence="{}"), dict(target_kind=None),
])
def test_incomplete_admission_proof_never_pins(estate, change):
    row, = publish(estate, STREAM)
    with pytest.raises(rc.ResourceConflict):
        pins(*estate).require("stream", [READ], [dict(row, **change)], set())
    assert not estate[0].claim()["pins"]


def test_changed_admission_origin_and_ambiguous_inputs_refused(estate):
    row, = publish(estate, STREAM)
    evidence = json.loads(row["evidence"])
    for patch in (dict(workspace_id="8"), dict(ledger_key="other"),
                  dict(origin=dict(workspace_decision="manual", origin_digest="d"))):
        with pytest.raises(rc.ResourceConflict):
            pins(*estate).require("stream", [READ], [dict(row, evidence=json.dumps({**evidence, **patch}))], set())
    with pytest.raises(rc.ResourceConflict):
        pins(*estate).require("stream", [READ], [row, row], set())


def test_failed_admission_cannot_leave_a_partial_registration(estate):
    row, = publish(estate, STREAM)
    p = pins(*estate)
    with pytest.raises(rc.ResourceConflict):
        p.require("stream", [READ, DLT], [row], set())
    with pytest.raises(rc.ResourceConflict):
        p.acquire("convert")
    assert not estate[0].claim()["pins"]


def test_freeze_owner_changed_after_admission_is_not_pinned(estate):
    db, _ = estate
    p = pins(*estate)
    p.require("stream", [READ], publish(estate, STREAM), set())
    db.db.execute("UPDATE ledger SET operation_id='replacement'")
    db.resources.db.execute("UPDATE claims SET operation_id='replacement' WHERE status='FROZEN'")
    before = len(db.resources.writes)
    with pytest.raises(rc.ResourceConflict):
        p.acquire("convert")
    assert len(db.resources.writes) == before


def test_new_consistent_origin_is_still_different_from_the_admitted_one(estate):
    db, _ = estate
    p = pins(*estate)
    row, = publish(estate, STREAM)
    p.require("stream", [READ], [row], set())
    detail = json.loads(row["evidence"])
    detail["origin"]["origin_digest"] = "changed"
    db.db.execute("UPDATE ledger SET evidence=?", (json.dumps(detail),))
    with pytest.raises(rc.ResourceConflict):
        p.acquire("convert")
    assert not db.claim()["pins"]


@pytest.mark.parametrize("when", ["acquire", "verify"])
@pytest.mark.parametrize("drift", [
    "status", "owner", "snapshot", "before", "new_sibling", "missing_sibling", "legacy", "blank_key", "replan",
    "orphan", "claim_keys", "claim_owner", "claim_state", "origin", "run", "resumed", "live_unknown",
])
def test_check_whole_physical_group_and_live_state_on_both_sides_of_wait(estate, when, drift):
    db, ws = estate
    rows = publish(estate, MAINT, OTHER)
    p = pins(*estate)
    p.require("compaction", [JOB], [r for r in rows if r["full_name"] == "c.s.m"], set())
    if when == "verify":
        p.acquire("convert")
    if drift in ("status", "owner", "snapshot", "before", "origin", "run"):
        update = {"status": "status='RESTORE_PENDING'", "owner": "operation_id='other'",
                  "snapshot": "original_json='{}'", "before": "prior_pause_status='PAUSED'",
                  "origin": "evidence=NULL", "run": "freeze_run_id='changed'"}[drift]
        db.db.execute(f"UPDATE ledger SET {update} WHERE full_name='c.s.n'")
    elif drift in ("new_sibling", "legacy", "blank_key"):
        extra = dict(db.read()[0], **WRITER)
        if drift != "new_sibling":
            extra["resource_key"] = None if drift == "legacy" else " "
        db.insert("ledger", [extra])
    elif drift == "missing_sibling":
        db.db.execute("UPDATE ledger SET ledger_key='missing', resource_key='changed' WHERE full_name='c.s.n'")
    elif drift == "replan":
        db.db.execute("UPDATE wave_plan SET plan_run_id='replacement'")
    elif drift in ("orphan", "claim_keys", "claim_owner", "claim_state"):
        update = {"orphan": "resource_key='lost'", "claim_keys": "ledger_keys='[\"other\"]'",
                  "claim_owner": "operation_id='replacement'", "claim_state": "status='FREEZE_PENDING'"}[drift]
        db.resources.db.execute(f"UPDATE claims SET {update} WHERE status='FROZEN'")
    elif drift == "resumed":
        ws.jobs.ids = (501,)
    else:
        ws.jobs.list_runs = Mock(side_effect=TimeoutError())
    with pytest.raises(rc.ResourceConflict):
        p.acquire("convert") if when == "acquire" else p.verify("c.s.m")
    if when == "acquire" and drift != "orphan":
        assert not db.claim()["pins"]
    assert not ws.jobs.effects


def test_naive_admission_timestamp_cannot_be_assumed_utc(estate):
    row, = publish(estate, STREAM)
    row["verified_at"] = row["verified_at"].replace(tzinfo=None)
    with pytest.raises(rc.ResourceConflict):
        pins(*estate).require("stream", [READ], [row], set())
    assert not estate[0].claim()["pins"]


def test_exact_projection_is_detached_and_normalizes_spark_timestamps(estate):
    db, _ = estate
    row, = publish(estate, STREAM)
    row["verified_at"] = row["verified_at"].astimezone(timezone(timedelta(hours=-7)))
    changed = (row["verified_at"] + timedelta(microseconds=1)).isoformat()
    p = pins(*estate)
    p.require("stream", [READ], [row], set())
    row["operation_id"] = "other"
    p.acquire("convert")
    p.verify("c.s.t")
    db.db.execute("UPDATE ledger SET verified_at=?", (changed,))
    with pytest.raises(rc.ResourceConflict):
        p.verify("c.s.t")
    assert db.claim()["pins"]  # No implicit release on an uncertain dispatch path.
    p.release()


def test_schema_po_rechecks_both_source_and_target_not_another_schema(estate):
    db, ws = estate
    p = pins(*estate)
    p.require("compaction", [OPT], publish(estate, PO), set())
    p.acquire("convert")
    ws.tables.get.reset_mock()
    p.verify("c.b.t")
    ws.tables.get.assert_not_called()
    p.verify("c.s.t")
    assert set(c.kwargs["full_name"] for c in ws.tables.get.call_args_list) == {"c.s.t", "c.s.m"}
    for name in ("c.s.m", "c.s.t"):
        ws.tables.get.side_effect = lambda full_name: NS(
            effective_predictive_optimization_flag=NS(value="ENABLE" if full_name == name else "DISABLE"))
        with pytest.raises(rc.ResourceConflict):
            p.verify("c.s.t")
    ws.tables.get.side_effect = PermissionError()
    with pytest.raises(rc.ResourceConflict):
        p.verify("c.s.t")
    p.release()
    assert not db.claim(PO)["pins"]


def test_pin_only_required_resources_and_recheck_only_relevant_groups(estate):
    db, ws = estate
    rows = publish(estate, MAINT, PIPE, WRITER)
    p = pins(*estate)
    p.require("stream", [DLT], rows, set())
    p.acquire("convert")
    assert not db.claim(MAINT)["pins"] and len(db.claim(PIPE)["pins"]) == 1
    ws.pipelines.get.return_value.state = "STOPPING"
    p.verify("c.s.m")
    with pytest.raises(rc.ResourceConflict):
        p.verify("c.s.t")
    p.release()


def test_pre_effect_failure_releases_only_our_known_pins(estate):
    db, ws = estate
    rows = publish(estate, MAINT, PIPE)
    other = pins(*estate)
    other.require("compaction", [JOB], rows, set())
    other.acquire("sibling")
    p = pins(*estate)
    p.require("compaction", [JOB], rows, set())
    p.require("stream", [DLT], rows, set())
    ws.pipelines.get.side_effect = TimeoutError()
    with pytest.raises(rc.ResourceConflict):
        p.acquire("convert")
    assert db.claim(MAINT)["pins"][0]["token"] == "sibling" and len(db.claim(MAINT)["pins"]) == 1
    assert not db.claim(PIPE)["pins"]
    other.release()


def test_lost_or_replaced_token_never_proves_ownership_or_gets_released(estate):
    db, _ = estate
    rows = publish(estate, STREAM)
    p = pins(*estate)
    p.require("stream", [READ], rows, set())
    p.acquire("convert")
    claim = db.claim()
    store = rc.ResourceStore(db, "c", "s")
    store.unpin(claim["resource_key"], claim["operation_id"], "convert")
    with pytest.raises(rc.ResourceConflict):
        p.verify("c.s.t")
    replacement = store.pin(db.claim(), "convert")
    with pytest.raises(rc.ResourceConflict):
        p.verify("c.s.t")
    with pytest.raises(rc.ResourceConflict):
        p.release()
    assert db.claim()["pins"] == replacement["pins"]


def test_failed_pin_readback_is_not_assumed_owned(estate):
    db, _ = estate
    p = pins(*estate)
    p.require("stream", [READ], publish(estate, STREAM), set())
    db.resources.after = Mock(side_effect=TimeoutError("lost acknowledgement"))
    with pytest.raises(rc.ResourceConflict, match="convert"):
        p.acquire("convert")
    assert db.claim()["pins"][0]["token"] == "convert"
    with pytest.raises(rc.ResourceConflict):
        p.release()


def test_failed_cleanup_reports_unresolved_pin_but_attempts_the_others(estate):
    db, _ = estate
    rows = publish(estate, MAINT, PIPE)
    p = pins(*estate)
    p.require("compaction", [JOB], rows, set())
    p.require("stream", [DLT], rows, set())
    p.acquire("convert")
    db.resources.before = Mock(side_effect=TimeoutError())
    with pytest.raises(rc.ResourceConflict, match="convert"):
        p.release()
    assert sum(len(db.claim(op)["pins"]) for op in (MAINT, PIPE)) == 1
    p.release()
    assert not db.claim(MAINT)["pins"] and not db.claim(PIPE)["pins"]
