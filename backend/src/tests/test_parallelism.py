"""Unit tests for the pure parallel-batching logic. No Spark."""

import json
import os
import re
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from migration import executor as ex  # noqa: E402
from migration import parallelism as pl  # noqa: E402

PLAN = "plan1"


def _wp(full_name, wave_id, wave_order, bucket, group_key, has_streaming=False, size=100):
    catalog, schema, _ = full_name.split(".")
    return {
        "plan_run_id": PLAN, "full_name": full_name, "wave_id": wave_id,
        "catalog": catalog, "schema": schema,
        "wave_order": wave_order, "bucket": bucket, "group_key": group_key,
        "has_streaming": has_streaming, "table_size_bytes": size,
        "est_data_copy_minutes": 1.0, "est_downtime_minutes": 2.0,
        "recommended_warehouse": "MEDIUM",
    }


def test_fingerprint_aggregates_per_wave():
    wp = [_wp("c.a.t1", "wave_00", 0, "normal", "c.a"),
          _wp("c.a.t2", "wave_00", 0, "normal", "c.a", size=50)]
    comp = [{"full_name": "c.a.t1", "actor_kind": "JOB", "actor_id": "job9"}]
    strm = []
    fps = pl.wave_fingerprints(wp, comp, strm)
    assert len(fps) == 1
    fp = fps[0]
    assert fp["wave_id"] == "wave_00"
    assert fp["table_count"] == 2
    assert fp["size_bytes"] == 150
    assert fp["compaction_job_ids"] == frozenset({"job9"})
    assert fp["stream_ids"] == frozenset()
    assert fp["is_streaming"] is False


def test_fingerprint_streaming_and_stream_ids():
    wp = [_wp("c.a.s1", "wave_02", 2, "streaming", "c.a", has_streaming=True)]
    strm = [{"full_name": "c.a.s1", "job_or_pipeline_id": "pipe1", "type": "DLT"},
            {"full_name": "c.a.s1", "job_or_pipeline_id": None, "type": "UNKNOWN"}]
    fps = pl.wave_fingerprints(wp, [], strm)
    assert fps[0]["is_streaming"] is True
    assert fps[0]["stream_ids"] == frozenset({"pipe1"})  # UNKNOWN / null id excluded


def test_edges_same_schema_shared_job_shared_stream_and_streaming():
    fps = pl.wave_fingerprints(
        [_wp("c.a.t1", "w0", 0, "normal", "c.a"),
         _wp("c.b.t1", "w1", 1, "normal", "c.b"),
         _wp("c.a.t2", "w2", 2, "normal", "c.a"),          # same schema as w0
         _wp("c.c.s1", "w3", 3, "streaming", "c.c", has_streaming=True)],
        [{"full_name": "c.a.t1", "actor_kind": "JOB", "actor_id": "shared"},
         {"full_name": "c.b.t1", "actor_kind": "JOB", "actor_id": "shared"}],  # w0<->w1 share job
        [],
    )
    edges = pl.wave_conflict_edges(fps)
    assert frozenset({"w0", "w2"}) in edges      # same group_key
    assert frozenset({"w0", "w1"}) in edges      # shared compaction job
    # streaming w3 conflicts with everyone
    assert frozenset({"w3", "w0"}) in edges
    assert frozenset({"w3", "w1"}) in edges
    assert frozenset({"w3", "w2"}) in edges
    # w1 and w2 are different schemas, no shared job/stream -> no edge
    assert frozenset({"w1", "w2"}) not in edges


def test_conflict_reasons_are_specific():
    fps = pl.wave_fingerprints(
        [_wp("c.a.t1", "w0", 0, "normal", "c.a"),
         _wp("c.a.t2", "w1", 1, "normal", "c.a")],
        [], [],
    )
    edges = pl.wave_conflict_edges(fps)
    reasons = pl.conflict_reasons(fps, edges)
    assert reasons["w0"] == ["shared_schema:c.a"]
    assert reasons["w1"] == ["shared_schema:c.a"]


def test_conflict_reason_shared_schema_prefix():
    # Same group_key -> `shared_schema:<group_key>` is the sole reason.
    fps = pl.wave_fingerprints(
        [_wp("c.a.t1", "w0", 0, "normal", "c.a"),
         _wp("c.a.t2", "w1", 1, "normal", "c.a")],
        [], [],
    )
    reasons = pl.conflict_reasons(fps, pl.wave_conflict_edges(fps))
    assert reasons["w0"] == ["shared_schema:c.a"]
    assert reasons["w1"] == ["shared_schema:c.a"]


def test_conflict_reason_shared_compaction_job_prefix():
    # Different schemas so the ONLY conflict is the shared compaction JOB actor id.
    fps = pl.wave_fingerprints(
        [_wp("c.a.t1", "w0", 0, "normal", "c.a"),
         _wp("c.b.t1", "w1", 1, "normal", "c.b")],
        [{"full_name": "c.a.t1", "actor_kind": "JOB", "actor_id": "job42"},
         {"full_name": "c.b.t1", "actor_kind": "JOB", "actor_id": "job42"}],
        [],
    )
    reasons = pl.conflict_reasons(fps, pl.wave_conflict_edges(fps))
    assert reasons["w0"] == ["shared_compaction_job:job42"]
    assert reasons["w1"] == ["shared_compaction_job:job42"]


def test_current_stream_overrides_a_stale_non_streaming_plan():
    fps = pl.wave_fingerprints(
        [_wp("c.a.t1", "w0", 0, "normal", "c.a"),
         _wp("c.b.t1", "w1", 1, "normal", "c.b")],
        [],
        [{"full_name": "c.a.t1", "job_or_pipeline_id": "pipe7", "type": "DLT"},
         {"full_name": "c.b.t1", "job_or_pipeline_id": "pipe7", "type": "DLT"}],
    )
    fps_by_id = {f["wave_id"]: f for f in fps}
    assert fps_by_id["w0"]["is_streaming"] is True
    reasons = pl.conflict_reasons(fps, pl.wave_conflict_edges(fps))
    assert reasons["w0"] == ["shared_stream:pipe7", "streaming_isolated"]
    assert reasons["w1"] == reasons["w0"]


def test_w04_catalog_grain_intersects_every_actual_schema_not_group_labels():
    fps = pl.wave_fingerprints([
        _wp("c.a.t", "w0", 0, "normal", "c"),
        _wp("c.b.t", "w0", 0, "normal", "c"),
        _wp("c.d.t", "w1", 1, "normal", "c"),       # same label, disjoint members
        _wp("c.b.u", "w2", 2, "normal", "c.b"),     # different label, real overlap
        _wp("d.b.t", "w3", 3, "normal", "d"),
    ], [], [])
    edges = pl.wave_conflict_edges(fps)
    assert edges == {frozenset(("w0", "w2"))}
    assert pl.conflict_reasons(fps, edges)["w0"] == ["shared_schema:c.b"]
    assert [b["wave_ids"] for b in pl.safe_batches(fps, edges)] == [["w0", "w1", "w3"], ["w2"]]


def _writer(name, entity="JOB", workspace="11", kind="EVENT_JOB"):
    return dict(full_name=name, writer_class=kind, entity_id="42",
                entity_type=entity, actor_workspace_id=workspace)


def test_w04_writer_job_intersects_writer_and_maintenance_in_both_directions():
    wp = [_wp(f"c.{s}.t", s, i, "normal", f"c.{s}") for i, s in enumerate("abcde")]
    actors = [dict(full_name="c.c.t", actor_kind="JOB", actor_id="42")]
    writers = [_writer("c.a.t", kind="SCHEDULED_JOB"), _writer("c.b.t", "WORKFLOW"),
               _writer("c.d.t", "DLT_PIPELINE"), _writer("c.e.t", workspace="22")]
    fps = pl.wave_fingerprints(wp, actors, [], writers)
    edges = pl.wave_conflict_edges(fps)
    # History doesn't establish origin: 42 may collide with either workspace's
    # job, but the two proven origins and the pipeline are distinct.
    assert edges == {frozenset(pair) for pair in ("ab", "ac", "bc", "ce")}
    reasons = pl.conflict_reasons(fps, edges)
    assert reasons["a"] == reasons["c"] == ["shared_job:42"]
    assert reasons["d"] == []


