import sqlite3
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from migration import audit, cycles, manifest


NOW = datetime(2026, 1, 1, tzinfo=timezone.utc)
NAME = "c.s.t"


def event(phase, **changes):
    facts = dict(full_name=NAME, operation_id="convert:1", conversion_cycle_id="cycle:1", uc_table_id="uc:1",
                 action="CONVERT", phase=phase, start_time=NOW, sql_command="ALTER TABLE `c`.`s`.`t` SET MANAGED;",
                 runtime_version="serverless", plan_run_id="p", wave_id="w")
    if phase == "STARTED":
        facts.update(from_state="DRY_RUN_OK", to_state="CONVERTING", pre_convert_version=4,
                     pre_convert_num_files=0, pre_convert_size_bytes=0)
    else:
        facts.update(from_state="CONVERTING", to_state="CONVERTED", end_time=NOW + timedelta(hours=1))
    return audit.build_audit_row(**(facts | changes))


def test_cycle_schema_is_additive_and_not_owned_by_discovery():
    assert "conversion_cycle_id" in manifest.MANIFEST_COLUMN_NAMES
    assert manifest._DEFERRED_DEFAULTS["conversion_cycle_id"] is None
    assert set(event("STARTED")) == set(audit.AUDIT_COLUMN_NAMES)
    legacy = audit.build_audit_row(full_name=NAME, action="CONVERT", phase="SUCCESS")
    assert legacy["uc_table_id"] is legacy["conversion_cycle_id"] is None


def test_r01_observation_cannot_move_the_original_bounds():
    from migration import cycles
    rows = [event("STARTED"), event("SUCCESS")]
    proof = cycles.proven_cycle(NAME, "cycle:1", rows)
    assert proof["pre_convert_version"] == 4 and proof["pre_convert_num_files"] == 0
    assert proof["start_time"] == NOW and proof["end_time"] == NOW + timedelta(hours=1)
    observation = event("SUCCESS", action="RECONCILE", end_time=NOW + timedelta(days=7))
    assert cycles.proven_cycle(NAME, "cycle:1", [*rows, observation]) == proof
    assert cycles.proven_cycle(NAME, "cycle:1", [rows[0], observation]) is None


@pytest.mark.parametrize("change", [
    {"uc_table_id": "recreated"}, {"uc_table_id": None}, {"operation_id": "other"},
    {"plan_run_id": "B"}, {"wave_id": "x"}, {"conversion_cycle_id": None},
    {"start_time": NOW - timedelta(seconds=1)}, {"end_time": None},
    {"end_time": NOW.replace(tzinfo=None)}, {"sql_command": None}, {"runtime_version": "unknown"},
])
def test_cycle_proof_rejects_ambiguous_audit(change):
    from migration import cycles
    rows = [event("STARTED"), event("SUCCESS", **change)]
    assert cycles.proven_cycle(NAME, "cycle:1", rows) is None


def test_reconverted_or_ambiguous_sibling_is_not_current_history():
    from migration import cycles
    rows = [event("STARTED"), event("SUCCESS")]
    later = event("SUCCESS", conversion_cycle_id="cycle:2", plan_run_id="B", end_time=NOW + timedelta(days=6))
    for extra in [later, rows[0], rows[1], dict(later, conversion_cycle_id=None), event("FAILED")]:
        assert cycles.proven_cycle(NAME, "cycle:1", [*rows, extra]) is None
    assert cycles.proven_cycle(NAME, None, rows) is None


def test_uc_identity_not_delta_id_or_name():
    from migration import cycles
    proof = cycles.proven_cycle(NAME, "cycle:1", [event("STARTED"), event("SUCCESS")])
    table = SimpleNamespace(full_name=NAME, table_type="MANAGED", table_id="uc:1")
    workspace = SimpleNamespace(tables=SimpleNamespace(get=lambda full_name: table))
    cycles.require_live(workspace, NAME, proof, "MANAGED")
    for key, value in [("full_name", "other"), ("table_type", "EXTERNAL"), ("table_id", "replacement")]:
        old = getattr(table, key)
        setattr(table, key, value)
        with pytest.raises(ValueError):
            cycles.require_live(workspace, NAME, proof, "MANAGED")
        setattr(table, key, old)


