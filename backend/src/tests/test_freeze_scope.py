"""H3: exercise 03c with real origin checks, SQLite control data and a recording schema."""

import pytest

from migration import actions, compaction, producer_evidence as pe
from migration.actor_origin import freeze_origins
from .test_freeze_dispatch import PO, edge, local  # noqa: F401


@pytest.fixture
def po_edge(edge):
    edge.authorize.side_effect = freeze_origins
    edge.status(PO, "OPEN")
    db = edge.db.db
    db.execute("UPDATE migration_actions SET status='OBSOLETE' WHERE scope='TABLE'")
    for column in pe.COLUMNS:
        db.execute(f"ALTER TABLE table_manifest ADD COLUMN {column}")
    tables = {"compaction": "compaction_sources", "writer": "writer_sources", "stream": "streaming_plan"}
    for kind, table in tables.items():
        db.execute(f"CREATE TABLE {table} ({', '.join(pe.DETAIL_KEYS[kind])})")
    sql = edge.db.sql

    def query(statement, *args, **kwargs):
        for table in tables.values():
            statement = statement.replace("c.s." + table, table)
        return sql(statement, *args, **kwargs)

    edge.db.sql = query
    return edge


def publish(edge, name, *, po=False):
    db = edge.db.db
    row = dict(full_name=f"c.s.{name}", catalog="c", schema="s", table_name=name, state="DRY_RUN_OK")
    actors = []
    if po:
        actor = compaction.parse_history_row({"operation": "OPTIMIZE", "operationParameters": {"auto": "true"}})
        actors.append(dict(row, **actor))
        db.execute("INSERT INTO compaction_sources VALUES (?, ?, ?, ?, ?)",
                   [actors[0][key] for key in pe.DETAIL_KEYS["compaction"]])
        generated = actions.generate_actions([row], compaction_by_table={row["full_name"]: actors})
        assert generated[0]["action_key"] == PO["action_key"]
    run = "a" * 32
    db.execute("UPDATE table_manifest SET producer_access=?, producer_actions=?, producer_compaction=?, "
               "producer_writer=?, producer_stream=? WHERE full_name=?",
               (pe.receipt(run, True), pe.receipt(run, True),
                pe.receipt(run, True, kind="compaction", details=actors),
                pe.receipt(run, True, kind="writer", details=[], actors=actors),
                pe.receipt(run, True, kind="stream", details=[]), row["full_name"]))


@pytest.mark.parametrize("execute", [False, True])
@pytest.mark.parametrize("sibling_po", [False, True])
def test_stale_schema_bracket_cannot_disable_po_for_wave(po_edge, sibling_po, execute):
    publish(po_edge, "m")
    publish(po_edge, "n", po=sibling_po)  # same schema, different wave
    with pytest.raises(RuntimeError, match="Re-profile"):
        po_edge.run(execute)
    assert not po_edge.alters and not po_edge.db.read() and not po_edge.db.claim(PO)
    po_edge.ws.schemas.get.assert_not_called()


@pytest.mark.parametrize("schema_only", [False, True])
def test_selected_po_source_allows_one_schema_change(po_edge, schema_only):
    if schema_only:
        po_edge.params.update(plan_run_id="", wave_id="", target_schema="c.s")
        publish(po_edge, "m")
        publish(po_edge, "n", po=True)
        publish(po_edge, "u")
    else:
        publish(po_edge, "m", po=True)  # siblings have no receipts, and aren't selected
    po_edge.run()
    assert len(po_edge.alters) == 1
    assert [(r["ledger_key"], r["status"]) for r in po_edge.db.read()] == [(PO["ledger_key"], "FROZEN")]
    po_edge.ws.jobs.get.assert_not_called()


@pytest.mark.parametrize("state", ["VALIDATED", "DROPPED"])
def test_inactive_selected_member_cannot_supply_po_evidence(po_edge, state):
    publish(po_edge, "m")
    publish(po_edge, "n", po=True)
    db = po_edge.db.db
    db.execute("UPDATE wave_plan SET wave_id='w' WHERE full_name='c.s.n'")
    db.execute("UPDATE table_manifest SET state=? WHERE table_name='n'", (state,))
    with pytest.raises(RuntimeError, match="Re-profile"):
        po_edge.run()
    assert not po_edge.alters and not po_edge.db.read()


@pytest.mark.parametrize("damage", [
    "UPDATE table_manifest SET producer_actions=NULL WHERE table_name='m'",
    "UPDATE table_manifest SET producer_compaction=NULL WHERE table_name='m'",
    "UPDATE compaction_sources SET actor_kind='UNKNOWN'",
    "INSERT INTO compaction_sources SELECT * FROM compaction_sources",
])
def test_po_requires_complete_matching_publication(po_edge, damage):
    publish(po_edge, "m", po=True)
    po_edge.db.db.execute(damage)
    with pytest.raises(RuntimeError, match="Re-profile"):
        po_edge.run()
    assert not po_edge.alters and not po_edge.db.read()


@pytest.mark.parametrize("changed", ["m", "n"])
def test_po_republication_after_intent_blocks_alter(po_edge, changed):
    publish(po_edge, "m", po=True)
    publish(po_edge, "n")
    po_edge.db.db.execute("UPDATE wave_plan SET wave_id='w' WHERE full_name='c.s.n'")
    po_edge.db.after_merge = lambda: po_edge.db.db.execute(
        "UPDATE table_manifest SET producer_actions=? WHERE table_name=?", (pe.receipt("b" * 32, True), changed))
    with pytest.raises(RuntimeError):
        po_edge.run()
    assert not po_edge.alters
    assert po_edge.db.read()[0]["status"] == "FREEZE_PENDING"
