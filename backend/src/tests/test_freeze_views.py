"""Structural tests for the freeze_plan_by_scope view DDL (string-level; no Spark)."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from migration import freeze_views as fv  # noqa: E402
from migration import freeze_downtime as fd  # noqa: E402


def test_view_name_and_fqn():
    assert fv.FREEZE_PLAN_BY_SCOPE_VIEW == "freeze_plan_by_scope"
    sql = fv.create_freeze_plan_by_scope_view_sql("main", "migration")
    assert "main.migration.freeze_plan_by_scope" in sql


def test_view_projects_the_contract_columns():
    sql = fv.create_freeze_plan_by_scope_view_sql("main", "migration")
    for col in ("scope_catalog", "scope_schema", "full_name", "entity_kind", "entity_id",
                "entity_name", "op_kind", "next_scheduled_run_at", "safety_class",
                "is_recurring", "has_open_freeze_action", "operation_classes"):
        assert col in sql, col


def test_safety_class_case_mirrors_the_pure_classifier():
    # Every safety class the pure classifier can emit must appear as a literal in the CASE.
    sql = fv.create_freeze_plan_by_scope_view_sql("main", "migration")
    for cls in (fd.SAFETY_SAFE_WINDOW, fd.SAFETY_DOWNTIME, fd.SAFETY_WONT_RUN, fd.SAFETY_MANUAL):
        assert f"'{cls}'" in sql, cls


def test_view_unions_writer_sources():
    sql = fv.create_freeze_plan_by_scope_view_sql("main", "migration")
    # writer_sources is a third source, unioned in.
    assert "main.migration.writer_sources" in sql
    assert sql.count("UNION ALL") == 2
    assert "writers AS (" in sql


def test_writer_arm_safety_mirrors_the_pure_classifier():
    # The writers CTE safety CASE must pair each writer_class with the class the pure
    # classifier returns for a STOP_WRITER_JOB action (no drift).
    sql = fv.create_freeze_plan_by_scope_view_sql("main", "migration")
    for wc in ("EVENT_JOB", "SCHEDULED_JOB"):
        expected = fd.classify_freeze_entity(action_kind="STOP_WRITER_JOB", writer_class=wc)
        assert f"= '{wc}' THEN '{expected}'" in sql, (wc, expected)
    ad_hoc_expected = fd.classify_freeze_entity(
        action_kind="STOP_WRITER_JOB",
        writer_class="NOTEBOOK",
    )
    for wc in ("NOTEBOOK", "USER", "EXTERNAL"):
        assert (
            fd.classify_freeze_entity(action_kind="STOP_WRITER_JOB", writer_class=wc)
            == ad_hoc_expected
        ), wc
    assert (
        f"IN ('NOTEBOOK','USER','EXTERNAL') THEN '{ad_hoc_expected}'" in sql
    ), "ad-hoc writers -> MANUAL"
    unknown_expected = fd.classify_freeze_entity(
        action_kind="STOP_WRITER_JOB",
        writer_class="SOMETHING_ELSE",
    )
    assert unknown_expected == fd.SAFETY_UNKNOWN
    assert f"ELSE '{unknown_expected}'" in sql


def test_writer_entity_kinds_and_op():
    sql = fv.create_freeze_plan_by_scope_view_sql("main", "migration")
    assert "'WRITER_JOB'" in sql
    assert "'ADHOC_WRITER'" in sql
    assert "'PAUSE_WRITER_JOB'" in sql


def test_writers_cte_projects_next_run_column():
    sql = fv.create_freeze_plan_by_scope_view_sql("main", "migration")
    # Task 2: writer rows source next-run from writer_sources, not a hard NULL.
    assert "w.next_scheduled_run_at" in sql


def test_writers_cte_dedupes_only_attributable_stream_sinks_and_pipelines():
    sql = fv.create_freeze_plan_by_scope_view_sql("main", "migration")
    # Structured-streaming sink jobs are surfaced by the streams CTE — do not re-label them.
    assert "FROM main.migration.streaming_plan sx" in sql
    assert "upper(sx.role) = 'WRITE'" in sql
    assert "sx.job_or_pipeline_id = w.entity_id" in sql
    assert "sx.actor_workspace_id = w.actor_workspace_id" in sql
    assert "('PIPELINE','DLT_PIPELINE','LAKEFLOW_PIPELINE','DLT')" in sql
    assert "upper(sx.entity_type) IN ('JOB','WORKFLOW')" in sql
    assert "NOT EXISTS" in sql


def _sql():
    return fv.create_freeze_plan_by_scope_view_sql("main", "migration")


def test_compaction_arm_includes_vacuum_actors():
    sql = _sql()
    assert "upper(coalesce(c.operation_class, 'COMPACTION')) IN ('COMPACTION','VACUUM')" in sql
    assert "operation_class) = 'COMPACTION'" not in sql


def test_compaction_arm_collapses_one_job_doing_both_into_one_row():
    sql = _sql()
    arm = sql[sql.index("compaction AS ("):sql.index("streams AS (")]
    assert "GROUP BY" in arm
    assert "concat_ws(',', array_sort(collect_set(operation_class))) AS operation_classes" in arm
    assert "bool_or(is_recurring) AS is_recurring" in arm
    assert "max(next_scheduled_run_at) AS next_scheduled_run_at" in arm


def test_compaction_arm_keys_actors_by_id_or_name():
    # USER actors have actor_id=None and differ only by actor_name: two people stay two rows.
    arm = _sql()[_sql().index("compaction AS ("):_sql().index("streams AS (")]
    assert "max(entity_name) AS entity_name" in arm
    group_by = arm[arm.index("GROUP BY"):]
    assert "coalesce(entity_id, entity_name)" in group_by
    assert "entity_name" not in group_by.replace("coalesce(entity_id, entity_name)", "")
    projection = arm[:arm.index("FROM compaction_actor")]
    assert projection.index("entity_id") < projection.index("max(entity_name)") < projection.index("op_kind")


def test_every_union_arm_projects_operation_classes_last():
    sql = _sql()
    assert sql.count("AS operation_classes") == 3
    for start, end in (("compaction AS (", "streams AS ("), ("streams AS (", "writers AS ("),
                       ("writers AS (", "unioned AS (")):
        arm = sql[sql.index(start):sql.index(end)]
        assert arm.index("safety_class") < arm.index("operation_classes")
    assert "u.operation_classes" in sql


def test_scope_view_distinguishes_table_actors_schema_po_and_unattributed_streams():
    import sqlite3

    sql = (_sql().split(" AS\n", 1)[1].replace("main.migration.", "").replace("<=>", "IS")
           .replace("bool_or(", "max(")
           .replace("concat_ws(',', array_sort(collect_set(operation_class)))", "group_concat(operation_class)"))
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript("""
      CREATE TABLE compaction_sources(catalog, schema, full_name, actor_kind, actor_id, actor_name,
                                      next_scheduled_run_at, is_recurring, operation_class);
      CREATE TABLE streaming_plan(full_name, type, role, job_or_pipeline_id, entity_type, actor_workspace_id);
      CREATE TABLE table_manifest(catalog, schema, full_name);
      CREATE TABLE writer_sources(catalog, schema, full_name, writer_class, entity_type, entity_id,
                                  next_scheduled_run_at, actor_workspace_id);
      CREATE TABLE action_queue_open(catalog, schema, scope, full_name, phase, action_kind, target_kind, target_id);
      INSERT INTO table_manifest VALUES ('c','s','c.s.t');
      INSERT INTO compaction_sources (catalog,schema,full_name,actor_kind,actor_id) VALUES
        ('c','s','c.s.t','JOB','7'), ('c','s','c.s.t','JOB','8'), ('c','s','c.s.u','JOB','7'),
        ('c','s','c.s.t','PIPELINE','8'),
        ('c','s','c.s.u','PREDICTIVE_OPTIMIZATION',NULL), ('c','b','c.b.t','PREDICTIVE_OPTIMIZATION',NULL);
      INSERT INTO action_queue_open VALUES
        ('c','s','TABLE','c.s.t','PRE_CONVERT','FREEZE_COMPACTION','JOB','7'),
        ('c','s','TABLE','c.s.t','PRE_CONVERT','FREEZE_COMPACTION','PIPELINE','8'),
        ('c','s','SCHEMA',NULL,'PRE_CONVERT','FREEZE_COMPACTION','NONE',NULL);
      INSERT INTO streaming_plan VALUES ('c.s.t','UNKNOWN','WRITE',NULL,NULL,NULL),
                                        ('c.s.t','DLT','READ','7','PIPELINE','11');
      INSERT INTO writer_sources VALUES ('c','s','c.s.t','EVENT_JOB','JOB','7',NULL,'22');
    """)
    rows = {(r["full_name"], r["entity_kind"], r["entity_id"]): r for r in db.execute(sql)}
    assert {key for key, r in rows.items() if r["has_open_freeze_action"]} == {
        ("c.s.t", "COMPACTION_JOB", "7"), ("c.s.u", "PO", None), ("c.s.t", "UNKNOWN_COMPACTION", "8")}
    assert ("c.s.t", "WRITER_JOB", "7") in rows  # id alone cannot prove a same-workspace exclusion
    assert ("c.s.t", "PIPELINE", "7") in rows
    manual = rows["c.s.t", "STREAM", None]
    assert manual["op_kind"] is None and manual["safety_class"] == fd.SAFETY_UNKNOWN
    db.executescript("""
      INSERT INTO streaming_plan VALUES ('c.s.t','STRUCTURED_STREAMING','WRITE','7','NOTEBOOK','11');
      INSERT INTO action_queue_open VALUES ('c','s','TABLE','c.s.t','PRE_CONVERT','STOP_STREAM','JOB','7');
    """)
    def open_streams():
        return {r["entity_id"] for r in db.execute(sql) if r["entity_kind"] == "STREAM" and r["has_open_freeze_action"]}
    assert open_streams() == set()
    db.execute("INSERT INTO action_queue_open VALUES ('c','s','TABLE','c.s.t','PRE_CONVERT','STOP_STREAM','NONE',NULL)")
    assert open_streams() == {None, "7"}
    db.close()
