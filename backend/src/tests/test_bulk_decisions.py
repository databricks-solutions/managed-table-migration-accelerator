"""D01-D04: exercise the deployed decision SELECT locally, including its readers."""
import hashlib
import json
import re
import sqlite3
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from migration import compat, parallelism as pl  # noqa: E402
from migration import producer_evidence as pe  # noqa: E402


@pytest.fixture
def db():
    cx = sqlite3.connect(":memory:")
    cx.row_factory = sqlite3.Row
    cx.create_function("size", 1, lambda a: len(json.loads(a)) if a else None)
    cx.create_function("array_contains", 2, lambda a, k: k in json.loads(a) if a else None)
    def get_json(a, path):
        try:
            value = json.loads(a) if a else None
        except json.JSONDecodeError:
            return None
        if path.startswith("$["):
            return value[int(path[2])] if value else None
        for k in path[2:].split("."):
            value = value.get(k) if isinstance(value, dict) else None
        return json.dumps(value, separators=(",", ":")) if isinstance(value, (dict, bool, list)) else value

    cx.create_function("get_json_object", 2, get_json)
    def object_keys(text):
        try:
            obj = json.loads(text) if text else None
            return json.dumps(list(obj)) if isinstance(obj, dict) else None
        except json.JSONDecodeError:
            return None
    cx.create_function("json_object_keys", 1, object_keys)

    def regexp_like(value, pattern):
        # JVM shorthand classes are ASCII unless the pattern opts into Unicode.
        if pattern.startswith("(?U)"):
            return bool(value and re.search(pattern[4:], value))
        return bool(value and re.search(pattern, value, re.ASCII))

    cx.create_function("regexp_like", 2, regexp_like)
    cx.create_function("regexp_extract_all", 3, lambda a, pat, group: json.dumps(re.findall(pat, a)))
    cx.create_function("encode", 2, lambda s, charset: s.encode(charset))
    cx.create_function("conv", 3, lambda s, base, out: str(int(s, base)))
    cx.create_function("chr", 1, chr)
    cx.create_function("date_trunc", 2, lambda unit, ts: ts and ts[:19])
    # Spark emits UTF-8 here. Python's default ensure_ascii would hide a receipt mismatch.
    cx.create_function("array", -1, lambda *xs: json.dumps(xs, separators=(",", ":"), ensure_ascii=False))
    cx.create_function("to_json", 1, lambda a: a)
    cx.create_function("sort_array", 1, lambda a: json.dumps(sorted(json.loads(a)), separators=(",", ":")))
    cx.create_function("concat_ws", 2, lambda sep, a: sep.join(json.loads(a)))
    cx.create_function("sha2", 2, lambda a, bits: hashlib.sha256(a.encode()).hexdigest())
    cx.create_function("IF", 3, lambda condition, a, b: a if condition else b)
    cx.create_function("split_part", 3, lambda a, sep, i: (a.split(sep) + [""] * i)[i - 1] if a else None)
    cx.create_function("binding", 3, lambda a, n, k: get_json(a, "$.conversion_cycles") and
                       json.loads(a)["conversion_cycles"].get(n, {}).get(k))
    cx.executescript("""
        CREATE TABLE wave_plan(plan_run_id, wave_id, wave_order, bucket, group_key, catalog, schema,
                               full_name, planned_table_count);
        CREATE TABLE table_manifest(full_name, catalog, schema, table_name, eligibility, state, operation_id,
                                    state_revision, conversion_cycle_id, validation_operation_id,
                                    validation_failed, optimize_run_at, has_streaming_writer);
        CREATE TABLE wave_parallel_groups(plan_run_id, wave_id, wave_order, bucket, group_key, batch_id,
                  batch_order, parallel_degree, blocked_from_parallel, conflict_reason, table_count,
                  size_bytes, est_copy_min, max_downtime_min, recommended_warehouse);
        CREATE TABLE wave_status(plan_run_id, wave_id, wave_order, bucket, wave_state, plan_stale,
                  total_tables, dry_run_ok, converting, converted, validated, cleaned, converted_external,
                  rolled_back, blocked, dropped, fully_migrated, optimize_pending, open_pre_convert,
                  open_pre_convert_auto, open_pre_convert_manual, open_pre_convert_lease_unverified,
                  open_post_convert, open_post_convert_holding, open_reshare, open_compat, open_blocking,
                  open_lease, readers_undecided, readers_fgac_required, wave_writer_verdict,
                  wave_next_scheduled_write_at, deferred_post_convert);
        CREATE TABLE freeze_ledger(ledger_key, operation_id, resource_key, status, dry_run, verified_at,
                  restore_verified_at, restore_operation_id, restore_started_at, restart_id,
                  plan_run_id, wave_id, catalog, schema, full_name, scope, op_kind, target_kind, target_id, evidence);
        CREATE TABLE streaming_plan(full_name, job_or_pipeline_id, type, actor_workspace_id, role, entity_type);
        CREATE TABLE migration_resource_claims(resource_key, operation_id, status, ledger_keys, pins, restore_operation_id);
        CREATE TABLE migration_actions(action_key, scope, full_name, catalog, schema, action_kind, phase, status, resolution);
        CREATE TABLE audit_log(full_name, audit_id, action, phase, operation_id, conversion_cycle_id, uc_table_id,
            plan_run_id, wave_id, from_state, to_state, runtime_version, sql_command, start_time, end_time,
            pre_convert_version, pre_convert_num_files, pre_convert_size_bytes, error_class, error_message, detail);
        CREATE TRIGGER validated AFTER INSERT ON table_manifest WHEN NEW.state IN ('VALIDATED','CLEANED')
        BEGIN
          INSERT INTO audit_log VALUES
          (NEW.full_name,NEW.full_name||'i','CONVERT','STARTED','op','cycle','uc','old','old','DRY_RUN_OK','CONVERTING',
          '17.3','ALTER TABLE `'||replace(NEW.full_name,'.','`.`')||'` SET MANAGED;','2025-01-01','2025-01-01',1,1,1,NULL,NULL,NULL),
          (NEW.full_name,NEW.full_name||'s','CONVERT','SUCCESS','op','cycle','uc','old','old','CONVERTING','CONVERTED',
          '17.3','ALTER TABLE `'||replace(NEW.full_name,'.','`.`')||'` SET MANAGED;','2025-01-01','2025-01-01',1,1,1,NULL,NULL,NULL),
          (NEW.full_name,NEW.full_name||'b','VALIDATE','STARTED','check','cycle','uc','old','old',NULL,NULL,NULL,NULL,
          NULL,NULL,NULL,NULL,NULL,NULL,NULL,'{"stage":"validate","kind":"conversion_cycle","conversion_operation_id":"op"}'),
          (NEW.full_name,NEW.full_name||'v','VALIDATE','SUCCESS','check',NULL,NULL,'old','old',NULL,'VALIDATED',NULL,NULL,
          NULL,NULL,NULL,NULL,NULL,NULL,NULL,'{"stage":"validate","kind":"verdict"}');
        END;
    """)
    yield cx
    cx.close()


