"""H1: exercise the generated matched predicate, readback and dispatch without a cluster."""

import json
from pathlib import Path
import sqlite3
import sys
from unittest.mock import ANY, Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from migration import audit, manifest as mf


CASES = {c["id"]: c["inputs"] for c in json.loads(
    (Path(__file__).parent / "fixtures/hardening_cases.json").read_text()
)}


class Store:
    """Use SQLite UPDATE FROM to evaluate the actual SQL condition and assignments.

    This exercises SQL null handling and a stale write between read and MERGE. It
    deliberately does not simulate Delta isolation or claim live concurrency proof.
    """
    def __init__(self, *rows):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.execute("CREATE TABLE manifest(full_name, state, state_revision, operation_id, blockers, last_operation_id, updated_at)")
        for row in rows:
            self.db.execute("INSERT INTO manifest VALUES (:full_name,:state,:state_revision,:operation_id,'old',NULL,NULL)", row)
        self.before_merge = None
        self.events = []
        self.views = set()

    def read(self, names):
        return [dict(r) for r in self.db.execute("SELECT * FROM manifest") if r["full_name"] in names]

    def merge(self, source, sql, view):
        assert view not in self.views
        self.views.add(view)
        if self.before_merge:
            hook, self.before_merge = self.before_merge, None
            hook()
        columns = list(source[0])
        self.db.execute(f"CREATE TABLE {view} ({','.join(columns)})")
        self.db.executemany(f"INSERT INTO {view} VALUES ({','.join('?' for _ in columns)})",
                            [[r[c] for c in columns] for r in source])
        on, rest = sql.split(" ON ", 1)[1].split(" WHEN MATCHED AND ")
        predicate, updates = rest.split(" THEN UPDATE SET ")
        fields = ", ".join(part.strip().removeprefix("t.") for part in updates.split(", "))
        self.db.execute(f"UPDATE manifest AS t SET {fields} FROM {view} AS s "
                        f"WHERE {on} AND {predicate.replace('<=>', 'IS')}")


@pytest.fixture
def store(monkeypatch):
    from migration import lifecycle as lc
    monkeypatch.setattr(lc, "_read", lambda spark, fqn, names: spark.read(names))
    monkeypatch.setattr(lc, "_merge", lambda spark, source, sql, view: spark.merge(source, sql, view))
    monkeypatch.setattr(audit, "append_audit_rows",
                        lambda spark, catalog, schema, rows: spark.events.extend(rows))
    return lc


def test_unguarded_manifest_writer_cannot_publish_a_stale_verdict(monkeypatch):
    spark = Mock()
    monkeypatch.setattr(mf, "_subset_struct_type", lambda cols: cols)
    with pytest.raises(ValueError, match="lifecycle"):
        mf.merge_manifest_columns(spark, "c", "s", [CASES["C01"]["seen"]], ["state", "blockers"])
    spark.sql.assert_not_called()


@pytest.mark.parametrize("state", ["DISCOVERED", "ASSESSED", "ROLLED_BACK"])
def test_permitted_dry_run_route_is_a_legal_audit_transition(state):
    assert audit.is_valid_transition(state, "DRY_RUN_OK")


@pytest.mark.parametrize("index", [0, 1])
def test_stale_snapshot_including_return_to_same_state_writes_nothing(store, index):
    case = CASES["C01"]
    db = Store(case["seen"])
    later = case["later"][index]
    db.before_merge = lambda: db.db.execute(
        "UPDATE manifest SET state=:state, state_revision=:state_revision, operation_id=:operation_id", later)
    effects = []
    with pytest.raises(store.ClaimConflict):
        store.claim(db, "c", "s", [case["seen"]], stage="dry_run")
        effects.append("replace_results")
    assert db.read(["c.s.t"]) == [dict(later, blockers="old", last_operation_id=None, updated_at=None)]
    assert not effects and db.events[-1]["phase"] == "SKIPPED"


@pytest.mark.parametrize("phase", ["claim", "advance", "finish", "release", "old_payload"])
def test_each_accepted_write_invalidates_the_previous_recommendation(store, phase):
    row = CASES["C02"]["seen"]
    name = row["full_name"]
    db = Store(row)
    old = "2000-01-01 00:00:00"
    op = store.claim(db, "c", "s", [row], stage="convert")
    if phase in ("finish", "old_payload"):
        op.advance([dict(full_name=name, state="CONVERTING")], ["state"])
    if phase != "claim":
        db.db.execute("UPDATE manifest SET updated_at=?", (old,))
        if phase == "advance":
            op.advance([dict(full_name=name, state="CONVERTING")], ["state"])
        elif phase == "release":
            op.release()
        else:
            values = {"state": "CONVERTED"}
            if phase == "old_payload":
                values["updated_at"] = old
            op.finish([dict(full_name=name, **values)], list(values))
    changed = db.read([name])[0]["updated_at"]
    assert changed and changed > old


