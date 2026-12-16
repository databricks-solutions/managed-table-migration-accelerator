"""Exercise the shipped dashboard and Genie queries, not SQL reconstructed from their intent."""
import json
import re
import sqlite3
import sys
from pathlib import Path

import pytest
import yaml

from migration import conductor, dashboard_layout, focus, genie_space


BACKEND = Path(__file__).resolve().parents[2]


def _dashboard():
    bundle = yaml.safe_load((BACKEND / "resources/dashboard_scope.yml").read_text())
    return json.loads(bundle["resources"]["dashboards"]["migration_scope"]["serialized_dashboard"])


def test_all_serialized_datasets_are_bound_to_widgets():
    dashboard = _dashboard()
    assert {d["name"] for d in dashboard["datasets"]} == dashboard_layout.referenced_datasets(dashboard)


def _dashboard_regexp_like(value, pattern):
    """Model JVM whitespace inside the dashboard's bracket classes, not general Java regex."""
    if value is None or pattern is None:
        return None
    if pattern.startswith("(?U)"):
        # Unicode White_Space adds these to ASCII, but not Python's U+001C..001F.
        pattern = pattern[4:].replace(r"\s", r"\s\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000")
    return bool(re.search(pattern, value, re.ASCII))


@pytest.fixture(params=["dashboard", "genie", "genie_focus"])
def publication(request):
    if request.param == "dashboard":
        dataset = next(d for d in _dashboard()["datasets"] if d["name"] == "next_action")
        sql = "".join(dataset["queryLines"]).replace("${var.dataset_catalog}.${var.dataset_schema}.", "")
    else:
        question = "next step for each schema" if request.param == "genie_focus" else "recommended next step"
        examples = genie_space.build_space_dict("c", "s")["instructions"]["example_question_sqls"]
        sql = "".join(next(x for x in examples if question in x["question"][0])["sql"]).replace("c.s.", "")
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    if request.param == "dashboard":
        db.create_function("chr", 1, chr)
        db.create_function("regexp_like", 2, _dashboard_regexp_like)
    for name, columns in (("migration_next_actions", conductor.NEXT_ACTIONS_COLUMN_NAMES),
                          ("migration_next_actions_by_scope", focus.BY_SCOPE_COLUMN_NAMES)):
        db.execute(f"CREATE TABLE {name} ({','.join(columns)})")
    db.executescript("""
        CREATE TABLE wave_plan(plan_run_id,wave_id,group_key,bucket,full_name,planned_table_count,catalog,schema);
        INSERT INTO wave_plan VALUES ('p','w','cat.sch','normal','cat.sch.t',1,'cat','sch');
        CREATE TABLE wave_status(plan_run_id,wave_id,bucket,plan_stale,total_tables,dropped,wave_state,
            fully_migrated,optimize_pending,open_post_convert_holding,open_reshare,open_compat);
        INSERT INTO wave_status VALUES ('p','w','normal',0,1,0,'DONE',1,0,0,0,0);
        CREATE TABLE table_manifest(full_name,state,operation_id,updated_at,optimize_run_at,catalog,schema,table_name);
        INSERT INTO table_manifest VALUES ('cat.sch.t','VALIDATED',NULL,1,1,'cat','sch','t');
        CREATE TABLE profiler_run_ledger(finished_at);
        CREATE TABLE coverage_report(finished_at);
        CREATE TABLE migration_actions(updated_at);
        CREATE TABLE freeze_ledger(updated_at);
        CREATE TABLE audit_log(action,created_at,start_time,end_time);
        INSERT INTO migration_next_actions(scope_key,snapshot_id,as_of,plan_run_id,evidence_complete,
            plan_finished,disposition,remaining_reasons,next_step_kind,directive,estate_discovered_tables,
            resume_needed,estate_remaining_tables,estate_blocked_tables,estate_ineligible_tables,estate_converted)
        VALUES ('*','snap',2,'p',1,1,'FINISHED','[]','done','finished',1,0,0,0,0,0);
    """)
    fields = ",".join(conductor.NEXT_ACTIONS_COLUMN_NAMES)
    db.execute(f"INSERT INTO migration_next_actions_by_scope ({fields}) SELECT * FROM migration_next_actions")
    db.execute("UPDATE migration_next_actions_by_scope SET scope_key='cat.sch', plan_stale_waves=0")

    def read():
        rows = db.execute(sql.replace("<=>", "IS")).fetchall()
        if request.param == "dashboard":
            assert len(rows) == 1
            if rows[0]["disposition"] == "UNKNOWN":
                assert rows[0]["directive"] is None and rows[0]["exact_command"] is None
                return []
        # Genie withholds the entire row, not just the disposition.
        return [r["disposition"] for r in rows]

    try:
        yield db, read
    finally:
        db.close()


