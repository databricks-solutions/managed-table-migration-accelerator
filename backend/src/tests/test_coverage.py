"""Unit tests for coverage pure builders. No Spark required.

These pin the invariant the whole feature rests on: the advisory evaluations
(``03_dry_run`` / ``03c_freeze``) and the authoritative one (``04_convert``) must produce
IDENTICAL gate rows for identical inputs — only ``source`` may differ. They also assert the
builders reuse the shared gap functions + byte-identical reason formatters (no second
implementation) and degrade honestly on unavailable reads.
"""

import ast
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from migration import coverage as cov  # noqa: E402
from migration import executor as ex  # noqa: E402
from migration import gate_eval as ge  # noqa: E402
from migration import producer_evidence as pe  # noqa: E402
from migration import streaming as st  # noqa: E402
from .test_ledger_publication import ledger_projection  # noqa: E402


# --------------------------------------------------------------------------- #
# Fixtures (plain dicts — the shape the readers hand the builders)
# --------------------------------------------------------------------------- #

def _job_source(job_id="42", full_name="c.s.t"):
    return {"actor_kind": "JOB", "actor_id": job_id, "catalog": "c", "schema": "s",
            "full_name": full_name}


def _frozen_job_ledger(job_id="42", *, op=ex.OP_PAUSE_JOB, name="c.s.t"):
    po = op == ex.OP_DISABLE_PO
    namespace = "PIPELINE" if op == ex.OP_STOP_PIPELINE else "JOB"
    resource = ["PO", "c", "s"] if po else ["11", namespace, job_id]
    return dict(op_kind=op, target_id=job_id, target_kind="NONE" if po else namespace,
                scope="SCHEMA" if po else "TABLE", catalog="c", schema="s", full_name=None if po else name,
                ledger_key=ex.ledger_key(op, "c.s" if po else name, job_id), status=ex.LEDGER_FROZEN,
                dry_run=False, operation_id="freeze:one", resource_key=json.dumps(resource, separators=(",", ":")),
                verified_at=datetime(2026, 1, 1, tzinfo=timezone.utc), original_json='{"before":"paused"}',
                plan_run_id=None, wave_id=None,
                evidence=None)


def _dlt_stream(pid="9", full_name="c.s.a"):
    return dict(type=st.TYPE_DLT, job_or_pipeline_id=pid, full_name=full_name,
                role=st.ROLE_READ, entity_type="PIPELINE", actor_workspace_id="11")


def _unattributed_stream(full_name="c.s.b"):
    return dict(type="UNKNOWN", job_or_pipeline_id=None, full_name=full_name,
                entity_type=None, actor_workspace_id=None)


# --------------------------------------------------------------------------- #
# Compaction builder
# --------------------------------------------------------------------------- #

def test_compaction_clean_pass():
    row, gaps = cov.build_compaction_coverage_row(
        evaluated_at=None, plan_run_id="p1", wave_id="wave_00", group_key="c.s",
        compaction_source_rows=[_job_source()], ledger_rows=[_frozen_job_ledger()],
        source=cov.SOURCE_DRY_RUN,
    )
    assert gaps == []
    assert row["gate_kind"] == ge.GATE_COMPACTION_COVERAGE
    assert row["verdict"] == ge.VERDICT_PASS
    assert row["passed"] is True
    assert row["item_count"] == 0
    assert row["reason"] == cov.COMPACTION_CLEAN_REASON
    assert row["source"] == cov.SOURCE_DRY_RUN
    assert row["notes"] is None
    assert json.loads(row["detail"]) == {"gaps": []}


@pytest.mark.parametrize("complete", [False, True])
def test_shared_maintenance_wave_requires_the_same_proofs_as_individual_members(complete):
    names = ["c.s.a", "c.s.b"]
    sources = [_job_source(full_name=name) for name in names]
    proofs = [_frozen_job_ledger(name=name) for name in (names if complete else names[:1])]
    wave, gaps = cov.build_compaction_coverage_row(
        evaluated_at=None, plan_run_id="p1", wave_id="wave_00", group_key="c.s",
        compaction_source_rows=sources, ledger_rows=proofs, source=cov.SOURCE_CONVERT, workspace_id="11",
    )
    missing = [s["full_name"] for s in sources if ex.compaction_coverage_gap(
        [s], [p for p in proofs if p["full_name"] == s["full_name"]], workspace_id="11")]
    assert wave["passed"] is complete
    assert [name for gap in gaps for name in gap["tables"]] == missing == ([] if complete else ["c.s.b"])


def test_compaction_gap_fail_reason_is_byte_identical_to_formatter():
    src = [_job_source()]
    ledger: list = []  # nothing frozen -> the job is a gap
    row, gaps = cov.build_compaction_coverage_row(
        evaluated_at=None, plan_run_id="p1", wave_id="wave_00", group_key="c.s",
        compaction_source_rows=src, ledger_rows=ledger, source=cov.SOURCE_CONVERT,
    )
    # The gap set is exactly what the shared executor function computes...
    assert gaps == ex.compaction_coverage_gap(src, ledger)
    # ...and the reason is exactly the shared formatter's lines joined (no re-implementation).
    assert row["reason"] == "\n".join(ge.compaction_gap_report(gaps))
    assert row["verdict"] == ge.VERDICT_FAIL
    assert row["passed"] is False
    assert row["item_count"] == len(gaps) == 1


def test_compaction_reads_unavailable_stamps_note():
    row, _ = cov.build_compaction_coverage_row(
        evaluated_at=None, plan_run_id="p1", wave_id="wave_00", group_key="c.s",
        compaction_source_rows=[], ledger_rows=[], source=cov.SOURCE_DRY_RUN, reads_ok=False,
    )
    assert row["notes"] == cov.COMPACTION_UNAVAILABLE_NOTE


# --------------------------------------------------------------------------- #
# Stream builder
# --------------------------------------------------------------------------- #

