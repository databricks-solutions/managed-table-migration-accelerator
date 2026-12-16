"""W04 / S01–S02 / O01–O02: run planner and selectors against synthetic control tables."""

from copy import deepcopy
import json
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, call

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import migration
from migration import audit, gate_eval as ge
from migration import lineage as lin, manifest as mf, parallelism as par, producer_evidence as pe
from migration import operation_receipts as receipts
from .test_operational_outcomes import Spark as ReceiptStore


NB = Path(__file__).resolve().parents[2] / "notebooks"
TABLES = {"stream": "streaming_plan", "writer": "writer_sources", "compaction": "compaction_sources"}
OP = "profile:" + "a" * 32
BATCH_DIGEST = "b" * 64
WAVE_DIGEST = "a" * 64


class Row(dict):
    def asDict(self):
        return dict(self)


def _publication(name, tables):
    details = {kind: [r for r in tables[table] if r["full_name"] == name]
               for kind, table in TABLES.items()}
    row = Row(full_name=name, operation_id=None, eligibility="ELIGIBLE", state="DRY_RUN_OK", state_revision=7)
    for kind, rows in details.items():
        row[f"producer_{kind}"] = pe.receipt(
            OP, True, kind=kind, details=rows, actors=details["compaction"] if kind == "writer" else None)
    assert all(pe.details_match(row, kind, rows) for kind, rows in details.items())
    return row


def _publish(tables):
    tables["table_manifest"] = [_publication(row["full_name"], tables) for row in tables["wave_plan"]]


def _writer(schema, target="42", entity="JOB"):
    return Row(full_name=f"c.{schema}.t", entity_type=entity, entity_id=target, actor_workspace_id="17",
               writer_class="EVENT_JOB")


def _actor(schema, target="42", kind="JOB"):
    return Row(full_name=f"c.{schema}.t", catalog="c", schema=schema, actor_kind=kind, actor_id=target)


def _tables(schemas="ab"):
    plan = [Row(full_name=f"c.{s}.t", catalog="c", schema=s, group_key=f"c.{s}", wave_id=f"w{i}",
                plan_run_id="p", wave_order=i, bucket="normal", has_streaming=False)
            for i, s in enumerate(schemas)]
    groups = [Row(plan_run_id="p", batch_id="b", wave_id=r["wave_id"]) for r in plan]
    tables = dict(wave_plan=plan, wave_parallel_groups=groups, **{name: [] for name in TABLES.values()})
    _publish(tables)
    return tables


class Frame:
    def __init__(self, rows):
        self.rows = rows

    def where(self, predicate):
        # Plan and batch fixtures are already pinned. Detail reads must be name-scoped.
        if isinstance(predicate, str):
            assert predicate.startswith("full_name IN (")
            return Frame([r for r in self.rows if f"'{r['full_name']}'" in predicate])
        return self

    def select(self, *columns):
        return Frame([Row({key: row[key] for key in columns}) for row in self.rows])

    def join(self, other, *, on, how):
        assert on == "full_name" and how == "left"
        return Frame([Row({**r, **s}) for r in self.rows
                      for s in ([s for s in other.rows if s[on] == r[on]] or [{}])])

    def collect(self):
        return self.rows


def _waves(tables):
    waves = []
    for group in tables["wave_parallel_groups"]:
        wid = group["wave_id"]
        rows = [r for r in tables["wave_plan"] if r["wave_id"] == wid]
        names = {r["full_name"] for r in rows}
        members = [{k: r[k] for k in ("full_name", "eligibility", "state", "state_revision")}
                   for r in tables["table_manifest"] if r["full_name"] in names]
        actionable = [m["full_name"] for m in members
                      if m["eligibility"] == "ELIGIBLE" and m["state"] in ("DRY_RUN_OK", "CONVERTING")]
        waves.append(dict(plan_run_id="p", wave_id=wid, bucket=rows[0]["bucket"], members=members,
                          actionable=actionable, scope_digest=WAVE_DIGEST if wid == "w0" else "c" * 64))
    return waves