def _both(db, fields):
    for name in ("migration_next_actions", "migration_next_actions_by_scope"):
        db.execute(f"UPDATE {name} SET {fields}")


@pytest.mark.parametrize("publication", ["dashboard"], indirect=True)
@pytest.mark.parametrize("space", ["\xa0", "\x1c", "\x1d", "\x1e", "\x1f"])
def test_dashboard_adapter_distinguishes_jvm_whitespace_modes(publication, space):
    db, _ = publication
    matches = db.execute(r"SELECT regexp_like(?, '[\s]'), regexp_like(?, '(?U)[\s]')", (space, space))
    # NBSP requires Unicode mode. Neither mode includes Python's four extra controls.
    assert tuple(matches.fetchone()) == (False, space == "\xa0")


@pytest.mark.parametrize("change", [
    "UPDATE wave_plan SET planned_table_count=2",
    "UPDATE wave_plan SET planned_table_count=NULL",
    "INSERT INTO wave_plan SELECT * FROM wave_plan",
    "UPDATE wave_plan SET full_name='cat.sch.absent'",
    "UPDATE wave_plan SET group_key=NULL",
    "UPDATE wave_status SET total_tables=2",
    "UPDATE wave_status SET total_tables=0, dropped=1",
    "UPDATE wave_status SET dropped=NULL",
    "DELETE FROM wave_status",
    "INSERT INTO wave_status SELECT * FROM wave_status",
    "UPDATE wave_status SET plan_run_id='previous'",
    "UPDATE wave_status SET bucket='other'",
    "UPDATE wave_status SET plan_stale=1",
])
def test_terminal_publication_requires_exact_wave_membership(publication, change):
    db, read = publication
    assert read() == ["FINISHED"]
    db.execute(change)
    assert read() == []


def test_validate_whole_plan_before_selecting_a_finished_scope(publication):
    db, read = publication
    db.executescript("""
        INSERT INTO wave_plan VALUES ('p','w2','cat.other','normal','cat.other.t',1,'cat','other');
        INSERT INTO wave_status SELECT plan_run_id,'w2',bucket,plan_stale,total_tables,dropped,
            wave_state,fully_migrated,optimize_pending,open_post_convert_holding,open_reshare,open_compat
            FROM wave_status;
        INSERT INTO table_manifest VALUES ('cat.other.t','VALIDATED',NULL,1,1,'cat','other','t');
        UPDATE migration_next_actions SET estate_discovered_tables=2;
    """)
    assert read() == ["FINISHED"]
    # Both wave sizes and all joins still look right individually.
    db.execute("UPDATE wave_plan SET full_name='cat.sch.t' WHERE wave_id='w2'")
    assert read() == []


@pytest.mark.parametrize("name", [None, "", "   ", "cat.sch.t", "cat.sch.T", "cat.sch.U ", "cat..U",
                                  "cat.sch", ".sch.U", "cat.sch.", "cat.s.u.v", "cat. sch.U",
                                  "\u3000cat.sch.U", "cat.sch\u2003.U", "cat.\xa0sch.U"])
def test_checks_identities_before_excluding_dropped_rows(publication, name):
    db, read = publication
    db.execute("INSERT INTO table_manifest VALUES ('cat.sch.U','DROPPED',NULL,1,NULL,'cat','sch','U')")
    assert read() == ["FINISHED"]
    parts = (name or "").split(".")
    db.execute("UPDATE table_manifest SET full_name=?,catalog=?,schema=?,table_name=? WHERE state='DROPPED'",
               (name, *(parts if len(parts) == 3 else ["cat", "sch", "U"])))
    assert read() == []