def test_stream_clean_pass():
    row, gaps, unattr = cov.build_stream_coverage_row(
        evaluated_at=None, plan_run_id="p1", wave_id="wave_00", group_key="c.s",
        stream_rows=[], ledger_rows=[], source=cov.SOURCE_FREEZE,
    )
    assert gaps == [] and unattr == []
    assert row["gate_kind"] == ge.GATE_STREAM_STOP_COVERAGE
    assert row["verdict"] == ge.VERDICT_PASS
    assert row["reason"] == cov.STREAM_CLEAN_REASON
    assert json.loads(row["detail"]) == {"gaps": [], "unattributed": []}


def test_stream_gap_and_unattributed_compose_reason_in_04_order():
    stream_rows = [_dlt_stream(), _unattributed_stream()]
    ledger: list = []
    row, gaps, unattr = cov.build_stream_coverage_row(
        evaluated_at=None, plan_run_id="p1", wave_id="wave_00", group_key="c.s",
        stream_rows=stream_rows, ledger_rows=ledger, source=cov.SOURCE_CONVERT, workspace_id=11,
    )
    assert unattr == ["c.s.b"]
    assert gaps == ex.stream_stop_coverage_gap(stream_rows, ledger)
    # Reason: unattributed caution FIRST, then the gap report — the exact 04_convert order.
    expected = "\n".join([ge.unattributed_caution(unattr)] + ge.stream_gap_report(gaps))
    assert row["reason"] == expected
    assert row["verdict"] == ge.VERDICT_FAIL
    assert row["item_count"] == len(gaps)
    assert json.loads(row["detail"]) == {"gaps": gaps, "unattributed": unattr}


# --------------------------------------------------------------------------- #
# Writer builder
# --------------------------------------------------------------------------- #

def test_build_writer_coverage_row_fail_when_gap():
    row, gaps = cov.build_writer_coverage_row(
        evaluated_at=None, plan_run_id="p1", wave_id="w1", group_key="c.s",
        writer_rows=[dict(writer_class="SCHEDULED_JOB", entity_type="JOB", entity_id="812",
                          full_name="c.s.t", actor_workspace_id="11")], workspace_id=11,
        ledger_rows=[], source=cov.SOURCE_CONVERT)
    assert row["gate_kind"] == ge.GATE_WRITER_STOP_COVERAGE
    assert row["verdict"] == ge.VERDICT_FAIL and row["passed"] is False and len(gaps) == 1
    assert set(row.keys()) == set(ge.GATE_EVAL_COLUMN_NAMES)      # struct-complete


def test_build_writer_coverage_row_pass_when_frozen():
    frozen = [_frozen_job_ledger("812", op=ex.OP_PAUSE_WRITER_JOB)]
    row, gaps = cov.build_writer_coverage_row(
        evaluated_at=None, plan_run_id="p1", wave_id="w1", group_key="c.s",
        writer_rows=[dict(writer_class="SCHEDULED_JOB", entity_type="JOB", entity_id="812",
                          full_name="c.s.t", actor_workspace_id="11")], workspace_id=11,
        ledger_rows=frozen, source=cov.SOURCE_CONVERT)
    assert row["verdict"] == ge.VERDICT_PASS and row["passed"] is True and gaps == []
    assert row["reason"] == cov.WRITER_CLEAN_REASON


def test_build_writer_coverage_row_degraded_note():
    row, _ = cov.build_writer_coverage_row(
        evaluated_at=None, plan_run_id="p1", wave_id="w1", group_key="c.s",
        writer_rows=[], ledger_rows=[], source=cov.SOURCE_CONVERT, reads_ok=False)
    assert row["notes"] == cov.WRITER_UNAVAILABLE_NOTE


# --------------------------------------------------------------------------- #
# The invariant: advisory vs authoritative rows differ ONLY by source.
# --------------------------------------------------------------------------- #

def _strip_volatile(row: dict) -> dict:
    return {k: v for k, v in row.items() if k not in ("evaluation_id", "source")}


def test_compaction_row_identical_across_sources_except_source():
    kwargs = dict(
        evaluated_at="2026-01-01T00:00:00", plan_run_id="p1", wave_id="wave_00",
        group_key="c.s", compaction_source_rows=[_job_source()], ledger_rows=[],
        operator="alice", job_run_id="run-1",
    )
    dry, _ = cov.build_compaction_coverage_row(source=cov.SOURCE_DRY_RUN, **kwargs)
    conv, _ = cov.build_compaction_coverage_row(source=cov.SOURCE_CONVERT, **kwargs)
    assert dry["source"] == cov.SOURCE_DRY_RUN and conv["source"] == cov.SOURCE_CONVERT
    assert _strip_volatile(dry) == _strip_volatile(conv)


def test_stream_row_identical_across_sources_except_source():
    kwargs = dict(
        evaluated_at="2026-01-01T00:00:00", plan_run_id="p1", wave_id="wave_00",
        group_key="c.s", stream_rows=[_dlt_stream(), _unattributed_stream()], ledger_rows=[], workspace_id=11,
        operator="alice", job_run_id="run-1",
    )
    dry, _, _ = cov.build_stream_coverage_row(source=cov.SOURCE_FREEZE, **kwargs)
    conv, _, _ = cov.build_stream_coverage_row(source=cov.SOURCE_CONVERT, **kwargs)
    assert _strip_volatile(dry) == _strip_volatile(conv)


def test_sources_are_the_three_writers():
    assert {cov.SOURCE_DRY_RUN, cov.SOURCE_FREEZE, cov.SOURCE_CONVERT} == {
        "03_dry_run", "03c_freeze", "04_convert"
    }


def test_row_has_exactly_the_gate_eval_columns():
    row, _ = cov.build_compaction_coverage_row(
        evaluated_at=None, plan_run_id="p1", wave_id="w", group_key="c.s",
        compaction_source_rows=[], ledger_rows=[], source=cov.SOURCE_DRY_RUN,
    )
    assert set(row.keys()) == set(ge.GATE_EVAL_COLUMN_NAMES)


