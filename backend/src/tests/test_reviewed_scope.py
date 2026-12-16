"""S01/S02. Review identity follows the exact membership, not a reused ordinal."""
import json
from pathlib import Path
import sqlite3
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from migration import reviewed_scope as review


FIXTURE = json.loads((Path(__file__).parent / "fixtures/reviewed_scope_cases.json").read_text())
ROW = dict(full_name="c.s.t", eligibility="ELIGIBLE", state="DRY_RUN_OK", state_revision=2,
           operation_id=None, plan_run_id="p", wave_id="w", bucket="pilot", last_operation_id=None)


def test_shared_review_contract():
    waves = []
    for wave in FIXTURE["waves"]:
        rows = [dict(m, plan_run_id="plan_A", wave_id=wave["wave_id"], bucket="normal",
                     operation_id=None) for m in wave["members"]]
        snap = review.wave_snapshot("plan_A", wave["wave_id"], rows)
        assert snap["scope_digest"] == wave["scope_digest"]
        assert review.wave_snapshot("plan_A", wave["wave_id"], rows[::-1]) == snap
        waves.append(snap)
    assert waves[0]["actionable"] == ["c.a.\uf900", "c.a.𐀀"]
    assert not waves[1]["actionable"]
    batch = review.batch_snapshot("plan_A", "batch_01", waves)
    assert batch["batch_digest"] == FIXTURE["expected_batch_digest"]
    assert review.batch_snapshot("plan_A", "batch_01", waves[:1]) != batch
    for other in (waves[0], dict(waves[1], bucket="streaming"), dict(waves[1], plan_run_id="B")):
        with pytest.raises(ValueError):
            review.batch_snapshot("plan_A", "batch_01", [waves[0], other])


@pytest.mark.parametrize("change", [
    {"plan_run_id": "B"}, {"plan_run_id": None}, {"wave_id": "x"}, {"bucket": "FAKE"},
    {"state": None}, {"eligibility": None}, {"operation_id": "other"}, {"full_name": "c.s."},
    *({"state_revision": v} for v in [-1, False, "0.1", " 0", "01", 1.2, 2**63]),
])
def test_malformed_join(change):
    with pytest.raises(ValueError):
        review.wave_snapshot("p", "w", [dict(ROW, **change)])


def test_missing_revision_not_legacy_null_and_partial_membership_refused():
    for rows in ([], [ROW, ROW], [{k: v for k, v in ROW.items() if k != "state_revision"}],
                 [ROW, dict(ROW, full_name="c.s.u", bucket="normal")]):
        with pytest.raises(ValueError):
            review.wave_snapshot("p", "w", rows)
    assert review.wave_snapshot("p", "w", [dict(ROW, state_revision=None)])["scope_digest"] == \
        review.wave_snapshot("p", "w", [dict(ROW, state_revision=0)])["scope_digest"]


@pytest.mark.parametrize("change", [
    {"wave_ids": "w,w"}, {"wave_ids": "w,"}, {"wave_ids": ""}, {"target_schema": "c.s"},
    {"bucket": "normal"}, {"expected_scope_digest": ""}, {"expected_plan_run_id": ""},
    {"expected_plan_run_id": " A"}, {"expected_scope_digest": "A"*64},
    {"allow_unreviewed": "true"}, {"allow_unreviewed": "1"},
])
def test_no_implicit_fallback(change):
    args = dict(wave_ids="w", target_schema="", bucket="(all)", expected_plan_run_id="p",
                expected_scope_digest="a"*64, allow_unreviewed="false")
    assert review.check_request(**args)
    with pytest.raises(ValueError):
        review.check_request(**dict(args, **change))
    args.update(expected_plan_run_id="", expected_scope_digest="")
    with pytest.raises(ValueError):
        review.check_request(**args)
    assert not review.check_request(**dict(args, allow_unreviewed="true"))


def setup_dispatch(monkeypatch, bulk=False):
    current = [ROW]
    wave = review.wave_snapshot("p", "w", current)
    digest = wave["scope_digest"]
    batch = review.batch_snapshot("p", "b", [wave])["batch_digest"] if bulk else ""
    selection = dict(plan_run_id="p", batch_id="b" if bulk else "", batch_digest=batch,
                     allow_unreviewed=False, waves=[["w", digest]], targets=["w"])
    params = dict(selected_wave_id="w", selected_plan_run_id="p", selected_scope_digest=digest,
                  expected_scope_digest="" if bulk else digest, expected_plan_run_id="" if bulk else "p",
                  expected_batch_digest=batch, allow_unreviewed="false", wave_ids="" if bulk else "w",
                  plan_run_id="p" if bulk else "", batch_id=selection["batch_id"])
    jobs = SimpleNamespace(taskValues=SimpleNamespace(get=Mock(return_value=selection)))
    dbutils = SimpleNamespace(jobs=jobs, widgets=SimpleNamespace(get=params.__getitem__))
    monkeypatch.setattr(review, "_read_rows", lambda *a: current)
    return current, params, selection, dbutils