@pytest.mark.parametrize("part", ["\titem", "item\xa0", "\x1citem", "item\n", "", None, "other", "line.item"])
def test_requires_exact_nonblank_manifest_components(publication, part):
    db, read = publication
    db.execute("INSERT INTO table_manifest VALUES ('cat.sch.line item','DROPPED',NULL,1,NULL,'cat','sch','line item')")
    assert read() == ["FINISHED"]
    name = "cat.sch.line item" if part in (None, "other") else f"cat.sch.{part}"
    db.execute("UPDATE table_manifest SET full_name=?,table_name=? WHERE state='DROPPED'", (name, part))
    assert read() == []


def test_every_component_edge_matches_python_strip(publication):
    db, read = publication
    db.execute("""INSERT INTO table_manifest VALUES
                  ('cat.sch.line\xa0item','DROPPED',NULL,1,NULL,'cat','sch','line\xa0item')""")
    assert read() == ["FINISHED"]  # Internal NBSP is not an edge.
    for space in filter(str.isspace, map(chr, range(sys.maxunicode + 1))):
        for i, part in enumerate(("cat", "sch", "U")):
            for padded in (space + part, part + space):
                parts = ["cat", "sch", "U"]
                parts[i] = padded
                name = ".".join(parts)
                db.execute("UPDATE table_manifest SET full_name=?, catalog=?, schema=?, table_name=? WHERE state='DROPPED'",
                           (name, *parts))
                assert read() == [], repr(name)


def test_unicode_case_collision_with_an_unplanned_drop(publication):
    db, read = publication
    # Stock SQLite LOWER is ASCII-only. Model the producer's lower(), not warehouse collation.
    db.create_function("lower", 1, lambda value: value.lower() if value is not None else None)
    db.execute("UPDATE wave_plan SET full_name='cat.sch.café'")
    db.execute("UPDATE table_manifest SET full_name='cat.sch.café', table_name='café'")
    db.execute("INSERT INTO table_manifest VALUES ('cat.sch.cafe','DROPPED',NULL,1,NULL,'cat','sch','cafe')")
    assert read() == ["FINISHED"]
    db.execute("UPDATE table_manifest SET full_name='cat.sch.cafÉ', table_name='cafÉ' WHERE state='DROPPED'")
    assert read() == []


@pytest.mark.parametrize("field", ["catalog", "schema", "table_name"])
@pytest.mark.parametrize("change", ["NULL", "''", "UPPER({field})"])
def test_checks_separate_components_outside_the_published_scope(publication, field, change):
    db, read = publication
    db.execute("""INSERT INTO table_manifest VALUES
                  ('other cat.more data.line item','DROPPED',NULL,1,NULL,'other cat','more data','line item')""")
    assert read() == ["FINISHED"]
    db.execute(f"UPDATE table_manifest SET {field}={change.format(field=field)} WHERE state='DROPPED'")
    assert read() == []


def _add_held(db, schema):
    db.execute("ALTER TABLE table_manifest ADD COLUMN eligibility DEFAULT 'ELIGIBLE'")
    db.execute("""INSERT INTO table_manifest VALUES
                  (?,'ASSESSED',NULL,1,NULL,'cat',?,'held','NEEDS_REVIEW')""", (f"cat.{schema}.held", schema))


@pytest.mark.parametrize("publication, expected", [
    ("dashboard", "REVIEW"), ("genie", "REVIEW"), ("genie_focus", "FINISHED"),
], indirect=["publication"])
def test_separate_held_scope_does_not_reopen_a_finished_scope(publication, expected):
    db, read = publication
    _add_held(db, "other")
    db.execute("""UPDATE migration_next_actions SET disposition='REVIEW', next_step_kind='blocked',
                  remaining_reasons='["HELD"]', directive='review held work', estate_discovered_tables=2,
                  estate_ineligible_tables=1""")
    assert read() == [expected]
    db.execute("UPDATE table_manifest SET table_name=NULL WHERE eligibility='NEEDS_REVIEW'")
    assert read() == []  # Even a different scope needs an intact inventory.