@pytest.fixture
def run(monkeypatch):
    monkeypatch.setattr(par, "wave_parallel_groups_struct_type", lambda: "group schema")
    monkeypatch.chdir(NB)
    monkeypatch.setitem(sys.modules, "pyspark.sql", SimpleNamespace(functions=MagicMock()))
    monkeypatch.setattr(mf, "ensure_manifest_table", Mock())
    monkeypatch.setattr(mf, "reconcile_manifest_columns", Mock())
    monkeypatch.setattr(audit, "ensure_audit_table", Mock())
    monkeypatch.setattr(audit, "_RUN_CONTEXT", {})
    monkeypatch.setattr(ge, "ensure_gate_eval_table", Mock())

    def execute(tables, *, planner=False, resume=False, cap=4, on_read=None, single=False,
                params=None, snapshot=None, reject=False, protocol=True, lose_expected=False):
        spark = Mock() if planner else ReceiptStore()
        dbutils, claim = Mock(), Mock()
        observed = []

        def table(fqn):
            name = fqn.rsplit(".", 1)[-1]
            observed.append(name)
            if on_read:
                on_read(name)
            data = tables[name]
            if isinstance(data, Exception):
                raise data
            return Frame([Row(row) for row in data])

        spark.table = table
        execute.targets = dbutils.jobs.taskValues.set
        execute.reads = observed
        env = dict(spark=spark, dbutils=dbutils, F=MagicMock(), par=par, mf=mf,
                   lin=lin, MANIFEST_CATALOG="ctl", MANIFEST_SCHEMA="sch", PLAN_RUN_ID="p",
                   BATCH_ID="b", BULK_MAX_PARALLEL=cap, CONVERT_REMAINING_ONLY=resume,
                   wave_plan_fqn="ctl.sch.wave_plan", manifest_fqn="ctl.sch.table_manifest",
                   scored=[], plan_scope=tables["wave_plan"], plan_claim=claim)
        if planner:
            path = NB / "02_wave_planner.py"
            source, = [cell for cell in path.read_text().split("# COMMAND ----------") if "_wpg_rows = " in cell]
            exec(compile(source, str(path), "exec"), env)
            assert claim.method_calls == [call.verify(), call.verify(), call.finish([], ["downstream_consumer_count"]),
                                          call.release()]
            return spark.createDataFrame.call_args.args[0]
        execute.db = spark
        if lose_expected:
            spark.lose = "EXPECTED"
        execute.before_publish = []
        execute.targets.side_effect = lambda **_: execute.before_publish.append(spark.rows())
        execute.audit, execute.gate, execute.review = Mock(), Mock(), Mock()
        monkeypatch.setattr(audit, "append_audit_rows", execute.audit)
        monkeypatch.setattr(ge, "try_append_gate_eval_rows", execute.gate)
        monkeypatch.setattr(migration, "reviewed_scope", execute.review, raising=False)
        values = dict(manifest_catalog="c", manifest_schema="s", plan_run_id="p", batch_id="b",
                      bulk_max_parallel=str(cap), operator="ops", convert_remaining_only=str(resume).lower(),
                      expected_batch_digest=BATCH_DIGEST if resume else "", expected_plan_run_id="p",
                      expected_scope_digest=WAVE_DIGEST, wave_ids="w0")
        if protocol:
            values.update(job_id="42", job_run_id="99", receipt_workspace_id="17",
                          receipt_repair_count="1", receipt_execution_count="2", receipt_task_run_id="100",
                          receipt_task_key="select_waves" if single else "select_batch",
                          receipt_stage="convert" if single or resume else "unfreeze")
        for key, value in (params or {}).items():
            if value is None:
                values.pop(key, None)
            else:
                values[key] = value
        dbutils.widgets.getAll.return_value = values
        dbutils.widgets.text.side_effect = dbutils.widgets.dropdown.side_effect = (
            lambda key, default, *_: values.setdefault(key, default))
        dbutils.widgets.get.side_effect = values.__getitem__
        execute.review.check_request.return_value = values.get("allow_unreviewed") != "true"
        if reject:
            execute.review.check_request.side_effect = ValueError("malformed request")
        execute.review.read_wave.side_effect = snapshot or (
            lambda spark, catalog, schema, plan_run_id, wave_id:
            next(w for w in _waves(tables) if w["wave_id"] == wave_id))
        execute.review.read_batch.side_effect = snapshot or (
            lambda *args, **kwargs: dict(plan_run_id="p", batch_id="b", waves=_waves(tables),
                                         batch_digest=BATCH_DIGEST))
        path = NB / ("04_select_waves.py" if single else "11_select_batch.py")
        exec(compile(path.read_text(), str(path), "exec"), dict(spark=spark, dbutils=dbutils))
        return {c.kwargs["key"]: c.kwargs["value"] for c in execute.targets.call_args_list}

    return execute