def test_partial_wave_releases_only_unused_claims_and_never_dispatches(store):
    a, b = CASES["C02"]["seen"], CASES["C02"]["sibling"]
    db = Store(a, b)
    # Both snapshots are current at admission. Another worker wins only b
    # between the losing worker's pre-read and the actual matched predicate.
    winners = []
    db.before_merge = lambda: winners.append(store.claim(db, "c", "s", [b], stage="convert"))
    effects = []
    with pytest.raises(store.ClaimConflict):
        store.claim(db, "c", "s", [a, b], stage="convert")
        effects.append("convert")
    assert not effects
    winner, = winners
    winner.verify()
    assert db.read(["c.s.t"]) == [dict(a, state_revision=2, blockers="old",
                                      last_operation_id=db.events[0]["operation_id"], updated_at=ANY)]
    assert db.read(["c.s.u"])[0]["operation_id"] == winner.operation_id


def test_conflict_retry_repeats_only_the_same_conditional_sql():
    from migration import lifecycle as lc
    spark = Mock()
    spark.sql.side_effect = [RuntimeError("DELTA_CONCURRENT_APPEND"), None]
    lc._merge(spark, [{"full_name": "c.s.t"}], "conditional merge", "unique_view")
    assert [call.args for call in spark.sql.call_args_list] == [("conditional merge",)] * 2
    spark.createDataFrame.assert_called_once()
    spark.catalog.dropTempView.assert_called_once_with("unique_view")


def test_failed_intent_never_advances_manifest(store, monkeypatch):
    a = CASES["C02"]["seen"]
    db = Store(a)
    monkeypatch.setattr(audit, "append_audit_rows", Mock(side_effect=RuntimeError("audit unavailable")))
    with pytest.raises(RuntimeError, match="audit unavailable"):
        store.claim(db, "c", "s", [a], stage="convert")
    assert not db.views
    assert db.read(["c.s.t"]) == [dict(a, blockers="old", last_operation_id=None, updated_at=None)]


def test_disjoint_claims_crash_and_lost_ownership(store):
    a, b = CASES["C02"]["seen"], CASES["C02"]["sibling"]
    db = Store(a, b)
    op = store.claim(db, "c", "s", [a], stage="convert")
    other = store.claim(db, "c", "s", [b], stage="convert")
    op.advance([dict(full_name="c.s.t", state="CONVERTING")], ["state"])
    current = db.read(["c.s.t"])[0]
    assert current["state_revision"] == 2
    with pytest.raises(store.ClaimConflict):
        store.claim(db, "c", "s", [current], stage="convert")
    db.db.execute("UPDATE manifest SET operation_id='other' WHERE full_name='c.s.t'")
    with pytest.raises(store.ClaimConflict):
        op.finish([dict(full_name="c.s.t", state="CONVERTED")], ["state"])
    assert db.read(["c.s.t"])[0]["state"] == "CONVERTING"
    other.verify()
    other.release()


def test_duplicates_legacy_active_and_unknown_states_fail_closed(store):
    a = CASES["C02"]["seen"]
    for inputs in ([a, a], [dict(a, state="ALIEN")], [dict(a, state="CONVERTING")],
                   [dict(a, state="ROLLING_BACK")], [dict(a, state_revision=-1)]):
        with pytest.raises((ValueError, store.ClaimConflict)):
            store.claim(Store(a), "c", "s", inputs, stage="convert")
    for db in (Store(a, a), Store()):
        with pytest.raises(store.ClaimConflict):
            store.claim(db, "c", "s", [a], stage="convert")


@pytest.mark.parametrize("point", ["acquire", "verify", "publish", "release"])
def test_cleanup_cycle_drift_alone_invalidates_claim(store, point):
    row = dict(CASES["C02"]["seen"], state="VALIDATED", conversion_cycle_id="original")
    db = Store(row)
    db.db.execute("ALTER TABLE manifest ADD COLUMN conversion_cycle_id DEFAULT 'original'")
    name = row["full_name"]

    def replace_cycle():
        db.db.execute("UPDATE manifest SET conversion_cycle_id='replacement'")

    if point == "acquire":
        db.before_merge = replace_cycle
        with pytest.raises(store.ClaimConflict):
            store.claim(db, "c", "s", [row], stage="cleanup")
        assert db.read([name])[0]["operation_id"] is None
    else:
        op = store.claim(db, "c", "s", [row], stage="cleanup")
        with pytest.raises(store.ClaimConflict):
            if point == "verify":
                replace_cycle()
                op.verify_targets([name])
            else:
                db.before_merge = replace_cycle
                if point == "release":
                    op.release()
                else:
                    op.finish([dict(full_name=name, state="CLEANED")], ["state"])
        assert db.read([name])[0]["operation_id"] == op.operation_id
    assert db.read([name])[0]["state"] == "VALIDATED"