@pytest.mark.parametrize("stream_type,entity,matching,other", [
    ("DLT", "PIPELINE", "shared_pipeline:42", "shared_job:42"),
    ("STRUCTURED_STREAMING", "JOB", "shared_job:42", "shared_pipeline:42"),
])
def test_w04_stream_namespaces_and_isolation_are_independent(stream_type, entity, matching, other):
    wp = [_wp(f"c.{s}.t", s, i, "normal", f"c.{s}") for i, s in enumerate("abc")]
    stream = dict(full_name="c.a.t", type=stream_type, job_or_pipeline_id="42",
                  entity_type=entity, actor_workspace_id="11")
    fps = pl.wave_fingerprints(wp, [], [stream], [_writer("c.b.t"), _writer("c.c.t", "PIPELINE")])
    edges = pl.wave_conflict_edges(fps)
    reasons = pl.conflict_reasons(fps, edges)
    assert matching in reasons["a"] and other not in reasons["a"]
    # A new streaming member at the start of a normal tier cannot serialize the rest.
    assert [b["wave_ids"] for b in pl.safe_batches(fps, edges)] == [["a"], ["b", "c"]]


def test_conflict_reason_streaming_isolated():
    # A streaming wave conflicts with a disjoint normal wave for isolation only.
    fps = pl.wave_fingerprints(
        [_wp("c.a.t1", "w0", 0, "normal", "c.a"),
         _wp("c.b.s1", "w1", 1, "streaming", "c.b", has_streaming=True)],
        [], [],
    )
    reasons = pl.conflict_reasons(fps, pl.wave_conflict_edges(fps))
    assert reasons["w0"] == ["streaming_isolated"]
    assert reasons["w1"] == ["streaming_isolated"]


from datetime import datetime  # noqa: E402

NOW = datetime(2026, 8, 30, 12, 0, 0)


def test_safe_batches_group_disjoint_cap_and_tier_order():
    # Two disjoint normal schemas batch together; a third same-schema-as-w0 splits out.
    fps = pl.wave_fingerprints(
        [_wp("c.a.t", "w0", 0, "normal", "c.a"),
         _wp("c.b.t", "w1", 1, "normal", "c.b"),
         _wp("c.a.t2", "w2", 2, "normal", "c.a"),           # conflicts w0
         _wp("c.p.t", "wp", 0, "pilot", "c.p")],            # pilot tier -> first
        [], [],
    )
    edges = pl.wave_conflict_edges(fps)
    batches = pl.safe_batches(fps, edges, max_parallel=4)
    # pilot batch first (tier 0)
    assert batches[0]["bucket"] == "pilot"
    assert batches[0]["wave_ids"] == ["wp"]
    # normal tier: w0+w1 ride together (disjoint), w2 splits (conflicts w0)
    normal = [b for b in batches if b["bucket"] == "normal"]
    assert {frozenset(b["wave_ids"]) for b in normal} == {frozenset({"w0", "w1"}), frozenset({"w2"})}
    # batch_order is contiguous and pilot precedes normal
    assert [b["batch_order"] for b in batches] == list(range(len(batches)))


def test_safe_batches_streaming_is_serial():
    fps = pl.wave_fingerprints(
        [_wp("c.a.s", "w0", 0, "streaming", "c.a", has_streaming=True),
         _wp("c.b.s", "w1", 1, "streaming", "c.b", has_streaming=True)],
        [], [],
    )
    edges = pl.wave_conflict_edges(fps)
    batches = pl.safe_batches(fps, edges, max_parallel=4)
    assert all(b["parallel_degree"] == 1 for b in batches)   # every streaming wave alone


def test_safe_batches_caps_degree():
    fps = pl.wave_fingerprints(
        [_wp(f"c.s{i}.t", f"w{i}", i, "normal", f"c.s{i}") for i in range(5)], [], [],
    )
    edges = pl.wave_conflict_edges(fps)                        # all disjoint -> no edges
    batches = pl.safe_batches(fps, edges, max_parallel=2)
    assert max(b["parallel_degree"] for b in batches) == 2     # capped at 2
    assert sum(b["parallel_degree"] for b in batches) == 5     # none dropped


def test_build_rows_carry_batch_and_reason():
    fps = pl.wave_fingerprints(
        [_wp("c.a.t", "w0", 0, "normal", "c.a"),
         _wp("c.a.t2", "w1", 1, "normal", "c.a")], [], [],
    )
    edges = pl.wave_conflict_edges(fps)
    reasons = pl.conflict_reasons(fps, edges)
    batches = pl.safe_batches(fps, edges, max_parallel=4)
    rows = pl.build_parallel_group_rows(fps, batches, reasons, plan_run_id=PLAN, computed_at=NOW)
    assert {r["wave_id"] for r in rows} == {"w0", "w1"}
    for r in rows:
        assert set(r.keys()) == set(pl.WAVE_PARALLEL_GROUPS_COLUMN_NAMES)
        assert r["parallel_degree"] == 1            # same schema -> can't parallelize
        assert r["blocked_from_parallel"] is True
        assert r["conflict_reason"] == "shared_schema:c.a"
        assert r["plan_run_id"] == PLAN
        assert r["computed_at"] == NOW


# --------------------------------------------------------------------------- #
# WS5.0: batch_readiness + next_bulk_step (bulk-campaign readiness rollup)
# --------------------------------------------------------------------------- #


def _groups(specs, *, max_parallel=4):
    """Build realistic wave_parallel_groups rows from (full_name, wave_id, order, bucket, group_key)."""
    wp = [_wp(fn, wid, wo, bucket, gk) for (fn, wid, wo, bucket, gk) in specs]
    fps = pl.wave_fingerprints(wp, [], [])
    edges = pl.wave_conflict_edges(fps)
    reasons = pl.conflict_reasons(fps, edges)
    batches = pl.safe_batches(fps, edges, max_parallel=max_parallel)
    return pl.build_parallel_group_rows(fps, batches, reasons, plan_run_id=PLAN, computed_at=NOW)


def _status(wave_id, wave_order, wave_state, *, bucket="normal",
            open_pre=0, open_post=0, open_blocking=0, plan_run_id=PLAN,
            fully_migrated=None):
    return {
        "plan_run_id": plan_run_id, "wave_id": wave_id, "wave_order": wave_order,
        "bucket": bucket, "wave_state": wave_state,
        "open_pre_convert": open_pre, "open_post_convert": open_post,
        "open_blocking": open_blocking,
        "fully_migrated": fully_migrated,
    }


# Two disjoint normal schemas -> one parallel batch (degree 2, not blocked_from_parallel).
_PARALLEL_PAIR = [("c.a.t", "w0", 0, "normal", "c.a"),
                  ("c.b.t", "w1", 1, "normal", "c.b")]