def _refused(run, tables, **kwargs):
    with pytest.raises(RuntimeError) as error:
        run(tables, **kwargs)
    run.targets.assert_not_called()
    assert not run.db.merges
    text = str(error.value).lower()
    assert "single-wave" in text and "05b" in text and "refresh" in text
    return text


def test_w04_proven_empty_and_exact_member_scope_allow_parallel_launch(run):
    tables = _tables()
    tables["writer_sources"].append(_writer("other"))
    rows = run(tables, planner=True)
    assert {r["parallel_degree"] for r in rows} == {2}
    targets = run(tables)
    assert {r["wave_id"] for r in targets["wave_targets"]} == {"w0", "w1"}
    assert {r["schema_filter"] for r in targets["schema_targets"]} == {"a", "b"}
    assert set(TABLES.values()) <= set(run.reads)


@pytest.mark.parametrize("failed", ["table_manifest", *TABLES.values()])
def test_w04_failed_reads_never_publish_parallel_recommendations_or_task_values(run, failed):
    tables = _tables()
    tables[failed] = PermissionError("denied")
    rows = run(tables, planner=True)
    assert len(rows) == 2
    assert all(r["blocked_from_parallel"] and "attribution_unavailable" in r["conflict_reason"] for r in rows)
    assert "unavailable" in _refused(run, tables)


@pytest.mark.parametrize("failure", ["missing", "duplicate", "busy", "legacy", "failed", "pending", "disabled"])
def test_w04_unproven_member_is_serial_but_does_not_poison_independent_waves(run, failure):
    tables = _tables("abc")
    rows = tables["table_manifest"]
    if failure == "missing":
        rows.pop(0)
    elif failure == "duplicate":
        rows.append(rows[0])
    elif failure == "busy":
        rows[0]["operation_id"] = OP
    else:
        rows[0]["producer_writer"] = None if failure == "legacy" else f"{failure.upper()}:{OP}"
    groups = run(tables, planner=True)
    assert {r["wave_id"]: r["parallel_degree"] for r in groups} == {"w0": 1, "w1": 2, "w2": 2}
    assert "unavailable" in _refused(run, tables)


@pytest.mark.parametrize("kind", list(TABLES))
@pytest.mark.parametrize("change", ["missing", "duplicate", "changed", "malformed"])
def test_w04_receipt_alone_never_establishes_a_current_identity_multiset(run, kind, change):
    tables = _tables()
    row = {"compaction": _actor("a"), "writer": _writer("a"),
           "stream": Row(full_name="c.a.t", type="DLT", role="READ", job_or_pipeline_id="42",
                         entity_type="PIPELINE", actor_workspace_id="17")}[kind]
    details = tables[TABLES[kind]]
    details.append(row)
    _publish(tables)
    if change == "missing":
        details.clear()
    elif change == "duplicate":
        details.append(row)
    elif change == "changed":
        row["actor_id" if kind == "compaction" else "actor_workspace_id"] = "99"
    else:
        del row[pe.DETAIL_KEYS[kind][-1]]
    assert "unavailable" in _refused(run, tables)