def bind(dbutils):
    return review.DispatchReview(dbutils, None, "cat", "sch", [dict(ROW, catalog="c", schema="s")], [dict(
        ROW, catalog="c", schema="s", table_name="t")])


def test_wrong_plan_schema_cannot_scope_a_sibling_gate(monkeypatch):
    _, _, _, dbutils = setup_dispatch(monkeypatch)
    with pytest.raises(ValueError):
        review.DispatchReview(dbutils, None, "cat", "sch", [dict(ROW, catalog="c", schema="other")],
                              [dict(ROW, catalog="c", schema="s", table_name="t")])


def test_selection_sql_preserves_missing_members_and_rejects_mixed_plan():
    cases = {c["id"]: c["inputs"] for c in json.loads((Path(__file__).parent /
             "fixtures/hardening_cases.json").read_text())}
    first, second = cases["S01"], cases["S02"]
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript("""
        CREATE TABLE wave_plan(plan_run_id, wave_id, bucket, full_name);
        CREATE TABLE wave_parallel_groups(plan_run_id, batch_id, wave_id);
        CREATE TABLE table_manifest(full_name, eligibility, state, state_revision, operation_id, last_operation_id);
        INSERT INTO wave_plan VALUES ('p','w','pilot','c.s.t');
        INSERT INTO wave_parallel_groups VALUES ('p','b','w');
        INSERT INTO table_manifest VALUES ('c.s.t','ELIGIBLE','DRY_RUN_OK',2,NULL,NULL),
                                          ('c.s.u','ELIGIBLE','DRY_RUN_OK',2,NULL,NULL);
    """)

    class Row(dict):
        def asDict(self):
            return dict(self)

    def sql(query, args):
        return SimpleNamespace(collect=lambda: [Row(r) for r in db.execute(query.replace("cat.sch.", ""), args)])

    control = SimpleNamespace(sql=sql), "cat", "sch", first["plan_run_id"]
    before = review.read_wave(*control, first["wave_id"])
    assert review.read_batch(*control, "b")["waves"] == [before]
    assert before["actionable"] == [second["original"]]
    db.execute("UPDATE wave_plan SET full_name=?", [second["replacement"]])
    assert review.read_wave(*control, "w")["scope_digest"] != before["scope_digest"]
    for stmt in ("INSERT INTO wave_plan VALUES(NULL,'sibling','normal','x.y.z')",
                 "INSERT INTO wave_parallel_groups VALUES('p','b','missing')",
                 "INSERT INTO wave_plan VALUES('p','w','pilot','missing.s.t')"):
        db.execute("SAVEPOINT original")
        db.execute(stmt)
        with pytest.raises(ValueError):
            review.read_batch(*control, "b")
        db.execute("ROLLBACK TO original")
    db.execute("UPDATE wave_plan SET plan_run_id=?,bucket=?",
               [first["replacement_plan"], first["replacement_bucket"]])
    with pytest.raises(ValueError):
        review.read_wave(*control, first["wave_id"])
    db.close()


@pytest.mark.parametrize("bulk", [True, False])
@pytest.mark.parametrize("field", ["selected_wave_id", "selected_plan_run_id", "selected_scope_digest",
                                   "allow_unreviewed", "consent", "not_selected", "not_member", "task_missing"])
def test_repair_or_parameter_override_cannot_retarget(monkeypatch, field, bulk):
    _, params, selection, dbutils = setup_dispatch(monkeypatch, bulk)
    bind(dbutils).before_claim()
    if field == "not_selected":
        selection["targets"] = []
    elif field == "not_member":
        selection["waves"] = [["x", "b"*64]]
    elif field == "task_missing":
        dbutils.jobs.taskValues.get.return_value = None
    elif field == "consent":
        params["expected_batch_digest" if bulk else "expected_scope_digest"] = "b"*64
    else:
        params[field] = "true"
    with pytest.raises(ValueError):
        bind(dbutils)


@pytest.mark.parametrize("change", [
    {"state_revision": 3}, {"full_name": "c.s.u"}, {"bucket": "streaming"}, {"plan_run_id": "B"},
    {"state": "CONVERTING"}, {"eligibility": "BLOCKED"}, {"operation_id": "other"},
])
def test_queued_claim_and_dispatch_drift(monkeypatch, change):
    current, _, _, dbutils = setup_dispatch(monkeypatch)
    check = bind(dbutils)
    current[0] = dict(ROW, **change)
    with pytest.raises(ValueError):
        check.before_claim()
    with pytest.raises(ValueError):
        bind(dbutils)
    current[0] = dict(ROW, state_revision=4, state="CONVERTING", operation_id="me")
    check.before_dispatch("me")
    for patch in [dict(plan_run_id="B"), dict(bucket="streaming"), dict(full_name="c.s.u"),
                  dict(operation_id="other"), dict(eligibility="BLOCKED")]:
        current[0] = dict(ROW, state_revision=4, state="CONVERTING", operation_id="me") | patch
        with pytest.raises(ValueError):
            check.before_dispatch("me")