def _published(groups, status, step, *, started=False, frozen=0, winner=None, second=None):
    """A complete view projection for adapter tests. Policy is tested on real SQL in test_bulk_decisions."""
    rows = []
    for g, s in zip(groups, status, strict=True):
        choice = second if second and g["batch_id"] != groups[0]["batch_id"] else step
        finished = choice == pl.STEP_BULK_DONE
        rolled = choice == pl.STEP_BULK_DRY_RUN
        valid = finished or choice in pl.BULK_FINISH_ORDER
        active = valid or choice == pl.STEP_BULK_VALIDATE or (started and choice == step)
        state = ("BLOCKED" if not choice else "DONE" if finished else "ROLLED_BACK" if rolled
                 else "AWAITING_ACTIONS" if valid or choice in (pl.STEP_BULK_FREEZE, pl.STEP_BULK_LEASE)
                 else "IN_PROGRESS" if active else "READY")
        row = {k: 0 if t == "INT" else False if t == "BOOLEAN" else None for _, k, t in pl.BATCH_JOINED_COLUMNS}
        row.update(g)
        row.update(s)
        row.update(batch_decision_version="bulk-v1", batch_as_of="2026-12-13T10:00:00Z",
                   batch_rollup=state, batch_next_step=choice, batch_remaining_reasons="",
                   batch_plan_finished=finished, batch_evidence_complete=True, batch_all_validated=valid,
                   batch_disposition="FINISHED" if finished else "REVIEW" if rolled or not choice else "ACTIVE",
                   batch_recommended=g["batch_id"] == winner, batch_open_freeze=frozen,
                   batch_explicit_start=False, batch_started=active, group_count=len(groups), plan_wave_count=len(groups),
                   parallel_degree=sum(m["batch_id"] == g["batch_id"] for m in groups),
                   fully_migrated=bool(s.get("fully_migrated") or s["wave_state"] == "DONE"),
                   total_tables=s.get("total_tables", g["table_count"]), table_count=s.get("total_tables", g["table_count"]),
                   validated=s.get("validated", g["table_count"] if valid else 0),
                   open_pre_convert_auto=s.get("open_pre_convert_auto", s["open_pre_convert"]))
        rows.append(row)
    return pl.batch_readiness(rows, rows)


def test_batch_readiness_all_ready():
    groups = _groups(_PARALLEL_PAIR)
    status = [_status("w0", 0, "READY"), _status("w1", 1, "READY")]
    out = _published(groups, status, pl.STEP_BULK_CONVERT)
    assert len(out) == 1
    b = out[0]
    assert b["parallel_degree"] == 2
    assert b["member_wave_ids"] == ["w0", "w1"]
    assert b["ready_count"] == 2 and b["total_count"] == 2
    assert b["convert_ready"] is True
    assert b["all_validated"] is False
    assert b["rollup"] == "READY"
    assert b["waves_need_freeze"] == 0
    assert b["open_freeze"] == 0


def test_batch_readiness_awaiting_actions_counts_freeze_waves():
    groups = _groups(_PARALLEL_PAIR)
    status = [_status("w0", 0, "AWAITING_ACTIONS", open_pre=3),
              _status("w1", 1, "READY")]
    b = _published(groups, status, pl.STEP_BULK_FREEZE)[0]
    assert b["convert_ready"] is False
    assert b["rollup"] == "AWAITING_ACTIONS"
    assert b["open_pre_convert"] == 3
    assert b["waves_need_freeze"] == 1     # only w0 has open_pre_convert > 0


def test_batch_readiness_in_progress_mixed():
    groups = _groups(_PARALLEL_PAIR)
    status = [_status("w0", 0, "IN_PROGRESS"), _status("w1", 1, "READY")]
    b = _published(groups, status, pl.STEP_BULK_CONVERT, started=True)[0]
    assert b["rollup"] == "IN_PROGRESS"
    assert b["convert_ready"] is False
    assert b["all_validated"] is False


def test_batch_readiness_blocked_member_wins():
    groups = _groups(_PARALLEL_PAIR)
    status = [_status("w0", 0, "BLOCKED", open_blocking=1), _status("w1", 1, "READY")]
    b = _published(groups, status, None)[0]
    assert b["rollup"] == "BLOCKED"
    assert b["convert_ready"] is False
    assert b["open_blocking"] == 1


def test_batch_readiness_all_done():
    groups = _groups(_PARALLEL_PAIR)
    status = [_status("w0", 0, "DONE"), _status("w1", 1, "DONE")]
    b = _published(groups, status, pl.STEP_BULK_DONE)[0]
    assert b["rollup"] == "DONE"
    assert b["all_validated"] is True
    assert b["convert_ready"] is False


def test_batch_readiness_sums_and_max_rollup():
    groups = _groups(_PARALLEL_PAIR)      # each wave: 1 table, 100 bytes, 1.0 copy, 2.0 downtime
    status = [_status("w0", 0, "READY", open_post=2), _status("w1", 1, "READY", open_post=5)]
    b = pl.batch_readiness(groups, status)
    assert len(b) == 1
    b = b[0]
    assert b["table_count"] == 2
    assert b["size_bytes"] == 200
    assert b["est_copy_min"] == 2.0
    assert b["max_downtime_min"] == 2.0
    assert b["open_post_convert"] == 7


def test_batch_readiness_missing_status_is_unknown():
    groups = _groups(_PARALLEL_PAIR)
    status = [_status("w0", 0, "READY")]   # w1 has no wave_status row
    b = pl.batch_readiness(groups, status)[0]
    assert b["total_count"] == 2
    assert b["ready_count"] is None
    assert b["convert_ready"] is False
    assert b["all_validated"] is False
    assert b["disposition"] == "UNKNOWN" and pl.next_bulk_step(b) is None
    assert b["open_pre_convert"] == 0 and b["open_post_convert"] == 0


def test_batch_readiness_legacy_map_is_not_authority():
    groups = _groups(_PARALLEL_PAIR)
    status = [_status("w0", 0, "DONE"), _status("w1", 1, "DONE")]
    b = pl.batch_readiness(groups, status, {"batch_00": 4})[0]
    assert b["batch_id"] == "batch_00"
    assert b["open_freeze"] is None and not b["plan_finished"]


def test_batch_readiness_excludes_blocked_from_parallel_singletons():
    # Same schema -> can't parallelize -> both blocked_from_parallel singletons -> no rollup.
    groups = _groups([("c.a.t", "w0", 0, "normal", "c.a"),
                      ("c.a.t2", "w1", 1, "normal", "c.a")])
    status = [_status("w0", 0, "READY"), _status("w1", 1, "READY")]
    assert pl.batch_readiness(groups, status) == []


def test_batch_readiness_ordered_by_batch_order():
    # 4 disjoint normal schemas, cap 2 -> two parallel batches (batch_00, batch_01).
    groups = _groups([("c.a.t", "w0", 0, "normal", "c.a"),
                      ("c.b.t", "w1", 1, "normal", "c.b"),
                      ("c.c.t", "w2", 2, "normal", "c.c"),
                      ("c.d.t", "w3", 3, "normal", "c.d")], max_parallel=2)
    status = [_status(f"w{i}", i, "READY") for i in range(4)]
    out = pl.batch_readiness(groups, status)
    assert [b["batch_order"] for b in out] == sorted(b["batch_order"] for b in out)
    assert len(out) == 2 and all(b["parallel_degree"] == 2 for b in out)


def _rollup(**kw):
    base = {"rollup": "READY", "open_pre_convert": 0, "convert_ready": False,
            "all_validated": False, "open_freeze": 0}
    base.update(kw)
    return base


@pytest.mark.parametrize("roll", [
    _rollup(open_pre_convert=2, rollup="AWAITING_ACTIONS"),
    _rollup(convert_ready=True, rollup="READY"),
    _rollup(rollup="IN_PROGRESS"),
    _rollup(all_validated=True, rollup="AWAITING_ACTIONS", open_freeze=3, finish_step=pl.STEP_BULK_UNFREEZE),
    _rollup(all_validated=True, rollup="DONE", open_freeze=0),
    _rollup(rollup="BLOCKED", convert_ready=False),
])
def test_no_legacy_rollup_fallback(roll):
    assert pl.next_bulk_step(roll) is None


def _pg(batch_id, wave_id, wave_order):
    return {"batch_id": batch_id, "wave_id": wave_id, "wave_order": wave_order}