def test_w04_new_shared_job_after_planning_refuses_launch_even_with_fresh_receipts(run):
    tables = _tables()
    tables["compaction_sources"] = [_actor("a")]
    tables["writer_sources"] = [_writer("b", "88")]
    _publish(tables)
    assert all(r["parallel_degree"] == 2 for r in run(tables, planner=True))
    tables["writer_sources"] = [_writer("b")]
    _publish(tables)
    assert "shared_job:42" in _refused(run, tables)
    assert all(r["conflict_reason"] == "shared_job:42" for r in run(tables, planner=True))


def test_w04_invalidation_during_detail_collection_cannot_certify_an_old_empty_read(run):
    tables = _tables()

    def invalidate(table):
        if table == "writer_sources":
            tables["table_manifest"][0]["producer_writer"] = f"PENDING:{OP}"

    assert "unavailable" in _refused(run, tables, on_read=invalidate)


def test_w04_resume_rechecks_proof_after_reading_the_remaining_work(run):
    tables = _tables()

    def invalidate(table):
        if table == "table_manifest" and run.reads.count(table) == 2:
            tables["table_manifest"][0]["operation_id"] = OP

    assert "unavailable" in _refused(run, tables, resume=True, on_read=invalidate)


def test_w04_missing_manifest_member_is_not_proof_of_a_serial_resume(run):
    tables = _tables()
    tables["table_manifest"].pop()
    assert "unavailable" in _refused(run, tables, resume=True)


@pytest.mark.parametrize("conflict", ["mixed_risk_tiers", "shared_job:42", "streaming_isolated"])
def test_w04_resume_preserves_whole_batch_checks_for_known_conflicts(run, conflict):
    tables = _tables()
    if conflict == "mixed_risk_tiers":
        tables["wave_plan"][1]["bucket"] = "pilot"
    elif conflict == "streaming_isolated":
        tables["wave_plan"][0]["has_streaming"] = True
    else:
        tables["writer_sources"] = [_writer("a"), _writer("b")]
        _publish(tables)
    tables["table_manifest"][1]["state"] = "VALIDATED"
    assert conflict in _refused(run, tables, resume=True)


def test_w04_replacing_compaction_invalidates_a_previously_empty_writer_basis(run):
    tables = _tables()
    tables["compaction_sources"] = [_actor("a")]
    tables["table_manifest"][0]["producer_compaction"] = _publication("c.a.t", tables)["producer_compaction"]
    assert "unavailable" in _refused(run, tables)


def test_w04_same_numbered_writer_job_and_pipeline_can_launch_but_two_pipelines_cannot(run):
    tables = _tables()
    tables["writer_sources"] = [_writer("a"), _writer("b", entity="PIPELINE")]
    _publish(tables)
    assert len(run(tables)["wave_targets"]) == 2
    tables["writer_sources"][0]["entity_type"] = "DLT"
    _publish(tables)
    assert "shared_pipeline:42" in _refused(run, tables)


@pytest.mark.parametrize("role", ["writer", "compaction", "unknown", "malformed_job", "wrong_entity"])
def test_w04_positive_receipt_for_unidentified_work_is_not_parallel_proof(run, role):
    tables = _tables()
    if role in ("compaction", "unknown"):
        tables["compaction_sources"] = [_actor("a", None, "UNKNOWN" if role == "unknown" else "JOB")]
    else:
        tables["writer_sources"] = [_writer("a", None if role == "writer" else "0042",
                                             "NOTEBOOK" if role == "wrong_entity" else "JOB")]
    _publish(tables)
    assert "unavailable" in _refused(run, tables)


def test_w04_changed_streaming_signal_is_serial_even_without_a_shared_actor(run):
    tables = _tables()
    tables["streaming_plan"] = [Row(full_name="c.a.t", type="DLT", role="READ", job_or_pipeline_id="42",
                                    entity_type="PIPELINE", actor_workspace_id="17")]
    _publish(tables)
    assert "streaming_isolated" in _refused(run, tables)