def wave(db, n, state="DRY_RUN_OK", batch=1, bucket="normal", degree=2):
    wid, sch, group, name = f"w{n}", f"s{n}", f"c.s{n}", f"c.s{n}.t"
    done = state in ("VALIDATED", "CLEANED", "CONVERTED_EXTERNAL")
    ws = {"DRY_RUN_OK": "READY", "BLOCKED": "BLOCKED", "ROLLED_BACK": "ROLLED_BACK"}.get(
        state, "DONE" if done or state == "DROPPED" else "IN_PROGRESS" if state in ("CONVERTED", "CONVERTING") else "PLANNED")
    db.execute("INSERT INTO wave_plan VALUES ('p',?,?,?,?, 'c',?,?,1)", (wid, n-1, bucket, group, sch, name))
    db.execute("INSERT INTO table_manifest VALUES (?, 'c', ?, 't','ELIGIBLE',?,NULL,1,'cycle','check',0,1,?)",
               (name, sch, state, bucket == "streaming"))
    db.execute("""INSERT INTO wave_parallel_groups VALUES ('p',?,?,?,?,?,?,?,?,NULL,1,10,1,1,'SMALL')""",
               (wid, n-1, bucket, group, f"b{batch}", batch, degree, degree == 1))
    counts = [state == s for s in ("DRY_RUN_OK", "CONVERTING", "CONVERTED", "VALIDATED", "CLEANED",
                                   "CONVERTED_EXTERNAL", "ROLLED_BACK", "BLOCKED", "DROPPED")]
    if bucket == "streaming":
        db.execute("INSERT INTO streaming_plan VALUES (?, '7', 'STRUCTURED_STREAMING', '1','WRITE','JOB')", (name,))
    db.execute("""INSERT INTO wave_status VALUES ('p',?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,0,
               0,0,0,0,0,0,0,0,0,0,0,0,'UNKNOWN',NULL,0)""",
               (wid, n-1, bucket, ws, state != "DROPPED", *counts, done))


def freeze(db, status="FROZEN"):
    if not db.execute("SELECT 1 FROM streaming_plan WHERE full_name='c.s1.t'").fetchone():
        db.execute("INSERT INTO streaming_plan VALUES ('c.s1.t','7','STRUCTURED_STREAMING','1','READ','JOB')")
    db.execute("""INSERT INTO freeze_ledger VALUES ('STOP_STREAM_JOB|c.s1.t|7','op','["1","JOB","7"]',?,
               false,'2025-01-01',NULL,NULL,NULL,NULL,'old','old','c','s1','c.s1.t','TABLE','STOP_STREAM_JOB','JOB','7',NULL)""",
               (status,))
    db.execute("""INSERT INTO migration_resource_claims VALUES ('["1","JOB","7"]','op',?,
               '["STOP_STREAM_JOB|c.s1.t|7"]','[]',NULL)""", (status,))
    db.execute("UPDATE freeze_ledger SET evidence=?", (json.dumps(workload_evidence()),))
    db.execute("ALTER TABLE freeze_ledger ADD COLUMN action_key DEFAULT 'STOP_STREAM|c.s1.t|7'")
    db.execute("ALTER TABLE freeze_ledger ADD COLUMN original_json")
    db.execute("UPDATE freeze_ledger SET original_json=?", (before_image(),))


def before_image(po=False, *, omit=(), **overrides):
    data = dict(snapshot_id="f"*32, target_kind="JOB", target_id="7", op_kinds=["STOP_STREAM_JOB"],
                prior_run_id=None, prior_pause_status=None, prior_po_enabled=None, trigger_type=None)
    if po:
        data.update(target_kind="NONE", target_id=None, catalog="c", schema="s1", op_kinds=["DISABLE_PO"],
                    prior_po_setting="ENABLE", prior_po_enabled=True, schema_id="schema-id")
    else:
        data.update(trigger_type="UNSCHEDULED", trigger_settings_json="{}", active_run_ids=[])
    data.update(overrides)
    for key in omit:
        del data[key]
    data["digest"] = hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return json.dumps(data, sort_keys=True, separators=(",", ":"))


def workload_evidence():
    return dict(ledger_key="STOP_STREAM_JOB|c.s1.t|7", workspace_id="1",
                origin=dict(workspace_id="1", workspace_decision="local", requires_confirmation=False,
                            origin_digest="a"*64), restore={"policy": "prefer_po"},
                restore_started_at="2025-01-02T00:00:00+00:00")


def publication(db, *, shared=(), external_readers=(), alter_receipt=None):
    # Run the production query, not a second classifier or a SQL text assertion.
    for col in ("table_type", *pe.COLUMNS, "is_delta_shared", "needs_compatibility_mode",
                "has_below_floor_consumer", "convert_window_ready", "convert_window_slack_min"):
        db.execute(f"ALTER TABLE table_manifest ADD COLUMN {col}")
    for col in ("wave_seq_in_group", "wave_count_in_group", "has_streaming", "est_data_copy_minutes",
                "est_downtime_minutes", "downstream_consumer_count"):
        db.execute(f"ALTER TABLE wave_plan ADD COLUMN {col}")
    db.execute("UPDATE wave_plan SET wave_seq_in_group=1, wave_count_in_group=1, has_streaming=bucket='streaming'")
    op = "profile:" + "a"*32
    db.execute("""UPDATE table_manifest SET table_type='MANAGED', producer_access=?, producer_actions=?,
                  producer_stream=?, producer_compaction=?, producer_writer=?""",
               (pe.receipt(op, True, kind="access"), pe.receipt(op, True, kind="actions"),
                pe.receipt(op, True, kind="stream", details=[]),
                pe.receipt(op, True, kind="compaction", details=[]),
                pe.receipt(op, True, kind="writer", details=[], actors=[])))
    db.executemany("UPDATE table_manifest SET is_delta_shared=true WHERE full_name=?", [(n,) for n in shared])
    db.executemany("UPDATE table_manifest SET needs_compatibility_mode=true WHERE full_name=?",
                   [(n,) for n in external_readers])
    db.execute("ALTER TABLE migration_actions ADD COLUMN completed_at")
    db.execute("ALTER TABLE migration_actions ADD COLUMN completed_by DEFAULT 'operator'")
    db.execute("ALTER TABLE migration_actions ADD COLUMN target_kind DEFAULT 'SHARE'")
    db.execute("ALTER TABLE migration_actions ADD COLUMN target_id")
    db.execute("UPDATE migration_actions SET target_kind='TABLE' WHERE action_kind='ENABLE_COMPAT'")
    db.execute("UPDATE migration_actions SET completed_at='2025-01-02 00:00:00' WHERE status='DONE'")
    db.execute("ALTER TABLE audit_log ADD COLUMN operator DEFAULT 'operator'")
    db.execute("ALTER TABLE audit_log ADD COLUMN created_at")
    db.execute("UPDATE audit_log SET created_at=end_time")
    for (name,) in db.execute("SELECT DISTINCT full_name FROM streaming_plan"):
        detail = [dict(r) for r in db.execute("SELECT * FROM streaming_plan WHERE full_name=?", (name,))]
        db.execute("UPDATE table_manifest SET producer_stream=? WHERE full_name=?",
                   (pe.receipt("a"*32, True, kind="stream", details=detail), name))
    if alter_receipt:
        db.execute(alter_receipt)
    if not any(col[1] == "action_key" for col in db.execute("PRAGMA table_info(freeze_ledger)")):
        db.execute("ALTER TABLE freeze_ledger ADD COLUMN action_key")
        db.execute("ALTER TABLE freeze_ledger ADD COLUMN original_json")
    for col in ("prior_run_id", "prior_pause_status", "prior_po_enabled", "trigger_type"):
        db.execute(f"ALTER TABLE freeze_ledger ADD COLUMN {col}")
    db.execute("UPDATE freeze_ledger SET trigger_type='UNSCHEDULED' WHERE target_kind='JOB'")
    db.execute("UPDATE freeze_ledger SET prior_po_enabled=true WHERE target_kind='NONE'")
    db.execute("ALTER TABLE migration_resource_claims ADD COLUMN revision DEFAULT 1")
    db.execute("ALTER TABLE migration_resource_claims ADD COLUMN write_id DEFAULT 'id'")
    db.execute("ALTER TABLE migration_resource_claims ADD COLUMN restore_from")
    db.execute("UPDATE migration_resource_claims SET restore_from='FROZEN' WHERE status='UNFROZEN'")
    ddl = pl.create_bulk_decisions_view_sql("c", "m").replace("c.m.", "")
    ddl = re.sub(r"element_at\(from_json\(get_json_object\(l.evidence, '\$\.conversion_cycles'\), "
                 r"'MAP<STRING,STRUCT<[^']+>>'\), l.full_name\)\.(\w+)", r"binding(l.evidence,l.full_name,'\1')", ddl)
    ddl = ddl.replace("COUNT_IF(", "SUM(").replace("collect_list(", "json_group_array(")
    ddl = ddl.replace("collect_set(", "json_group_array(DISTINCT ").replace("<=>", "IS")
    # Map Spark's two array transforms to nested SQLite rowsets, evaluating
    # the actual SQL escape cases on the original UTF-16 code units.
    ddl = re.sub(r"transform\(regexp_extract_all\((.*?)\), unit ->\s*(CASE unit.*?END\s+END)\)",
                 lambda m: "(SELECT json_group_array(" + m[2].replace("unit", "u.value")
                 + ") FROM json_each(regexp_extract_all(" + m[1] + ")) u)", ddl, flags=re.S)
    ddl = re.sub(r"transform\(array\((.*?)\), field_value ->\s*(CASE WHEN field_value.*?END)\)\) \|\| '\]'",
                 lambda m: "(SELECT json_group_array(" + m[2].replace("field_value", "f.value")
                 + ") FROM json_each(array(" + m[1] + ")) f)) || ']'", ddl, flags=re.S)
    ddl = ddl.replace("try_cast(get_json_object(l.evidence,'$.restore_started_at') AS TIMESTAMP)",
                      "date(get_json_object(l.evidence,'$.restore_started_at'))")
    ddl = ddl.replace("explode(ledger_keys) AS ledger_key FROM claims",
                      "keys.value AS ledger_key FROM claims, json_each(ledger_keys) keys")
    db.execute(ddl.replace("CREATE OR REPLACE VIEW", "CREATE VIEW").replace("current_timestamp()", "CURRENT_TIMESTAMP"))
    return _published_rows(db)