def test_wave_ids_for_batch_orders_and_dedupes():
    rows = [
        _pg("batch_01", "w2", 2),
        _pg("batch_00", "w0", 0),
        _pg("batch_01", "w1", 1),
        _pg("batch_01", "w1", 1),   # duplicate row -> collapsed
        _pg("batch_00", "w3", 3),
    ]
    assert pl.wave_ids_for_batch(rows, "batch_01") == ["w1", "w2"]
    assert pl.wave_ids_for_batch(rows, "batch_00") == ["w0", "w3"]


def test_wave_ids_for_batch_unknown_batch_is_empty():
    assert pl.wave_ids_for_batch([_pg("batch_00", "w0", 0)], "batch_99") == []


# --------------------------------------------------------------------------- #
# Task 4: bulk rollup gains open_lease + bulk_lease step (freeze->lease->convert)
# --------------------------------------------------------------------------- #


def _grp(batch_id="batch_00", wave_id="w0", **kw):
    base = {
        "plan_run_id": PLAN, "wave_id": wave_id, "wave_order": 0, "bucket": "normal",
        "group_key": "c.a", "batch_id": batch_id, "batch_order": 0, "parallel_degree": 2,
        "blocked_from_parallel": False, "table_count": 1, "size_bytes": 100,
        "est_copy_min": 1.0, "max_downtime_min": 2.0, "recommended_warehouse": "MEDIUM",
    }
    base.update(kw)
    return base


def _ws(wave_id="w0", state="READY", pre=0, post=0, blocking=0, lease=0):
    return {
        "plan_run_id": PLAN, "wave_id": wave_id, "wave_state": state,
        "open_pre_convert": pre, "open_post_convert": post, "open_blocking": blocking,
        "open_lease": lease,
    }


def test_batch_readiness_sums_open_lease():
    groups = [_grp(wave_id="w0"), _grp(wave_id="w1", wave_order=1)]
    status = [_ws("w0", lease=2), _ws("w1", lease=3)]
    roll = pl.batch_readiness(groups, status)[0]
    assert roll["open_lease"] == 5


def test_batch_readiness_sums_reader_attention_without_changing_the_step():
    groups = [_grp(wave_id="w0"), _grp(wave_id="w1", wave_order=1)]
    status = [{**_ws("w0"), "readers_undecided": 2, "readers_fgac_required": 1},
              {**_ws("w1"), "readers_undecided": 1}]
    roll = pl.batch_readiness(groups, status)[0]
    assert (roll["readers_undecided"], roll["readers_fgac_required"]) == (3, 1)
    assert roll["readers_attention"] == 4
    plain = pl.batch_readiness(groups, [_ws("w0"), _ws("w1")])[0]
    assert plain["readers_attention"] == 0
    # advisory only: the warning never changes the rollup or the recommended launch
    assert roll["rollup"] == plain["rollup"]
    assert pl.next_bulk_step(roll) == pl.next_bulk_step(plain)
    assert "readers_attention" in pl.cockpit_summary(PLAN, [roll])["batches"][0]
    aliases = {alias for _, alias, _ in pl.BATCH_JOINED_COLUMNS}
    assert {"readers_undecided", "readers_fgac_required"} <= aliases


def test_reader_step_note_only_before_convert_with_the_shared_text():
    from migration import compat as cm

    groups = _groups(_PARALLEL_PAIR)
    ready = _published(groups, [{**_ws("w0"), "readers_undecided": 1,
                                  "readers_fgac_required": 2}, _ws("w1")], pl.STEP_BULK_CONVERT)[0]
    assert pl.next_bulk_step(ready) == pl.STEP_BULK_CONVERT
    assert pl.reader_step_note(ready) == cm.preconvert_reader_warning(1, 2)
    freeze = _published(groups, [{**_ws("w0", pre=1), "readers_undecided": 1}, _ws("w1")], pl.STEP_BULK_FREEZE)[0]
    assert pl.reader_step_note(freeze) == cm.preconvert_reader_warning(1, 0)
    done = _published(groups, [{**_ws("w0", state="DONE"), "fully_migrated": True,
                                "readers_undecided": 1}, _ws("w1", state="DONE")], pl.STEP_BULK_DONE)[0]
    assert pl.reader_step_note(done) is None
    assert pl.reader_step_note(_published(groups, [_ws("w0"), _ws("w1")], pl.STEP_BULK_CONVERT)[0]) is None


@pytest.mark.parametrize("pre,lease", [(0, 1), (1, 1), (0, 0)])
def test_pre_convert_counts_alone_cannot_authorize_any_action(pre, lease):
    status = [_ws("w0", pre=pre, lease=lease), _ws("w1")]
    roll = pl.batch_readiness(_groups(_PARALLEL_PAIR), status)[0]
    assert pl.next_bulk_step(roll) is None


# --------------------------------------------------------------------------- #
# F1: schedule-safety rollup + recommendation ordering (bulk parity)
# --------------------------------------------------------------------------- #


def test_batch_readiness_rolls_writer_schedule_to_worst():
    group_rows = [
        {"plan_run_id": "p", "wave_id": "w1", "wave_order": 1, "bucket": "normal",
         "group_key": "cat.s", "batch_id": "b1"},
    ]
    wave_status = [
        {"plan_run_id": "p", "wave_id": "w1", "wave_order": 1, "bucket": "normal",
         "wave_state": "READY", "dry_run_ok": 1, "wave_writer_verdict": "WARN_WINDOW",
         "wave_next_scheduled_write_at": None},
    ]
    out = pl.batch_readiness(group_rows, wave_status)
    assert out[0]["batch_writer_verdict"] == "WARN_WINDOW"


def test_batch_readiness_rolls_writer_schedule_worst_and_earliest():
    # Worst member verdict governs the batch; the EARLIEST scheduled fire is the batch's next write.
    t_early = datetime(2026, 9, 1, 10, 0)
    t_late = datetime(2026, 9, 2, 10, 0)
    groups = [_grp(batch_id="batch_00", wave_id="w0", wave_order=0),
              _grp(batch_id="batch_00", wave_id="w1", wave_order=1)]
    status = [
        {**_ws("w0", state="READY"),
         "wave_writer_verdict": "SAFE_NOW", "wave_next_scheduled_write_at": t_late},
        {**_ws("w1", state="READY"),
         "wave_writer_verdict": "WARN_WINDOW", "wave_next_scheduled_write_at": t_early},
    ]
    b = pl.batch_readiness(groups, status)[0]
    assert b["batch_writer_verdict"] == "WARN_WINDOW"          # most-restrictive member wins
    assert b["batch_next_scheduled_write_at"] == t_early       # earliest fire


def test_batch_readiness_writer_schedule_defaults_unknown():
    # No wave_writer_verdict columns at all -> UNKNOWN, never a fabricated SAFE_NOW.
    groups = [_grp(batch_id="batch_00", wave_id="w0", wave_order=0)]
    b = pl.batch_readiness(groups, [_ws("w0", state="READY")])[0]
    assert b["batch_writer_verdict"] == "UNKNOWN"
    assert b["batch_next_scheduled_write_at"] is None


def test_order_batches_for_recommendation_only_promotes_the_published_winner():
    # Two same-tier (normal) READY batches; batch_00 WARN_WINDOW, batch_01 SAFE_NOW.
    groups = _groups([("c.a.t", "w0", 0, "normal", "c.a"),
                      ("c.b.t", "w1", 1, "normal", "c.b"),
                      ("c.c.t", "w2", 2, "normal", "c.c"),
                      ("c.d.t", "w3", 3, "normal", "c.d")], max_parallel=2)
    status = [
        {**_status("w0", 0, "READY"), "wave_writer_verdict": "WARN_WINDOW"},
        {**_status("w1", 1, "READY"), "wave_writer_verdict": "WARN_WINDOW"},
        {**_status("w2", 2, "READY"), "wave_writer_verdict": "SAFE_NOW"},
        {**_status("w3", 3, "READY"), "wave_writer_verdict": "SAFE_NOW"},
    ]
    rollups = _published(groups, status, pl.STEP_BULK_CONVERT, winner="batch_01")
    # Natural (display / membership) order stays batch_order-first.
    assert [r["batch_id"] for r in rollups] == ["batch_00", "batch_01"]
    # Recommendation order prefers the schedule-safest batch within the same tier.
    ordered = pl.order_batches_for_recommendation(rollups)
    assert [r["batch_id"] for r in ordered] == ["batch_01", "batch_00"]
    assert pl.order_batches_for_recommendation(pl.batch_readiness(groups, status))[0]["batch_id"] == "batch_00"


