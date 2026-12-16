"""O01/O02: operational outcomes come from this attempt, never Jobs or the latest cache."""

import json
import os
import sqlite3
import sys
from hashlib import sha256
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from migration import operation_receipts as receipts  # noqa: E402
from migration import validate as vd  # noqa: E402

EXEC = dict(workspace_id="11", job_id="21", job_run_id="31", repair_count="0",
            task_key="convert_one_wave", task_run_id="41", execution_count="1")
SELECTOR = dict(EXEC, task_key="select_waves", task_run_id="40")
BATCH = dict(SELECTOR, task_key="select_batch")
VALIDATE_SCHEMA = dict(EXEC, task_key="validate_one_schema")
UNFREEZE = dict(EXEC, task_key="unfreeze_verify")
TAIL = dict(EXEC, task_key="check_outcome", task_run_id="49")
TABLE = "cat.sch.t"


def widgets(**changes):
    values = {k if k in ("job_id", "job_run_id") else "receipt_" + k: f" {v} "
              for k, v in EXEC.items()}
    return SimpleNamespace(widgets={**values, **changes})


def test_identity_includes_every_dimension_and_manual_is_not_a_run():
    assert receipts.execution(widgets()) == EXEC
    assert receipts.execution(SimpleNamespace(widgets={})) is None
    assert receipts.wave("a|b", "c") != receipts.wave("a", "b|c")
    assert receipts.wave("cat", "sch") != receipts.schema("cat", "sch")


def test_manual_notebook_without_defined_job_widgets():
    class Widgets:
        def getAll(self):
            return {"manifest_schema": "s"}

        def get(self, name):
            raise RuntimeError(f"Widget {name} not defined")

    assert receipts.execution(SimpleNamespace(widgets=Widgets())) is None


@pytest.mark.parametrize("field,bad", [
    ("job_id", ""), ("job_run_id", "0"), ("receipt_workspace_id", "012"),
    ("receipt_task_key", "{{task.name}}"), ("receipt_task_run_id", "1.1"),
    ("receipt_execution_count", "-1"), ("receipt_repair_count", "{{job.repair_count}}"),
    ("receipt_workspace_id", str(2**63)), ("receipt_task_run_id", "１２"),
])
def test_partial_or_unresolved_identity_is_not_manual(field, bad):
    with pytest.raises(ValueError):
        receipts.execution(widgets(**{field: bad}))


def test_checker_widget_context_must_match_the_graph_and_is_not_part_of_stored_identity():
    values = dict(receipt_task_key="check_outcome", receipt_task_run_id="49", receipt_stage="convert")
    pin = receipts.execution(widgets(**values, worker_task="convert_batch"))
    assert pin["worker_task"] == "convert_batch"
    assert receipts.complete_identity(pin) == TAIL
    for worker in (None, "", "validate_batch", "convert_one_wave", "rollback"):
        with pytest.raises(ValueError):
            receipts.execution(widgets(**values, worker_task=worker))


@pytest.mark.parametrize("outcomes,expected", [
    ([], "NO_OP"), (["NO_OP"], "NO_OP"), (["REFUSED", "REFUSED"], "REFUSED"),
    (["SUCCEEDED", "REFUSED"], "PARTIAL"), (["SUCCEEDED", "FAILED"], "PARTIAL"),
    (["NO_OP", "SUCCEEDED"], "SUCCEEDED"), (["FAILED"], "FAILED"),
    (["UNKNOWN", "SUCCEEDED"], "UNKNOWN"), (["PARTIAL", "NO_OP"], "PARTIAL"),
])
def test_explicit_outcomes_only(outcomes, expected):
    assert receipts.combine(outcomes) == expected