def _published_rows(db):
    sql = pl.batch_joined_sql("c.m.wave_parallel_groups", "c.m.wave_status", "p").replace("c.m.", "")
    rows = [dict(row) for row in db.execute(sql)]
    for row in rows:
        for _, key, dtype in pl.BATCH_JOINED_COLUMNS:
            if dtype == "BOOLEAN" and row.get(key) is not None:
                row[key] = bool(row[key])
    return rows


def read(db):
    rows = publication(db)
    return pl.batch_readiness(rows, rows)


def _assert_unknown(rows):
    # Check the view itself: the adapter can also refuse bad evidence on its own.
    assert rows
    for row in rows:
        assert row["batch_disposition"] == "UNKNOWN"
        assert row["batch_rollup"] == "BLOCKED" and row["batch_next_step"] is None
        assert not row["batch_evidence_complete"] and not row["batch_recommended"]
        assert not row["batch_plan_finished"] and not row["batch_all_validated"]
    batches = pl.batch_readiness(rows, rows)
    assert batches and all(pl.next_bulk_step(b) is None for b in batches)
    assert pl.recommended_batch(batches) is None


@pytest.mark.parametrize("state,eligibility", [
    ("DROPPED", "ELIGIBLE"), ("NEEDS_REVIEW", "NEEDS_REVIEW"), ("ELIGIBLE", "ELIGIBLE"),
])
def test_manifest_identity_precedes_planned_scope(db, state, eligibility):
    wave(db, 1, "VALIDATED")
    wave(db, 2, "VALIDATED")
    wave(db, 3, batch=2)
    wave(db, 4, batch=2)
    db.execute("""INSERT INTO table_manifest(full_name,catalog,schema,table_name,state,eligibility)
                  VALUES ('c.s1.U','c','s1','U',?,?)""", (state, eligibility))
    finished, ready = read(db)
    assert finished["plan_finished"] and pl.next_bulk_step(finished) == "bulk_done"
    assert ready["recommended"] and pl.next_bulk_step(ready) == "bulk_convert"

    # Only the unplanned name changes. Both exact joins and all wave counts still match.
    db.execute("UPDATE table_manifest SET full_name='c.s1.T',table_name='T' WHERE full_name='c.s1.U'")
    _assert_unknown(_published_rows(db))


def test_collision_between_two_unplanned_rows_is_not_filtered_out(db):
    wave(db, 1)
    wave(db, 2)
    db.execute("""INSERT INTO table_manifest(full_name,catalog,schema,table_name,state,eligibility) VALUES
                  ('c.s.u','c','s','u','DROPPED','ELIGIBLE'), ('c.s.U','c','s','U','NEEDS_REVIEW','NEEDS_REVIEW')""")
    _assert_unknown(publication(db))


@pytest.mark.parametrize("name,catalog,schema,table", [
    (None, "c", "s", "u"), ("", "c", "s", "u"), ("   ", "c", "s", "u"),
    ("c.s.u", "c", "s", None), ("c.s.u", "c", "s", "U"),
    (".s.u", "", "s", "u"), ("c..u", "c", "", "u"), ("c.s.", "c", "s", ""),
    ("c.d.s.u", "c.d", "s", "u"), ("c.s.d.u", "c", "s.d", "u"), ("c.s.u.d", "c", "s", "u.d"),
    (" c.s.u", " c", "s", "u"), ("c.s .u", "c", "s ", "u"), ("c.s.\tu", "c", "s", "\tu"),
])
def test_malformed_unplanned_identity_blocks_completion(db, name, catalog, schema, table):
    wave(db, 1, "VALIDATED")
    wave(db, 2, "VALIDATED")
    db.execute("""INSERT INTO table_manifest(full_name,catalog,schema,table_name,state,eligibility)
                  VALUES (?,?,?,?,'DROPPED','ELIGIBLE')""", (name, catalog, schema, table))
    _assert_unknown(publication(db))


@pytest.mark.parametrize("catalog,schema,table", [
    ("\u00a0c", "s", "u"), ("c\u2003", "s", "u"),
    ("c", "\u202fs", "u"), ("c", "s\u3000", "u"),
    ("c", "s", "\u0085u"), ("c", "s", "u\u00a0"),
    *(("c", "s", f"u{chr(n)}") for n in range(28, 32)),
])
def test_manifest_component_edge_whitespace(db, catalog, schema, table):
    wave(db, 1)
    wave(db, 2)
    db.execute("""INSERT INTO table_manifest(full_name,catalog,schema,table_name,state,eligibility)
                  VALUES (?,?,?,?,'DROPPED','ELIGIBLE')""", (f"{catalog}.{schema}.{table}", catalog, schema, table))
    _assert_unknown(publication(db))


def test_manifest_component_internal_spaces_are_valid(db):
    wave(db, 1)
    wave(db, 2)
    db.execute("""INSERT INTO table_manifest(full_name,catalog,schema,table_name,state,eligibility)
                  VALUES ('my cat.my schema.my table','my cat','my schema','my table','DROPPED','ELIGIBLE')""")
    [batch] = read(db)
    assert batch["recommended"] and pl.next_bulk_step(batch) == "bulk_convert"


@pytest.mark.parametrize("schema", ["s1", "S1"])
def test_duplicate_across_waves_with_intact_counts(db, schema):
    wave(db, 1, "CONVERTED_EXTERNAL")
    wave(db, 2, "VALIDATED")
    wave(db, 3, "CONVERTED_EXTERNAL", batch=2)
    wave(db, 4, batch=2)
    # A different group key keeps the chunk counts independent. For the case-only
    # collision each wave even has its own exact manifest match.
    db.execute("UPDATE wave_parallel_groups SET group_key='c' WHERE wave_id='w3'")
    db.execute("UPDATE wave_plan SET group_key='c',schema=?,full_name=? WHERE wave_id='w3'",
               (schema, f"c.{schema}.t"))
    if schema == "S1":
        db.execute("UPDATE table_manifest SET schema='S1',full_name='c.S1.t' WHERE schema='s3'")
    _assert_unknown(publication(db))