@pytest.mark.parametrize("publication", ["dashboard", "genie"], indirect=True)
def test_no_plan_and_unplanned_held_members_do_not_require_wave_proof(publication):
    db, read = publication
    _add_held(db, "sch")
    _both(db, """disposition='REVIEW', next_step_kind='blocked', remaining_reasons='["HELD"]',
                 estate_discovered_tables=2, estate_ineligible_tables=1""")
    assert read() == ["REVIEW"]
    db.executescript("DELETE FROM wave_plan; DELETE FROM wave_status; DELETE FROM table_manifest;")
    _both(db, """plan_run_id=NULL, plan_finished=0, disposition='NOT_ASSESSED', next_step_kind='replan',
                 remaining_reasons='["NOT_ASSESSED"]', estate_discovered_tables=0, estate_ineligible_tables=0""")
    assert read() == ["NOT_ASSESSED"]


def test_cannot_offer_an_action_from_inconsistent_inventory(publication):
    db, read = publication
    _both(db, """disposition='ACTIVE', next_step_kind='optimize', plan_finished=0, remaining_reasons='["OPTIMIZE"]',
                 next_wave_id='w', next_group_key='cat.sch', next_selector='cat.sch', next_bucket='normal',
                 exact_command='review-only'""")
    db.execute("UPDATE wave_status SET wave_state='AWAITING_ACTIONS', optimize_pending=1")
    db.execute("UPDATE table_manifest SET optimize_run_at=NULL")
    assert read() == ["ACTIVE"]
    db.execute("INSERT INTO table_manifest VALUES ('cat.sch.U','DROPPED',NULL,1,NULL,'cat','sch','U')")
    assert read() == ["ACTIVE"]
    db.execute("UPDATE table_manifest SET table_name=NULL WHERE state='DROPPED'")
    assert read() == []
    db.execute("DELETE FROM table_manifest WHERE state='DROPPED'")
    db.execute("INSERT INTO table_manifest VALUES ('CAT.SCH.T','DROPPED',NULL,1,NULL,'CAT','SCH','T')")
    assert read() == []
    db.execute("""UPDATE table_manifest SET full_name='cat.sch.other', catalog='cat',schema='sch',
                  table_name='other',state='VALIDATED' WHERE state='DROPPED'""")
    _both(db, "estate_discovered_tables=2")
    assert read() == []  # No wave accounts for the unstamped second member.


@pytest.mark.parametrize("state", ["VALIDATED", "CLEANED", "CONVERTED_EXTERNAL"])
def test_withhold_finish_if_a_whole_wave_and_status_disappear(publication, state):
    db, read = publication
    db.execute("INSERT INTO table_manifest VALUES ('cat.sch.other',?,NULL,1,1,'cat','sch','other')", (state,))
    _both(db, "estate_discovered_tables=2")
    db.execute("INSERT INTO wave_plan VALUES ('p','w2','cat.sch','normal','cat.sch.other',1,'cat','sch')")
    db.execute("INSERT INTO wave_status VALUES ('p','w2','normal',0,1,0,'DONE',1,0,0,0,0)")
    assert read() == ["FINISHED"]
    # Surviving counts and joins still match. Only the manifest proves the loss.
    db.execute("DELETE FROM wave_plan WHERE wave_id='w2'")
    db.execute("DELETE FROM wave_status WHERE wave_id='w2'")
    assert read() == []



@pytest.mark.parametrize("change", [
    "UPDATE wave_plan SET catalog=UPPER(catalog)",
    "UPDATE wave_plan SET schema=UPPER(schema)",
    "UPDATE wave_plan SET catalog=NULL",
    "UPDATE wave_plan SET schema=''",
    "UPDATE wave_plan SET schema='other'",
    "UPDATE wave_plan SET catalog='cat '",
    "UPDATE wave_plan SET group_key=UPPER(group_key)",
    "UPDATE wave_plan SET group_key='cat.other'",
    "UPDATE wave_plan SET group_key='cat.sch.t'",
    "UPDATE wave_plan SET group_key=''",
])
def test_requires_the_plan_s_own_exact_components_and_legal_group(publication, change):
    # recommendations._index checks the redundant plan side of the join, not only the manifest.
    db, read = publication
    assert read() == ["FINISHED"]
    db.execute(change)
    assert read() == []


