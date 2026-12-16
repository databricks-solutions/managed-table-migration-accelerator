"""Execute 06's ownership gate with both real SQL projections, offline."""

import sqlite3
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace

import pytest

from migration import reconcile as rc, run_ledger as rl


SOURCE = (Path(__file__).resolve().parents[2] / "notebooks/06_rollback.py").read_text()
GATE = SOURCE[SOURCE.index("if REQUIRE_OWNING_WORKSPACE:"):SOURCE.index("end_by_table =")]


@pytest.fixture
def estate():
    with closing(sqlite3.connect(":memory:")) as db:
        db.row_factory = sqlite3.Row
        db.execute("CREATE TABLE profiler_run_ledger (workspace_id TEXT)")
        db.execute("CREATE TABLE table_manifest (discovered_in_workspace_id TEXT)")
        db.execute("INSERT INTO table_manifest VALUES (NULL), ('  ')")
        yield db


def _rollback_gate(db, handoff=""):
    def sql(query):
        return SimpleNamespace(collect=lambda: db.execute(query.replace("cat.sch.", "")).fetchall())

    target = SimpleNamespace(asDict=lambda: dict(full_name="c.s.t", discovered_in_workspace_id=None))
    exec(GATE, dict(rl=rl, rc=rc, spark=SimpleNamespace(sql=sql), targets=[target],
                    MANIFEST_CATALOG="cat", MANIFEST_SCHEMA="sch", REQUIRE_OWNING_WORKSPACE=True,
                    WORKSPACE_ID=11, OWNING_WORKSPACE=handoff))


@pytest.mark.parametrize("source", ["profiler_run_ledger", "table_manifest"])
@pytest.mark.parametrize("handoff", ["", "11"])
def test_rollback_cannot_infer_single_workspace_from_partial_evidence(estate, source, handoff):
    estate.execute(f"ALTER TABLE {source} RENAME TO unavailable")
    with pytest.raises(sqlite3.OperationalError, match=source):
        _rollback_gate(estate, handoff)


def test_blank_owner_requires_handoff_only_after_genuine_federation(estate):
    _rollback_gate(estate)
    estate.execute("INSERT INTO profiler_run_ledger VALUES ('11')")
    estate.execute("INSERT INTO table_manifest VALUES ('11')")
    _rollback_gate(estate)
    estate.execute("INSERT INTO table_manifest VALUES ('22')")
    with pytest.raises(RuntimeError, match="c.s.t"):
        _rollback_gate(estate)
    _rollback_gate(estate, handoff="11")