@pytest.mark.parametrize("state", ["VALIDATED", "CLEANED", "CONVERTED_EXTERNAL"])
def test_missing_terminal_wave_and_status_cannot_shrink_a_group(db, state):
    wave(db, 1, "VALIDATED", degree=3)
    wave(db, 2, "VALIDATED", degree=3)
    # Only the manifest and the original batch still record the third wave's work.
    db.execute("""INSERT INTO table_manifest VALUES ('c.s3.t','c','s3','t','ELIGIBLE',?,
                  NULL,1,'cycle','check',0,1,0)""", (state,))
    db.execute("""INSERT INTO wave_parallel_groups VALUES
                  ('p','w3',2,'normal','c.s3','b1',1,3,0,NULL,1,10,1,1,'SMALL')""")
    _assert_unknown(publication(db))


def test_replan_only_current_groups_participate_in_windows(db):
    wave(db, 1)
    wave(db, 2)
    db.execute("UPDATE wave_parallel_groups SET plan_run_id='previous'")
    db.execute("INSERT INTO wave_parallel_groups SELECT * FROM wave_parallel_groups")
    db.execute("UPDATE wave_parallel_groups SET plan_run_id='p' WHERE rowid>2")
    rows = publication(db)
    assert [tuple(r) for r in db.execute("SELECT DISTINCT plan_run_id,group_count FROM bulk_decisions")] == [("p", 2)]
    [batch] = pl.batch_readiness(rows, rows)
    assert batch["recommended"] and pl.next_bulk_step(batch) == "bulk_convert"


@pytest.mark.parametrize("other", ["old", None, " "])
def test_history_cannot_repair_a_mixed_generation(db, other):
    wave(db, 1)
    wave(db, 2)
    db.execute("UPDATE wave_plan SET plan_run_id=? WHERE wave_id='w1'", (other,))
    db.execute("UPDATE wave_parallel_groups SET plan_run_id=? WHERE wave_id='w1'", (other,))
    publication(db)
    assert not db.execute("SELECT 1 FROM bulk_decisions").fetchall()


@pytest.mark.parametrize("name", ["café", "café🍵", 'a\\"😃', "漢字", "line\n\x1f\x7f"])
def test_unicode_stream_matches_unchanged_producer_receipt(db, name):
    wave(db, 1, "VALIDATED", bucket="streaming", degree=1)
    freeze(db)
    full = "c.s1." + name
    db.execute("UPDATE table_manifest SET full_name=?,table_name=?", (full, name))
    db.execute("UPDATE wave_plan SET full_name=?", (full,))
    db.execute("UPDATE audit_log SET full_name=?,sql_command=replace(sql_command,'`t`',?)", (full, f"`{name}`"))
    db.execute("UPDATE streaming_plan SET full_name=?", (full,))
    db.execute("""INSERT INTO streaming_plan SELECT full_name,job_or_pipeline_id,type,actor_workspace_id,'READ',entity_type
                  FROM streaming_plan""")
    key = f"STOP_STREAM_JOB|{full}|7"
    db.execute("UPDATE freeze_ledger SET full_name=?,ledger_key=?,action_key=?,evidence=?",
               (full, key, f"STOP_STREAM|{full}|7", json.dumps(dict(workload_evidence(), ledger_key=key))))
    db.execute("UPDATE migration_resource_claims SET ledger_keys=?", (json.dumps([key]),))
    [batch] = read(db)
    assert pl.next_bulk_step(batch) == "bulk_unfreeze"
    db.execute("DELETE FROM streaming_plan WHERE role='READ'")
    assert db.execute("SELECT batch_next_step FROM bulk_decisions").fetchone()[0] is None


@pytest.mark.parametrize("changes", [
    dict(op_kinds=["PAUSE_JOB"]), dict(op_kinds=["PAUSE_JOB", "STOP_STREAM_JOB"]),
    dict(op_kinds=["STOP_STREAM_JOB", "STOP_STREAM_JOB"]), dict(omit=["op_kinds"]),
    dict(op_kinds='["STOP_STREAM_JOB"]'), dict(target_id=7),
    dict(omit=["prior_run_id"]), dict(omit=["prior_pause_status"]), dict(omit=["trigger_type"]),
    dict(prior_run_id="45"), dict(trigger_type="CONTINUOUS"), dict(omit=["trigger_settings_json"]),
])
def test_valid_digest_cannot_attest_wrong_resource_snapshot(db, changes):
    wave(db, 1, "VALIDATED", bucket="streaming", degree=1)
    restored(db)
    db.execute("UPDATE freeze_ledger SET original_json=?", (before_image(**changes),))
    [batch] = read(db)
    assert not batch["plan_finished"] and pl.next_bulk_step(batch) is None


@pytest.mark.parametrize("both", [True, False])
def test_snapshot_roles_are_the_whole_physical_group(db, both):
    wave(db, 1, "VALIDATED", bucket="streaming", degree=1)
    restored(db)
    db.execute("INSERT INTO freeze_ledger SELECT * FROM freeze_ledger")
    db.execute("""UPDATE freeze_ledger SET op_kind='PAUSE_JOB',ledger_key='PAUSE_JOB|c.s1.t|7',
                  action_key='FREEZE_COMPACTION|c.s1.t|7',evidence=replace(evidence,'STOP_STREAM_JOB','PAUSE_JOB')
                  WHERE rowid=2""")
    db.execute("""UPDATE migration_resource_claims SET ledger_keys='["PAUSE_JOB|c.s1.t|7","STOP_STREAM_JOB|c.s1.t|7"]'""")
    if both:
        db.execute("UPDATE freeze_ledger SET original_json=?", (before_image(op_kinds=["PAUSE_JOB", "STOP_STREAM_JOB"]),))
    [batch] = read(db)
    assert batch["plan_finished"] is both


@pytest.mark.parametrize("case,step", [
    ("missing", None), ("obsolete", None), ("no_audit", None), ("stale", None), ("wrong_cycle", None),
    ("wrong_table", None), ("unverified", None), ("partial", None), ("empty_reason", None),
    ("deferred_no_audit", None), ("deferred_reopened", None), ("deferred", "bulk_done"),
    ("verified", "bulk_done"), ("multiple", "bulk_done"), ("open", "bulk_reshare"),
    ("wrong_target", None), ("wrong_operator", None), ("wrong_time", None), ("wrong_uc_id", None),
    ("bad_share", None), ("preview_only", None), ("stale_action", None),
    ("wrong_plan", None), ("wrong_wave", None), ("error", None), ("duplicate_share", None),
    ("deferred_error", None), ("deferred_no_operator", None),
])
def test_shared_table_requires_its_own_current_reshare_or_deferral(db, case, step):
    wave(db, 1, "VALIDATED", bucket="share")
    wave(db, 2, "VALIDATED", bucket="share")
    status = {"obsolete": "OBSOLETE", "open": "OPEN"}.get(case, "DONE")
    resolution = "verified against platform state"
    if case.startswith("deferred") or case == "empty_reason":
        status = "DEFERRED"
        resolution = " " if case == "empty_reason" else "deferred: owner notified"
    if case != "missing":
        db.execute("""INSERT INTO migration_actions VALUES ('RESHARE_D2D|c.s1.t|-','TABLE','c.s1.t','c','s1',
                      'RESHARE_D2D','POST_CONVERT',?,?)""", (status, resolution))
    if status == "DEFERRED":
        db.execute("UPDATE wave_status SET deferred_post_convert=1 WHERE wave_id='w1'")
        if case != "deferred_no_audit":
            db.execute("""INSERT INTO audit_log(full_name,audit_id,action,phase,end_time,detail)
                          VALUES ('c.s1.t','d','DEFER_ACTION','SUCCESS','2024-01-01','RESHARE_D2D|c.s1.t|-: deferred: owner notified')""")
        if case == "deferred_reopened":
            db.execute("""INSERT INTO audit_log(full_name,audit_id,action,phase,end_time,detail)
                          VALUES ('c.s1.t','r','REOPEN_ACTION','SUCCESS','2024-01-02','RESHARE_D2D|c.s1.t|-: reopened')""")
    if status == "OPEN":
        db.execute("""UPDATE wave_status SET open_reshare=1,open_post_convert=1,open_post_convert_holding=1,
                      wave_state='AWAITING_ACTIONS' WHERE wave_id='w1'""")
    if case != "no_audit" and status == "DONE":
        for share in (["one", "two"] if case in ("partial", "multiple") else ["one"]):
            verified = case != "unverified" and not (case == "partial" and share == "two")
            db.execute("""INSERT INTO audit_log(full_name,audit_id,action,phase,end_time,conversion_cycle_id,detail)
                          VALUES (?,?,'RESHARE','SUCCESS',?,?,?)""",
                       ("c.s2.t" if case == "wrong_table" else "c.s1.t", share,
                        "2024-12-01 00:00:00" if case == "stale" else "2025-01-02 00:00:00.123456",
                        "previous" if case == "wrong_cycle" else None,
                        f"re-shared to {share} verified={verified} :: present_in_share={verified} after re-add to {share}"))
    mutation = {
        "wrong_target": "UPDATE migration_actions SET target_kind='TABLE'",
        "wrong_operator": "UPDATE migration_actions SET completed_by='other'",
        "wrong_time": "UPDATE audit_log SET created_at=NULL WHERE action='RESHARE'",
        "wrong_uc_id": "UPDATE audit_log SET uc_table_id='other' WHERE action='RESHARE'",
        "wrong_plan": "UPDATE audit_log SET plan_run_id='p' WHERE action='RESHARE'",
        "wrong_wave": "UPDATE audit_log SET wave_id='w1' WHERE action='RESHARE'",
        "error": "UPDATE audit_log SET error_message='failure' WHERE action='RESHARE'",
        "deferred_error": "UPDATE audit_log SET error_class='failure' WHERE action='DEFER_ACTION'",
        "deferred_no_operator": "UPDATE audit_log SET operator=NULL WHERE action='DEFER_ACTION'",
        "duplicate_share": """INSERT INTO audit_log(full_name,audit_id,action,phase,end_time,created_at,detail)
                              SELECT full_name,'copy',action,phase,end_time,created_at,detail FROM audit_log WHERE action='RESHARE'""",
        "bad_share": "UPDATE audit_log SET detail=replace(detail,'add to one','add to another') WHERE action='RESHARE'",
        "preview_only": "UPDATE audit_log SET phase='SKIPPED' WHERE action='RESHARE'",
        "stale_action": "UPDATE migration_actions SET completed_at='2024-12-01 00:00:00'",
    }
    rows = publication(db, shared=["c.s1.t"], alter_receipt=mutation.get(case))
    [batch] = pl.batch_readiness(rows, rows)
    assert pl.next_bulk_step(batch) == step
    if step is None:
        assert batch["disposition"] in ("REVIEW", "UNKNOWN") and not batch["plan_finished"]