def test_w04_tier_and_cap_are_still_checked_at_launch(run):
    tables = _tables()
    with pytest.raises(RuntimeError, match="over-cap"):
        run(tables, cap=1)
    run.targets.assert_not_called()
    tables["wave_plan"][1]["bucket"] = "pilot"
    assert "tier" in _refused(run, tables)


@pytest.mark.parametrize("resume", [False, True])
def test_w04_unavailable_evidence_does_not_block_serial_recovery_or_claim_verification(run, resume, capsys):
    tables = _tables("ab" if resume else "a")
    if resume:
        tables["table_manifest"][1]["state"] = "VALIDATED"
    tables["writer_sources"] = PermissionError("denied")
    target = {"plan_run_id": "p", "wave_id": "w0"}
    if resume:
        target["scope_digest"] = WAVE_DIGEST
    assert run(tables, resume=resume)["wave_targets"] == [target]
    output = capsys.readouterr().out
    assert "serial" in output and "verified conflict-free" not in output


EXPERT = dict(allow_unreviewed="true", expected_plan_run_id="", expected_scope_digest="")


def _mismatch(run, tables, **kwargs):
    with pytest.raises((ValueError, RuntimeError)):
        run(tables, **kwargs)
    run.targets.assert_not_called()
    assert not run.db.merges
    run.audit.assert_called_once()
    row, = run.audit.call_args.args[-1]
    assert row["phase"] == "FAILED" and row["job_id"] == "42" and row["job_run_id"] == "99"
    assert row["operator"] == "ops" and row["created_at"]
    for raw in ("malformed request", "private", WAVE_DIGEST, BATCH_DIGEST, "c.a.t"):
        assert raw not in str(row)


def test_s01_incomplete_review_must_not_fall_back_to_expert(run):
    raw = dict(wave_ids=" w0,private", target_schema=" ", bucket="(all)", expected_plan_run_id="p",
               expected_scope_digest="", allow_unreviewed="FALSE")
    _mismatch(run, _tables(), single=True, params=raw, reject=True)
    run.review.check_request.assert_called_once_with(**raw)
    run.review.read_wave.assert_not_called()


def test_s01_unknown_wave_is_refused_without_publication(run):
    _mismatch(run, _tables(), single=True, params=dict(wave_ids="private"))


@pytest.mark.parametrize("single", [True, False])
def test_s01_incomplete_review_read_is_a_sanitized_refusal(run, single):
    _mismatch(run, _tables(), single=single, resume=not single, snapshot=ValueError("private"))


@pytest.mark.parametrize("cause", ["replan", "mixed", "null", "empty"])
def test_s01_generation_must_match_before_resolving_reused_wave_ids(run, monkeypatch, cause):
    tables = _tables()
    tables["wave_plan"][0]["bucket"] = "streaming"
    if cause == "empty":
        tables["wave_plan"].clear()
    else:
        tables["wave_plan"][1]["plan_run_id"] = None if cause == "null" else "p2"
        if cause == "replan":
            tables["wave_plan"][0]["plan_run_id"] = "p2"
    monkeypatch.setattr(lin, "resolve_wave_targets", Mock(wraps=lin.resolve_wave_targets))
    _mismatch(run, tables, single=True)
    lin.resolve_wave_targets.assert_not_called()
    run.review.read_wave.assert_not_called()


def _expected(run, task, stage, children):
    rows = run.db.rows()
    assert run.before_publish == [rows] * run.targets.call_count
    row, = [r for r in rows if r["receipt_kind"] == "EXPECTED"]
    assert row["stage"] == stage
    identity = dict(workspace_id="17", job_id="42", job_run_id="99", repair_count="1",
                    task_run_id="100", execution_count="2", task_key=task)
    assert receipts.complete_identity(row) == identity
    assert json.loads(row["keys_json"]) == sorted(children)
    checker = dict(identity, task_run_id="109", task_key="check_outcome",
                   worker_task="convert_waves" if task == "select_waves" else f"{stage}_batch")
    assert run.db.read(stage, checker) == ("UNKNOWN" if children else "NO_OP")