def test_order_batches_for_recommendation_keeps_tier_precedence():
    # A pilot batch must always precede a normal batch regardless of schedule safety.
    groups = _groups([("c.p.t", "wp0", 0, "pilot", "c.p"),
                      ("c.q.t", "wp1", 1, "pilot", "c.q"),
                      ("c.a.t", "w0", 2, "normal", "c.a"),
                      ("c.b.t", "w1", 3, "normal", "c.b")], max_parallel=2)
    status = [
        {**_status("wp0", 0, "READY", bucket="pilot"), "wave_writer_verdict": "WARN_WINDOW"},
        {**_status("wp1", 1, "READY", bucket="pilot"), "wave_writer_verdict": "WARN_WINDOW"},
        {**_status("w0", 2, "READY"), "wave_writer_verdict": "SAFE_NOW"},
        {**_status("w1", 3, "READY"), "wave_writer_verdict": "SAFE_NOW"},
    ]
    ordered = pl.order_batches_for_recommendation(_published(groups, status, pl.STEP_BULK_CONVERT, winner="batch_00"))
    # Pilot tier first even though the normal batch is schedule-safer.
    assert ordered[0]["bucket"] == "pilot"
    assert ordered[-1]["bucket"] == "normal"


def test_batch_readiness_counts_a_fully_migrated_awaiting_member_as_validated():
    groups = _groups(_PARALLEL_PAIR)
    status = [_status("w0", 0, "AWAITING_ACTIONS", fully_migrated=True),
              _status("w1", 1, "DONE")]
    b = _published(groups, status, pl.STEP_BULK_DONE)[0]
    assert b["all_validated"] is True
    assert b["rollup"] == "DONE"
    assert pl.next_bulk_step(b) == pl.STEP_BULK_DONE


def test_batch_readiness_pre_convert_awaiting_member_is_not_validated():
    groups = _groups(_PARALLEL_PAIR)
    status = [_status("w0", 0, "AWAITING_ACTIONS", open_pre=2, fully_migrated=False),
              _status("w1", 1, "DONE")]
    b = _published(groups, status, pl.STEP_BULK_FREEZE, started=True)[0]
    assert b["all_validated"] is False
    assert b["rollup"] == "AWAITING_ACTIONS"


def test_legacy_fully_migrated_strings_are_not_proof():
    groups = _groups(_PARALLEL_PAIR)
    status = [_status("w0", 0, "AWAITING_ACTIONS", fully_migrated="true"),
              _status("w1", 1, "AWAITING_ACTIONS", fully_migrated="false")]
    assert pl.batch_readiness(groups, status)[0]["all_validated"] is False
    status[1] = _status("w1", 1, "AWAITING_ACTIONS", fully_migrated="true")
    assert pl.batch_readiness(groups, status)[0]["all_validated"] is False


def test_batch_readiness_owed_bulk_unfreeze_reads_awaiting_not_done():
    groups = _groups(_PARALLEL_PAIR)
    status = [_status("w0", 0, "AWAITING_ACTIONS", fully_migrated=True),
              _status("w1", 1, "AWAITING_ACTIONS", fully_migrated=True)]
    b = _published(groups, status, pl.STEP_BULK_UNFREEZE, frozen=3)[0]
    assert b["all_validated"] is True
    assert b["rollup"] == "AWAITING_ACTIONS"
    assert pl.next_bulk_step(b) == pl.STEP_BULK_UNFREEZE


# --------------------------------------------------------------------------- #
# M6.1: the batch walks the whole journey (finish steps, resume, lease-to-convert)
# --------------------------------------------------------------------------- #


def _fm(wave_id, wave_order, **kw):
    """A fully-migrated member: AWAITING_ACTIONS until its finish steps are done."""
    return {**_status(wave_id, wave_order, "AWAITING_ACTIONS", fully_migrated=True),
            "open_post_convert_holding": 0, "open_reshare": 0, "open_compat": 0,
            "optimize_pending": False, "total_tables": 1, "validated": 1, **kw}


@pytest.mark.parametrize("rows", [
    [_fm("w0", 0, optimize_pending=True), _fm("w1", 1, open_post_convert_holding=1, open_reshare=1)],
    [_fm("w0", 0, open_post_convert_holding=2, open_reshare=1)],
    [_fm("w0", 0, optimize_pending=True)],
    [{**_status("w0", 0, "READY"), "open_post_convert_holding": 3, "open_reshare": 1}],
    [_fm("w0", 0), _status("w1", 1, "DONE")],
    [_status("w0", 0, "AWAITING_ACTIONS", open_post=1)],
])
def test_batch_finish_step_never_dispatches_from_legacy_counts(rows):
    assert pl.batch_finish_step(rows) is None
    assert pl.batch_finish_step(rows, open_freeze=1) is None


def test_validated_batch_owing_optimize_reads_awaiting_and_recommends_optimize():
    b = _published(_groups(_PARALLEL_PAIR), [_fm("w0", 0, optimize_pending=True), _fm("w1", 1)],
                   pl.STEP_BULK_OPTIMIZE)[0]
    assert b["all_validated"] is True
    assert b["finish_step"] == pl.STEP_BULK_OPTIMIZE
    assert b["rollup"] == "AWAITING_ACTIONS"
    assert pl.next_bulk_step(b) == pl.STEP_BULK_OPTIMIZE


def test_fully_finished_batch_is_done():
    b = _published(_groups(_PARALLEL_PAIR), [_fm("w0", 0), _status("w1", 1, "DONE")], pl.STEP_BULK_DONE)[0]
    assert b["finish_step"] is None and b["rollup"] == "DONE"
    assert pl.next_bulk_step(b) == pl.STEP_BULK_DONE


def test_finish_step_waits_until_every_member_is_validated():
    status = [_fm("w0", 0, optimize_pending=True),
              {**_status("w1", 1, "IN_PROGRESS"), "converted": 1}]
    b = _published(_groups(_PARALLEL_PAIR), status, pl.STEP_BULK_VALIDATE, frozen=2)[0]
    assert b["finish_step"] is None
    assert pl.next_bulk_step(b) == pl.STEP_BULK_VALIDATE


def test_started_batch_with_a_member_left_resumes_convert():
    status = [_fm("w0", 0), {**_status("w1", 1, "READY"), "dry_run_ok": 1}]
    b = _published(_groups(_PARALLEL_PAIR), status, pl.STEP_BULK_CONVERT, started=True)[0]
    assert b["started"] is True and b["convert_ready"] is False
    assert b["resume_convert"] is True
    assert b["rollup"] == "IN_PROGRESS"
    assert pl.next_bulk_step(b) == pl.STEP_BULK_CONVERT


def test_interrupted_convert_invalidates_a_stale_resume():
    status = [{**_status("w0", 0, "IN_PROGRESS"), "converting": 2},
              {**_status("w1", 1, "IN_PROGRESS"), "converted": 1}]
    b = _published(_groups(_PARALLEL_PAIR), status, pl.STEP_BULK_CONVERT, started=True)[0]
    assert b["resume_convert"] is False
    assert pl.next_bulk_step(b) is None


def test_started_batch_with_nothing_left_to_convert_validates():
    status = [{**_status("w0", 0, "IN_PROGRESS"), "converted": 1},
              {**_status("w1", 1, "IN_PROGRESS"), "converted": 1}]
    b = _published(_groups(_PARALLEL_PAIR), status, pl.STEP_BULK_VALIDATE)[0]
    assert b["started"] is True and b["resume_convert"] is False
    assert pl.next_bulk_step(b) == pl.STEP_BULK_VALIDATE