@pytest.mark.parametrize("case,step", [
    ("missing", None), ("other_member", None), ("obsolete", None), ("wrong_key", None),
    ("wrong_target", None), ("wrong_cycle", None), ("wrong_plan", None), ("wrong_table_id", None),
    ("stale", None), ("no_audit", None), ("preview_only", None), ("unverified", None),
    ("substring", None), ("wrong_operator", None), ("tied", None), ("later_failure", None),
    ("deferred_no_audit", None), ("deferred_reopened", None), ("deferred_mismatch", None),
    ("deferred_future", None), ("deferred_blank", None), ("open_not_counted", None),
    ("closed_counted_open", None), ("missing_before_optimize", None),
    ("verified", "bulk_done"), ("multi_format", "bulk_done"), ("deferred", "bulk_done"),
    ("open", "bulk_compat"), ("in_progress", "bulk_compat"),
])
def test_compat_requires_positive_table_evidence(db, case, step):
    wave(db, 1, "VALIDATED", bucket="compat")
    wave(db, 2, "VALIDATED", bucket="compat")
    key = "ENABLE_COMPAT|c.s1.t|-"
    status = {"obsolete": "OBSOLETE", "open": "OPEN", "in_progress": "IN_PROGRESS",
              "open_not_counted": "OPEN"}.get(case, "DONE")
    resolution = "verified against platform state"
    if case.startswith("deferred"):
        status, resolution = "DEFERRED", f"deferred: {compat.OPEN_APIS_REASON}"
        if case == "deferred_blank":
            resolution = "deferred: \t"
        db.execute("UPDATE wave_status SET deferred_post_convert=1 WHERE wave_id='w1'")
        if case != "deferred_no_audit":
            db.execute("""INSERT INTO audit_log(full_name,audit_id,action,phase,end_time,detail)
                          VALUES ('c.s1.t','d','DEFER_ACTION','SUCCESS','2024-01-01',?)""", (f"{key}: {resolution}",))
        if case == "deferred_reopened":
            db.execute("""INSERT INTO audit_log(full_name,audit_id,action,phase,end_time,detail)
                          VALUES ('c.s1.t','r','REOPEN_ACTION','SUCCESS','2024-01-02',?)""", (f"{key}: reopened",))
    if case not in ("missing", "missing_before_optimize"):
        db.execute("""INSERT INTO migration_actions VALUES
                      (?,'TABLE','c.s1.t','c','s1','ENABLE_COMPAT','POST_CONVERT',?,?)""", (key, status, resolution))
    if case in ("open", "in_progress", "closed_counted_open"):
        db.execute("""UPDATE wave_status SET open_compat=1,open_post_convert=1,open_post_convert_holding=1,
                      wave_state='AWAITING_ACTIONS' WHERE wave_id='w1'""")
    if case == "missing_before_optimize":
        db.execute("UPDATE table_manifest SET optimize_run_at=NULL")
        db.execute("UPDATE wave_status SET optimize_pending=1,wave_state='AWAITING_ACTIONS'")
    if status == "DONE" and case != "no_audit":
        formats = {"substring": "incompatibility", "multi_format": "iceberg, Compatibility "}.get(case, "compatibility")
        detail = f"Compatibility Mode enabled verified={case != 'unverified'} :: enabledFormats='{formats}'"
        db.execute("""INSERT INTO audit_log(full_name,audit_id,action,phase,end_time,detail)
                      VALUES ('c.s1.t','a','ENABLE_COMPAT','SUCCESS','2025-01-02 00:00:00.123456',?)""", (detail,))
        if case == "tied":
            db.execute("""INSERT INTO audit_log(full_name,audit_id,action,phase,end_time,detail)
                          VALUES ('c.s1.t','b','ENABLE_COMPAT','SUCCESS','2025-01-02 00:00:00.123456',?)""", (detail,))
        if case == "later_failure":
            db.execute("""INSERT INTO audit_log(full_name,audit_id,action,phase,end_time)
                          VALUES ('c.s1.t','b','ENABLE_COMPAT','FAILED','2025-01-03')""")
    mutation = {
        "wrong_key": "UPDATE migration_actions SET action_key='wrong'",
        "wrong_target": "UPDATE migration_actions SET target_kind='SHARE'",
        "wrong_cycle": "UPDATE audit_log SET conversion_cycle_id='other' WHERE action='ENABLE_COMPAT'",
        "wrong_plan": "UPDATE audit_log SET plan_run_id='p' WHERE action='ENABLE_COMPAT'",
        "wrong_table_id": "UPDATE audit_log SET uc_table_id='other' WHERE action='ENABLE_COMPAT'",
        "stale": "UPDATE audit_log SET end_time='2024-01-01',created_at='2024-01-01' WHERE action='ENABLE_COMPAT'",
        "preview_only": "UPDATE audit_log SET phase='SKIPPED' WHERE action='ENABLE_COMPAT'",
        "wrong_operator": "UPDATE migration_actions SET completed_by='another'",
        "deferred_mismatch": "UPDATE migration_actions SET resolution='deferred: something else'",
        "deferred_future": "UPDATE audit_log SET created_at='2999-01-01' WHERE action='DEFER_ACTION'",
        "verified": """UPDATE audit_log SET conversion_cycle_id='cycle',uc_table_id='uc',plan_run_id='old',
                       wave_id='old' WHERE action='ENABLE_COMPAT'""",
    }
    required = ["c.s1.t", "c.s2.t"] if case == "other_member" else ["c.s1.t"]
    rows = publication(db, external_readers=required, alter_receipt=mutation.get(case))
    [batch] = pl.batch_readiness(rows, rows)
    assert pl.next_bulk_step(batch) == step
    assert batch["plan_finished"] is (step == "bulk_done")
    assert batch["evidence_complete"] is (step is not None)
    if not step:
        assert not batch["recommended"] and "compat" in batch["remaining_reasons"].lower()


