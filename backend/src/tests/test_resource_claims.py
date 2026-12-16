"""Physical workload exclusion, exercised without a Spark session."""

import json
from pathlib import Path
import re
import sqlite3
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from migration import executor as ex
from migration import resource_claims as rc
from migration.resource_claims import resource_key


def _op(kind="FREEZE_COMPACTION", target="JOB", target_id="12", **fields):
    action = dict(action_kind=kind, target_kind=target, target_id=target_id, scope="TABLE",
                  catalog="c", schema="s", full_name="c.s.t")
    op = ex.freeze_op_for_action({**action, **fields})
    assert op is not None
    return op


def _po(schema="s"):
    return _op(target="NONE", target_id=None, scope="SCHEMA", schema=schema, full_name=None)


def test_shared_job_across_roles_but_not_workspaces_or_pipelines():
    ops = [_op(), _op("STOP_STREAM", target_id=12), _op("STOP_WRITER_JOB", full_name="c.s.u")]
    assert len({op["ledger_key"] for op in ops}) == 3
    assert {resource_key(op, 7) for op in ops} == {'["7","JOB","12"]'}
    assert resource_key(ops[0], "8") == '["8","JOB","12"]'
    assert resource_key(_op("STOP_STREAM", "PIPELINE"), "7") == '["7","PIPELINE","12"]'
    assert resource_key(_op("STOP_STREAM", "PIPELINE", "pipeline-id"), 7) == (
        '["7","PIPELINE","pipeline-id"]')


def test_po_belongs_to_the_schema_in_the_estate_not_to_a_workspace():
    assert resource_key(_po('ét"é'), 7) == resource_key(_po('ét"é'), None) == '["PO","c","ét\\"é"]'
    assert resource_key(_po("a"), 7) != resource_key(_po("b"), 7)


@pytest.mark.parametrize("bad", [None, "", " ", 0, -1, "007", "7 ", "+7", "unknown", True, 1.5])
def test_workspace_and_job_ids_cannot_alias(bad):
    for op, workspace in ((_op(), bad), (_op("STOP_STREAM", "PIPELINE"), bad),
                          ({**_op(), "target_id": bad}, 7)):
        with pytest.raises(ValueError):
            resource_key(op, workspace)


@pytest.mark.parametrize("op", [
    None, {}, {**_op(), "op_kind": "RESUME_JOB"}, {**_op(), "scope": "SCHEMA"},
    {**_op(), "target_kind": "PIPELINE"}, {**_op("STOP_STREAM", "PIPELINE"), "target_kind": "JOB"},
    {**_op("STOP_STREAM", "PIPELINE"), "target_id": " "}, {**_po(), "target_kind": "JOB"},
    {**_po(), "scope": "TABLE"}, {**_po(), "target_id": 12}, _po(""), {**_po(), "catalog": None},
])
def test_incomplete_or_inconsistent_identity_cannot_be_claimed(op):
    with pytest.raises(ValueError):
        resource_key(op, 7)


KEY = resource_key(_op(), 7)


class Result:
    def __init__(self, rows=()):
        self.rows = rows

    def collect(self):
        return self.rows