@pytest.mark.parametrize("cycle", [None, "", " ", " padded", 7])
def test_cleanup_requires_positive_cycle_before_acquisition(store, cycle):
    row = dict(CASES["C02"]["seen"], state="VALIDATED", conversion_cycle_id=cycle)
    db = Store(row)
    with pytest.raises(store.ClaimConflict):
        store.claim(db, "c", "s", [row], stage="cleanup")
    assert not db.views


def test_cleanup_cannot_publish_a_new_cycle(store):
    row = dict(CASES["C02"]["seen"], state="VALIDATED", conversion_cycle_id="original")
    db = Store(row)
    db.db.execute("ALTER TABLE manifest ADD COLUMN conversion_cycle_id DEFAULT 'original'")
    op = store.claim(db, "c", "s", [row], stage="cleanup")
    with pytest.raises(ValueError):
        op.finish([dict(full_name=row["full_name"], state="CLEANED", conversion_cycle_id="replacement")],
                  ["state", "conversion_cycle_id"])


def test_finish_is_stage_specific_and_single_use(store):
    a = CASES["C02"]["seen"]
    db = Store(a)
    op = store.claim(db, "c", "s", [a], stage="dry_run")
    with pytest.raises(ValueError):
        op.finish([dict(full_name="c.s.t", state="CONVERTING")], ["state"])
    update = [dict(full_name="c.s.t", state="DRY_RUN_OK", blockers=None)]
    op.finish(update, ["state", "blockers"])
    assert db.read(["c.s.t"]) == [dict(a, state_revision=2, blockers=None, last_operation_id=op.operation_id,
                                      updated_at=ANY)]
    with pytest.raises((ValueError, store.ClaimConflict)):
        op.finish(update, ["state", "blockers"])


@pytest.mark.parametrize("legacy", [None, " ", "", "eligible"])
def test_legacy_dry_run_uses_literal_before_image_only_for_reassessment(store, legacy):
    a = dict(CASES["C02"]["seen"], state=legacy)
    db = Store(a)
    op = store.claim(db, "c", "s", [a], stage="dry_run")
    op.finish([dict(full_name=a["full_name"], state="DRY_RUN_OK")], ["state"])
    assert db.read(["c.s.t"])[0]["state"] == "DRY_RUN_OK"
    with pytest.raises(store.ClaimConflict):
        store.claim(Store(a), "c", "s", [a], stage="convert")


@pytest.mark.parametrize("stage", ["04_select_waves", "11_select_batch"])
def test_selector_reconciles_managed_schemas_before_fanout(stage):
    src = (Path(__file__).parents[2] / "notebooks" / f"{stage}.py").read_text()
    before = src.split("dbutils.jobs.taskValues.set(")[0]
    assert "audit.ensure_audit_table(spark," in before
    assert "mf.reconcile_manifest_columns(spark," in before or "mf.ensure_manifest_table(spark," in before


def test_another_stage_claiming_a_confirmed_terminal_write_is_not_rejection(store, monkeypatch):
    a = CASES["C02"]["seen"]
    db = Store(a)
    op = store.claim(db, "c", "s", [a], stage="dry_run")

    def finish_then_race(spark, source, sql, view):
        spark.merge(source, sql, view)
        spark.db.execute("UPDATE manifest SET operation_id='next', state_revision=3")
        return 1  # one confirmed UPDATE from the terminal MERGE, not input length

    monkeypatch.setattr(store, "_merge", finish_then_race)
    assert op.finish([dict(full_name="c.s.t", state="DRY_RUN_OK")], ["state"]) == 1
    assert db.read(["c.s.t"])[0]["operation_id"] == "next"


@pytest.mark.parametrize("count", [0, None])
def test_terminal_write_must_prove_its_own_payload(store, monkeypatch, count):
    a = CASES["C02"]["seen"]
    db = Store(a)
    op = store.claim(db, "c", "s", [a], stage="dry_run")

    def stale_release(spark, source, sql, view):
        spark.db.execute("UPDATE manifest SET operation_id=NULL, state_revision=2")
        return count

    monkeypatch.setattr(store, "_merge", stale_release)
    with pytest.raises(store.ClaimConflict):
        op.finish([dict(full_name="c.s.t", state="DRY_RUN_OK", blockers=None)], ["state", "blockers"])
    assert db.read(["c.s.t"])[0]["blockers"] == "old"


@pytest.mark.parametrize("stage", ["profile", "plan"])
def test_unassessed_legacy_row_does_not_block_non_mutating_refresh(store, stage):
    a = dict(CASES["C02"]["seen"], state=None)
    db = Store(a)
    op = store.claim(db, "c", "s", [a], stage=stage)
    op.release()
    assert db.read(["c.s.t"])[0]["state"] is None