@pytest.mark.parametrize("state,step", [("CONVERTED", "bulk_validate"), ("VALIDATED", "bulk_unfreeze")])
def test_missing_compat_does_not_hide_recovery(db, state, step):
    wave(db, 1, state)
    wave(db, 2, "VALIDATED")
    freeze(db)
    rows = publication(db, external_readers=["c.s2.t"], alter_receipt="""
        UPDATE table_manifest SET producer_access=NULL,producer_actions=NULL,producer_writer=NULL""")
    [batch] = pl.batch_readiness(rows, rows)
    assert pl.next_bulk_step(batch) == step and batch["recommended"]
    assert not batch["plan_finished"] and "compat" in batch["remaining_reasons"].lower()


def test_compat_is_not_a_preconvert_hold_and_null_revision_is_initial(db):
    wave(db, 1, bucket="compat")
    wave(db, 2, bucket="compat")
    db.execute("UPDATE wave_status SET readers_undecided=1")
    rows = publication(db, external_readers=["c.s1.t", "c.s2.t"], alter_receipt="""
        UPDATE table_manifest SET state_revision=NULL,conversion_cycle_id=NULL,validation_operation_id=NULL""")
    [batch] = pl.batch_readiness(rows, rows)
    assert pl.next_bulk_step(batch) == "bulk_convert" and batch["recommended"]