# E01: the arrays alone cannot distinguish a complete empty discovery from a failed read.
_GATES = [
    (cov.build_compaction_coverage_row, "compaction_source_rows", _job_source()),
    (cov.build_stream_coverage_row, "stream_rows", _dlt_stream()),
    (cov.build_writer_coverage_row, "writer_rows",
     dict(writer_class="EVENT_JOB", entity_type="JOB", entity_id="33", full_name="c.s.t", actor_workspace_id="11")),
]
_CONTEXT = dict(evaluated_at=None, plan_run_id="p", wave_id="w", group_key="c.s")


@pytest.mark.parametrize("build,key,actor", _GATES)
@pytest.mark.parametrize("source", [cov.SOURCE_DRY_RUN, cov.SOURCE_FREEZE, cov.SOURCE_CONVERT])
def test_empty_coverage_requires_successful_reads(build, key, actor, source):
    args = dict(_CONTEXT, source=source, ledger_rows=[], **{key: []})
    clean, *_ = build(**args, reads_ok=True)
    unknown, gaps, *_ = build(**args, reads_ok=False)
    assert (clean["verdict"], clean["passed"], clean["item_count"]) == ("PASS", True, 0)
    assert gaps == []
    assert (unknown["verdict"], unknown["passed"], unknown["item_count"]) == ("UNKNOWN", False, None)
    assert unknown["source"] == source
    assert "unavailable" in unknown["reason"] and clean["reason"] not in unknown["reason"]
    assert unknown["notes"] and json.loads(unknown["detail"])["gaps"] is None


@pytest.mark.parametrize("build,key,actor", _GATES)
def test_incomplete_coverage_keeps_positive_gaps_without_claiming_a_total(build, key, actor):
    args = dict(_CONTEXT, source=cov.SOURCE_CONVERT, ledger_rows=[], workspace_id=11, **{key: [actor]})
    row, gaps, *_ = build(**args, reads_ok=False)
    assert (row["verdict"], row["passed"]) == ("FAIL", False)
    assert len(gaps) == 1 and gaps[0]["unit"] in row["reason"]
    assert "unavailable" in row["reason"] and row["item_count"] is None
    assert json.loads(row["detail"])["gaps"] == gaps


@pytest.mark.parametrize("build,key,actor", _GATES)
@pytest.mark.parametrize("malformed", [None, {}, [{}], [{"full_name": "c.s.t"}]])
def test_missing_or_malformed_sources_cannot_attest_coverage(build, key, actor, malformed):
    row, *_ = build(**_CONTEXT, source=cov.SOURCE_CONVERT, ledger_rows=[], **{key: malformed})
    assert (row["verdict"], row["passed"], row["item_count"]) == ("UNKNOWN", False, None)


@pytest.mark.parametrize("build,key,actor", _GATES)
@pytest.mark.parametrize("ledger", [None, [{}], [dict(_frozen_job_ledger(), dry_run=None)]])
def test_malformed_ledger_is_not_a_clean_pass(build, key, actor, ledger):
    row, *_ = build(**_CONTEXT, source=cov.SOURCE_CONVERT, ledger_rows=ledger, **{key: []})
    assert (row["verdict"], row["passed"], row["item_count"]) == ("UNKNOWN", False, None)


@pytest.mark.parametrize("change", [
    dict(ledger_key="wrong"), dict(scope="SCHEMA"), dict(full_name="c.s.another"),
    dict(schema="other"), dict(target_kind="PIPELINE"), dict(target_id=""),
    dict(verified_at=False), dict(operation_id=" "), dict(resource_key='["11","JOB","43"]'),
    dict(plan_run_id="p"), dict(wave_id="w"), dict(original_json=[]), dict(original_json="bad json"),
    dict(status="FROZEN", dry_run=True), dict(status="PLANNED", dry_run=False),
])
def test_inconsistent_ledger_identity_is_not_complete_evidence(change):
    row, _ = cov.build_compaction_coverage_row(
        **_CONTEXT, source=cov.SOURCE_CONVERT, compaction_source_rows=[_job_source()],
        ledger_rows=[dict(_frozen_job_ledger(), **change)])
    assert row["verdict"] == "UNKNOWN" and row["item_count"] is None


@pytest.mark.parametrize("status", ["FROZEN", "RESTORE_PENDING", "FAILED", "UNFROZEN"])
def test_duplicate_ledger_key_is_ambiguous_even_if_one_or_both_verify(status):
    proof = _frozen_job_ledger()
    row, _ = cov.build_compaction_coverage_row(
        **_CONTEXT, source=cov.SOURCE_CONVERT, compaction_source_rows=[_job_source()],
        ledger_rows=[proof, dict(proof, status=status)])
    assert row["verdict"] == "UNKNOWN" and not row["passed"]


@pytest.mark.parametrize("conflict", [dict(operation_id="other"), dict(original_json='{"prior":"other"}'),
                                      dict(status="RESTORE_PENDING")])
def test_distinct_obligations_cannot_disagree_on_one_active_resource(conflict):
    sources = [_job_source(), _job_source(full_name="c.s.other")]
    ledger = [_frozen_job_ledger(), dict(_frozen_job_ledger(name="c.s.other"), **conflict)]
    row, _ = cov.build_compaction_coverage_row(
        **_CONTEXT, source=cov.SOURCE_CONVERT, compaction_source_rows=sources, ledger_rows=ledger)
    assert row["verdict"] == "UNKNOWN" and not row["passed"]


@pytest.mark.parametrize("status", ["FREEZE_PENDING", "RESTORE_PENDING", "FAILED", "FROZEN"])
def test_unverified_legacy_or_pending_rows_cannot_prove_a_pause(status):
    row, gaps = cov.build_compaction_coverage_row(
        **_CONTEXT, source=cov.SOURCE_CONVERT, compaction_source_rows=[_job_source()],
        ledger_rows=[dict(_frozen_job_ledger(), status=status, verified_at=None, operation_id=None,
                          resource_key=None, original_json=None)])
    assert row["verdict"] == "FAIL" and gaps[0]["tables"] == ["c.s.t"]


