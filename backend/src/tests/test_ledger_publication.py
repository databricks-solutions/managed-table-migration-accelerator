"""Exercise freeze ledger intent, CAS and readback locally, without a Spark session."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
import sqlite3
import sys
from unittest.mock import Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from migration import executor as ex


ADDED = {
    "resource_key": "STRING", "operation_id": "STRING", "original_json": "STRING",
    "verified_at": "TIMESTAMP", "restore_operation_id": "STRING",
    "restore_started_at": "TIMESTAMP", "restart_id": "STRING", "restore_verified_at": "TIMESTAMP",
}
START = datetime(2026, 12, 13, 10, 0, 0)
END = datetime(2026, 12, 13, 10, 0, 1)


def op(table="t"):
    return ex.freeze_op_for_action(dict(
        action_kind="STOP_STREAM", action_id=f"id-{table}", scope="TABLE",
        action_key=f"STOP_STREAM|c.s.{table}|42", target_kind="JOB", target_id="42",
        catalog="c", schema="s", table_name=table, full_name=f"c.s.{table}",
        plan_run_id="plan", wave_id="wave",
    ))


def pending(table="t"):
    return ex.build_ledger_row(
        op(table), status=ex.LEDGER_FREEZE_PENDING, dry_run=False,
        prior_pause_status="UNPAUSED", prior_run_id="10", freeze_run_id="run",
        resource_key='["11","JOB","42"]', operation_id="freeze", original_json='{"runs":["10"]}',
        updated_at=START,
    )


def frozen(table="t"):
    return dict(pending(table), status="FROZEN", verified_at=START, frozen_at=START, frozen_by="a")


def restoring(table="t"):
    return dict(frozen(table), status="RESTORE_PENDING", restore_operation_id="restore",
                restore_started_at=START)


def restored(table="t"):
    return dict(restoring(table), status="UNFROZEN", restart_id="11", restore_verified_at=END,
                unfrozen_at=END, unfrozen_by="b")


def publish(store, row, old=None):
    return ex.publish_ledger_rows(
        store, "c", "s", [row] if isinstance(row, dict) else row,
        expected_status=old and old["status"],
        expected_operation_id=old and old["operation_id"],
        expected_restore_operation_id=old and old["restore_operation_id"],
    )


class Row(dict):
    def asDict(self):
        return dict(self)


def bound(value):
    return value.isoformat() if isinstance(value, datetime) else value


def _micros(value):
    if value is None:
        return None
    ts = datetime.fromisoformat(value)
    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc if ts.tzinfo else None)
    return (ts - epoch) // timedelta(microseconds=1)


def ledger_projection(rows, expressions):
    """Exercise selectExpr with the same epoch projection as the SQL-backed workload tests."""
    if isinstance(rows, Exception):
        raise rows
    result = []
    for row in rows:
        projected = Row()
        for expression in expressions:
            if expression.startswith("unix_micros("):
                field, alias = expression.removeprefix("unix_micros(").split(") AS ")
                projected[alias] = _micros(bound(row[field]))
            else:
                projected[expression] = row[expression]
        result.append(projected)
    return result


class Store:
    """Run the actual MERGE guard and assignments via SQLite UPDATE FROM + INSERT SELECT.

    This exercises SQL NULL semantics, not Delta isolation or Jobs API behavior.
    """
    def __init__(self, *rows):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.create_function("unix_micros", 1, _micros)
        self.db.execute(f"CREATE TABLE ledger ({','.join(ex.LEDGER_COLUMN_NAMES)})")
        self.insert("ledger", rows)
        self.catalog = self
        self.views, self.dropped = [], []
        self.before_merge = self.after_merge = None

    def insert(self, name, rows):
        for row in rows:
            self.db.execute(f"INSERT INTO {name} ({','.join(row)}) VALUES ({','.join('?' for _ in row)})",
                            [bound(v) for v in row.values()])

    def read(self):
        return [{c: datetime.fromisoformat(r[c]) if dtype == "TIMESTAMP" and r[c] else r[c]
                 for c, dtype in ex.LEDGER_COLUMNS} for r in self.db.execute("SELECT * FROM ledger")]

    def createDataFrame(self, data, schema):
        def register(view):
            self.views.append(view)
            self.db.execute(f"CREATE TEMP TABLE {view} ({','.join(data[0])})")
            self.insert(view, data)

        return Mock(createOrReplaceTempView=register)

    def dropTempView(self, view):
        self.db.execute(f"DROP TABLE {view}")
        self.dropped.append(view)

    def sql(self, sql, args=()):
        sql = " ".join(sql.split()).replace("c.s.freeze_ledger", "ledger").replace("<=>", "IS")
        args = [bound(v) for v in args]
        if sql.startswith("MERGE"):
            if self.before_merge:
                self.before_merge()
            source, clauses = sql.split(" USING ")[1].split(" ON ")
            clauses = clauses.replace(" WHEN MATCHED THEN ", " WHEN MATCHED AND TRUE THEN ")
            on, update = clauses.split(" WHEN MATCHED AND ")
            match, insert, values = update.partition(" WHEN NOT MATCHED THEN INSERT ")
            guard, assignments = match.split(" THEN UPDATE SET ")
            self.db.execute(f"UPDATE ledger AS t SET {assignments.replace('t.', '')} "
                            f"FROM {source} WHERE {on} AND ({guard})", args)
            if insert:
                names, fields = values.split(" VALUES ")
                self.db.execute(f"INSERT INTO ledger {names} SELECT {fields[1:-1]} FROM {source} "
                                f"WHERE NOT EXISTS (SELECT 1 FROM ledger AS t WHERE {on})")
            if self.after_merge:
                self.after_merge()
            return
        sql = sql.replace("TIMESTAMP '", "'")
        rows = [Row(r) for r in self.db.execute(sql, args)]
        return Mock(collect=lambda: rows)


def test_additive_schema_evolution_builder_and_open_view():
    spark = Mock()
    spark.sql.return_value.collect.return_value = [
        {"col_name": name} for name in ex.LEDGER_COLUMN_NAMES if name not in ADDED]
    ex.ensure_freeze_ledger_table(spark, "c", "s")
    assert spark.sql.call_args.args[0] == "ALTER TABLE c.s.freeze_ledger ADD COLUMNS (" + ", ".join(
        f"{k} {v}" for k, v in ADDED.items()) + ")"
    row = ex.build_ledger_row(op(), dry_run=False, status="UNFROZEN",
                              **{k: restored()[k] for k in ADDED})
    view = ex.create_freeze_ledger_open_view_sql("c", "s")
    for key, dtype in ADDED.items():
        assert (key, dtype) in ex.LEDGER_COLUMNS and key in view
        assert row[key] == restored()[key]
    assert "'FREEZE_PENDING'" in view and "'RESTORE_PENDING'" in view


@pytest.mark.parametrize("status", [
    "FREEZE_PENDING", "FROZEN", "RESTORE_PENDING", "UNFROZEN", "ROLLED_BACK", "FAILED", "PLANNED",
])
def test_preview_cannot_replace_real_ledger_even_before_column_evolution(status):
    existing = ex.build_ledger_row(op(), status=status, dry_run=False, prior_pause_status="UNPAUSED")
    db = Store(existing)
    preview = ex.build_ledger_row(op(), status="PLANNED", dry_run=True, prior_pause_status="PAUSED")
    ex.merge_ledger_rows(db, "c", "s", [preview])
    assert db.read() == [existing]


def test_preview_can_refresh_only_preview_and_real_intent_replaces_it():
    db = Store()
    preview = ex.build_ledger_row(op(), status="PLANNED", dry_run=True)
    ex.merge_ledger_rows(db, "c", "s", [preview])
    ex.merge_ledger_rows(db, "c", "s", [dict(preview, evidence="updated")])
    assert db.read() == [dict(preview, evidence="updated")]
    assert publish(db, pending()) is None
    ex.merge_ledger_rows(db, "c", "s", [preview])
    assert db.read() == [pending()]
    assert len(set(db.views)) == 4 and db.dropped == db.views


def test_recoverable_work_includes_pending_and_legacy_but_never_previews():
    rows = [pending("p"), restoring("r"), frozen("f"), restored("u"),
            dict(frozen("old"), verified_at=None), dict(frozen("dry"), dry_run=True),
            dict(restored("rb"), status="ROLLED_BACK"), dict(pending("failed"), status="FAILED")]
    db = Store(*rows)
    active = ex.read_frozen_ledger_rows(db, "c", "s")
    assert {r["table_name"] for r in active} == {"p", "r", "f", "old", "failed"}
    rollback = ex.read_restorable_ledger_rows(db, "c", "s", where_predicate="table_name <> 'f'")
    assert {r["table_name"] for r in rollback} == {"p", "r", "u", "old"}


@pytest.mark.parametrize("reader", [ex.read_frozen_ledger_rows, ex.read_restorable_ledger_rows])
def test_ledger_reads_materialize_exact_instants_not_driver_wall_clock(reader):
    ts = datetime(2026, 11, 1, 1, 30, 0, 654321, tzinfo=timezone(timedelta(hours=-7)))
    db = Store(dict(frozen(), frozen_at=ts, updated_at=ts, verified_at=ts))
    row, = reader(db, "c", "s")
    for col, dtype in ex.LEDGER_COLUMNS:
        if dtype == "TIMESTAMP":
            if col in ("frozen_at", "updated_at", "verified_at"):
                assert row[col] == ts and row[col].tzinfo is timezone.utc
            else:
                assert row[col] is None
    assert row.keys() == set(ex.LEDGER_COLUMN_NAMES)


def test_group_round_trip_preserves_original_and_persists_one_restart_id():
    db = Store()
    before = None
    for make_row in (pending, frozen, restoring, lambda t: dict(restoring(t), restart_id="11"), restored):
        rows = [make_row(t) for t in ("t", "u")]
        assert publish(db, rows, before) is None
        assert db.read() == rows
        before = rows[0]
    assert len(set(db.views)) == 5 and db.views == db.dropped


@pytest.mark.parametrize("status", ["UNFROZEN", "ROLLED_BACK"])
def test_terminal_freeze_owner_cannot_reopen_itself_but_a_new_cycle_can(status):
    old = dict(restored(), status=status)
    db = Store(old)
    for previous_owner in ("freeze", "restore"):
        with pytest.raises(RuntimeError):
            publish(db, dict(pending(), operation_id=previous_owner))
    assert db.read() == [old]
    new = dict(pending(), operation_id="next", prior_pause_status="PAUSED", original_json='{"runs":[]}')
    publish(db, new)
    assert db.read() == [new]


@pytest.mark.parametrize("make_row", [pending, frozen, restoring])
def test_new_intent_cannot_replace_existing_obligation(make_row):
    db = Store(make_row())
    with pytest.raises(RuntimeError):
        publish(db, dict(pending(), operation_id="other"))
    assert db.read() == [make_row()]


@pytest.mark.parametrize("field,value", [
    ("operation_id", "other"), ("restore_operation_id", "other"), ("restore_started_at", END),
    ("status", "ROLLED_BACK"), ("action_id", "other"), ("prior_pause_status", "PAUSED"),
    ("prior_run_id", None), ("resource_key", "job:43"), ("original_json", "{}"),
    ("freeze_run_id", "another"), ("verified_at", None), ("plan_run_id", "different"),
    ("restart_id", "12"),
])
def test_compare_and_swap_guards_against_drift_at_merge(field, value):
    db = Store(restoring())
    db.before_merge = lambda: db.db.execute(f"UPDATE ledger SET {field} = ?", (bound(value),))
    with pytest.raises(RuntimeError):
        publish(db, restored(), restoring())
    assert db.read() == [dict(restoring(), **{field: value})]
    assert db.views == db.dropped


@pytest.mark.parametrize("restart", [None, "different"])
def test_restart_receipt_cannot_be_cleared_or_replaced(restart):
    durable = dict(restoring(), restart_id="11")
    db = Store(durable)
    with pytest.raises(RuntimeError):
        publish(db, dict(durable, restart_id=restart), durable)
    assert db.read() == [durable]


def test_rollback_starts_distinct_restore_under_original_freeze_owner():
    db = Store(restored())
    second = dict(restored(), status="RESTORE_PENDING", restore_operation_id="rollback",
                  restore_started_at=END, restart_id=None, restore_verified_at=None)
    publish(db, second, restored())
    final = dict(second, status="ROLLED_BACK", restore_verified_at=END)
    publish(db, final, second)
    assert db.read() == [final]


def test_recover_interrupted_freeze_before_starting_a_restore():
    db = Store(pending())
    recovery = dict(pending(), status="RESTORE_PENDING", restore_operation_id="undo", restore_started_at=START)
    with pytest.raises(ValueError):
        publish(db, recovery, pending())
    assert db.read() == [pending()]
    publish(db, frozen(), pending())
    publish(db, restoring(), frozen())
    assert db.read() == [restoring()]


@pytest.mark.parametrize("change", [
    dict(resource_key='["11","JOB","43"]'), dict(resource_key="not-json"),
    dict(action_key="STOP_STREAM|c.s.t|wrong"), dict(operation_id="   "),
    dict(original_json="not-json"), dict(verified_at=START), dict(frozen_at=START),
])
def test_reject_unusable_first_snapshot(change):
    db = Store()
    with pytest.raises(ValueError):
        publish(db, dict(pending(), **change))
    assert not db.read()


@pytest.mark.parametrize("change", [
    dict(restore_operation_id="freeze"), dict(restore_operation_id=" "), dict(verified_at=None),
    dict(restore_started_at=None), dict(restart_id="stale"), dict(restore_verified_at=START),
])
def test_restore_requires_distinct_owner_clean_intent_and_verified_freeze(change):
    current = dict(frozen(), verified_at=change.get("verified_at", START))
    db = Store(current)
    with pytest.raises((ValueError, RuntimeError)):
        publish(db, dict(restoring(), **change), current)
    assert db.read() == [current]


def test_partial_group_conflict_fails_even_if_other_obligations_were_written():
    db = Store(pending(), pending("u"))
    db.before_merge = lambda: db.db.execute("UPDATE ledger SET operation_id='other' WHERE table_name='u'")
    with pytest.raises(RuntimeError, match="readback"):
        publish(db, [frozen(), frozen("u")], pending())
    assert db.read() == [frozen(), dict(pending("u"), operation_id="other")]


@pytest.mark.parametrize("corrupt", [
    "DELETE FROM ledger", "INSERT INTO ledger SELECT * FROM ledger",
    "UPDATE ledger SET action_id = 'other'", "UPDATE ledger SET original_json = NULL",
    "UPDATE ledger SET operation_id = 'other'", "UPDATE ledger SET verified_at = NULL",
])
def test_readback_must_prove_every_row_exactly_once(corrupt):
    db = Store(pending())
    db.after_merge = lambda: db.db.execute(corrupt)
    with pytest.raises(RuntimeError):
        publish(db, frozen(), pending())
    assert db.views == db.dropped


def test_missing_or_duplicate_existing_key_fails_before_publication():
    for db in (Store(), Store(pending(), pending())):
        original = db.read()
        with pytest.raises(RuntimeError):
            publish(db, frozen(), pending())
        assert db.read() == original


def test_invalid_group_or_transition_never_writes():
    for rows, old in [
        ([pending(), pending()], None), ([pending(), dict(pending("u"), original_json="{}")], None),
        ([dict(pending(), operation_id=None)], None), ([dict(pending(), dry_run=True)], None),
        ([dict(pending(), target_id="other")], None), ([frozen()], None),
        ([dict(frozen(), verified_at=None)], pending()), ([restored()], frozen()),
        ([dict(restored(), restore_verified_at=None)], restoring()),
        ([dict(restoring(), restore_operation_id="other")], restoring()),
        ([dict(restored(), restart_id=None)], restored()),
    ]:
        db = Store(*([old] if old else []))
        original = db.read()
        with pytest.raises((ValueError, RuntimeError)):
            publish(db, rows, old)
        assert db.read() == original


def test_key_only_legacy_closeout_cannot_modify_an_owned_cycle():
    db = Store(frozen(), restored("u"))
    keys = [r["ledger_key"] for r in db.read()]
    for close in (ex.mark_unfrozen, ex.mark_rolled_back):
        with pytest.raises(RuntimeError):
            close(db, "c", "s", keys)
    assert db.read() == [frozen(), restored("u")]


def test_unowned_legacy_fixture_is_insert_only_and_key_only_closeout_checks_result():
    db = Store()
    old = ex.build_ledger_row(op(), status="FROZEN", dry_run=False, prior_pause_status="UNPAUSED")
    ex.merge_ledger_rows(db, "c", "s", [old])
    ex.merge_ledger_rows(db, "c", "s", [dict(old, prior_pause_status="PAUSED")])
    assert db.read() == [old]
    assert not ex.verified_freeze(old)
    keys = [old["ledger_key"]]
    assert ex.mark_unfrozen(db, "c", "s", keys, unfrozen_at=START, unfrozen_by="o'neil") == 1
    assert ex.mark_rolled_back(db, "c", "s", keys, rolled_back_at=END, evidence="proof") == 1
    assert db.read() == [dict(old, status="ROLLED_BACK", unfrozen_at=START, unfrozen_by="o'neil",
                              evidence="proof", updated_at=END)]


def test_legacy_merge_cannot_mint_a_real_intent_or_verification():
    db = Store()
    for row in (pending(), frozen(), restoring(), restored()):
        with pytest.raises(ValueError):
            ex.merge_ledger_rows(db, "c", "s", [row])
    assert not db.read()