@pytest.mark.parametrize("change", [
    *(f"{column}=NULL" for column in pe.COLUMNS),
    "producer_access='FAILED:legacy'", "producer_actions='OK:bad'",
    "producer_writer=replace(producer_writer,':v2:',':')",
    "producer_compaction=replace(producer_compaction,'compaction','writer')",
    "producer_writer=substr(producer_writer,1,length(producer_writer)-64)||lower(hex(zeroblob(32)))",
    "producer_stream=substr(producer_stream,1,length(producer_stream)-64)||lower(hex(zeroblob(32)))",
])
def test_convert_requires_complete_producer_evidence(db, change):
    for n in range(1, 5):
        wave(db, n, batch=(n+1)//2)
    rows = publication(db, alter_receipt=f"""UPDATE table_manifest SET state_revision=NULL,
        conversion_cycle_id=NULL,validation_operation_id=NULL,{change} WHERE schema='s1'""")
    held, ready = pl.batch_readiness(rows, rows)
    assert pl.next_bulk_step(held) is None and not held["evidence_complete"]
    assert not held["recommended"] and "re-profile" in held["remaining_reasons"].lower()
    assert pl.next_bulk_step(ready) == "bulk_convert" and pl.recommended_batch([held, ready]) == ready


@pytest.mark.parametrize("missing", [None, "producer_compaction", "producer_writer", "producer_stream"])
def test_resume_requires_workload_receipts_on_migrated_members_not_new_revision_or_access(db, missing):
    wave(db, 1, "VALIDATED")
    wave(db, 2)
    db.execute("UPDATE table_manifest SET state_revision=NULL")
    change = f",{missing}=NULL" if missing else ""
    rows = publication(db, alter_receipt=f"""UPDATE table_manifest SET producer_access=NULL,
                       producer_actions=NULL{change} WHERE schema='s1'""")
    [batch] = pl.batch_readiness(rows, rows)
    if missing:
        assert not batch["evidence_complete"] and not pl.next_bulk_step(batch)
        assert "migrated" in batch["remaining_reasons"].lower()
        assert "re-profile" not in batch["remaining_reasons"].lower()
    else:
        assert batch["resume_convert"] and pl.next_bulk_step(batch) == "bulk_convert"


@pytest.mark.parametrize("state,step", [
    ("CONVERTING", None), ("CONVERTED", "bulk_validate"), ("VALIDATED", "bulk_unfreeze"),
])
def test_d01_stream_start_opt_out_never_hides_inspection_or_finish(db, state, step):
    wave(db, 1, state, bucket="streaming", degree=1)
    freeze(db)
    [batch] = read(db)
    assert pl.next_bulk_step(batch) == step
    if step:
        assert pl.recommended_batch([batch]) == batch
    else:
        assert batch["disposition"] == "REVIEW"
        assert "inspect" in batch["remaining_reasons"].lower()
        assert pl.recommended_batch([batch]) is None


def test_d01_interruption_is_not_a_resume(db):
    wave(db, 1, "CONVERTING")
    wave(db, 2)
    [batch] = read(db)
    assert not batch["resume_convert"]
    assert pl.next_bulk_step(batch) is None
    assert pl.recommended_batch([batch]) is None


@pytest.mark.parametrize("bad", [True, False])
def test_d02_exact_3000_tables(db, bad):
    wave(db, 1, "BLOCKED" if bad else "VALIDATED")
    wave(db, 2, "VALIDATED")
    db.execute("UPDATE wave_plan SET planned_table_count=2999 WHERE wave_id='w2'")
    db.execute("UPDATE wave_parallel_groups SET table_count=2999 WHERE wave_id='w2'")
    db.execute("UPDATE wave_status SET total_tables=2999, validated=2999 WHERE wave_id='w2'")
    db.executemany("INSERT INTO wave_plan VALUES ('p','w2',1,'normal','c.s2','c','s2',?,2999)",
                   [(f"c.s2.t{i}",) for i in range(2998)])
    db.executemany("""INSERT INTO table_manifest VALUES (?, 'c','s2',?,'ELIGIBLE','VALIDATED',
                   NULL,1,'cycle','check',0,1,0)""", [(f"c.s2.t{i}", f"t{i}") for i in range(2998)])
    [batch] = read(db)
    assert batch["plan_finished"] is (not bad)
    assert batch["rollup"] == ("BLOCKED" if bad else "DONE")
    assert pl.next_bulk_step(batch) == (None if bad else "bulk_done")


@pytest.mark.parametrize("mutation", [
    "DELETE FROM wave_plan WHERE wave_id='w2'",
    "INSERT INTO wave_plan SELECT * FROM wave_plan WHERE wave_id='w1'",
    "UPDATE wave_plan SET full_name='c.s2.t' WHERE wave_id='w1'",
    "UPDATE wave_plan SET full_name='c.s1.T' WHERE wave_id='w1'",
    "UPDATE wave_plan SET bucket='pilot' WHERE wave_id='w1'",
    "DELETE FROM table_manifest WHERE schema='s2'",
    "INSERT INTO table_manifest SELECT * FROM table_manifest WHERE schema='s1'",
    "UPDATE table_manifest SET state='BAD' WHERE schema='s1'",
    "UPDATE table_manifest SET validation_operation_id=NULL WHERE schema='s1'",
    "UPDATE wave_status SET open_lease=NULL",
    "UPDATE wave_status SET validated=2",
    "UPDATE wave_status SET open_compat=-1",
    "UPDATE wave_status SET plan_stale=true",
    "DELETE FROM wave_status WHERE wave_id='w2'",
    "INSERT INTO wave_status SELECT * FROM wave_status WHERE wave_id='w1'",
    "DELETE FROM wave_parallel_groups WHERE wave_id='w2'",
    "INSERT INTO wave_parallel_groups SELECT * FROM wave_parallel_groups WHERE wave_id='w1'",
    "UPDATE wave_parallel_groups SET parallel_degree=3",
    "UPDATE wave_parallel_groups SET group_key='c.unknown' WHERE wave_id='w1'",
    "UPDATE wave_parallel_groups SET wave_id='w2' WHERE wave_id='w1'",
    "UPDATE wave_parallel_groups SET batch_id='bad id'",
    "UPDATE wave_status SET open_pre_convert=-1",
    "UPDATE wave_status SET wave_state='BROKEN'",
    "UPDATE wave_status SET open_blocking=1",
    "UPDATE wave_status SET open_reshare=1",
    "UPDATE table_manifest SET state_revision=-1",
    "UPDATE table_manifest SET validation_failed=true",
    "UPDATE wave_status SET wave_state='READY'",
    "DELETE FROM audit_log WHERE action='VALIDATE'",
    "DELETE FROM audit_log WHERE phase='SUCCESS' AND action='CONVERT'",
    "UPDATE audit_log SET conversion_cycle_id='stale' WHERE action='VALIDATE'",
    "UPDATE audit_log SET uc_table_id='different' WHERE action='VALIDATE'",
    "UPDATE audit_log SET to_state='CONVERTED' WHERE action='VALIDATE'",
    "UPDATE audit_log SET operation_id='old' WHERE action='VALIDATE'",
    "INSERT INTO audit_log SELECT * FROM audit_log WHERE phase='SUCCESS'",
])
def test_d04_partial_or_invalid_scope_never_finishes(db, mutation):
    wave(db, 1, "VALIDATED")
    wave(db, 2, "VALIDATED")
    db.execute(mutation)
    rows = read(db)
    assert rows and all(r.get("disposition") == "UNKNOWN" and pl.next_bulk_step(r) is None for r in rows)
    assert pl.recommended_batch(rows) is None


@pytest.mark.parametrize("mutation", [
    "UPDATE freeze_ledger SET status='RESTORE_PENDING'",
    "UPDATE freeze_ledger SET status='FREEZE_PENDING'",
    "UPDATE freeze_ledger SET verified_at=NULL",
    "UPDATE freeze_ledger SET status='UNFROZEN'",
    "UPDATE migration_resource_claims SET operation_id='other'",
    "UPDATE migration_resource_claims SET restore_operation_id='pending'",
    "UPDATE migration_resource_claims SET ledger_keys='[\"STOP_STREAM_JOB|c.s1.t|7\",\"STOP_STREAM_JOB|c.s2.t|7\"]'",
    "UPDATE freeze_ledger SET restore_verified_at='2025-01-01'",
    "UPDATE freeze_ledger SET wave_id=NULL",
    "UPDATE freeze_ledger SET action_key='wrong'",
    "UPDATE freeze_ledger SET original_json='not-json'",
    "UPDATE freeze_ledger SET original_json=replace(original_json,'ffffffff','eeeeeeee')",
    "UPDATE freeze_ledger SET evidence=NULL",
    "UPDATE freeze_ledger SET evidence=replace(evidence,'local','pending')",
    "UPDATE freeze_ledger SET evidence=replace(evidence,'\"1\"','\"2\"')",
    "DELETE FROM freeze_ledger",
    "INSERT INTO freeze_ledger SELECT * FROM freeze_ledger",
    "INSERT INTO migration_resource_claims SELECT * FROM migration_resource_claims",
])
def test_d04_replanned_or_ambiguous_workload_stays_visible(db, mutation):
    wave(db, 1, "VALIDATED")
    wave(db, 2, "VALIDATED")
    freeze(db)
    db.execute(mutation)
    [batch] = read(db)
    assert pl.next_bulk_step(batch) is None
    assert batch["disposition"] in ("UNKNOWN", "REVIEW")
    assert "workload" in batch["remaining_reasons"].lower()


def test_d04_blocked_with_owed_restart_is_not_dispatchable(db):
    wave(db, 1, "VALIDATED")
    wave(db, 2, "BLOCKED")
    freeze(db)
    [batch] = read(db)
    assert batch["rollup"] == "BLOCKED" and batch["open_freeze"] == 1
    assert pl.next_bulk_step(batch) is None
    assert "restart" in batch["remaining_reasons"].lower()


@pytest.mark.parametrize("kind,finished", [("ENABLE_COMPAT", True), ("RESHARE_D2D", True), ("RESTART_STREAM", False)])
def test_d04_only_legitimate_deferrals_do_not_hold(db, kind, finished):
    wave(db, 1, "VALIDATED")
    wave(db, 2, "VALIDATED")
    db.execute("INSERT INTO migration_actions VALUES ('a','TABLE','c.s1.t','c','s1',?,'POST_CONVERT','DEFERRED','intent')", (kind,))
    db.execute("UPDATE wave_status SET deferred_post_convert=1 WHERE wave_id='w1'")
    [batch] = read(db)
    assert batch["plan_finished"] is finished
    assert batch["deferred_post_convert"] == 1
    assert pl.next_bulk_step(batch) == ("bulk_done" if finished else None)


def restored(db, cycle="cycle"):
    freeze(db, "UNFROZEN")
    db.execute("""UPDATE freeze_ledger SET restore_started_at='2025-01-02', restore_verified_at='2025-01-03',
        restore_operation_id='restore', restart_id='8', evidence=?""",
               (json.dumps({**workload_evidence(), "conversion_cycles": {"c.s1.t": {
                   "uc_table_id": "uc", "operation_id": "op", "conversion_cycle_id": cycle}}}),))
    db.execute("UPDATE migration_resource_claims SET restore_operation_id='restore'")


@pytest.mark.parametrize("receipt", ["missing", "stale", "current", "stale_intent", "unmatched"])
def test_d01_stream_requires_current_restart_receipt(db, receipt):
    wave(db, 1, "VALIDATED", bucket="streaming", degree=1)
    if receipt != "missing":
        restored(db, "old" if receipt == "stale" else "cycle")
        if receipt == "stale_intent":
            db.execute("UPDATE freeze_ledger SET restore_started_at='2025-01-03'")
        if receipt == "unmatched":
            db.execute("DELETE FROM streaming_plan")
            db.execute("UPDATE table_manifest SET has_streaming_writer=0")
            db.execute("UPDATE wave_plan SET bucket='normal'")
            db.execute("UPDATE wave_status SET bucket='normal'")
            db.execute("UPDATE wave_parallel_groups SET bucket='normal',conflict_reason='streaming_isolated'")
    [batch] = read(db)
    assert pl.next_bulk_step(batch) == ("bulk_done" if receipt == "current" else None)


@pytest.mark.parametrize("status,step", [
    ("open_pre_convert=1,open_pre_convert_auto=1,open_lease=1", "bulk_freeze"),
    ("open_pre_convert=1,open_pre_convert_lease_unverified=1", "bulk_lease"),
    ("open_lease=1", "bulk_lease"), ("open_pre_convert=1,open_pre_convert_manual=1", None),
    ("open_lease=0", "bulk_convert"),
])
def test_pre_convert_priority(db, status, step):
    wave(db, 1)
    wave(db, 2)
    db.execute(f"UPDATE wave_status SET {status} WHERE wave_id='w1'")
    db.execute("UPDATE wave_status SET wave_state='AWAITING_ACTIONS' WHERE open_pre_convert>0")
    [batch] = read(db)
    assert pl.next_bulk_step(batch) == step


def test_started_batch_precedes_ready_followed_by_safest_same_tier(db):
    for n in range(1, 7):
        wave(db, n, "VALIDATED" if n == 6 else "DRY_RUN_OK", batch=(n + 1)//2)
    db.execute("UPDATE wave_status SET wave_writer_verdict='SAFE_NOW' WHERE wave_id IN ('w3','w4')")
    rows = read(db)
    assert pl.recommended_batch(rows)["batch_id"] == "b3"
    assert rows[-1]["resume_convert"]
    assert not pl.recommended_batch(rows[:-1])  # no client-side substitute


@pytest.mark.parametrize("status,step", [
    ("open_post_convert=2,open_post_convert_holding=2,open_reshare=1,open_compat=1", "bulk_reshare"),
    ("open_post_convert=1,open_post_convert_holding=1,open_compat=1", "bulk_compat"),
    ("optimize_pending=1", "bulk_optimize"),
])
def test_matching_finish_work(db, status, step):
    wave(db, 1, "VALIDATED")
    wave(db, 2, "VALIDATED")
    db.execute(f"UPDATE wave_status SET wave_state='AWAITING_ACTIONS', {status} WHERE wave_id='w1'")
    if step == "bulk_optimize":
        db.execute("UPDATE table_manifest SET optimize_run_at=NULL WHERE schema='s1'")
    [batch] = read(db)
    assert pl.next_bulk_step(batch) == step


def test_rollback_owes_reassessment_without_stealing_recommendation(db):
    wave(db, 1, "ROLLED_BACK")
    wave(db, 2, "VALIDATED")
    wave(db, 3, batch=2)
    wave(db, 4, batch=2)
    rows = read(db)
    assert rows[0]["disposition"] == "REVIEW"
    assert pl.next_bulk_step(rows[0]) == "bulk_dry_run"
    assert pl.recommended_batch(rows) == rows[1]


@pytest.mark.parametrize("state", ["DROPPED", "CONVERTED_EXTERNAL", "CLEANED"])
def test_terminal_members_neither_disappear_nor_count_twice(db, state):
    wave(db, 1, state)
    wave(db, 2, "VALIDATED")
    [batch] = read(db)
    assert batch["plan_finished"] and batch["table_count"] == 2
    assert pl.next_bulk_step(batch) == "bulk_done"


@pytest.mark.parametrize("mutation", [
    "UPDATE migration_actions SET resolution=' '",
    "UPDATE migration_actions SET scope='SCHEMA'",
    "UPDATE migration_actions SET status=NULL",
    "UPDATE migration_actions SET phase='PRE_CONVERT'",
    "INSERT INTO migration_actions SELECT * FROM migration_actions",
])
def test_invalid_finish_record_is_not_a_legitimate_deferral(db, mutation):
    wave(db, 1, "VALIDATED")
    wave(db, 2, "VALIDATED")
    db.execute("""INSERT INTO migration_actions VALUES
        ('a','TABLE','c.s1.t','c','s1','ENABLE_COMPAT','POST_CONVERT','DEFERRED','deferred: use open APIs')""")
    db.execute(mutation)
    db.execute("""UPDATE wave_status SET deferred_post_convert=(
        SELECT count(*) FROM migration_actions WHERE status='DEFERRED') WHERE wave_id='w1'""")
    [batch] = read(db)
    assert not batch["plan_finished"] and not pl.next_bulk_step(batch)


@pytest.mark.parametrize("state", ["CONVERTING", "ROLLING_BACK", "ASSESSED", "ELIGIBLE", "DISCOVERED"])
def test_partial_operation_or_incomplete_dry_run_stays_review(db, state):
    wave(db, 1, state)
    wave(db, 2)
    [batch] = read(db)
    assert batch["disposition"] == "REVIEW" and batch["remaining_reasons"]
    assert not batch["plan_finished"] and not pl.next_bulk_step(batch)


def test_mixed_held_member_and_permission_work_cannot_advance(db):
    wave(db, 1)
    wave(db, 2)
    db.execute("UPDATE table_manifest SET eligibility='NEEDS_REVIEW' WHERE schema='s2'")
    db.execute("UPDATE wave_status SET open_lease=1 WHERE wave_id='w1'")
    [batch] = read(db)
    assert "held" in batch["remaining_reasons"] and not pl.next_bulk_step(batch)


def test_start_is_explicit_but_not_a_default_recommendation(db):
    wave(db, 1, bucket="streaming", degree=1)
    rows = publication(db)
    assert not pl.batch_readiness(rows, rows)
    [selected] = pl.batch_readiness(rows, rows, explicit_batch="b1")
    assert not selected["recommended"] and pl.next_bulk_step(selected) == "bulk_convert"


def test_validation_does_not_require_a_restart_receipt(db):
    wave(db, 1, "CONVERTED", bucket="streaming", degree=1)
    [batch] = read(db)
    assert pl.next_bulk_step(batch) == "bulk_validate"
    assert "validation" in batch["remaining_reasons"].lower()


@pytest.mark.parametrize("first,second,expected", [
    ("pilot", "normal", "b1"), ("normal", "normal", "b2"),
])
def test_risk_tier_then_schedule_safety(db, first, second, expected):
    for n in range(1, 5):
        wave(db, n, bucket=first if n <= 2 else second, batch=(n + 1)//2)
    db.execute("UPDATE wave_status SET wave_writer_verdict='SAFE_NOW' WHERE wave_id IN ('w3','w4')")
    assert pl.recommended_batch(read(db))["batch_id"] == expected


def test_authorize_ready_candidate_preserves_precedence(db):
    wave(db, 1)
    wave(db, 2)
    db.execute("UPDATE wave_status SET open_lease=1 WHERE wave_id='w1'")
    [batch] = read(db)
    assert batch["recommended"] and pl.next_bulk_step(batch) == "bulk_lease"


@pytest.mark.parametrize("bad", ["batch_as_of", "batch_recommended", "batch_plan_finished",
                                 "batch_decision_version", "open_post_convert", "batch_next_step"])
def test_malformed_publication_has_no_fallback(db, bad):
    wave(db, 1)
    wave(db, 2)
    rows = publication(db)
    for r in rows:
        r[bad] = "bogus"
    [batch] = pl.batch_readiness(rows, rows)
    assert not pl.next_bulk_step(batch) and not pl.recommended_batch([batch])


def test_verified_schema_freeze_is_scoped_by_membership_not_old_ids(db):
    wave(db, 1, "VALIDATED")
    wave(db, 2, "VALIDATED")
    freeze(db)
    db.execute("DELETE FROM streaming_plan")
    db.execute("""UPDATE freeze_ledger SET ledger_key='DISABLE_PO|c.s1|-', action_key='FREEZE_COMPACTION|c.s1|-',
        scope='SCHEMA', full_name=NULL, target_id=NULL, op_kind='DISABLE_PO',target_kind='NONE',
        resource_key='["PO","c","s1"]'""")
    db.execute("""UPDATE migration_resource_claims SET resource_key='["PO","c","s1"]',
        ledger_keys='["DISABLE_PO|c.s1|-"]'""")
    db.execute("UPDATE freeze_ledger SET original_json=?, evidence=?",
               (before_image(po=True), json.dumps(dict(workload_evidence(), ledger_key="DISABLE_PO|c.s1|-"))))
    [batch] = read(db)
    assert batch["open_freeze"] == 1 and pl.next_bulk_step(batch) == "bulk_unfreeze"


def test_dry_run_is_not_a_restore_obligation(db):
    wave(db, 1, "VALIDATED")
    wave(db, 2, "VALIDATED")
    freeze(db)
    db.execute("DELETE FROM migration_resource_claims")
    db.execute("DELETE FROM streaming_plan")
    db.execute("UPDATE freeze_ledger SET status='PLANNED',dry_run=true,verified_at=NULL")
    [batch] = read(db)
    assert batch["open_freeze"] == 0 and batch["plan_finished"]


def test_unverified_reader_cannot_disappear_behind_a_non_streaming_bucket(db):
    wave(db, 1, "VALIDATED", degree=1)
    db.execute("INSERT INTO streaming_plan VALUES ('c.s1.t','7','STRUCTURED_STREAMING','1','READ','JOB')")
    db.execute("UPDATE wave_parallel_groups SET conflict_reason='streaming_isolated'")
    [batch] = read(db)
    assert not pl.next_bulk_step(batch) and "restart" in batch["remaining_reasons"].lower()


def test_app_projection_exposes_every_published_column():
    query = Path(__file__).resolve().parents[3] / "app/config/queries/wave_parallel_groups.sql"
    if not query.exists():
        pytest.skip("backend-only checkout")
    text = query.read_text()
    projection = text.split("\nSELECT\n", 1)[1].split("\nFROM ", 1)[0]
    actual = [cell.strip().split(".")[-1] for cell in projection.split(",")]
    assert sorted(actual) == sorted(alias for _, alias, _ in pl.BATCH_JOINED_COLUMNS)
    assert "'.bulk_decisions'" in text