def test_blocked_member_suppresses_resume():
    status = [_fm("w0", 0), {**_status("w1", 1, "BLOCKED", open_blocking=1), "dry_run_ok": 1}]
    b = _published(_groups(_PARALLEL_PAIR), status, None)[0]
    assert b["rollup"] == "BLOCKED" and b["resume_convert"] is False
    assert pl.next_bulk_step(b) is None


def test_lease_counts_only_members_still_to_convert():
    status = [{**_fm("w0", 0), "open_lease": 3},  # converted: its lease count is moot
              {**_status("w1", 1, "READY"), "dry_run_ok": 1, "open_lease": 1}]
    b = _published(_groups(_PARALLEL_PAIR), status, pl.STEP_BULK_LEASE)[0]
    assert b["open_lease"] == 4  # the display total is unchanged
    assert b["open_lease_to_convert"] == 1
    assert pl.next_bulk_step(b) == pl.STEP_BULK_LEASE


def test_converted_batch_never_loops_back_to_lease():
    status = [{**_fm("w0", 0), "open_lease": 2}, {**_fm("w1", 1), "open_lease": 1}]
    b = _published(_groups(_PARALLEL_PAIR), status, pl.STEP_BULK_DONE)[0]
    assert b["open_lease_to_convert"] == 0
    assert pl.next_bulk_step(b) == pl.STEP_BULK_DONE


def _lease_member(wave_id, order, state="AWAITING_ACTIONS", *, pre, auto=0, manual=0, **kw):
    """A member whose pre-convert holds carry the auto/manual split (the rest is lease)."""
    return {**_status(wave_id, order, state, open_pre=pre), "open_pre_convert_auto": auto,
            "open_pre_convert_manual": manual, "dry_run_ok": 1, "open_lease": 0, **kw}


def _step_for(choice, *members):
    b = _published(_groups(_PARALLEL_PAIR), list(members), choice)[0]
    return b, pl.next_bulk_step(b)


def test_open_lease_action_routes_to_lease_not_freeze():
    # LEASE_OWNERSHIP holds the wave in AWAITING_ACTIONS (pre=1) but only 03d closes it.
    b, step = _step_for(pl.STEP_BULK_LEASE, _lease_member("w0", 0, pre=1), _lease_member("w1", 1, "READY", pre=0))
    assert b["open_pre_convert"] == 1 and b["open_pre_convert_freeze"] == 0
    assert b["open_pre_convert_lease"] == 1
    assert b["rollup"] == "AWAITING_ACTIONS"
    assert step == pl.STEP_BULK_LEASE


def test_auto_freeze_beats_lease_action_then_lease_follows():
    b, step = _step_for(pl.STEP_BULK_FREEZE, _lease_member("w0", 0, pre=2, auto=1), _lease_member("w1", 1, "READY", pre=0))
    assert b["open_pre_convert_freeze"] == 1 and b["open_pre_convert_lease"] == 1
    assert step == pl.STEP_BULK_FREEZE
    b, step = _step_for(pl.STEP_BULK_LEASE, _lease_member("w0", 0, pre=1, auto=0), _lease_member("w1", 1, "READY", pre=0))
    assert step == pl.STEP_BULK_LEASE


def test_manual_only_hold_is_visible_without_automatic_freeze():
    b, step = _step_for(None, _lease_member("w0", 0, pre=1, manual=1), _lease_member("w1", 1, "READY", pre=0))
    assert b["open_pre_convert_freeze"] == 1 and b["open_pre_convert_lease"] == 0
    assert step is None


def test_legacy_row_without_split_cannot_authorize_freeze():
    legacy = {**_status("w0", 0, "AWAITING_ACTIONS", open_pre=1), "dry_run_ok": 1}
    b, = pl.batch_readiness(_groups(_PARALLEL_PAIR), [legacy, _lease_member("w1", 1, "READY", pre=0)])
    assert b["open_pre_convert_freeze"] == 1 and b["open_pre_convert_lease"] == 0
    assert pl.next_bulk_step(b) is None


def test_rollup_without_freeze_field_cannot_authorize_freeze():
    roll = _rollup(open_pre_convert=2, open_lease_to_convert=1, rollup="AWAITING_ACTIONS")
    assert pl.next_bulk_step(roll) is None


def test_blocked_batch_with_lease_action_never_leases_or_converts():
    b, step = _step_for(None, _lease_member("w0", 0, pre=1),
                        _lease_member("w1", 1, "BLOCKED", pre=0, open_blocking=1))
    assert b["rollup"] == "BLOCKED"
    assert step not in (pl.STEP_BULK_LEASE, pl.STEP_BULK_CONVERT)


def test_waves_need_freeze_excludes_a_lease_only_member():
    b, _ = _step_for(pl.STEP_BULK_FREEZE, _lease_member("w0", 0, pre=1), _lease_member("w1", 1, pre=1, auto=1))
    assert b["waves_need_freeze"] == 1
    assert b["open_pre_convert"] == 2


def test_converted_member_lease_action_never_routes_back_to_lease():
    done = {**_fm("w0", 0, open_pre_convert=1), "open_pre_convert_auto": 0,
            "open_pre_convert_manual": 0, "dry_run_ok": 0}
    b, step = _step_for(pl.STEP_BULK_DONE, done, _fm("w1", 1))
    assert b["open_pre_convert_lease"] == 0
    assert step != pl.STEP_BULK_LEASE


def test_unverified_lease_is_summed_over_members_to_convert_and_explained():
    b, step = _step_for(pl.STEP_BULK_LEASE, _lease_member("w0", 0, pre=1, open_pre_convert_lease_unverified=1),
                        _lease_member("w1", 1, "READY", pre=0))
    assert b["open_pre_convert_lease_unverified"] == 1 and step == pl.STEP_BULK_LEASE
    assert "Re-run Authorize" in pl.lease_step_note(b)
    fresh, _ = _step_for(pl.STEP_BULK_LEASE, _lease_member("w0", 0, pre=1), _lease_member("w1", 1, "READY", pre=0))
    assert pl.lease_step_note(fresh) is None


def test_lease_note_is_silent_unless_the_lease_is_next():
    b, step = _step_for(pl.STEP_BULK_FREEZE, _lease_member("w0", 0, pre=2, auto=1, open_pre_convert_lease_unverified=1),
                        _lease_member("w1", 1, "READY", pre=0))
    assert step == pl.STEP_BULK_FREEZE and pl.lease_step_note(b) is None
    done = {**_fm("w0", 0, open_pre_convert=1), "open_pre_convert_auto": 0, "open_pre_convert_manual": 0,
            "dry_run_ok": 0, "open_pre_convert_lease_unverified": 1}
    b, _ = _step_for(pl.STEP_BULK_DONE, done, _fm("w1", 1))
    assert b["open_pre_convert_lease_unverified"] == 0 and pl.lease_step_note(b) is None


def test_bulk_finish_order_mirrors_the_one_wave_order():
    assert pl.BULK_FINISH_ORDER == (pl.STEP_BULK_UNFREEZE, pl.STEP_BULK_RESHARE,
                                    pl.STEP_BULK_COMPAT, pl.STEP_BULK_OPTIMIZE)


def _r(batch_id, batch_order, **kw):
    base = {"batch_id": batch_id, "batch_order": batch_order, "bucket": "normal",
            "rollup": "READY", "open_pre_convert": 0, "convert_ready": False,
            "resume_convert": False, "all_validated": False, "open_freeze": 0,
            "open_lease_to_convert": 0, "finish_step": None, "started": False,
            "converted_unvalidated": 0, "disposition": "ACTIVE", "evidence_complete": True,
            "next_step": pl.STEP_BULK_CONVERT, "recommended": False,
            "batch_writer_verdict": "UNKNOWN", "batch_next_scheduled_write_at": None}
    base.update(kw)
    return base