@pytest.mark.parametrize("command", [
    "ALTER TABLE c.s.t SET MANAGED;", "ALTER TABLE `c`.`s`.`T` SET MANAGED;",
    "ALTER TABLE `c`.`s`.`t` UNSET MANAGED;", "ALTER TABLE `c`.`s`.`t` SET MANAGED; --",
    "ALTER TABLE `c`.`s`.`t` SET MANAGED TRUNCATE HISTORY;", "unrelated",
])
def test_matching_strings_are_not_command_proof(command):
    rows = [event(phase, sql_command=command) for phase in ("STARTED", "SUCCESS")]
    assert cycles.proven_cycle(NAME, "cycle:1", rows) is None


def test_quoted_identifiers_and_uniform_history():
    name = "a.b.c`d"
    sql = "ALTER TABLE `a`.`b`.`c``d` SET MANAGED TRUNCATE UNIFORM HISTORY;"
    rows = [event(phase, full_name=name, sql_command=sql) for phase in ("STARTED", "SUCCESS")]
    assert cycles.proven_cycle(name, "cycle:1", rows)["sql_command"] == sql


@pytest.mark.parametrize("change", [
    {"audit_id": None}, {"audit_id": " "}, {"audit_id": "reused"},
    {"error_class": "failed"}, {"error_message": "warning"},
])
def test_current_pair_requires_distinct_receipts_and_clean_success(change):
    rows = [event("STARTED", audit_id="reused"), event("SUCCESS") | change]
    assert cycles.proven_cycle(NAME, "cycle:1", rows) is None


def test_alias_and_reused_receipts_are_not_independent_proof():
    rows = [event("STARTED"), event("SUCCESS")]
    for conflict in [event("STARTED", full_name="C.s.t"), event("SUCCESS", full_name="c.S.t", action="ROLLBACK"),
                     event("SUCCESS", full_name="c.s.u", audit_id=rows[1]["audit_id"])]:
        assert cycles.proven_cycle(NAME, "cycle:1", [*rows, conflict]) is None


def test_live_readers_do_not_filter_out_conflicting_case_or_duplicate_receipts():
    class Reader:
        def __init__(self):
            self.db = sqlite3.connect(":memory:")
            self.db.row_factory = sqlite3.Row
            self.db.create_function("unix_micros", 1, lambda ts: ts)

        def sql(self, sql, args):
            query = sql.replace("cat.sch.", "")
            return SimpleNamespace(collect=lambda: [Row(r) for r in self.db.execute(query, args)])

    class Row(dict):
        def asDict(self):
            return dict(self)

    reader = Reader()
    db = reader.db
    db.execute("CREATE TABLE table_manifest(full_name, conversion_cycle_id)")
    db.execute("INSERT INTO table_manifest VALUES ('c.s.t','cycle:1')")
    db.execute("CREATE TABLE audit_log (" + ",".join(audit.AUDIT_COLUMN_NAMES) + ")")
    for phase in ("STARTED", "SUCCESS"):
        row = event(phase, audit_id=phase)
        db.execute("INSERT INTO audit_log VALUES (" + ",".join("?" for _ in row) + ")",
                   [int(v.timestamp()) * 1000000 if isinstance(v, datetime) else v for v in row.values()])
    args = reader, "cat", "sch", [NAME]
    assert cycles.read_cycles(*args)[NAME]["uc_table_id"] == "uc:1"
    db.execute("INSERT INTO audit_log(full_name,action,audit_id) VALUES ('c.s.u','ROLLBACK','SUCCESS')")
    assert not cycles.read_cycles(*args)
    db.execute("UPDATE audit_log SET full_name='C.s.t', audit_id='alias' WHERE full_name='c.s.u'")
    # The abort reader indexes by exact name. Never hand it an unexpected key or hide a sibling.
    with pytest.raises(ValueError, match="audit"):
        cycles.read_events(*args)
    with pytest.raises(ValueError, match="audit"):
        cycles.read_cycles(*args)
    db.execute("INSERT INTO table_manifest VALUES ('c.s.T','different')")
    with pytest.raises(ValueError, match="membership"):
        cycles.read_cycles(*args)
    db.close()