@pytest.mark.parametrize("build,key,actor", _GATES)
def test_known_workspace_is_checked_by_each_coverage_builder(build, key, actor):
    op, target = {"stream_rows": (ex.OP_STOP_PIPELINE, "9"), "writer_rows": (ex.OP_PAUSE_WRITER_JOB, "33"),
                  "compaction_source_rows": (ex.OP_PAUSE_JOB, "42")}[key]
    ledger = [_frozen_job_ledger(target, op=op, name=actor["full_name"])]
    args = dict(_CONTEXT, source=cov.SOURCE_CONVERT, ledger_rows=ledger, **{key: [actor]})
    assert build(**args, workspace_id=11)[0]["passed"]
    assert not build(**args, workspace_id="12")[0]["passed"]


@pytest.mark.parametrize("entity", [None, "NOTEBOOK", "PIPELINE", "USER", "UNKNOWN"])
def test_non_job_provenance_cannot_use_job_freeze_or_deletion(entity):
    args = dict(_CONTEXT, source=cov.SOURCE_CONVERT, absent_target_ids={"42"}, workspace_id=11)
    writer = dict(full_name="c.s.t", writer_class="EVENT_JOB", entity_type=entity, entity_id="42",
                  actor_workspace_id="11")
    stream = dict(full_name="c.s.t", type=st.TYPE_STRUCTURED_STREAMING, role=st.ROLE_WRITE,
                  entity_type=entity, job_or_pipeline_id="42", actor_workspace_id="11")
    for build, key, op, actor in [
        (cov.build_stream_coverage_row, "stream_rows", ex.OP_STOP_STREAM_JOB, stream),
        (cov.build_writer_coverage_row, "writer_rows", ex.OP_PAUSE_WRITER_JOB, writer),
    ]:
        for ledger in ([], [_frozen_job_ledger(op=op)]):
            row, *_ = build(**args, ledger_rows=ledger, **{key: [actor]})
            assert not row["passed"]


@pytest.mark.parametrize("entity", ["JOB", None])
def test_dlt_without_pipeline_provenance_cannot_use_pipeline_proof(entity):
    row, *_ = cov.build_stream_coverage_row(
        **_CONTEXT, source=cov.SOURCE_CONVERT, workspace_id=11,
        stream_rows=[dict(_dlt_stream("42", "c.s.t"), entity_type=entity)],
        ledger_rows=[_frozen_job_ledger(op=ex.OP_STOP_PIPELINE)])
    assert not row["passed"]


@pytest.mark.parametrize("entity", sorted(st.DLT_ENTITY_TYPES))
def test_event_pipeline_writer_requires_the_matching_pipeline_stop(entity):
    writer = dict(full_name="c.s.t", writer_class="EVENT_JOB", entity_type=entity, entity_id="42",
                  actor_workspace_id="11")
    args = dict(_CONTEXT, source=cov.SOURCE_CONVERT, writer_rows=[writer], absent_target_ids={"42"}, workspace_id=11)
    row, gaps = cov.build_writer_coverage_row(**args, ledger_rows=[_frozen_job_ledger(op=ex.OP_PAUSE_WRITER_JOB)])
    assert row["verdict"] == "FAIL" and gaps[0]["op_kind"] == ex.OP_STOP_PIPELINE
    row, _ = cov.build_writer_coverage_row(**args, ledger_rows=[_frozen_job_ledger(op=ex.OP_STOP_PIPELINE)])
    assert row["passed"]


@pytest.mark.parametrize("entity", ["JOB", "WORKFLOW", "PIPELINE"])
def test_manual_writer_label_cannot_hide_a_workload_id(entity):
    row, _ = cov.build_writer_coverage_row(
        **_CONTEXT, source=cov.SOURCE_CONVERT, ledger_rows=[],
        writer_rows=[dict(full_name="c.s.t", writer_class="USER", entity_type=entity, entity_id="42")])
    assert row["verdict"] == "UNKNOWN"


@pytest.mark.parametrize("bad", ["042", "+42", "-42", "4_2", "0", "1e2"])
def test_noncanonical_job_ids_cannot_be_waived_by_a_deletion_probe(bad):
    for build, key, actor in [
        (cov.build_compaction_coverage_row, "compaction_source_rows", _job_source(bad)),
        (cov.build_stream_coverage_row, "stream_rows",
         dict(_dlt_stream(pid=bad), type=st.TYPE_STRUCTURED_STREAMING, entity_type="JOB")),
        (cov.build_writer_coverage_row, "writer_rows",
         dict(full_name="c.s.t", writer_class="EVENT_JOB", entity_type="JOB", entity_id=bad)),
    ]:
        row, *_ = build(**_CONTEXT, source=cov.SOURCE_CONVERT, absent_target_ids={bad},
                        ledger_rows=[], **{key: [actor]})
        assert not row["passed"]


def test_foreign_taxonomy_is_not_manual_or_unattributed():
    for build, key, bad in [
        (cov.build_compaction_coverage_row, "compaction_source_rows", dict(_job_source(), actor_kind="JBO")),
        (cov.build_stream_coverage_row, "stream_rows", dict(_dlt_stream(), type="UNKNOWN_TYPE")),
        (cov.build_writer_coverage_row, "writer_rows",
         {"full_name": "c.s.t", "writer_class": "WRITER", "entity_id": "9"}),
    ]:
        row, *_ = build(**_CONTEXT, source=cov.SOURCE_FREEZE, ledger_rows=[], **{key: [bad]})
        assert row["verdict"] == "UNKNOWN"