class LocalSQL:
    """Run the generated predicates, assignments and insert via SQLite.

    Adapt the two MERGE clauses to one transaction, not two driver writes. Hooks
    interleave workers at statement boundaries; this is not a Delta isolation test.
    """

    def __init__(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.create_function("from_json", 2, lambda value, schema: value)
        self.db.create_function("raise_error", 1, pytest.fail)
        self.before = self.after = None
        self.writes = []
        rc.ensure_resource_claims_table(self, "c", "s")

    def sql(self, statement, args=None):
        sql = " ".join(statement.split()).replace("`c`.`s`.`migration_resource_claims`", "claims")
        sql = sql.replace("<=>", "IS")
        if sql.startswith("CREATE TABLE IF NOT EXISTS claims"):
            select = re.sub(r"CAST\(array\(\) AS ARRAY<[^)]+>\)", "'[]'", sql.split(" AS SELECT ")[1])
            self.db.execute("CREATE TABLE IF NOT EXISTS claims AS SELECT " + select)
            return Result()
        if sql.startswith("SELECT"):
            rows = [dict(r) for r in self.db.execute(sql, args)]
            for row in rows:
                for key in ("ledger_keys", "pins"):
                    if row[key] is not None:
                        row[key] = json.loads(row[key])
            return Result(rows)

        self.writes.append(sql)
        if self.before:
            hook, self.before = self.before, None
            hook()
        with self.db:
            if sql.startswith("MERGE INTO claims AS t"):
                source, rest = sql.split(" USING (")[1].split(") AS s ON ")
                on, rest = rest.split(" WHEN MATCHED AND ")
                matched, rest = rest.split(" THEN UPDATE SET ")
                updates, rest = rest.split(" WHEN NOT MATCHED THEN INSERT ")
                names, values = rest.split(" VALUES ")
                self.db.execute(f"UPDATE claims AS t SET {updates} FROM ({source}) AS s "
                                f"WHERE {on} AND {matched}", args)
                self.db.execute(f"INSERT INTO claims {names} SELECT {values[1:-1]} FROM ({source}) AS s "
                                f"WHERE NOT EXISTS (SELECT 1 FROM claims AS t WHERE {on})", args)
            else:
                assert sql.startswith("UPDATE claims SET ")
                self.db.execute(sql, args)
        if self.after:
            hook, self.after = self.after, None
            hook()
        return Result()  # No row-count metrics: a write must prove its own readback.


@pytest.fixture
def spark():
    sql = LocalSQL()
    yield sql
    sql.db.close()


def store(spark):
    return rc.ResourceStore(spark, "c", "s")


def freeze(spark):
    claims = store(spark)
    return claims.transition(claims.acquire(KEY, "freeze", ["a"]), "FROZEN")


def test_registry_matches_all_persisted_columns(spark):
    columns = spark.db.execute("SELECT * FROM claims").description
    assert tuple(col[0] for col in columns) == rc.RESOURCE_CLAIM_COLUMN_NAMES
    assert set(freeze(spark)) == set(rc.RESOURCE_CLAIM_COLUMN_NAMES)


def test_registration_preserves_each_obligation_and_is_never_reseeded(spark):
    claims = store(spark)
    assert claims.read(KEY) is None
    row = claims.acquire(KEY, "freeze", ["z", "a'\\é"])
    assert row["resource_key"] == KEY and row["operation_id"] == "freeze"
    assert row["ledger_keys"] == ["a'\\é", "z"] and row["pins"] == []
    assert row["status"] == "FREEZE_PENDING" and row["restore_operation_id"] is None
    assert row["revision"] == 1 and row == claims.read(KEY)
    assert len(spark.writes) == 1
    assert spark.db.execute("SELECT revision FROM claims WHERE status='REGISTRAR'").fetchone()[0] == 1
    rc.ensure_resource_claims_table(spark, "c", "s")
    assert store(spark).verify(row) is None
    with pytest.raises(RuntimeError):
        claims.acquire(KEY, "freeze", ["a"])
    assert claims.read(KEY) == row


@pytest.mark.parametrize("owner,obligations", [
    ("", ["a"]), (None, ["a"]), ("op", []), ("op", [""]), ("op", ["a", "a"]), ("op", "one"),
])
def test_invalid_claim_never_writes(spark, owner, obligations):
    with pytest.raises(ValueError):
        store(spark).acquire(KEY, owner, obligations)
    assert not spark.writes


@pytest.mark.parametrize("key", ["", "not-json", "__REGISTRAR__", '["1", "JOB", "12"]',
                                 '["01","JOB","12"]', '["7","OTHER","12"]'])
def test_cannot_claim_the_registrar_or_an_alias(spark, key):
    with pytest.raises(ValueError):
        store(spark).acquire(key, "owner", ["a"])
    assert not spark.writes


@pytest.mark.parametrize("corrupt", ["missing", "duplicate", "owned"])
def test_absent_key_is_never_registered_without_one_registrar(spark, corrupt):
    if corrupt == "missing":
        spark.db.execute("UPDATE claims SET resource_key = 'lost'")
    elif corrupt == "owned":
        spark.db.execute("UPDATE claims SET operation_id = 'unexpected'")
    else:
        spark.db.execute("INSERT INTO claims SELECT * FROM claims")
    with pytest.raises(RuntimeError):
        store(spark).acquire(KEY, "freeze", ["a"])
    assert not spark.writes


@pytest.mark.parametrize("same_owner", [False, True])
def test_two_absent_reads_do_not_grant_two_dispatches(spark, same_owner):
    winners = []
    spark.before = lambda: winners.append(store(spark).acquire(KEY, "first", ["a"]))
    with pytest.raises(RuntimeError):
        store(spark).acquire(KEY, "first" if same_owner else "second", ["a"])
    assert winners == [store(spark).read(KEY)]
    assert spark.db.execute("SELECT count(*) FROM claims").fetchone()[0] == 2


def test_conflict_retry_can_register_disjoint_keys_after_another_commit(spark, monkeypatch):
    from migration import concurrency

    monkeypatch.setattr(concurrency, "retry_backoffs", lambda _: [0])
    second = resource_key(_po(), None)

    def concurrent_registration():
        store(spark).acquire(second, "second", ["b"])
        raise RuntimeError("DELTA_CONCURRENT_WRITE")

    spark.before = concurrent_registration
    first = store(spark).acquire(KEY, "first", ["a"])
    assert store(spark).read(KEY) == first
    assert store(spark).read(second)["operation_id"] == "second"
    assert spark.db.execute("SELECT revision FROM claims WHERE status='REGISTRAR'").fetchone()[0] == 2


def test_reacquisition_cannot_take_over_a_rollback_that_won_the_cas(spark):
    claims = store(spark)
    restoring = claims.transition(freeze(spark), "RESTORE_PENDING", restore_operation_id="forward")
    released = claims.transition(restoring, "UNFROZEN")
    spark.before = lambda: store(spark).transition(released, "RESTORE_PENDING", restore_operation_id="exact")
    with pytest.raises(RuntimeError):
        claims.acquire(KEY, "next", ["b"])
    assert claims.read(KEY)["restore_operation_id"] == "exact"


@pytest.mark.parametrize("status", ["UNFROZEN", "ROLLED_BACK"])
def test_restore_owner_and_reacquisition_never_reuse_a_revision(spark, status):
    claims = store(spark)
    frozen = freeze(spark)
    with pytest.raises(RuntimeError):
        claims.acquire(KEY, "other", ["a"])
    restoring = claims.transition(frozen, "RESTORE_PENDING", restore_operation_id="restore")
    assert restoring["status"] == "RESTORE_PENDING" and restoring["operation_id"] == "freeze"
    assert restoring["restore_operation_id"] == "restore" and restoring["ledger_keys"] == ["a"]
    with pytest.raises(RuntimeError):
        claims.acquire(KEY, "new", ["a"])
    with pytest.raises((ValueError, RuntimeError)):
        claims.transition(restoring, status, restore_operation_id="foreign")
    released = claims.transition(restoring, status)
    assert released["operation_id"] == "freeze" and released["restore_operation_id"] == "restore"
    assert released["revision"] == 4
    with pytest.raises((ValueError, RuntimeError)):
        claims.acquire(KEY, "freeze", ["a"])
    new = claims.acquire(KEY, "new", ["b"])
    assert new["revision"] == 5 and new["ledger_keys"] == ["b"] and new["restore_operation_id"] is None
    assert new["status"] == "FREEZE_PENDING" and new["operation_id"] == "new"
    with pytest.raises(RuntimeError):
        claims.transition(released, "RESTORE_PENDING", restore_operation_id="rollback")
    assert claims.read(KEY) == new


def test_unfrozen_can_only_reopen_for_the_original_cycle_and_exact_rollback(spark):
    claims = store(spark)
    restoring = claims.transition(freeze(spark), "RESTORE_PENDING", restore_operation_id="forward")
    done = claims.transition(restoring, "UNFROZEN")
    with pytest.raises(RuntimeError):
        claims.transition({**done, "operation_id": "new"}, "RESTORE_PENDING", restore_operation_id="exact")
    with pytest.raises((ValueError, RuntimeError)):
        claims.transition(done, "RESTORE_PENDING", restore_operation_id="forward")
    exact = claims.transition(done, "RESTORE_PENDING", restore_operation_id="exact")
    assert exact["operation_id"] == "freeze" and exact["restore_operation_id"] == "exact"
    with pytest.raises((ValueError, RuntimeError)):
        store(spark).transition(exact, "UNFROZEN")
    assert claims.transition(exact, "ROLLED_BACK")["status"] == "ROLLED_BACK"


def test_restore_requires_a_new_id_and_a_verified_freeze(spark):
    claims = store(spark)
    pending = claims.acquire(KEY, "freeze", ["a"])
    for status in ("FREEZE_PENDING", "RESTORE_PENDING", "UNFROZEN", "ROLLED_BACK", "unknown"):
        with pytest.raises((ValueError, RuntimeError)):
            claims.transition(pending, status, restore_operation_id="restore")
    frozen = claims.transition(pending, "FROZEN")
    for operation in (None, "", "freeze"):
        with pytest.raises((ValueError, RuntimeError)):
            claims.transition(frozen, "RESTORE_PENDING", restore_operation_id=operation)
    claims.verify(frozen)


@pytest.mark.parametrize("other_id", ["same", "other"])
def test_even_identical_restore_contenders_have_only_one_winner(spark, other_id):
    frozen = freeze(spark)
    winners = []
    spark.before = lambda: winners.append(
        store(spark).transition(frozen, "RESTORE_PENDING", restore_operation_id=other_id))
    with pytest.raises(RuntimeError):
        store(spark).transition(frozen, "RESTORE_PENDING", restore_operation_id="same")
    assert winners == [store(spark).read(KEY)]


@pytest.mark.parametrize("column,value", [
    ("operation_id", "unrelated"), ("revision", 4), ("status", "FREEZE_PENDING"),
    ("ledger_keys", '["other"]'), ("pins", '[{"token":"work","write_id":"other"}]'),
    ("restore_operation_id", "new"), ("write_id", "another"), ("restore_from", "FROZEN"),
])
def test_delta_predicate_checks_every_field_even_after_the_last_read(spark, column, value):
    claims = store(spark)
    frozen = freeze(spark)
    spark.before = lambda: spark.db.execute(f"UPDATE claims SET {column} = ? WHERE resource_key = ?",
                                            (value, KEY))
    with pytest.raises(RuntimeError):
        claims.transition(frozen, "RESTORE_PENDING", restore_operation_id="restore")
    with pytest.raises(RuntimeError):
        claims.verify(frozen)
    status = spark.db.execute("SELECT status FROM claims WHERE resource_key = ?", (KEY,)).fetchone()[0]
    assert status != "RESTORE_PENDING"


def test_duplicate_rows_block_verification_and_dispatch(spark):
    claims = store(spark)
    frozen = freeze(spark)
    spark.db.execute("INSERT INTO claims SELECT * FROM claims WHERE resource_key = ?", (KEY,))
    with pytest.raises(RuntimeError):
        claims.verify(frozen)
    with pytest.raises(RuntimeError):
        claims.transition(frozen, "RESTORE_PENDING", restore_operation_id="restore")
    assert len(spark.writes) == 2


def test_lost_acknowledgement_retains_an_inspectable_pending_claim(spark):
    def lose_ack():
        raise TimeoutError("lost acknowledgement")

    spark.after = lose_ack
    with pytest.raises(TimeoutError):
        store(spark).acquire(KEY, "freeze", ["a"])
    persisted = store(spark).read(KEY)
    assert persisted["operation_id"] == "freeze" and persisted["status"] == "FREEZE_PENDING"
    with pytest.raises(RuntimeError):
        store(spark).acquire(KEY, "recovery", ["a"])
    assert len(spark.writes) == 1


def _tokens(record):
    return [pin["token"] for pin in record["pins"]]


def test_pins_are_durable_and_restore_needs_a_fresh_unpinned_snapshot(spark):
    claims = store(spark)
    pending = claims.acquire(KEY, "freeze", ["a"])
    with pytest.raises(RuntimeError):
        claims.pin(pending, "work")
    frozen = claims.transition(pending, "FROZEN")
    for bad in ("", None, " "):
        with pytest.raises(ValueError):
            claims.pin(frozen, bad)
    pinned = claims.pin(frozen, "work")
    assert _tokens(pinned) == ["work"] and pinned["revision"] == frozen["revision"] + 1
    with pytest.raises(RuntimeError):
        store(spark).transition(pinned, "RESTORE_PENDING", restore_operation_id="restore")
    with pytest.raises(RuntimeError):
        store(spark).unpin(KEY, "wrong-cycle", "work")
    assert store(spark).read(KEY) == pinned
    store(spark).unpin(KEY, "freeze", "work")
    with pytest.raises(RuntimeError):
        claims.transition(frozen, "RESTORE_PENDING", restore_operation_id="restore")
    ready = claims.read(KEY)
    assert ready["pins"] == [] and ready["revision"] == pinned["revision"] + 1
    restoring = claims.transition(ready, "RESTORE_PENDING", restore_operation_id="restore")
    with pytest.raises(RuntimeError):
        claims.pin(restoring, "work")
    with pytest.raises(RuntimeError):
        claims.pin(ready, "work")
    claims.verify(restoring)


@pytest.mark.parametrize("boundary", ["before", "after"])
def test_disjoint_pins_and_releases_survive_competing_cas_and_late_readback(spark, boundary):
    claims = store(spark)
    frozen = freeze(spark)
    setattr(spark, boundary, lambda: store(spark).pin(frozen, "b"))
    pinned = claims.pin(frozen, "a")
    assert pinned == claims.read(KEY)
    assert _tokens(pinned) == ["a", "b"] and pinned["revision"] == frozen["revision"] + 2
    claims.pin(frozen, "c")
    setattr(spark, boundary, lambda: store(spark).unpin(KEY, "freeze", "b"))
    claims.unpin(KEY, "freeze", "a")
    assert _tokens(claims.read(KEY)) == ["c"]
    claims.unpin(KEY, "freeze", "a")  # repeated cleanup cannot remove somebody else's token
    assert _tokens(claims.read(KEY)) == ["c"]


def test_same_token_contenders_do_not_both_get_a_permit(spark):
    frozen = freeze(spark)

    def competing_writes():
        store(spark).pin(frozen, "same")
        store(spark).pin(frozen, "other")

    spark.before = competing_writes
    with pytest.raises(RuntimeError):
        store(spark).pin(frozen, "same")
    assert _tokens(store(spark).read(KEY)) == ["other", "same"]


def test_pin_requires_the_whole_successor_if_no_later_revision_committed(spark):
    frozen = freeze(spark)
    spark.after = lambda: spark.db.execute("UPDATE claims SET write_id='other' WHERE resource_key=?", (KEY,))
    with pytest.raises(RuntimeError):
        store(spark).pin(frozen, "convert")


def test_restore_racing_with_a_pin_loses_when_pin_commits_first(spark):
    frozen = freeze(spark)
    spark.before = lambda: store(spark).pin(frozen, "convert")
    with pytest.raises(RuntimeError):
        store(spark).transition(frozen, "RESTORE_PENDING", restore_operation_id="restore")
    current = store(spark).read(KEY)
    assert current["status"] == "FROZEN" and _tokens(current) == ["convert"]


def test_pin_cannot_retry_into_a_new_freeze_cycle(spark):
    frozen = freeze(spark)

    def replace_owner():
        other = store(spark)
        restoring = other.transition(frozen, "RESTORE_PENDING", restore_operation_id="restore")
        other.transition(restoring, "UNFROZEN")
        other.transition(other.acquire(KEY, "new-cycle", ["a"]), "FROZEN")

    spark.before = replace_owner
    with pytest.raises(RuntimeError):
        store(spark).pin(frozen, "convert")
    current = store(spark).read(KEY)
    assert current["operation_id"] == "new-cycle" and current["pins"] == []