class Spark:
    """Execute the actual bounded SELECTs locally. Emulate only Delta's insert-only MERGE."""

    def __init__(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        # SQLite gives 'STRING' numeric affinity, which would coerce Jobs IDs into integers.
        self.db.execute("CREATE TABLE operation_receipts (" + ", ".join(
            f"{k} {t.replace('STRING', 'TEXT')}" for k, t in receipts.RECEIPT_COLUMNS) + ")")
        self.catalog = SimpleNamespace(dropTempView=lambda name: self.db.execute(f"DROP TABLE {name}"))
        self.merges = []
        self.selects = []
        self.lose = None
        self.truncate = False

    def createDataFrame(self, rows, schema):
        def create(name):
            self.db.execute(f"CREATE TEMP TABLE {name} ({schema.replace('STRING', 'TEXT')})")
            placeholders = ", ".join(f":{k}" for k in rows[0])
            self.db.executemany(f"INSERT INTO {name} VALUES ({placeholders})", rows)
            self.source = name

        return SimpleNamespace(createOrReplaceTempView=create)

    def sql(self, statement, args=None):
        sql = statement.replace("`c`.`s`.", "")
        if sql.startswith("MERGE"):
            self.merges.append(sql)
            assert "WHEN NOT MATCHED THEN INSERT" in sql and "WHEN MATCHED" not in sql
            assert "t.receipt_id = s.receipt_id" in sql
            self.db.execute(f"INSERT INTO operation_receipts SELECT s.*, CURRENT_TIMESTAMP FROM {self.source} s "
                            "WHERE s.receipt_kind != ? AND NOT EXISTS (SELECT 1 FROM operation_receipts t "
                            "WHERE t.receipt_id = s.receipt_id)", (self.lose or "",))
            return
        assert sql.startswith("SELECT") and " LIMIT " in sql
        self.selects.append(sql)
        data = self.db.execute(sql, args or []).fetchall()
        if self.truncate:
            data = data[:-1]
        return SimpleNamespace(collect=lambda: [SimpleNamespace(asDict=lambda r=r: dict(r)) for r in data])

    def rows(self):
        return [dict(row) for row in self.db.execute("SELECT * FROM operation_receipts")]

    def read(self, stage="convert", identity=TAIL):
        return receipts.read_outcome(self, "c", "s", identity, stage)


def item(name=TABLE, outcome="SUCCEEDED", **kwargs):
    return dict({"key": name, "full_name": name, "operation_id": "op", "conversion_cycle_id": name + "-cycle",
                 "outcome": outcome}, **kwargs)


def single(spark, stage="convert", targets=(TABLE,), identity=None):
    # Even one wave runs inside a for_each; only 05 and 05b have single tasks.
    if stage == "convert":
        identity = identity or EXEC
        child = receipts.wave("p", "w")
        selector = dict(SELECTOR, repair_count=identity["repair_count"], execution_count=identity["execution_count"],
                        task_run_id="40" if identity["repair_count"] == "0" else "70")
        receipts.expect(spark, "c", "s", selector, stage, [child])
        return receipts.begin(spark, "c", "s", identity, stage, child, list(targets))
    if identity is None:
        identity = dict(EXEC, task_key="validate") if stage == "validate" else UNFREEZE
    return receipts.begin(spark, "c", "s", identity, stage, "single", list(targets), single=True)


def assert_seal(spark, expected, identity, stage="convert"):
    rows = spark.rows()
    run, = [r for r in rows if r["receipt_kind"] == "RUN"]
    body = [r for r in rows if r["receipt_kind"] != "RUN"]
    content = [{k: v for k, v in r.items() if k != "recorded_at"} for r in body]

    def digest(value):
        return sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    receipt_id = digest([*(identity[k] for k in receipts.IDENTITY_FIELDS), stage, "RUN", None, None, len(body)])
    assert run == dict(dict.fromkeys(receipts.RECEIPT_COLUMN_NAMES), **identity, receipt_id=receipt_id,
                       stage=stage, receipt_kind="RUN", check_num=len(body), outcome=expected,
                       evidence_digest=digest([expected, sorted(content, key=lambda r: r["receipt_id"])]),
                       recorded_at=run["recorded_at"])
    assert run["recorded_at"] is not None
    assert receipts.aggregate(body, TAIL, stage) == receipts.aggregate(rows[::-1], TAIL, stage) == expected
    assert spark.read(stage) == expected


def test_no_evidence_is_not_an_empty_selector_or_an_explicit_empty_worker():
    spark = Spark()
    assert spark.read() == "UNKNOWN"
    assert receipts.aggregate([], None, "convert") == "UNKNOWN"
    with pytest.raises(ValueError):
        receipts.begin(spark, "c", "s", None, "validate", "single", [], single=True)
    assert not spark.merges
    receipts.expect(spark, "c", "s", SELECTOR, "convert", [])
    assert spark.read() == "NO_OP"
    assert_seal(spark, "NO_OP", SELECTOR)
    receipts.expect(spark, "c", "s", SELECTOR, "convert", [])
    assert len(spark.rows()) == 2
    assert spark.read(identity=None) == "UNKNOWN"
    spark = Spark()
    handle = single(spark, targets=[])
    assert spark.read() == "UNKNOWN"  # cancelled after STARTED
    assert handle.complete([]) == "NO_OP"
    assert spark.read() == "NO_OP"
    assert_seal(spark, "NO_OP", SELECTOR)


def test_exact_children_with_missing_then_refused_worker():
    spark = Spark()
    a, b = [receipts.wave("p", name) for name in ("a", "b")]
    receipts.expect(spark, "c", "s", SELECTOR, "convert", [b, a])
    receipts.expect(spark, "c", "s", SELECTOR, "convert", [a, b])
    assert len(spark.rows()) == 1
    assert json.loads(spark.rows()[0]["keys_json"]) == [a, b]
    first = receipts.begin(spark, "c", "s", EXEC, "convert", a, [TABLE])
    spark.selects.clear()
    assert first.complete([item()]) == "SUCCEEDED"
    assert not any(r["receipt_kind"] == "RUN" for r in spark.rows())
    assert not any("detail" in s and "JOIN" not in s for s in spark.selects)
    assert spark.read() == "UNKNOWN"
    name = "cat.two.t"
    second = receipts.begin(spark, "c", "s", dict(EXEC, task_run_id="42"), "convert", b, [name])
    assert second.complete([item(name, "REFUSED", operation_id=None, conversion_cycle_id=None,
                                 reason="preflight")]) == "REFUSED"
    assert spark.read() == "PARTIAL"
    assert receipts.aggregate(spark.rows()[::-1], TAIL, "convert") == "PARTIAL"
    assert_seal(spark, "PARTIAL", SELECTOR)


@pytest.mark.parametrize("worker", [
    dict(EXEC, task_run_id=SELECTOR["task_run_id"]), dict(EXEC, task_key="convert_waves"),
    dict(EXEC, task_key="select_waves"), dict(EXEC, task_key="check_outcome"), VALIDATE_SCHEMA,
])
def test_wrong_fanout_identity_rejected_before_start_and_on_independent_read(worker):
    spark = Spark()
    child = receipts.wave("p", "w")
    receipts.expect(spark, "c", "s", SELECTOR, "convert", [child])
    # Rebuild all IDs and the child digest so a stale hash cannot mask a role error.
    start = receipts._row(worker, "convert", "STARTED", child, keys_json="[]")
    _, _, complete = receipts._terminal(start, [], {})
    rows = spark.rows() + [dict(r, recorded_at="now") for r in (start, complete)]
    assert receipts.aggregate(rows, TAIL, "convert") == "UNKNOWN"
    with pytest.raises(ValueError):
        receipts.begin(spark, "c", "s", worker, "convert", child, [])
    assert len(spark.rows()) == 1


@pytest.mark.parametrize("identity,stage,children", [
    (SELECTOR, "validate", []), (TAIL, "convert", []), (EXEC, "convert", []),
    (SELECTOR, "convert", ["single"]), (BATCH, "validate", ["single"]),
    (UNFREEZE, "unfreeze", []), (UNFREEZE, "unfreeze", [receipts.wave("p", "w")]),
    (dict(EXEC, task_key="validate"), "unfreeze", ["single"]),
])
def test_selector_must_match_the_production_stage_and_shape(identity, stage, children):
    spark = Spark()
    with pytest.raises(ValueError):
        receipts.expect(spark, "c", "s", identity, stage, children)
    assert not spark.merges


@pytest.mark.parametrize("reader", [
    dict(TAIL, task_run_id=EXEC["task_run_id"]), dict(TAIL, task_run_id=SELECTOR["task_run_id"]),
    dict(EXEC, execution_count="2"), dict(SELECTOR, task_run_id="48"), dict(TAIL, task_key="other"),
])
def test_consistent_seal_does_not_override_a_conflicting_reader_identity(reader):
    spark = Spark()
    single(spark).complete([item()])
    assert spark.read() == "SUCCEEDED"
    assert receipts.aggregate(spark.rows(), reader, "convert") == "UNKNOWN"
    assert spark.read(identity=reader) == "UNKNOWN"


def test_single_and_empty_selection_still_need_an_independent_checker():
    spark = Spark()
    single(spark, "validate", targets=[]).complete([])
    receipts.expect(spark, "c", "s", BATCH, "convert", [])
    for stage, selector in [("validate", dict(EXEC, task_key="validate")), ("convert", BATCH)]:
        assert spark.read(stage) == "NO_OP"
        assert spark.read(stage, selector) == "UNKNOWN"
        assert spark.read(stage, dict(TAIL, task_run_id=selector["task_run_id"])) == "UNKNOWN"


def test_one_task_run_id_cannot_certify_two_different_iterations():
    spark = Spark()
    children = [receipts.wave("p", name) for name in ("a", "b")]
    receipts.expect(spark, "c", "s", SELECTOR, "convert", children)
    for count, child in enumerate(children, 1):
        worker = dict(EXEC, execution_count=str(count))
        receipts.begin(spark, "c", "s", worker, "convert", child, []).complete([])
    assert not any(r["receipt_kind"] == "RUN" for r in spark.rows())
    assert receipts.aggregate(spark.rows(), TAIL, "convert") == "UNKNOWN"


def test_body_only_digest_is_no_longer_valid():
    spark = Spark()
    single(spark).complete([item()])
    body = [{k: r[k] for k in receipts.RECEIPT_COLUMN_NAMES if k != "recorded_at"}
            for r in spark.rows() if r["receipt_kind"] != "RUN"]
    old = receipts._digest(sorted(body, key=lambda r: r["receipt_id"]))
    spark.db.execute("UPDATE operation_receipts SET evidence_digest=? WHERE receipt_kind='RUN'", (old,))
    assert spark.read() == "UNKNOWN"


@pytest.mark.parametrize("outcomes,expected", [
    (["REFUSED", "FAILED"], "FAILED"), (["UNKNOWN", "FAILED"], "UNKNOWN"),
    (["REFUSED", "NO_OP"], "REFUSED"), (["PARTIAL", "REFUSED"], "PARTIAL"),
    (["SUCCEEDED", "FAILED"], "PARTIAL"),
])
def test_run_seals_the_verified_negative_outcome_including_explicit_unknown(outcomes, expected):
    spark = Spark()
    names = ["cat.sch.é", "cat.sch.二"]
    items = [item(name, outcome, reason="∆\n\"quoted\"") for name, outcome in zip(names, outcomes)]
    assert single(spark, targets=names).complete(items) == expected
    assert_seal(spark, expected, SELECTOR)


def test_two_last_publishers_compute_one_identical_run(monkeypatch):
    spark = Spark()
    a, b = [receipts.wave("p", name) for name in ("a", "b")]
    receipts.expect(spark, "c", "s", SELECTOR, "convert", [a, b])
    first = receipts.begin(spark, "c", "s", EXEC, "convert", a, [TABLE])
    second = receipts.begin(spark, "c", "s", dict(EXEC, task_run_id="42"), "convert", b, [])
    insert, contenders = receipts._insert, []

    def interleave(db, table, rows):
        if rows and rows[0]["receipt_kind"] == "RUN":
            contenders.append(rows[0])
            if len(contenders) == 1:
                first.complete([item()])
        insert(db, table, rows)

    first.complete([item()])
    monkeypatch.setattr(receipts, "_insert", interleave)
    second.complete([])
    assert len(contenders) == 2 and contenders[0] == contenders[1]
    assert_seal(spark, "SUCCEEDED", SELECTOR)


def test_lost_seal_fails_the_read_only_leaf_without_replaying_work():
    spark = Spark()
    handle = single(spark)
    spark.lose = "RUN"
    with pytest.raises(ValueError, match="readback"):
        handle.complete([item()])
    before = spark.merges.copy()
    assert receipts.aggregate(spark.rows(), TAIL, "convert") == "SUCCEEDED"
    assert spark.read() == "UNKNOWN"
    assert spark.merges == before


def test_seal_counts_towards_the_read_bound(monkeypatch):
    spark = Spark()
    monkeypatch.setattr(receipts, "MAX_ROWS", 5)
    single(spark).complete([item()])
    assert len(spark.rows()) == 5
    assert_seal(spark, "SUCCEEDED", SELECTOR)
    monkeypatch.setattr(receipts, "MAX_ROWS", 4)
    assert spark.read() == "UNKNOWN"
    too_large = Spark()
    with pytest.raises(ValueError):
        single(too_large)
    assert [r["receipt_kind"] for r in too_large.rows()] == ["EXPECTED"]
    with pytest.raises(ValueError):
        single(too_large, "validate")
    assert len(too_large.merges) == 1


@pytest.mark.parametrize("change", [
    "outcome='FAILED'", "task_run_id='43'", "child_key='other'", "check_num=7",
    "evidence_digest=NULL", "receipt_id='not-an-id'", "reason='extra'", "recorded_at=NULL",
])
def test_corrupted_run_fails_closed_even_with_complete_body(change):
    spark = Spark()
    single(spark).complete([item()])
    spark.db.execute(f"UPDATE operation_receipts SET {change} WHERE receipt_kind='RUN'")
    assert spark.read() == "UNKNOWN"
    assert receipts.aggregate(spark.rows(), TAIL, "convert") == "UNKNOWN"


def test_inconsistent_body_is_never_sealed_as_an_explicit_unknown():
    spark = Spark()
    a, b = [receipts.wave("p", name) for name in ("a", "b")]
    receipts.expect(spark, "c", "s", SELECTOR, "convert", [a, b])
    receipts.begin(spark, "c", "s", EXEC, "convert", a, [TABLE]).complete([item()])
    spark.db.execute("UPDATE operation_receipts SET outcome='FAILED' WHERE receipt_kind='RESULT'")
    receipts.begin(spark, "c", "s", dict(EXEC, task_run_id="42"), "convert", b, []).complete([])
    assert not any(r["receipt_kind"] == "RUN" for r in spark.rows())
    assert spark.read() == "UNKNOWN"


def test_same_attempt_cannot_change_targets_results_or_selector():
    spark = Spark()
    handle = single(spark)
    assert handle.complete([item()]) == "SUCCEEDED"
    before = spark.rows()
    assert handle.complete([item()]) == "SUCCEEDED"
    with pytest.raises(ValueError):
        receipts.expect(spark, "c", "s", SELECTOR, "convert", [])
    with pytest.raises(ValueError):
        single(spark, targets=[])
    with pytest.raises(ValueError):
        handle.complete([item(outcome="FAILED")])
    assert spark.rows() == before
    assert spark.read() == "SUCCEEDED"


@pytest.mark.parametrize("bad", [
    [], [item(), item()], [item("cat.sch.other")], [item(full_name="other")],
    [item(operation_id="")], [item(conversion_cycle_id=None)], [item(outcome="SUCCESS")],
])
def test_invalid_completion_cannot_publish_any_result(bad):
    spark = Spark()
    handle = single(spark)
    with pytest.raises(ValueError):
        handle.complete(bad)
    assert [r["receipt_kind"] for r in spark.rows()] == ["EXPECTED", "STARTED"]


def test_undeclared_child_duplicate_keys_and_missing_selector_are_rejected():
    spark = Spark()
    child = receipts.wave("p", "a")
    with pytest.raises(ValueError):
        receipts.begin(spark, "c", "s", EXEC, "convert", child, [])
    with pytest.raises(ValueError):
        receipts.expect(spark, "c", "s", SELECTOR, "convert", [child, child])
    receipts.expect(spark, "c", "s", SELECTOR, "convert", [child])
    with pytest.raises(ValueError):
        receipts.begin(spark, "c", "s", EXEC, "convert", receipts.wave("p", "b"), [])
    with pytest.raises(ValueError):
        receipts.begin(spark, "c", "s", EXEC, "convert", child, [TABLE, TABLE])
    assert len(spark.rows()) == 1


def test_failed_readback_does_not_publish_completion_or_replay():
    spark = Spark()
    handle = single(spark)
    spark.lose = "RESULT"
    with pytest.raises(ValueError):
        handle.complete([item()])
    assert len(spark.merges) == 3
    assert spark.read() == "UNKNOWN"
    assert not any(row["receipt_kind"] == "COMPLETE" for row in spark.rows())


def test_duplicate_legacy_corrupted_and_truncated_reads_are_unknown(monkeypatch):
    spark = Spark()
    single(spark).complete([item()])
    rows = spark.rows()
    assert receipts.aggregate(rows, TAIL, "convert") == "SUCCEEDED"
    for i, row in enumerate(rows):
        remainder = rows[:i] + rows[i+1:]
        assert receipts.aggregate(remainder, TAIL, "convert", require_run=True) == "UNKNOWN"
        expected = "SUCCEEDED" if row["receipt_kind"] == "RUN" else "UNKNOWN"
        assert receipts.aggregate(remainder, TAIL, "convert") == expected
        assert receipts.aggregate(rows + [row], TAIL, "convert") == "UNKNOWN"
        for changes in ({"task_run_id": None}, {"repair_count": "1"}, {"receipt_id": "stale"},
                        {"outcome": "FAILED"}, {"conversion_cycle_id": "other"}):
            changed = rows[:i] + [dict(row, **changes)] + rows[i+1:]
            assert receipts.aggregate(changed, TAIL, "convert") == "UNKNOWN"
    assert receipts.aggregate(rows, TAIL, "convert", truncated=True) == "UNKNOWN"
    for key in receipts.RUN_FIELDS:
        assert spark.read(identity=dict(TAIL, **{key: "888"})) == "UNKNOWN"
    assert spark.read("validate") == "UNKNOWN"
    with monkeypatch.context() as m:
        m.setattr(receipts, "MAX_ROWS", len(rows) - 1)
        assert spark.read() == "UNKNOWN"
    spark.db.execute("INSERT INTO operation_receipts SELECT * FROM operation_receipts LIMIT 1")
    spark.truncate = True  # a full-looking prefix with a clipped duplicate
    assert spark.read() == "UNKNOWN"
    spark.truncate = False
    assert spark.read() == "UNKNOWN"
    with pytest.raises(ValueError):
        receipts.expect(spark, "c", "s", SELECTOR, "convert", [receipts.wave("p", "w")])


def test_repairs_do_not_borrow_or_replace_a_previous_attempt():
    spark = Spark()
    single(spark).complete([item(outcome="FAILED")])
    before = spark.rows()
    repair = dict(EXEC, repair_count="1", execution_count="2", task_run_id="71")
    checker = dict(TAIL, repair_count="1", execution_count="2", task_run_id="79")
    assert spark.read(identity=checker) == "UNKNOWN"
    single(spark, identity=repair).complete([item()])
    assert spark.read(identity=checker) == "SUCCEEDED"
    assert spark.read() == "FAILED"
    assert spark.rows()[:len(before)] == before


def checks(*, rowcount="PASS"):
    names = ("type", "integrity", "rowcount", "readability", "history_retained",
             "predictive_optimization", "streaming_restart", "compatibility_mode")
    return [dict(check_num=i, check_name=name, status={3: rowcount, 7: "WARN"}.get(i, "PASS"),
                 detail="unverified restart" if i == 7 else "observed")
            for i, name in enumerate(names, 1)]


@pytest.mark.parametrize("case_id", ["O01", "O02"])
def test_shared_operation_decisions(case_id):
    cases = json.loads((Path(__file__).parent / "fixtures/hardening_cases.json").read_text())
    case, = [c for c in cases if c["id"] == case_id]
    inputs = case["inputs"]
    spark = Spark()
    if case_id == "O01":
        names = [TABLE, "cat.sch.u"]
        single(spark, targets=names).complete([item(name, status) for name, status in zip(names, inputs["results"])])
        assert spark.read() == case["decision"] == "PARTIAL"
    else:
        failed = checks(rowcount=vd.rowcount_status(*inputs["rows"])[0])
        assert vd.finalize_validation(failed) == ("CONVERTED", True)
        single(spark, "validate").complete([item(outcome="FAILED", checks=failed)])
        assert spark.read("validate") == case["decision"] == "FAILED"
        warning = vd.streaming_restart_status(inputs["restarts"])[0]
        assert warning == "WARN"
        assert vd.finalize_validation([{"status": warning}]) == ("VALIDATED", False)
        assert spark.read("unfreeze") == "UNKNOWN"


def test_validation_warn_is_not_restart_proof_and_failed_check_is_not_success():
    spark = Spark()
    child = receipts.schema("cat", "sch")
    receipts.expect(spark, "c", "s", BATCH, "validate", [child])
    handle = receipts.begin(spark, "c", "s", VALIDATE_SCHEMA, "validate", child, [TABLE])
    assert handle.complete([item(checks=checks()[::-1])]) == "SUCCEEDED"
    assert spark.read("validate") == "SUCCEEDED"
    assert_seal(spark, "SUCCEEDED", BATCH, "validate")
    assert spark.read("unfreeze") == "UNKNOWN"
    before = spark.rows()
    written = [r for r in before if r["receipt_kind"] == "CHECK"]
    assert len(written) == 8
    assert all(r["operation_id"] == "op" and r["conversion_cycle_id"] == TABLE + "-cycle" for r in written)
    assert any(r["check_num"] == 7 and r["status"] == "WARN" and r["detail"] == "unverified restart"
               for r in written)
    assert handle.complete([item(checks=checks())]) == "SUCCEEDED"
    assert spark.rows() == before
    assert receipts.aggregate([r for r in before if r["check_num"] != 3], TAIL, "validate") == "UNKNOWN"
    mixed = [dict(r, conversion_cycle_id="other") if r["check_num"] == 3 else r for r in before]
    assert receipts.aggregate(mixed, TAIL, "validate") == "UNKNOWN"

    retry = dict(VALIDATE_SCHEMA, task_run_id="60", execution_count="2")
    second = receipts.begin(spark, "c", "s", retry, "validate", child, [TABLE])
    assert second.complete([item(outcome="FAILED", operation_id="retry", checks=checks(rowcount="FAIL"))]) == "FAILED"
    assert spark.rows()[:len(before)] == before
    assert len({r["receipt_id"] for r in spark.rows()}) == len(spark.rows())
    assert spark.read("validate") == "UNKNOWN"  # same repair, ambiguous task attempts
    second_only = [r for r in spark.rows() if r["task_run_id"] != "41"]
    assert receipts.aggregate(second_only, TAIL, "validate") == "UNKNOWN"  # old seal cannot certify retry
    second_body = [r for r in second_only if r["receipt_kind"] != "RUN"]
    assert receipts.aggregate(second_body, TAIL, "validate") == "FAILED"


@pytest.mark.parametrize("bad", [
    [], checks()[:-1], checks() + [checks()[0]], checks(rowcount="FAIL"),
    [dict(checks()[0], check_name="unknown"), *checks()[1:]],
    [dict(checks()[0], check_num=True), *checks()[1:]],
    [dict(checks()[0], status="SKIP"), *checks()[1:]],
    [dict(checks()[0], full_name="another.table"), *checks()[1:]],
])
def test_successful_validation_requires_the_exact_nonfailing_set(bad):
    spark = Spark()
    handle = single(spark, stage="validate")
    with pytest.raises(ValueError):
        handle.complete([item(checks=bad)])
    assert spark.read("validate") == "UNKNOWN"


def test_schema_fanout_rejects_a_table_from_another_schema():
    spark = Spark()
    child = receipts.schema("cat", "other")
    receipts.expect(spark, "c", "s", BATCH, "validate", [child])
    with pytest.raises(ValueError):
        receipts.begin(spark, "c", "s", VALIDATE_SCHEMA, "validate", child, [TABLE])


def test_partial_check_persistence_and_changed_fact_cannot_be_certified():
    spark = Spark()
    handle = single(spark, stage="validate")
    spark.lose = "CHECK"
    with pytest.raises(ValueError):
        handle.complete([item(checks=checks())])
    assert spark.read("validate") == "UNKNOWN"
    assert not any(r["receipt_kind"] == "COMPLETE" for r in spark.rows())
    spark.lose = None
    handle.complete([item(checks=checks())])
    before = spark.rows()
    altered = checks()
    altered[0]["detail"] = "substituted"
    with pytest.raises(ValueError):
        handle.complete([item(checks=altered)])
    assert spark.rows() == before


def ledger(*, schema=False, abort=False, **changes):
    binding = {"conversion_cycle_id": "cycle", "uc_table_id": "uc", "operation_id": "convert"}
    key = changes.get("ledger_key", "DISABLE_PO|cat.sch|-" if schema else "STOP_STREAM_JOB|cat.sch.t|22")
    row = dict(catalog="cat", schema="sch", full_name=None if schema else TABLE,
               op_kind="DISABLE_PO" if schema else "STOP_STREAM_JOB", scope="SCHEMA" if schema else "TABLE",
               ledger_key=key,
               resource_key='["PO","cat","sch"]' if schema else '["11","JOB","22"]',
               operation_id="freeze", restore_operation_id="restore", status="UNFROZEN", dry_run=False,
               target_kind="NONE" if schema else "JOB", target_id=None if schema else "22",
               restore_started_at=100, restore_verified_at=110, restart_id=None if schema else "run",
               evidence=json.dumps({"conversion_cycles": {} if abort else {TABLE: binding},
                                    "ledger_key": key, "workspace_id": "11", "restore_job_run_id": "30"}))
    return dict(row, **changes)


def with_ledger(*rows):
    spark = Spark()
    spark.db.create_function("unix_micros", 1, lambda t: t)
    spark.db.execute("CREATE TABLE freeze_ledger (" + ", ".join(ledger()) + ")")
    for row in rows:
        spark.db.execute("INSERT INTO freeze_ledger VALUES (" + ", ".join("?" for _ in row) + ")",
                         list(row.values()))
    return spark


def restore_item(row, **changes):
    bindings = json.loads(row["evidence"])["conversion_cycles"]
    result = item(key=row["ledger_key"], full_name=row["full_name"], target_id=row["target_id"],
                  operation_id=row["restore_operation_id"], conversion_cycles=bindings,
                  conversion_cycle_id=bindings.get(row["full_name"], {}).get("conversion_cycle_id"),
                  restart_id=row["restart_id"])
    return dict(result, **changes)


@pytest.mark.parametrize("field", ["conversion_cycles", "restart_id"])
@pytest.mark.parametrize("schema", [False, True])
def test_missing_worker_proof_is_not_filled_from_later_ledger(field, schema):
    row = ledger(schema=schema)
    spark = with_ledger(row)
    handle = single(spark, "unfreeze", [row["ledger_key"]])
    result = restore_item(row)
    del result[field]
    with pytest.raises(ValueError, match="Operation receipts"):
        handle.complete([result])
    assert spark.read("unfreeze") == "UNKNOWN"
    assert len(spark.rows()) == 2


@pytest.mark.parametrize("schema,abort", [(True, False), (False, True), (False, False)])
def test_success_links_verified_ledger_including_schema_and_preconversion_abort(schema, abort):
    lr = ledger(schema=schema, abort=abort)
    spark = with_ledger(lr)
    handle = single(spark, "unfreeze", [lr["ledger_key"]])
    result = restore_item(lr)
    assert result["conversion_cycle_id"] == (None if abort or schema else "cycle")
    assert handle.complete([result]) == "SUCCEEDED"
    assert_seal(spark, "SUCCEEDED", UNFREEZE, "unfreeze")
    rows = spark.rows()
    verification, = [row for row in rows if row["receipt_kind"] == "VERIFICATION"]
    assert verification["target_key"] == lr["ledger_key"]
    assert verification["operation_id"] == "restore"
    assert verification["target_id"] == lr["target_id"]
    detail = json.loads(verification["detail"])
    assert detail["restore_verified_at_us"] == 110
    assert detail["restart_id"] == lr["restart_id"]
    assert detail["conversion_cycles"] == json.loads(lr["evidence"])["conversion_cycles"]
    spark.db.execute("UPDATE freeze_ledger SET restore_operation_id = 'later'")
    assert spark.read("unfreeze") == "SUCCEEDED"  # history is independent of today's ledger
    assert receipts.aggregate([r for r in rows if r != verification], TAIL, "unfreeze") == "UNKNOWN"


@pytest.mark.parametrize("rows", [
    [], [ledger(), ledger()], [ledger(status="RESTORE_PENDING")], [ledger(restore_verified_at=None)],
    [ledger(restore_verified_at=90)], [ledger(dry_run=True)], [ledger(restore_operation_id="old")],
    [ledger(resource_key='["12","JOB","22"]')], [ledger(target_id="23")], [ledger(restart_id=None)],
    [ledger(evidence="{}")], [ledger(abort=True)],
])
def test_unfreeze_never_invents_proof_for_a_missing_or_conflicting_restore(rows):
    spark = with_ledger(*rows)
    key = ledger()["ledger_key"]
    handle = single(spark, "unfreeze", [key])
    with pytest.raises(ValueError):
        handle.complete([restore_item(ledger())])
    assert spark.read("unfreeze") == "UNKNOWN"
    assert len(spark.rows()) == 2


def test_preclaim_refusal_does_not_need_ledger_or_cycle():
    spark = Spark()
    key = ledger()["ledger_key"]
    handle = single(spark, "unfreeze", [key])
    result = item(key=key, operation_id=None, conversion_cycle_id=None, outcome="REFUSED")
    assert handle.complete([result]) == "REFUSED"
    assert spark.read("unfreeze") == "REFUSED"


@pytest.mark.parametrize("change", [dict(ledger_key="other"), dict(workspace_id="12"), dict(restore_job_run_id=None)])
def test_schema_po_without_a_matching_worker_is_not_proof(change):
    row = ledger(schema=True)
    row["evidence"] = json.dumps(dict(json.loads(row["evidence"]), **change))
    handle = single(with_ledger(row), "unfreeze", [row["ledger_key"]])
    with pytest.raises(ValueError):
        handle.complete([restore_item(ledger(schema=True), full_name="cat.sch")])


def test_optional_target_id_is_recovered_only_from_the_matching_ledger():
    row = ledger()
    spark = with_ledger(row)
    handle = single(spark, "unfreeze", [row["ledger_key"]])
    result = restore_item(row)
    del result["target_id"]
    handle.complete([result])
    assert spark.read("unfreeze") == "SUCCEEDED"
    assert [r["target_id"] for r in spark.rows() if r["receipt_kind"] == "RESULT"] == ["22"]


def test_failing_checks_cannot_be_disguised_as_no_work():
    spark = Spark()
    with pytest.raises(ValueError):
        single(spark, "validate").complete([item(outcome="NO_OP", checks=checks(rowcount="FAIL"))])
    assert spark.read("validate") == "UNKNOWN"


def test_later_checks_cannot_pollute_a_sealed_attempt():
    spark = Spark()
    handle = single(spark, "validate")
    assert handle.complete([item(outcome="FAILED")]) == "FAILED"
    before = spark.rows()
    with pytest.raises(ValueError):
        handle.complete([item(outcome="FAILED", checks=checks(rowcount="FAIL"))])
    assert spark.rows() == before
    assert spark.read("validate") == "FAILED"


def test_readback_must_not_ignore_a_clipped_duplicate():
    spark = Spark()
    receipts.expect(spark, "c", "s", SELECTOR, "convert", [])
    spark.db.execute("INSERT INTO operation_receipts SELECT * FROM operation_receipts")
    spark.truncate = True
    with pytest.raises(ValueError):
        receipts.expect(spark, "c", "s", SELECTOR, "convert", [])


def test_single_worker_cannot_use_another_attempts_selection():
    spark = Spark()
    single(spark, "validate").complete([item(checks=checks())])
    other = Spark()
    single(other, "validate", identity=dict(EXEC, task_key="validate", task_run_id="99")).complete(
        [item(checks=checks())])
    mixed = spark.rows()[:1] + other.rows()[1:]
    assert receipts.aggregate(mixed, TAIL, "validate") == "UNKNOWN"
    assert receipts.aggregate(mixed[:-1], TAIL, "validate") == "UNKNOWN"


def test_two_verifications_for_different_cycles_of_one_table_are_not_success():
    stream = ledger()
    writer = ledger(op_kind="PAUSE_WRITER_JOB", ledger_key="PAUSE_WRITER_JOB|cat.sch.t|23",
                    resource_key='["11","JOB","23"]', target_id="23", restart_id=None,
                    restore_operation_id="other")
    writer["evidence"] = writer["evidence"].replace('"cycle"', '"later"')
    spark = with_ledger(stream, writer)
    handle = single(spark, "unfreeze", [stream["ledger_key"], writer["ledger_key"]])
    with pytest.raises(ValueError):
        handle.complete([restore_item(stream), restore_item(writer)])
    assert spark.read("unfreeze") == "UNKNOWN"


def test_explicit_reconciliation_remains_distinct_from_empty_selection():
    spark = Spark()
    result = item(outcome="NO_OP", operation_id=None, conversion_cycle_id=None, reason="reconciled only")
    assert single(spark).complete([result]) == "NO_OP"
    row, = [r for r in spark.rows() if r["receipt_kind"] == "RESULT"]
    assert row["reason"] == "reconciled only" and row["full_name"] == TABLE
    assert spark.read() == "NO_OP"