def test_s01_reviewed_streaming_wave_is_deliberate_and_gates_are_recorded(run):
    tables = _tables("a")
    tables["wave_plan"][0]["bucket"] = "streaming"
    values = run(tables, single=True)
    assert list(values) == ["reviewed_selection", "wave_targets"]
    assert values["reviewed_selection"] == dict(plan_run_id="p", batch_id="", batch_digest="",
                                                 allow_unreviewed=False, waves=[["w0", WAVE_DIGEST]], targets=["w0"])
    assert values["wave_targets"] == [dict(plan_run_id="p", wave_id="w0", scope_digest=WAVE_DIGEST)]
    _expected(run, "select_waves", "convert", [receipts.wave("p", "w0")])
    assert run.review.read_wave.call_count >= 2
    gate, = run.gate.call_args.args[-1]
    assert gate["passed"] and gate["job_run_id"] == "99" and gate["plan_run_id"] == "p"


@pytest.mark.parametrize("done", [False, True])
def test_s02_expert_binds_every_selected_wave_before_publishing_even_a_noop(run, done):
    tables = _tables()
    if done:
        for row in tables["table_manifest"]:
            row["state"] = "VALIDATED"
    values = run(tables, single=True, params=dict(EXPERT, wave_ids="w1,w0"))
    waves = [["w0", WAVE_DIGEST], ["w1", "c" * 64]]
    assert values["reviewed_selection"] == dict(plan_run_id="p", batch_id="", batch_digest="",
                                                 allow_unreviewed=True, waves=waves,
                                                 targets=[] if done else ["w0", "w1"])
    assert values["wave_targets"] == [dict(plan_run_id="p", wave_id=w, scope_digest=d)
                                       for w, d in ([] if done else waves)]
    _expected(run, "select_waves", "convert", [] if done else [receipts.wave("p", w) for w, _ in waves])
    assert run.review.read_wave.call_count >= 4
    assert run.gate.call_args.args[-1][0]["passed"] is not done


def test_s02_expert_schema_rechecks_which_waves_matched_the_scope(run):
    tables = _tables()

    def replan(spark, catalog, schema, plan_run_id, wave_id):
        tables["wave_plan"][1]["group_key"] = "c.a"
        return next(w for w in _waves(tables) if w["wave_id"] == wave_id)

    _mismatch(run, tables, single=True, params=dict(EXPERT, target_schema="c.a", wave_ids=""), snapshot=replan)


@pytest.mark.parametrize("single", [True, False])
@pytest.mark.parametrize("change", ["actionable", "bucket", "name", "state_revision", "eligibility", "plan", "digest"])
def test_s02_compares_exact_review_to_independent_selector_reads(run, single, change):
    tables = _tables()
    waves = _waves(tables)
    wave = waves[0]
    if change == "actionable":
        wave["actionable"] = []
    elif change == "bucket":
        wave["bucket"] = "pilot"
    elif change == "name":
        wave["members"][0]["full_name"] = "c.a.private"
        wave["actionable"] = ["c.a.private"]
    elif change == "plan":
        wave["plan_run_id"] = "other"
    elif change == "state_revision":
        wave["members"][0]["state_revision"] += 1
    elif change == "eligibility":
        wave["members"][0]["eligibility"] = "BLOCKED"
        wave["actionable"] = []
    if change == "digest":
        wave["scope_digest"] = "d" * 64
    batch = dict(plan_run_id="p", batch_id="b", waves=waves,
                 batch_digest="e" * 64 if change == "digest" else BATCH_DIGEST)
    _mismatch(run, tables, single=single, resume=not single, snapshot=lambda *a, **k: wave if single else batch)