def test_plan_component_drift_outside_the_published_scope_withholds_every_scope(publication):
    db, read = publication
    db.executescript("""
        INSERT INTO wave_plan VALUES ('p','w2','cat.other','normal','cat.other.t',1,'cat','other');
        INSERT INTO wave_status SELECT plan_run_id,'w2',bucket,plan_stale,total_tables,dropped,
            wave_state,fully_migrated,optimize_pending,open_post_convert_holding,open_reshare,open_compat
            FROM wave_status;
        INSERT INTO table_manifest VALUES ('cat.other.t','VALIDATED',NULL,1,1,'cat','other','t');
    """)
    _both(db, "estate_discovered_tables=2")
    assert read() == ["FINISHED"]
    db.execute("UPDATE wave_plan SET schema='OTHER' WHERE wave_id='w2'")
    assert read() == []


@pytest.mark.parametrize("publication", ["dashboard", "genie"], indirect=True)
def test_catalog_grain_group_is_legal(publication):
    db, read = publication
    db.execute("UPDATE wave_plan SET group_key='cat'")
    assert read() == ["FINISHED"]
    db.execute("UPDATE wave_plan SET group_key='CAT'")
    assert read() == []


def test_plan_components_keep_internal_spaces_and_unicode(publication):
    db, read = publication
    db.executescript("""
        UPDATE wave_plan SET full_name='my cat.sales data.café', catalog='my cat', schema='sales data',
            group_key='my cat.sales data';
        UPDATE table_manifest SET full_name='my cat.sales data.café', catalog='my cat', schema='sales data',
            table_name='café';
    """)
    _both(db, "scope_key=CASE WHEN scope_key='*' THEN '*' ELSE 'my cat.sales data' END")
    assert read() == ["FINISHED"]
    db.execute("UPDATE wave_plan SET schema='sales  data'")
    assert read() == []

def test_reject_newer_evidence_not_conductor_side_effects(publication):
    db, read = publication
    db.execute("""INSERT INTO audit_log VALUES ('PIN_AUTO_CLEARED',3,NULL,NULL),('CONVERT_AUTHORITY',3,NULL,NULL),
                ('GATE_OWNERSHIP_COVERAGE',3,NULL,NULL),('DEFER_ACTION',2,2,2)""")
    assert read() == ["FINISHED"]
    for change in ("INSERT INTO migration_actions VALUES (3)", "INSERT INTO freeze_ledger VALUES (3)",
                   "INSERT INTO audit_log VALUES ('REOPEN_ACTION',3,NULL,NULL)",
                   "INSERT INTO audit_log VALUES ('LIFECYCLE_CLAIM',NULL,3,NULL)",
                   "INSERT INTO audit_log VALUES ('ENABLE_AUTO_LIQUID',1,1,3)",
                   "UPDATE table_manifest SET operation_id='claim'", "UPDATE table_manifest SET optimize_run_at=3",
                   "UPDATE table_manifest SET optimize_run_at=NULL", "UPDATE wave_status SET optimize_pending=1",
                   "UPDATE wave_status SET open_post_convert_holding=1"):
        db.execute("SAVEPOINT change")
        db.execute(change)
        assert read() == [], change
        db.execute("ROLLBACK TO change")
        db.execute("RELEASE change")
    db.execute("UPDATE table_manifest SET operation_id='claim'")
    _both(db, """disposition='REVIEW', next_step_kind='blocked', plan_finished=0, remaining_reasons='["RECOVERY"]'""")
    assert read() == ["REVIEW"]


def test_optimize_is_current_only_while_owed(publication):
    db, read = publication
    _both(db, """disposition='ACTIVE', next_step_kind='optimize', plan_finished=0, remaining_reasons='["OPTIMIZE"]',
          next_wave_id='w', next_group_key='cat.sch', next_selector='cat.sch', next_bucket='normal'""")
    db.execute("UPDATE wave_status SET wave_state='AWAITING_ACTIONS', optimize_pending=1")
    db.execute("UPDATE table_manifest SET optimize_run_at=NULL")
    assert read() == ["ACTIVE"]
    for change in ("UPDATE wave_status SET optimize_pending=0", "UPDATE wave_status SET fully_migrated=0",
                   "UPDATE wave_status SET open_post_convert_holding=1", "UPDATE table_manifest SET optimize_run_at=1",
                   "UPDATE table_manifest SET operation_id='claim'"):
        db.execute("SAVEPOINT change")
        db.execute(change)
        assert read() == [], change
        db.execute("ROLLBACK TO change")
        db.execute("RELEASE change")