def test_recommended_batch_finishes_the_started_batch_first():
    ready = _r("batch_00", 0, convert_ready=True)
    finishing = _r("batch_01", 1, rollup="AWAITING_ACTIONS", started=True, all_validated=True,
                   finish_step=pl.STEP_BULK_OPTIMIZE, recommended=True, next_step=pl.STEP_BULK_OPTIMIZE)
    assert pl.recommended_batch([ready, finishing])["batch_id"] == "batch_01"


def test_recommended_batch_never_falls_back_to_the_first_ready_batch():
    a = _r("batch_00", 0, convert_ready=True)
    b = _r("batch_01", 1, convert_ready=True)
    assert pl.recommended_batch([b, a]) is None
    assert pl.recommended_batch([dict(b, recommended=True), dict(a, recommended=True)]) is None


def test_a_finished_started_batch_does_not_hold_the_recommendation():
    done = _r("batch_00", 0, rollup="DONE", started=True, all_validated=True)
    ready = _r("batch_01", 1, convert_ready=True, recommended=True)
    assert pl.recommended_batch([done, ready])["batch_id"] == "batch_01"


def test_a_blocked_started_batch_does_not_hold_the_recommendation():
    blocked = _r("batch_00", 0, rollup="BLOCKED", started=True)
    ready = _r("batch_01", 1, convert_ready=True, recommended=True)
    assert pl.recommended_batch([blocked, ready])["batch_id"] == "batch_01"


def test_lowest_ordered_started_batch_wins():
    a = _r("batch_02", 2, rollup="IN_PROGRESS", started=True, converted_unvalidated=1)
    b = _r("batch_01", 1, rollup="IN_PROGRESS", started=True, converted_unvalidated=1,
           recommended=True, next_step=pl.STEP_BULK_VALIDATE)
    assert pl.recommended_batch([a, b])["batch_id"] == "batch_01"


def test_recommended_batch_none_when_nothing_to_launch():
    assert pl.recommended_batch([]) is None
    assert pl.recommended_batch([_r("batch_00", 0, rollup="DONE", all_validated=True)]) is None


def test_recommended_batch_none_when_the_only_started_batch_is_done_and_nothing_is_ready():
    done = _r("batch_00", 0, rollup="DONE", started=True, all_validated=True)
    waiting = _r("batch_01", 1, rollup="IN_PROGRESS")
    assert pl.recommended_batch([done, waiting]) is None


def _two_batches(batch_00_status, step, winner):
    groups = [_grp(batch_id="batch_00", wave_id="w0", wave_order=0, batch_order=0),
              _grp(batch_id="batch_00", wave_id="w1", wave_order=1, batch_order=0),
              _grp(batch_id="batch_01", wave_id="w2", wave_order=2, batch_order=1),
              _grp(batch_id="batch_01", wave_id="w3", wave_order=3, batch_order=1)]
    ready = [{**_status("w2", 2, "READY"), "dry_run_ok": 1},
             {**_status("w3", 3, "READY"), "dry_run_ok": 1}]
    return _published(groups, batch_00_status + ready, step, started=True, winner=winner, second=pl.STEP_BULK_CONVERT)


def test_a_started_batch_with_a_rolled_back_member_routes_to_its_dry_run():
    # One member DONE (so the batch is started), one member rolled back through 06 with no
    # fresh dry run: nothing to convert, nothing converted-but-unvalidated.
    stalled = [{**_status("w0", 0, "DONE"), "total_tables": 1, "validated": 1},
               {**_status("w1", 1, "ROLLED_BACK"), "total_tables": 1, "rolled_back": 1}]
    b0, b1 = _two_batches(stalled, pl.STEP_BULK_DRY_RUN, "batch_01")
    assert b0["started"] is True and b0["rollup"] == "ROLLED_BACK"
    assert b0["convert_ready"] is False and b0["resume_convert"] is False
    assert b0["converted_unvalidated"] == 0
    assert b0["rolled_back_wave_ids"] == ["w1"] and b0["rolled_back_tables"] == 1
    assert b0["dry_run_scopes"] == [{"wave_id": "w1", "catalog_filter": "c", "schema_filter": "a"}]
    assert pl.next_bulk_step(b0) == pl.STEP_BULK_DRY_RUN
    assert pl.rolled_back_step_note(b0) == (
        "w1 was rolled back; re-run its dry run (job_03_dry_run, one per schema) before this "
        "batch can convert again.")
    assert b1["rollup"] == "READY" and b1["rolled_back_wave_ids"] == []
    assert pl.rolled_back_step_note(b1) is None
    # A rollback never holds the recommendation: the READY batch is next.
    assert pl.recommended_batch([b0, b1])["batch_id"] == "batch_01"


def test_rolled_back_members_dedupe_their_dry_run_scopes_and_pluralise_the_note():
    groups = [_grp(batch_id="batch_00", wave_id="w0", group_key="c.a"),
              _grp(batch_id="batch_00", wave_id="w1", group_key="c.a"),
              _grp(batch_id="batch_00", wave_id="w2", group_key="d")]
    status = [{**_status(w, i, "ROLLED_BACK"), "total_tables": 2, "rolled_back": 2}
              for i, w in enumerate(("w0", "w1", "w2"))]
    (b,) = _published(groups, status, pl.STEP_BULK_DRY_RUN)
    assert b["rollup"] == "ROLLED_BACK" and b["rolled_back_tables"] == 6
    assert b["dry_run_scopes"] == [
        {"wave_id": "w0", "catalog_filter": "c", "schema_filter": "a"},
        {"wave_id": "w2", "catalog_filter": "d", "schema_filter": "*"},
    ]
    assert pl.rolled_back_step_note(b) == (
        "w0, w1, w2 were rolled back; re-run their dry runs (job_03_dry_run, one per schema) "
        "before this batch can convert again.")


def test_a_blocked_member_outranks_a_rolled_back_one_in_the_rollup():
    groups = [_grp(batch_id="batch_00", wave_id="w0"), _grp(batch_id="batch_00", wave_id="w1")]
    status = [{**_status("w0", 0, "ROLLED_BACK"), "total_tables": 1, "rolled_back": 1},
              {**_status("w1", 1, "BLOCKED"), "total_tables": 1, "blocked": 1}]
    (b,) = _published(groups, status, None)
    assert b["rollup"] == "BLOCKED"
    assert pl.next_bulk_step(b) is None


def test_dry_run_filters_never_widen_to_the_estate():
    assert pl.dry_run_filters("cat.sch") == ("cat", "sch")
    assert pl.dry_run_filters("cat") == ("cat", "*")
    assert pl.dry_run_filters("") is None
    assert pl.dry_run_filters(None) is None
    assert pl.dry_run_filters(".sch") is None


def test_a_rolled_back_member_without_a_group_key_names_the_wave_but_offers_no_scope():
    groups = [_grp(batch_id="batch_00", wave_id="w0", group_key=None)]
    status = [{**_status("w0", 0, "ROLLED_BACK"), "total_tables": 1, "rolled_back": 1}]
    (b,) = pl.batch_readiness(groups, status)
    assert b["rolled_back_wave_ids"] == ["w0"] and b["dry_run_scopes"] == []
    assert pl.next_bulk_step(b) is None


def test_a_started_batch_with_converted_unvalidated_tables_is_still_recommended():
    converted = [{**_status("w0", 0, "DONE"), "total_tables": 1, "validated": 1},
                 {**_status("w1", 1, "IN_PROGRESS"), "total_tables": 1, "converted": 1}]
    b0, b1 = _two_batches(converted, pl.STEP_BULK_VALIDATE, "batch_00")
    assert b0["converted_unvalidated"] == 1
    assert pl.next_bulk_step(b0) == pl.STEP_BULK_VALIDATE
    assert pl.recommended_batch([b0, b1])["batch_id"] == "batch_00"