def test_manual_and_unattributed_sources_remain_advisory():
    args = dict(_CONTEXT, source=cov.SOURCE_CONVERT, ledger_rows=[])
    comp, _ = cov.build_compaction_coverage_row(
        **args, compaction_source_rows=[dict(_job_source(), actor_kind="NOTEBOOK"), _job_source(None)])
    stream, _, caution = cov.build_stream_coverage_row(
        **args, stream_rows=[_unattributed_stream(), _dlt_stream(None)])
    writer, _ = cov.build_writer_coverage_row(
        **args, writer_rows=[{"full_name": "c.s.t", "writer_class": "USER", "entity_id": None}])
    assert all(row["verdict"] == "PASS" for row in (comp, stream, writer))
    assert caution == ["c.s.a", "c.s.b"] and stream["reason"] == ge.unattributed_caution(caution)
    unknown, _, _ = cov.build_stream_coverage_row(
        **args, stream_rows=[_unattributed_stream()], reads_ok=False)
    assert unknown["verdict"] == "UNKNOWN" and "CAUTION" in unknown["reason"]


def test_manual_actors_without_a_target_remain_outside_the_ledger_gate():
    args = dict(_CONTEXT, source=cov.SOURCE_CONVERT, ledger_rows=[])
    comp, _ = cov.build_compaction_coverage_row(
        **args, compaction_source_rows=[dict(full_name="c.s.t", actor_kind="USER")])
    stream, _, caution = cov.build_stream_coverage_row(
        **args, stream_rows=[dict(full_name="c.s.t", type="UNKNOWN")])
    writer, _ = cov.build_writer_coverage_row(
        **args, writer_rows=[dict(full_name="c.s.t", writer_class="NOTEBOOK")])
    assert all(row["verdict"] == "PASS" for row in (comp, stream, writer))
    assert caution == ["c.s.t"]


def test_deleted_jobs_do_not_claim_a_freeze_or_exempt_a_pipeline():
    args = dict(_CONTEXT, source=cov.SOURCE_CONVERT, ledger_rows=[], absent_target_ids={"42"}, workspace_id=11)
    comp, _ = cov.build_compaction_coverage_row(**args, compaction_source_rows=[_job_source()])
    stream, _gaps, _caution = cov.build_stream_coverage_row(
        **args, stream_rows=[dict(_dlt_stream("42"), type=st.TYPE_STRUCTURED_STREAMING, entity_type="JOB")])
    writer, _ = cov.build_writer_coverage_row(
        **args, writer_rows=[dict(full_name="c.s.t", writer_class="EVENT_JOB", entity_type="JOB",
                                  entity_id="42", actor_workspace_id="11")])
    assert all(row["passed"] and "deleted" in row["reason"] for row in (comp, stream, writer))
    pipeline, _ = cov.build_writer_coverage_row(
        **args, writer_rows=[dict(full_name="c.s.t", writer_class="EVENT_JOB",
                                  entity_type="PIPELINE", entity_id="42", actor_workspace_id="11")])
    assert not pipeline["passed"]


@pytest.mark.parametrize("kind,actor,op", [
    ("stream", _dlt_stream("42", "c.s.t"), ex.OP_STOP_PIPELINE),
    ("stream", dict(_dlt_stream("42", "c.s.t"), type="STRUCTURED_STREAMING", entity_type="JOB"),
     ex.OP_STOP_STREAM_JOB),
    ("writer", dict(full_name="c.s.t", writer_class="SCHEDULED_JOB", entity_id="42",
                    entity_type="JOB", actor_workspace_id="11"), ex.OP_PAUSE_WRITER_JOB),
    ("writer", dict(full_name="c.s.t", writer_class="EVENT_JOB", entity_id="42",
                    entity_type="PIPELINE", actor_workspace_id="11"), ex.OP_STOP_PIPELINE),
])
@pytest.mark.parametrize("origin,local", [("22", 11), (None, 11), ("011", 11), ("11", None)])
def test_freeze_or_absence_of_local_id_cannot_clear_other_origins(kind, actor, op, origin, local):
    build = getattr(cov, f"build_{kind}_coverage_row")
    sources = [actor, dict(actor, actor_workspace_id=origin)]
    args = dict(_CONTEXT, source=cov.SOURCE_CONVERT, workspace_id=local, **{f"{kind}_rows": sources})
    for ledger, absent in [([_frozen_job_ledger(op=op)], set()), ([], {"42"})]:
        row, *_ = build(**args, ledger_rows=ledger, absent_target_ids=absent)
        assert not row["passed"] and row["item_count"] is None
        if ledger:
            assert row["verdict"] == "UNKNOWN"


class _Column:
    """Evaluate the Spark edge's simple column predicates over in-memory rows."""

    def __init__(self, value):
        self.value = value

    def isin(self, values):
        return _Column(lambda row: self.value(row) in values)

    def __eq__(self, value):
        return _Column(lambda row: self.value(row) == value)

    def __and__(self, other):
        return _Column(lambda row: self.value(row) and other.value(row))

    def __or__(self, other):
        return _Column(lambda row: self.value(row) or other.value(row))


class _Frame:
    def __init__(self, rows):
        self.rows = rows

    def where(self, predicate):
        return _Frame([row for row in self.rows if predicate.value(row)])

    def select(self, *columns):
        return _Frame([{name: row[name] for name in columns} for row in self.rows])

    def selectExpr(self, *expressions):
        return _Frame(ledger_projection(self.rows, expressions))

    def collect(self):
        return [SimpleNamespace(asDict=row.copy) for row in self.rows]


def _manifest(name, *, compaction=(), stream=(), writer=()):
    op = "a" * 32
    actors = list(compaction)
    return dict(
        full_name=name, catalog="c", schema="s", operation_id=None,
        producer_compaction=pe.receipt(op, True, kind="compaction", actors=actors, details=actors),
        producer_stream=pe.receipt(op, True, kind="stream", details=list(stream)),
        producer_writer=pe.receipt(op, True, kind="writer", actors=actors, details=list(writer)),
        producer_actions=pe.receipt(op, True), producer_access=pe.receipt(op, True),
    )