@pytest.mark.parametrize("single", [True, False])
@pytest.mark.parametrize("done", [False, True])
def test_s02_drift_at_publication_including_migrated_member_never_publishes(run, single, done):
    tables = _tables()
    if done:
        tables["table_manifest"][0]["state"] = "VALIDATED"
    waves = _waves(tables)
    before = waves[0] if single else dict(plan_run_id="p", batch_id="b", waves=waves, batch_digest=BATCH_DIGEST)
    after = deepcopy(before)
    (after if single else after["waves"][0])["scope_digest"] = "d" * 64
    if not single:
        after["batch_digest"] = "e" * 64
    _mismatch(run, tables, single=single, resume=not single, params=EXPERT if single and done else {},
              snapshot=[before, after])


@pytest.mark.parametrize("single", [True, False])
def test_s02_interrupted_members_need_inspection_not_conversion(run, single):
    tables = _tables()
    tables["table_manifest"][0]["state"] = "CONVERTING"
    _mismatch(run, tables, single=single, resume=not single)


def test_s02_bulk_resume_hashes_the_entire_batch_but_dispatches_only_actionable_waves(run):
    tables = _tables()
    tables["table_manifest"][1]["state"] = "VALIDATED"
    values = run(tables, resume=True)
    assert list(values) == ["reviewed_selection", "wave_targets", "schema_targets"]
    assert values["reviewed_selection"] == dict(plan_run_id="p", batch_id="b", batch_digest=BATCH_DIGEST,
                                                 allow_unreviewed=False, waves=[["w0", WAVE_DIGEST], ["w1", "c" * 64]],
                                                 targets=["w0"])
    assert values["wave_targets"] == [dict(plan_run_id="p", wave_id="w0", scope_digest=WAVE_DIGEST)]
    assert run.review.read_batch.call_count >= 2
    _expected(run, "select_batch", "convert", [receipts.wave("p", "w0")])


def test_s02_bulk_digest_required_only_for_convert(run):
    params = dict(expected_batch_digest="")
    values = run(_tables(), params=params)
    assert list(values) == ["wave_targets", "schema_targets"]
    assert all(set(t) == {"plan_run_id", "wave_id"} for t in values["wave_targets"])
    run.review.read_batch.assert_not_called()
    _mismatch(run, _tables(), resume=True, params=params)


def test_s02_bulk_must_not_omit_a_migrated_wave_or_permit_smaller_fanout(run, monkeypatch):
    tables = _tables()
    tables["table_manifest"][1]["state"] = "VALIDATED"
    partial = dict(plan_run_id="p", batch_id="b", waves=_waves(tables)[:1], batch_digest=BATCH_DIGEST)
    _mismatch(run, tables, resume=True, snapshot=lambda *a, **k: partial)
    monkeypatch.setattr(par, "waves_with_remaining_convert", lambda *_: ["w0"])
    _mismatch(run, _tables(), resume=True)


def test_s02_bulk_rechecks_new_workload_conflicts_before_publication(run):
    tables = _tables()

    def new_shared_job(table):
        if table == "writer_sources" and run.reads.count(table) == 2:
            tables["writer_sources"] = [_writer("a"), _writer("b")]
            _publish(tables)

    assert "shared_job:42" in _refused(run, tables, resume=True, on_read=new_shared_job)


@pytest.mark.parametrize("bulk,done", [(False, True), (False, False), (True, False)])
def test_s02_task_value_limit_checked_before_first_publication(run, bulk, done):
    tables = _tables("a")
    wid = "w" * (49 * 1024)
    tables["wave_plan"][0]["wave_id"] = tables["wave_parallel_groups"][0]["wave_id"] = wid
    if done:
        tables["table_manifest"][0]["state"] = "VALIDATED"
    with pytest.raises(RuntimeError, match="48 KiB"):
        run(tables, single=not bulk, resume=bulk, params={} if bulk else dict(EXPERT, wave_ids=wid))
    run.targets.assert_not_called()
    assert not run.db.merges