def _mem(wave_id, state, eligibility="ELIGIBLE"):
    return {"wave_id": wave_id, "state": state, "eligibility": eligibility}


def test_waves_with_remaining_convert_keeps_waves_with_work_left_in_order():
    rows = [_mem("w0", "VALIDATED"), _mem("w1", "DRY_RUN_OK"), _mem("w2", "CONVERTING"),
            _mem("w2", "CONVERTED")]
    assert pl.waves_with_remaining_convert(["w0", "w1", "w2"], rows) == ["w1", "w2"]


def test_waves_with_remaining_convert_ignores_non_eligible_members():
    rows = [_mem("w0", "DRY_RUN_OK", eligibility="NEEDS_REVIEW")]
    assert pl.waves_with_remaining_convert(["w0"], rows) == []


def test_waves_with_remaining_convert_empty_when_all_converted():
    rows = [_mem("w0", "CONVERTED"), _mem("w1", "CLEANED")]
    assert pl.waves_with_remaining_convert(["w0", "w1"], rows) == []


def _hm(full_name, state, eligibility):
    return {"full_name": full_name, "state": state, "eligibility": eligibility}


def test_held_back_members_names_non_eligible_tables_still_awaiting_convert():
    rows = [_hm("c.s.z", "DRY_RUN_OK", "NEEDS_REVIEW"),
            _hm("c.s.a", "CONVERTING", "BLOCKED"),
            _hm("c.s.ok", "DRY_RUN_OK", "ELIGIBLE"),
            _hm("c.s.done", "VALIDATED", "NEEDS_REVIEW"),
            _hm("c.s.none", "DRY_RUN_OK", None)]
    assert pl.held_back_members(rows) == [
        ("c.s.a", "BLOCKED"), ("c.s.none", ""), ("c.s.z", "NEEDS_REVIEW")]


def test_held_back_members_empty_when_every_awaiting_table_is_eligible():
    rows = [_hm("c.s.t", "DRY_RUN_OK", "ELIGIBLE"), _hm("c.s.u", "CONVERTED", "ELIGIBLE")]
    assert pl.held_back_members(rows) == []
    assert pl.held_back_members([]) == []
    assert pl.held_back_members(None) == []


# ---- M6.4: the cockpit's shared read and exit summary ------------------------------------------
def _joined_row(batch_id, wave_id, order, **status):
    base = {"plan_run_id": PLAN, "batch_id": batch_id, "batch_order": order, "parallel_degree": 1,
            "blocked_from_parallel": False, "conflict_reason": None, "wave_id": wave_id,
            "wave_order": order, "bucket": "normal", "group_key": f"c.s{order}", "table_count": 2,
            "size_bytes": 10, "est_copy_min": 1.0, "max_downtime_min": 1.0,
            "recommended_warehouse": "MEDIUM", "wave_state": "READY", "fully_migrated": False,
            "open_pre_convert": 0, "open_post_convert": 0, "open_blocking": 0, "open_lease": 0,
            "total_tables": 2, "dry_run_ok": 2, "converting": 0, "converted": 0, "validated": 0,
            "cleaned": 0, "converted_external": 0, "open_post_convert_holding": 0,
            "open_reshare": 0, "open_compat": 0, "optimize_pending": False,
            "wave_writer_verdict": None, "wave_next_scheduled_write_at": None,
            "convert_ready": True}
    return {**base, **status}


def test_batch_joined_sql_selects_every_rollup_input():
    required = {
        "plan_run_id", "batch_id", "batch_order", "parallel_degree", "blocked_from_parallel",
        "wave_id", "wave_order", "bucket", "group_key", "table_count", "size_bytes",
        "est_copy_min", "max_downtime_min", "recommended_warehouse", "wave_state",
        "fully_migrated", "open_pre_convert", "open_post_convert", "open_blocking", "open_lease",
        "total_tables", "dry_run_ok", "converting", "converted", "validated", "cleaned",
        "converted_external", "open_post_convert_holding", "open_reshare", "open_compat",
        "optimize_pending", "wave_writer_verdict", "wave_next_scheduled_write_at", "convert_ready",
        "open_pre_convert_auto", "open_pre_convert_manual", "open_pre_convert_lease_unverified"}
    aliases = {alias for _, alias, _ in pl.BATCH_JOINED_COLUMNS}
    assert required <= aliases
    sql = pl.batch_joined_sql("c.m.wave_parallel_groups", "c.m.wave_status", PLAN)
    for alias in aliases:
        assert re.search(rf"(\.|AS ){alias}\b", sql), alias


def test_batch_joined_sql_pins_the_plan_and_join():
    sql = pl.batch_joined_sql("c.m.wave_parallel_groups", "c.m.wave_status", "ed47b550-45f4")
    assert "FROM c.m.bulk_decisions g" in sql and "batch_next_step" in sql
    assert "WHERE g.plan_run_id = 'ed47b550-45f4'" in sql
    assert sql.rstrip().endswith("ORDER BY g.batch_order, g.wave_order")


def test_batch_joined_sql_rejects_a_non_plan_id():
    with pytest.raises(ValueError):
        pl.batch_joined_sql("c.m.g", "c.m.s", "x' OR '1'='1")
    with pytest.raises(ValueError):
        pl.batch_joined_sql("c.m.g", "c.m.s", "")


def test_frozen_ledger_sql_matches_the_executor():
    sql = pl.frozen_ledger_sql("c.m.freeze_ledger")
    assert f"status = '{ex.LEDGER_FROZEN}'" in sql and "dry_run = false" in sql
    assert sql.startswith("SELECT plan_run_id, wave_id FROM c.m.freeze_ledger")


def test_open_freeze_by_batch_rolls_ledger_rows_up_by_wave():
    joined = [_joined_row("batch_01", "wave_01", 1), _joined_row("batch_02", "wave_02", 2)]
    frozen = [{"plan_run_id": PLAN, "wave_id": "wave_01"}, {"plan_run_id": PLAN, "wave_id": "wave_01"},
              {"plan_run_id": PLAN, "wave_id": "wave_09"}, {"plan_run_id": "other", "wave_id": "wave_02"}]
    assert pl.open_freeze_by_batch(joined, frozen) == {"batch_01": 2}
    assert pl.open_freeze_by_batch(joined, []) == {}


def test_cockpit_summary_names_the_recommendation_and_next_steps():
    rows = [_joined_row(b, f"wave_{i}", n) for n, b in enumerate(("batch_01", "batch_02"))
            for i in (2*n, 2*n+1)]
    result = _published(rows, rows, pl.STEP_BULK_CONVERT, winner="batch_01")
    s = pl.cockpit_summary(PLAN, result, batch_id="batch_02", lease_note="n")
    assert json.loads(json.dumps(s)) == s
    assert s["plan_run_id"] == PLAN and s["action"] == "show" and s["lease_note"] == "n"
    assert s["recommended_batch"] == "batch_01" and s["batch_id"] == "batch_02"
    assert s["next_step"] == pl.STEP_BULK_CONVERT
    assert [b["next_step"] for b in s["batches"]] == [pl.STEP_BULK_CONVERT, pl.STEP_BULK_CONVERT]
    assert pl.cockpit_summary(PLAN, [], batch_id="")["next_step"] is None


def test_cockpit_summary_carries_the_freeze_lease_split_behind_its_next_step():
    rows = [_joined_row("batch_01", "wave_01", 1, wave_state="AWAITING_ACTIONS", open_pre_convert=3,
                        open_pre_convert_auto=1, open_pre_convert_manual=0),
            _joined_row("batch_01", "wave_02", 2, batch_order=1)]
    b = pl.cockpit_summary(PLAN, _published(rows, rows, pl.STEP_BULK_FREEZE))["batches"][0]
    assert (b["open_pre_convert_freeze"], b["open_pre_convert_lease"], b["next_step"]) == (
        1, 2, pl.STEP_BULK_FREEZE)