@pytest.fixture
def coverage_spark(monkeypatch):
    functions = SimpleNamespace(
        col=lambda name: _Column(lambda row: row[name]),
        concat_ws=lambda sep, *cols: _Column(lambda row: sep.join(col.value(row) for col in cols)),
    )
    monkeypatch.setitem(sys.modules, "pyspark.sql", SimpleNamespace(functions=functions))
    tables = dict(table_manifest=[_manifest("c.s.t"), _manifest("c.s.other")],
                  compaction_sources=[], streaming_plan=[], writer_sources=[], freeze_ledger=[])

    def table(fqn):
        value = tables[fqn.split(".")[-1]]
        if isinstance(value, Exception):
            raise value
        return _Frame(value)

    return SimpleNamespace(table=table, tables=tables)


def _preview(spark, source=cov.SOURCE_DRY_RUN, **kwargs):
    wave = [dict(_CONTEXT, catalog="c", schema="s", full_name="c.s.t")]
    return cov.evaluate_wave_coverage(spark, "c", "control", wave, evaluated_at=None, source=source, **kwargs)


@pytest.mark.parametrize("kind", ["compaction", "writer", "stream"])
def test_ledger_read_is_member_scoped_and_preserves_proof_and_binding(coverage_spark, kind):
    proof = dict(_frozen_job_ledger(), plan_run_id="p", wave_id="w",
                 verified_at=datetime(2026, 11, 1, 1, 30, 0, 432101, tzinfo=timezone(timedelta(hours=-7))))
    sibling = dict(_frozen_job_ledger(name="c.s.other"), dry_run=None)
    coverage_spark.tables["freeze_ledger"] = [proof, sibling]
    if kind == "compaction":
        _, rows, ok = cov.read_compaction_inputs(coverage_spark, "c", "control", [("c", "s")],
                                                 member_names=["c.s.t"])
    else:
        _, rows, ok = getattr(cov, f"read_{kind}_inputs")(coverage_spark, "c", "control", ["c.s.t"])
    assert ok and rows == [proof]
    assert rows[0]["verified_at"].tzinfo is timezone.utc


def test_preview_reads_workspace_and_legacy_proof_fields(coverage_spark):
    tables = coverage_spark.tables
    tables["compaction_sources"] = [_job_source()]
    tables["table_manifest"][0] = _manifest("c.s.t", compaction=tables["compaction_sources"])
    proof = _frozen_job_ledger()
    tables["freeze_ledger"] = [proof]
    assert _preview(coverage_spark, workspace_id=11)[0]["passed"]
    assert not _preview(coverage_spark, workspace_id=12)[0]["passed"]
    proof["verified_at"] = None
    assert not _preview(coverage_spark)[0]["passed"]
    del proof["original_json"]
    assert _preview(coverage_spark)[0]["verdict"] == "UNKNOWN"


@pytest.mark.parametrize("entity,expected", [("JOB", "PASS"), ("WORKFLOW", "PASS"),
                                             ("NOTEBOOK", "UNKNOWN"), (None, "UNKNOWN")])
def test_stream_projection_requires_actual_lineage_for_job_ids(coverage_spark, entity, expected):
    tables = coverage_spark.tables
    detail = dict(full_name="c.s.t", type=st.TYPE_STRUCTURED_STREAMING, role=st.ROLE_WRITE,
                  job_or_pipeline_id="42", entity_type=entity, actor_workspace_id="11")
    tables["streaming_plan"] = [detail]
    tables["table_manifest"][0] = _manifest("c.s.t", stream=[detail])
    tables["freeze_ledger"] = [_frozen_job_ledger(op=ex.OP_STOP_STREAM_JOB)]
    assert _preview(coverage_spark, workspace_id=11)[1]["verdict"] == expected


@pytest.mark.parametrize("kind,table,idx,detail", [
    ("stream", "streaming_plan", 1, _dlt_stream("42", "c.s.t")),
    ("writer", "writer_sources", 2, dict(full_name="c.s.t", writer_class="EVENT_JOB", entity_type="JOB",
                                        entity_id="42", actor_workspace_id="11")),
])
def test_coverage_read_preserves_conflicting_origins(coverage_spark, kind, table, idx, detail):
    tables = coverage_spark.tables
    sources = [detail, dict(detail, actor_workspace_id="22")]
    tables[table] = sources
    tables["table_manifest"][0] = _manifest("c.s.t", **{kind: sources})
    read = getattr(cov, f"read_{kind}_inputs")
    assert read(coverage_spark, "c", "control", ["c.s.t"]) == (sources, [], True)
    tables[table] = sources[:1]
    assert not read(coverage_spark, "c", "control", ["c.s.t"])[2]
    tables[table] = [{k: v for k, v in detail.items() if k != "actor_workspace_id"}]
    assert _preview(coverage_spark, workspace_id=11)[idx]["verdict"] == "UNKNOWN"


@pytest.mark.parametrize("table,idx,extra", [
    ("compaction_sources", 0, dict(_job_source(), actor_kind="USER")),
    ("streaming_plan", 1, dict(_unattributed_stream("c.s.t"), role=st.ROLE_WRITE)),
    ("writer_sources", 2, dict(full_name="c.s.t", writer_class="USER", entity_type="USER",
                               entity_id=None, actor_workspace_id=None)),
])
def test_empty_receipt_does_not_cover_extra_detail(coverage_spark, table, idx, extra):
    assert _preview(coverage_spark)[idx]["verdict"] == "PASS"
    coverage_spark.tables[table] = [extra]
    row = _preview(coverage_spark)[idx]
    assert (row["verdict"], row["passed"], row["item_count"]) == ("UNKNOWN", False, None)