def test_o01_reviewed_empty_wave_is_explicit_but_empty_bulk_convert_is_still_refused(run):
    tables = _tables("a")
    tables["table_manifest"][0]["state"] = "VALIDATED"
    assert run(tables, single=True)["wave_targets"] == []
    _expected(run, "select_waves", "convert", [])
    with pytest.raises(RuntimeError, match="nothing left to convert"):
        run(tables, resume=True)
    run.audit.assert_called_once()
    run.targets.assert_not_called()
    assert not run.db.merges


def test_o02_validate_records_distinct_literal_schema_children_not_wave_or_table_count(run):
    tables = _tables("a")
    first, = tables["wave_plan"]
    tables["wave_plan"].extend([
        Row(first, full_name="c.a.other"),
        Row(first, full_name="c_%.sales_*.t", catalog="c_%", schema="sales_*"),
    ])
    values = run(tables, params={"receipt_stage": "validate"})
    assert values["schema_targets"] == [dict(catalog_filter="c", schema_filter="a"),
                                         dict(catalog_filter="c_%", schema_filter="sales_*")]
    _expected(run, "select_batch", "validate", [receipts.schema("c", "a"), receipts.schema("c_%", "sales_*")])


def test_o02_unfreeze_records_all_waves_including_completed_members(run):
    tables = _tables()
    tables["table_manifest"][1]["state"] = "VALIDATED"
    assert list(run(tables)) == ["wave_targets", "schema_targets"]
    _expected(run, "select_batch", "unfreeze", [receipts.wave("p", "w0"), receipts.wave("p", "w1")])


def test_o02_bulk_freeze_has_no_receipt_protocol(run):
    assert list(run(_tables(), protocol=False)) == ["wave_targets", "schema_targets"]
    assert not run.db.merges


@pytest.mark.parametrize("single,resume,protocol,params", [
    (True, False, False, {}), (False, True, False, {}),
    (False, False, False, {"receipt_stage": "validate"}),
    (False, False, False, {"job_run_id": "99"}),
    (True, False, True, {"receipt_stage": None}),
    (False, True, True, {"receipt_stage": None}),
    (False, False, True, {"receipt_stage": None}),
    (False, False, True, {"receipt_stage": ""}),
    (True, False, True, {"receipt_stage": "validate"}),
    (False, True, True, {"receipt_stage": "unfreeze"}),
    (False, False, True, {"receipt_stage": "convert"}),
    (False, False, True, {"receipt_stage": "freeze"}),
    (True, False, True, {"receipt_task_key": "select_batch"}),
    (False, False, True, {"receipt_task_key": "select_waves"}),
    (True, False, True, {"receipt_repair_count": ""}),
    (False, True, True, {"receipt_task_run_id": "{{task.run_id}}"}),
])
def test_o01_missing_or_inconsistent_attempt_cannot_publish(run, single, resume, protocol, params):
    with pytest.raises((RuntimeError, ValueError)):
        run(_tables(), single=single, resume=resume, protocol=protocol, params=params)
    run.targets.assert_not_called()
    assert not run.db.merges


@pytest.mark.parametrize("stage", ["validate", "unfreeze"])
def test_o02_all_payload_sizes_checked_before_expected(run, stage):
    tables = _tables("a")
    tables["wave_plan"][0]["schema"] = "s" * (49 * 1024)
    with pytest.raises(RuntimeError, match="schema_targets.*48 KiB"):
        run(tables, params={"receipt_stage": stage})
    run.targets.assert_not_called()
    assert not run.db.merges


@pytest.mark.parametrize("single,stage", [(True, "convert"), (False, "convert"),
                                          (False, "validate"), (False, "unfreeze")])
def test_o01_expected_readback_failure_prevents_every_task_value(run, single, stage):
    with pytest.raises(ValueError, match="readback"):
        run(_tables(), single=single, resume=not single and stage == "convert",
            params={"receipt_stage": stage}, lose_expected=True)
    run.targets.assert_not_called()