@pytest.mark.parametrize("kind,table,idx,op,detail,change", [
    ("compaction", "compaction_sources", 0, ex.OP_PAUSE_JOB, _job_source(), {"actor_id": "17"}),
    ("stream", "streaming_plan", 1, ex.OP_STOP_PIPELINE, _dlt_stream("42", "c.s.t"), {"role": st.ROLE_WRITE}),
    ("writer", "writer_sources", 2, ex.OP_PAUSE_WRITER_JOB,
     dict(full_name="c.s.t", writer_class="EVENT_JOB", entity_type="JOB", entity_id="42", actor_workspace_id="11"),
     {"entity_type": "PIPELINE"}),
])
def test_missing_or_substituted_detail_cannot_use_published_receipt(
        coverage_spark, kind, table, idx, op, detail, change):
    tables = coverage_spark.tables
    tables["table_manifest"][0] = _manifest("c.s.t", **{kind: [detail]})
    tables["freeze_ledger"] = [_frozen_job_ledger(jid, op=op) for jid in ("42", "17")]
    if kind == "writer":
        # Both the job and the substituted pipeline are frozen: only the receipt detects the swap.
        tables["freeze_ledger"].append(_frozen_job_ledger(op=ex.OP_STOP_PIPELINE))
    tables[table] = [detail]
    assert _preview(coverage_spark, workspace_id=11)[idx]["verdict"] == "PASS"
    for altered in ([], [dict(detail, **change)], [detail, detail]):
        tables[table] = altered
        row = _preview(coverage_spark, workspace_id=11)[idx]
        assert (row["verdict"], row["passed"], row["item_count"]) == ("UNKNOWN", False, None)
        assert f"producer_{kind}" in row["reason"]


def test_per_member_detail_check_includes_empty_members_and_keeps_known_gaps(coverage_spark):
    tables = coverage_spark.tables
    names = ["c.s.t", "c.s.other"]
    tables["table_manifest"] = [_manifest(name, compaction=[_job_source("42", name)]) for name in names]
    tables["compaction_sources"] = [_job_source()]
    wave = [dict(_CONTEXT, catalog="c", schema="s", full_name=name) for name in names]
    comp, _, _ = cov.evaluate_wave_coverage(
        coverage_spark, "c", "control", wave, evaluated_at=None, source=cov.SOURCE_DRY_RUN)
    assert comp["verdict"] == "FAIL" and comp["item_count"] is None
    assert "JOB id=42" in comp["reason"]
    tables["freeze_ledger"] = [dict(_frozen_job_ledger(), full_name=names[0])]
    _, _, ok = cov.read_compaction_inputs(coverage_spark, "c", "control", [("c", "s")], member_names=names)
    assert not ok


@pytest.mark.parametrize("source", [cov.SOURCE_DRY_RUN, cov.SOURCE_FREEZE])
def test_missing_action_producer_is_labelled_separately_from_coverage(coverage_spark, source):
    assert all(r["notes"] is None for r in _preview(coverage_spark, source))
    coverage_spark.tables["table_manifest"][0]["producer_actions"] = None
    logs = []
    preview = _preview(coverage_spark, source, logger=logs.append)
    assert len(preview) == 3 and all(r["passed"] for r in preview)
    assert any("producer_actions" in msg and "UNKNOWN" in msg and source in msg for msg in logs)
    assert all("producer_actions" in r["notes"] for r in preview)


@pytest.mark.parametrize("widget,expected", [("  915 ", "915"), ("", "123")])
def test_freeze_preview_run_id_prefers_injected_job_run_id(widget, expected):
    text = (Path(__file__).parents[2] / "notebooks" / "03c_freeze.py").read_text()
    fn, = [node for node in ast.parse(text).body if isinstance(node, ast.FunctionDef) and node.name == "_job_run_id"]
    dbutils = Mock()
    dbutils.widgets.get.side_effect = {"job_run_id": widget}.__getitem__
    get_ctx = dbutils.notebook.entry_point.getDbutils.return_value.notebook.return_value.getContext
    get_ctx.return_value.tags.return_value.get.return_value.get.return_value = "123"
    ns = dict(dbutils=dbutils)
    exec(ast.get_source_segment(text, fn), ns)
    assert ns["_job_run_id"]() == expected
    assert get_ctx.call_count == (0 if widget.strip() else 1)


@pytest.mark.parametrize("source", [cov.SOURCE_DRY_RUN, cov.SOURCE_FREEZE])
def test_preview_requires_producer_proof_for_every_gate_even_on_empty(coverage_spark, source):
    spark = coverage_spark
    assert [r["verdict"] for r in _preview(spark, source)] == ["PASS"] * 3
    for kind, expected in [
        ("compaction", ["UNKNOWN", "PASS", "UNKNOWN"]),  # writer exclusion depends on compaction
        ("stream", ["PASS", "UNKNOWN", "PASS"]),
        ("writer", ["PASS", "PASS", "UNKNOWN"]),
    ]:
        spark.tables["table_manifest"][0] = dict(_manifest("c.s.t"), **{f"producer_{kind}": None})
        rows = _preview(spark, source)
        assert [r["verdict"] for r in rows] == expected
        assert all(r["source"] == source for r in rows)
    spark.tables["table_manifest"] = [_manifest("c.s.other")]
    assert [r["verdict"] for r in _preview(spark, source)] == ["UNKNOWN"] * 3


def test_preview_rejects_a_producer_in_the_middle_of_replacement(coverage_spark):
    coverage_spark.tables["table_manifest"][0]["operation_id"] = "profile:" + "b" * 32
    assert [r["verdict"] for r in _preview(coverage_spark)] == ["UNKNOWN"] * 3


@pytest.mark.parametrize("failed,expected", [
    ("table_manifest", ["UNKNOWN"] * 3), ("freeze_ledger", ["UNKNOWN"] * 3),
    ("compaction_sources", ["UNKNOWN", "PASS", "PASS"]),
    ("streaming_plan", ["PASS", "UNKNOWN", "PASS"]),
    ("writer_sources", ["PASS", "PASS", "UNKNOWN"]),
])
@pytest.mark.parametrize("failure", [PermissionError("denied"), TimeoutError("transient")])
def test_preview_does_not_infer_gaps_or_clean_coverage_from_failed_reads(
        coverage_spark, failed, expected, failure):
    if failed == "freeze_ledger":
        coverage_spark.tables["compaction_sources"] = [_job_source()]
    coverage_spark.tables[failed] = failure
    logs = []
    rows = _preview(coverage_spark, logger=logs.append)
    assert [r["verdict"] for r in rows] == expected
    assert all(r["item_count"] is None for r in rows if r["verdict"] == "UNKNOWN")
    assert any(failed in msg and type(failure).__name__ in msg for msg in logs)


def test_preview_matches_exact_members_plus_schema_po(coverage_spark):
    spark = coverage_spark
    spark.tables["compaction_sources"] = [
        _job_source("123", "c.s.other"),
        dict(_job_source(None, "c.s.other"), actor_kind="PREDICTIVE_OPTIMIZATION"),
        dict(_job_source(None, "c.x.t"), actor_kind="PREDICTIVE_OPTIMIZATION", schema="x"),
    ]
    spark.tables["streaming_plan"] = [_dlt_stream(full_name="c.s.other")]
    spark.tables["writer_sources"] = [dict(full_name="c.s.other", writer_class="EVENT_JOB", entity_id="42")]
    comp, stream, writer = _preview(spark)
    assert comp["verdict"] == "FAIL" and comp["item_count"] == 1
    assert "PREDICTIVE_OPTIMIZATION on c.s" in comp["reason"]
    assert stream["verdict"] == writer["verdict"] == "PASS"
    sources, ledger, ok = cov.read_compaction_inputs(spark, "c", "control", [("c", "s")],
                                                    member_names=["c.s.t"])
    assert ok and len(sources) == 1 and sources[0]["actor_kind"] == "PREDICTIVE_OPTIMIZATION"
    assert ledger == []
    spark.tables["freeze_ledger"] = [_frozen_job_ledger(None, op=ex.OP_DISABLE_PO)]
    assert _preview(spark)[0]["verdict"] == "PASS"


def test_malformed_and_unproven_inputs_keep_known_gaps(coverage_spark):
    spark = coverage_spark
    spark.tables["table_manifest"][0]["producer_compaction"] = None
    spark.tables["compaction_sources"] = [_job_source()]
    spark.tables["streaming_plan"] = [dict(_dlt_stream(full_name="c.s.t"), type="invalid")]
    comp, stream, writer = _preview(spark)
    assert comp["verdict"] == "FAIL" and comp["item_count"] is None and "JOB id=42" in comp["reason"]
    assert stream["verdict"] == writer["verdict"] == "UNKNOWN"


@pytest.mark.parametrize("name,source", [
    ("03_dry_run.py", cov.SOURCE_DRY_RUN), ("03c_freeze.py", cov.SOURCE_FREEZE),
])
def test_preview_notebook_emits_unknown_and_does_not_claim_failed_append(
        coverage_spark, name, source, capsys):
    text = (Path(__file__).parents[2] / "notebooks" / name).read_text()
    cell, = [c for c in text.split("# COMMAND ----------") if "cov.evaluate_wave_coverage(" in c]
    spark = coverage_spark
    spark.tables["wave_plan"] = [dict(_CONTEXT, catalog="c", schema="s", full_name="c.s.t")]
    spark.tables["compaction_sources"] = [_job_source()]
    spark.tables["table_manifest"][0] = _manifest("c.s.t", compaction=spark.tables["compaction_sources"])
    spark.tables["streaming_plan"] = TimeoutError("unavailable")
    attempts = []

    def append(_spark, _catalog, _schema, rows):
        attempts.extend(rows)
        return False

    gates = SimpleNamespace(ensure_gate_eval_table=lambda *args: None, try_append_gate_eval_rows=append)
    preview = SimpleNamespace(waived_ids=lambda *args: {"42"} if args[-1] else set())
    sdk = SimpleNamespace(workspace_client=lambda: SimpleNamespace(get_workspace_id=lambda: 11))
    exec(cell, dict(ge=gates, cov=cov, spark=spark, MANIFEST_CATALOG="c", MANIFEST_SCHEMA="control",
                    OPERATOR="op", PLAN_RUN_ID="p", WAVE_ID="w", _now=lambda: None,
                    _job_run_id=lambda: "r", WORKSPACE_ID=11, fs=preview, workload_executor=sdk,
                    skipped=[{"target_id": "42"}], CONFIRM_EXECUTE=True))
    comp, stream, writer = attempts
    assert all(r["source"] == source and r["job_run_id"] == "r" for r in attempts)
    assert stream["verdict"] == "UNKNOWN" and writer["verdict"] == "PASS"
    assert comp["verdict"] == ("PASS" if source == cov.SOURCE_FREEZE else "FAIL")
    output = capsys.readouterr().out
    assert "UNKNOWN" in output and stream["reason"] in output
    assert "wrote" not in output


def test_compaction_schema_only_call_checks_all_receipts(coverage_spark):
    spark = coverage_spark
    spark.tables["table_manifest"][1]["producer_compaction"] = None
    _, _, ok = cov.read_compaction_inputs(spark, "c", "control", [("c", "s")])
    assert not ok
    _, _, ok = cov.read_compaction_inputs(spark, "c", "control", [("c", "s")], member_names=["c.s.t"])
    assert ok


def test_inconsistent_schema_on_member_po_cannot_pass(coverage_spark):
    coverage_spark.tables["compaction_sources"] = [
        dict(_job_source(None), actor_kind="PREDICTIVE_OPTIMIZATION", schema="x")]
    coverage_spark.tables["freeze_ledger"] = [
        dict(_frozen_job_ledger(None), op_kind=ex.OP_DISABLE_PO, schema="x", full_name="c.s.t")]
    assert _preview(coverage_spark)[0]["verdict"] == "UNKNOWN"
