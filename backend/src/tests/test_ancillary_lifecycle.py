"""H1.2: run real notebook cells with local readers and recording publication edges."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
import sys
from unittest.mock import Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from migration import actions as ax, audit, authority as authz, compaction as cp, eligibility as elig
from migration import executor as ex, external_writes as ew, lifecycle as lc, lineage as lin
from migration import manifest as mf, optimization as opt, path_access as pa, progress as pg
from migration import scoping as sc, source_scan as ss, telemetry as tm, verifier as vf, writers as wr


NB = Path(__file__).resolve().parents[2] / "notebooks"
NOW = datetime(2026, 12, 13, tzinfo=timezone.utc)
FN = "c.s.t"


class Exit(Exception):
    """dbutils.notebook.exit stops execution even when subsequent cells exist."""


class Row(dict):
    def asDict(self):
        return dict(self)


def _frame(rows):
    frame = Mock(columns=["operation", "timestamp", "job"])
    frame.where.side_effect = lambda predicate: _frame([]) if predicate is False else frame
    frame.collect.return_value = rows
    frame.select.side_effect = lambda *cols: _frame([Row({c: r.get(c) for c in cols}) for r in rows])
    return frame


def _cells(env, notebook, *markers):
    path = NB / f"{notebook}.py"
    cells = path.read_text().split("# COMMAND ----------")
    for marker in markers:
        index, = [i for i, c in enumerate(cells) if marker in c]
        if marker.startswith("# MAGIC"):
            index += 1
        exec(compile(cells[index], str(path), "exec"), env)


def _run(env, stage):
    if stage == "scan":
        _cells(env, "01_source_scan", "targets = ", "location_rows = []", "hits_by_table:")
    elif stage == "redirect":
        _cells(env, "01b_path_redirect_optin", "decisions, refused", "if decisions:")
    elif stage == "plan":
        _cells(env, "02_wave_planner", "# MAGIC ## Fail-closed guard:", "cand_names = ",
               "scored = []", "wave_rows, comms_rows = ", "_wpg_rows = ")
    elif stage == "profile":
        _cells(env, "03b_compaction_scan", "in_scope = [", "if not REFRESH_ACTIONS:")
    else:
        assert stage == "optimize"
        _cells(env, "08c_enable_optimization", "converted = spark.sql(", 'dbutils.notebook.exit("dry-run")',
               "def _enable_one(", "done_keys, inprogress_keys =", "stamp_rows = ", "retire_rows = []",
               "_open_retire = ax.", "_al_counts = ")


@pytest.fixture
def nb(monkeypatch):
    seen = Row(full_name=FN, state="VALIDATED", state_revision=3, operation_id=None,
               catalog="c", schema="s", table_name="t", eligibility="NEEDS_REVIEW", blockers=None,
               path_redirect_verdict=pa.REDIRECT_OK, path_access_located_sources='["/reader"]',
               path_redirect_consumers='[{"entity_type":"JOB","entity_id":"7","role":"READ","status":"OK"}]',
               data_source_format="DELTA", optimize_run_at=None)
    live = {FN: dict(seen)}
    events, audits = [], []
    spark, dbutils = Mock(), Mock()
    dbutils.notebook.exit.side_effect = Exit
    env = dict(globals(), spark=spark, dbutils=dbutils, au=audit, scp=sc, F=Mock(), TM=Mock(),
               MANIFEST_CATALOG="ctl", MANIFEST_SCHEMA="s", manifest_fqn="ctl.s.table_manifest",
               wave_plan_fqn="waves", comms_feed_fqn="feed", compaction_sources_fqn="actors",
               streaming_plan_fqn="streams", display=Mock(), _now=lambda: NOW, _q=str,
               sources=[{"text": "select 1", "source_path": "/reader"}], OPERATOR="operator",
               ACTION=pa.OPTIN_ACCEPT, TABLES=[FN], REASON="fixed client", CONFIRM_EXECUTE=True,
               SCOPE_PRED="TRUE", REFRESH_ACTIONS=True, PARALLELISM=1, HISTORY_LIMIT=10,
               RECENT_OPTIMIZE_MINUTES=120, PLAN_RUN_ID="p", WAVE_ID="w", BATCH_ID="",
               TARGET_SCHEMA="", W=None, ENABLE_PO=True, AUTO_LIQUID_POLICY="off",
               PLANNED_AT=NOW, SP_CLIENT_ID=None, BULK_MAX_PARALLEL=1, PILOT_MAX_TABLES=1, PILOT_SCHEMA=None,
               WAVE_MAX_TABLES=1, WAVE_MAX_BYTES=None, WAVE_GRAIN="catalog_schema",
               events_by_table={}, streaming_tables=set(), _cross_region=lambda *_: False,
               seen=seen, rows_seen=[seen], live=live, events=events, audits=audits)

    def sql(query):
        if "current_user()" in query:
            return _frame([{"u": "operator"}])
        if query.startswith("SELECT full_name"):
            cols = query.split(" FROM ")[0].removeprefix("SELECT ").split(", ")
            return _frame(env["rows_seen"]).select(*cols)
        if query.startswith(("DELETE", "ALTER")):
            events.append(query)
        return _frame([])

    spark.sql.side_effect = sql
    spark.table.side_effect = lambda name: _frame(env["rows_seen"] if name == env["manifest_fqn"] else [])
    writer = spark.createDataFrame.return_value.write
    writer.mode.return_value = writer.option.return_value = writer
    writer.saveAsTable.side_effect = lambda name: events.append(f"save:{name}")

    def append(_spark, _catalog, _schema, rows):
        for row in rows:
            audits.append(row)
            events.append(f"{row['action']}:{row['phase']}")

    def merge(_spark, source, sql, view):
        for update in source:
            row = live[update["full_name"]]
            expected = {k.removeprefix("expected_"): v for k, v in update.items() if k.startswith("expected_")}
            if lc.matches_snapshot(row, expected):
                events.extend(k for k in update if not k.startswith("expected_"))
                row.update({k: v for k, v in update.items() if not k.startswith("expected_")})

    monkeypatch.setattr(lc, "_read", lambda spark, fqn, names: [live[n] for n in names])
    monkeypatch.setattr(lc, "_merge", merge)
    monkeypatch.setattr(audit, "append_audit_rows", append)
    monkeypatch.setattr(audit, "ensure_audit_table", Mock())
    monkeypatch.setattr(mf, "reconcile_manifest_columns", Mock())
    monkeypatch.setattr(lin, "wave_plan_struct_type", Mock())
    monkeypatch.setattr(lin, "comms_feed_struct_type", Mock())
    monkeypatch.setattr(authz, "ensure_convert_authority_table", Mock())
    monkeypatch.setattr(ax, "ensure_action_views", Mock())
    monkeypatch.setattr(sc, "read_wave_members", lambda *a: (list(live), [("c", "s")]))
    monkeypatch.setattr(sc, "read_detail_by_full_name", lambda *a: {})
    monkeypatch.setattr(ex, "read_po_enabled_for_table", lambda *a, **kw: any(e.startswith("ALTER") for e in events))
    env["cycles"] = Mock()
    env["cycles"].read_cycles.side_effect = lambda *args: {
        fn: dict(conversion_cycle_id="cycle:" + fn, uc_table_id="id:" + fn, operation_id="convert:1")
        for fn in args[-1]}

    def read_table_po(workspace, fn, proof):
        enabled = fn not in env["_po_op_names"] or opt.build_enable_po_sql(fn) in events
        return dict(source="live", po_setting="ENABLE" if enabled else "DISABLE", po_enabled=enabled)

    monkeypatch.setattr(opt, "read_table_po", read_table_po)
    for mod, attr in ((ex, "read_restorable_ledger_rows"), (ex, "read_frozen_ledger_rows"),
                      (ax, "read_open_action_keys"), (ax, "read_open_actions_of_kind"),
                      (ax, "read_open_bracket_actions"), (ax, "read_actions_of_kind")):
        monkeypatch.setattr(mod, attr, Mock(return_value=[]))

    def record_action(*a, **kw):
        events.append(f"queue:{live[FN]['operation_id']}")
        return []

    for attr in ("set_path_fix_status", "mark_obsolete", "merge_action_rows", "set_action_progress"):
        monkeypatch.setattr(ax, attr, record_action)
    return env


@pytest.mark.parametrize("stage", ["scan", "redirect", "plan", "profile", "optimize"])
def test_stale_snapshot_cannot_publish_or_act(nb, stage):
    nb["live"][FN]["state_revision"] += 2  # ABA: the same state after a different operation
    with pytest.raises(lc.ClaimConflict, match="stale_lifecycle_snapshot"):
        _run(nb, stage)
    assert nb["events"] == ["LIFECYCLE_CLAIM:SKIPPED"]


@pytest.mark.parametrize("stage", ["plan", "profile"])
@pytest.mark.parametrize("owner,state", [("convert:other", "DRY_RUN_OK"), (None, "ROLLING_BACK")])
def test_in_flight_non_candidate_fences_replan_and_rescan(nb, stage, owner, state):
    for row in (nb["seen"], nb["live"][FN]):
        row.update(operation_id=owner, state=state)
    with pytest.raises(lc.ClaimConflict):
        _run(nb, stage)
    assert nb["events"] == ["LIFECYCLE_CLAIM:SKIPPED"]
    assert nb["live"][FN]["operation_id"] == owner


@pytest.mark.parametrize("stage", ["plan", "profile"])
def test_scope_wide_publication_cannot_overlook_new_claimed_member(nb, stage):
    # The original set is still current, but cannot protect a global plan
    # overwrite or schema action refresh that now also affects another table.
    new = Row(nb["seen"], full_name="c.s.new", table_name="new", operation_id="convert:other")
    nb["live"]["c.s.new"] = dict(new)
    first_read = True

    def table(name):
        nonlocal first_read
        if name != nb["manifest_fqn"]:
            return _frame([])
        if first_read:
            first_read = False
            return _frame([nb["seen"]])
        return _frame([Row(r) for r in nb["live"].values()])

    nb["spark"].table.side_effect = table
    with pytest.raises(lc.ClaimConflict):
        _run(nb, stage)
    assert not any(e.startswith(("save:", "queue:", "DELETE")) for e in nb["events"])
    assert nb["live"][FN]["operation_id"] is None
    assert nb["live"]["c.s.new"] == new
    assert nb["audits"][-1]["phase"] == "SKIPPED"


@pytest.mark.parametrize("stage,publication", [("plan", "save:waves"), ("profile", "compaction_scanned_at")])
def test_plan_and_rescan_hold_ownership_through_last_publication(nb, stage, publication):
    if stage == "plan":
        nb["seen"]["eligibility"] = nb["live"][FN]["eligibility"] = elig.ELIGIBLE
        nb["events_by_table"][FN] = [{"entity_type": "JOB", "entity_id": "123"}]
    _run(nb, stage)
    events = nb["events"]
    assert events[0] == "LIFECYCLE_CLAIM:STARTED"
    op = nb["audits"][0]["operation_id"]
    assert op.startswith(stage + ":")
    assert events.index("operation_id") < events.index(publication)
    assert events[-1] == "last_operation_id" and nb["live"][FN]["operation_id"] is None
    assert nb["live"][FN]["last_operation_id"] == op
    if stage == "profile":
        assert f"queue:{op}" in events
    else:
        assert "save:feed" in events
        assert [r["full_name"] for r in nb["wave_rows"]] == [FN]
        assert nb["live"][FN]["downstream_consumer_count"] == 1


@pytest.mark.parametrize("stage,action,field", [
    ("scan", "PATH_ACCESS_CLEAN", "path_access_clean_at"),
    ("redirect", "PATH_REDIRECT_OPT_IN", "path_redirect_optin_status"),
])
def test_path_audit_precedes_watermark_or_optin_and_queue_remains_owned(nb, stage, action, field):
    _run(nb, stage)
    assert nb["events"][0] == "LIFECYCLE_CLAIM:STARTED"
    op = nb["audits"][0]["operation_id"]
    assert op.startswith(stage + ":")
    assert nb["audits"][-1]["operation_id"] == op
    events = nb["events"]
    assert events.index(action + ":SUCCESS") < events.index(field) < events.index(f"queue:{op}")
    assert nb["live"][FN][field] and nb["live"][FN]["operation_id"] is None
    if stage == "scan":
        nb["spark"].createDataFrame.return_value.write.option.assert_called_with(
            "replaceWhere", sc.full_name_in_predicate([FN]))


def test_source_scan_mixed_verdict_preserves_uncleared_holds(nb):
    other = Row(nb["seen"], full_name="c.s.u", table_name="u", path_access_located_sources=None)
    nb["rows_seen"].append(other)
    nb["live"]["c.s.u"] = dict(other)
    _run(nb, "scan")
    assert nb["live"][FN]["path_access_scan_status"] == pa.SCAN_CLEAN
    held = nb["live"]["c.s.u"]
    assert held["path_access_scan_status"] == pa.SCAN_NOT_COVERABLE
    assert held["eligibility"] == other["eligibility"] and held["operation_id"] is None
    assert [r["full_name"] for r in nb["audits"] if r["action"] == audit.ACTION_PATH_ACCESS_CLEAN] == [FN]


@pytest.mark.parametrize("stage", ["scan", "redirect", "optimize"])
def test_terminal_audit_crash_retains_owner_and_forbids_finalization(nb, stage, monkeypatch):
    append = audit.append_audit_rows

    def crash(spark, catalog, schema, rows):
        if any(r["phase"] == "SUCCESS" for r in rows):
            raise RuntimeError("audit interrupted")
        append(spark, catalog, schema, rows)

    monkeypatch.setattr(audit, "append_audit_rows", crash)
    with pytest.raises(RuntimeError, match="audit interrupted"):
        _run(nb, stage)
    assert not {"path_access_clean_at", "path_redirect_optin_status", "optimize_run_at"} & set(nb["events"])
    assert (nb["live"][FN]["operation_id"] or "").startswith(stage + ":")
    if stage == "optimize":
        assert sum(e.startswith("ALTER") for e in nb["events"]) == 1


@pytest.mark.parametrize("stage", ["redirect", "optimize"])
def test_pure_preview_never_claims(nb, stage):
    nb.update(CONFIRM_EXECUTE=False, ENABLE_PO=False)
    with pytest.raises(Exit):
        _run(nb, stage)
    assert nb["events"] == []


def test_optimization_preview_that_persists_queue_evidence_fences_only_publication(nb):
    nb["CONFIRM_EXECUTE"] = False
    with pytest.raises(Exit):
        _run(nb, "optimize")
    assert nb["events"][0] == "LIFECYCLE_CLAIM:STARTED"
    assert f"queue:{nb['audits'][0]['operation_id']}" in nb["events"]
    assert not any(e.startswith("ALTER") for e in nb["events"])
    assert nb["live"][FN] == dict(nb["seen"], state_revision=5,
                                  last_operation_id=nb["audits"][0]["operation_id"])


def _interrupt_optimization(nb, target):
    if target != FN:
        other = Row(nb["seen"], full_name=target, table_name=target.split(".")[-1])
        nb["rows_seen"].append(other)
        nb["live"][target] = dict(other)
    sql = nb["spark"].sql.side_effect

    def interrupted(query):
        result = sql(query)
        if query.startswith(f"ALTER TABLE {target} "):
            raise TimeoutError("acknowledgement lost")
        return result

    nb["spark"].sql.side_effect = interrupted
    with pytest.raises(RuntimeError, match="FAILED"):
        _run(nb, "optimize")


def test_optimization_unknown_outcome_keeps_only_failed_table_claimed(nb):
    _interrupt_optimization(nb, "c.s.u")
    assert nb["live"][FN]["optimize_run_at"] == NOW and nb["live"][FN]["operation_id"] is None
    assert nb["live"]["c.s.u"]["optimize_run_at"] is None
    assert (nb["live"]["c.s.u"]["operation_id"] or "").startswith("optimize:")
    assert "ENABLE_PREDICTIVE_OPTIMIZATION:FAILED" in nb["events"]


@pytest.mark.parametrize("kind", ["po", "auto"])
@pytest.mark.parametrize("replay", ["cell", "dispatch", "results"])
def test_optimization_uncertain_effect_is_never_replayed(nb, monkeypatch, kind, replay):
    if kind == "auto":
        nb["AUTO_LIQUID_POLICY"] = "enable_eligible"
        monkeypatch.setattr(ex, "read_po_enabled_for_table", Mock(return_value=True))
        monkeypatch.setattr(ex, "read_layout_for_table", Mock(return_value={
            "partition_columns": [], "clustering_columns": [], "cluster_by_auto": False}))
        monkeypatch.setattr(ex, "read_hint_inputs", Mock(return_value={}))
    _interrupt_optimization(nb, FN)
    owner = nb["live"][FN]["operation_id"]
    assert owner and sum(e.startswith("ALTER") for e in nb["events"]) == 1
    nb["events"].clear()
    with pytest.raises(lc.ClaimConflict):
        if replay == "cell":
            _cells(nb, "08c_enable_optimization", "def _enable_one(")
        elif replay == "results":
            _cells(nb, "08c_enable_optimization", "done_keys, inprogress_keys =")
        elif kind == "po":
            nb["_enable_one"](nb["ops"][0])
        else:
            nb["_enable_auto_liquid_one"](nb["al_ops"][0])
    assert nb["live"][FN]["operation_id"] == owner
    assert not [e for e in nb["events"] if e != "LIFECYCLE_CLAIM:SKIPPED"]


@pytest.mark.parametrize("marker", ["def _enable_one(", "done_keys, inprogress_keys =",
                                    "retire_rows = []", "_open_retire = ax."])
def test_optimization_remaining_claim_cannot_authorize_finished_sibling(nb, monkeypatch, marker):
    _interrupt_optimization(nb, "c.s.u")
    assert nb["live"][FN]["operation_id"] is None and nb["live"]["c.s.u"]["operation_id"]
    nb["W"] = object()
    monkeypatch.setattr(ex, "read_restorable_ledger_rows", Mock(return_value=[
        dict(full_name=FN, target_id="7", op_kind="PAUSE_JOB", status="UNFROZEN",
             dry_run=False, prior_pause_status="UNPAUSED")]))
    monkeypatch.setattr(ax, "read_open_actions_of_kind", Mock(return_value=[
        dict(full_name=FN, target_id="7", action_key="retire")]))
    monkeypatch.setattr(ex, "read_job_retire_state", Mock(return_value="PAUSED"))
    nb["events"].clear()
    with pytest.raises(lc.ClaimConflict):
        _cells(nb, "08c_enable_optimization", marker)
    assert not [e for e in nb["events"] if e != "LIFECYCLE_CLAIM:SKIPPED"]


def test_optimization_dry_run_claim_cannot_be_used_to_execute(nb):
    nb.update(CONFIRM_EXECUTE=False, now=NOW)
    _cells(nb, "08c_enable_optimization", "converted = spark.sql(")
    assert nb["live"][FN]["operation_id"]
    with pytest.raises(lc.ClaimConflict):
        _cells(nb, "08c_enable_optimization", "def _enable_one(")
    assert "ENABLE_PREDICTIVE_OPTIMIZATION:STARTED" not in nb["events"]
    assert not any(e.startswith("ALTER") for e in nb["events"])


def test_optimization_lost_after_alter_does_not_publish_success(nb):
    sql = nb["spark"].sql.side_effect

    def interrupt(query):
        result = sql(query)
        if query.startswith("ALTER"):
            nb["live"][FN]["operation_id"] = "rollback:other"
        return result

    nb["spark"].sql.side_effect = interrupt
    with pytest.raises(lc.ClaimConflict):
        _run(nb, "optimize")
    assert "ENABLE_PREDICTIVE_OPTIMIZATION:STARTED" in nb["events"]
    assert "ENABLE_PREDICTIVE_OPTIMIZATION:SUCCESS" not in nb["events"]
    assert "queue:rollback:other" not in nb["events"]


def test_optimization_distinct_po_and_auto_permits_for_one_table(nb, monkeypatch):
    nb["AUTO_LIQUID_POLICY"] = "enable_eligible"
    monkeypatch.setattr(ex, "read_layout_for_table", Mock(side_effect=[
        {"partition_columns": [], "clustering_columns": keys, "cluster_by_auto": auto}
        for keys, auto in (([], False), ([], False), (["k"], False), (["k"], True))]))
    monkeypatch.setattr(ex, "read_hint_inputs", Mock(return_value={
        "zorder_columns": ["k"], "columns": [{"name": "k", "type": {"name": "int"}}]}))
    _run(nb, "optimize")
    assert [e for e in nb["events"] if e.startswith("ALTER")] == [
        "ALTER TABLE c.s.t ENABLE PREDICTIVE OPTIMIZATION;",
        "ALTER TABLE c.s.t CLUSTER BY (`k`);",
        "ALTER TABLE c.s.t CLUSTER BY AUTO;"]
    assert nb["live"][FN]["operation_id"] is None
    proof = nb["cycles"].read_cycles(None, None, None, [FN])
    facts = opt.finalize_facts(nb["audits"], proof)[FN]
    assert facts[opt.REVERSE_PO]["before"]["po_setting"] == "DISABLE"
    assert facts[opt.REVERSE_PO]["after"]["po_setting"] == "ENABLE"
    assert facts[opt.REVERSE_AUTO_LIQUID]["before"]["clustering_columns"] == []
    assert facts[opt.REVERSE_AUTO_LIQUID]["after"]["clustering_columns"] == ["k"]
    assert all(c.args[-1] == "MANAGED" for c in nb["cycles"].require_live.call_args_list)


def test_optimization_cannot_adopt_unproven_table(nb):
    nb["cycles"].read_cycles.side_effect = lambda *a: {}
    with pytest.raises(opt.FinalizeInspection):
        _run(nb, "optimize")
    assert not nb["events"]


@pytest.mark.parametrize("kind", ["po", "auto"])
def test_unverified_optimization_results_are_not_rollback_authority(nb, monkeypatch, kind):
    if kind == "po":
        off = dict(source="live", po_setting="DISABLE", po_enabled=False)
        monkeypatch.setattr(opt, "read_table_po", Mock(side_effect=[off, off, None]))
        action = audit.ACTION_ENABLE_PREDICTIVE_OPTIMIZATION
    else:
        nb["AUTO_LIQUID_POLICY"] = "enable_eligible"
        monkeypatch.setattr(ex, "read_po_enabled_for_table", Mock(return_value=True))
        pre = dict(partition_columns=[], clustering_columns=["old"], cluster_by_auto=False)
        monkeypatch.setattr(ex, "read_layout_for_table", Mock(side_effect=[
            pre, pre, dict(pre, clustering_columns=["new"], cluster_by_auto=True)]))
        action = audit.ACTION_ENABLE_AUTO_LIQUID
    with pytest.raises(RuntimeError, match="FAILED"):
        _run(nb, "optimize")
    assert sum(e.startswith("ALTER") for e in nb["events"]) == 1
    results = [r for r in nb["audits"] if r["action"] == action]
    assert [r["phase"] for r in results] == ["STARTED", "FAILED"]
    assert results[-1]["error_class"] == opt.INSPECTION_REQUIRED
    assert nb["live"][FN]["operation_id"] and nb["live"][FN]["optimize_run_at"] is None


@pytest.mark.parametrize("drift", ["cycle", "table", "po"])
def test_optimization_refuses_pre_dispatch_drift(nb, monkeypatch, drift):
    if drift == "cycle":
        read = nb["cycles"].read_cycles.side_effect
        prior = read([FN])
        nb["cycles"].read_cycles.side_effect = [prior, {FN: dict(prior[FN], conversion_cycle_id="other")}]
    elif drift == "table":
        nb["cycles"].require_live.side_effect = [None, ValueError("recreated")]
    else:
        off = dict(source="live", po_setting="DISABLE", po_enabled=False)
        monkeypatch.setattr(opt, "read_table_po", Mock(side_effect=[off, dict(off, po_setting="INHERIT")]))
    with pytest.raises(RuntimeError, match="FAILED"):
        _run(nb, "optimize")
    assert not any(e.startswith("ALTER") for e in nb["events"])
    assert nb["live"][FN]["optimize_run_at"] is None


def test_optimization_records_intent_before_effect_and_terminal_before_stamp(nb):
    _run(nb, "optimize")
    assert nb["events"][0] == "LIFECYCLE_CLAIM:STARTED"
    op = nb["audits"][0]["operation_id"]
    assert op.startswith("optimize:") and all(r["operation_id"] == op for r in nb["audits"])
    events = nb["events"]
    alter, = [e for e in events if e.startswith("ALTER")]
    assert events.index("ENABLE_PREDICTIVE_OPTIMIZATION:STARTED") < events.index(alter)
    assert events.index(alter) < events.index("ENABLE_PREDICTIVE_OPTIMIZATION:SUCCESS") < events.index("optimize_run_at")
    assert nb["live"][FN]["optimize_run_at"] == NOW and nb["live"][FN]["operation_id"] is None


@pytest.mark.parametrize("stage,event,effects", [
    ("optimize", "ENABLE_PREDICTIVE_OPTIMIZATION:STARTED", 0),
    ("optimize", "ENABLE_PREDICTIVE_OPTIMIZATION:SUCCESS", 1),
    ("optimize", "ENABLE_PREDICTIVE_OPTIMIZATION:SKIPPED", 0),
    ("scan", "PATH_ACCESS_CLEAN:SUCCESS", 0),
    ("redirect", "PATH_REDIRECT_OPT_IN:SUCCESS", 0),
])
def test_owner_lost_after_audit_cannot_dispatch_or_publish(nb, monkeypatch, stage, event, effects):
    append = audit.append_audit_rows
    nb["ENABLE_PO"] = not event.endswith("SKIPPED")

    def interrupt(*args):
        append(*args)
        if event in nb["events"]:
            nb["live"][FN]["operation_id"] = "rollback:other"

    monkeypatch.setattr(audit, "append_audit_rows", interrupt)
    with pytest.raises(lc.ClaimConflict):
        _run(nb, stage)
    assert sum(e.startswith("ALTER") for e in nb["events"]) == effects
    assert not {"path_access_clean_at", "path_redirect_optin_status", "optimize_run_at",
                "queue:rollback:other"} & set(nb["events"])
    assert nb["live"][FN]["operation_id"] == "rollback:other"


def test_auto_liquid_lost_after_first_statement_blocks_auto_and_undo(nb, monkeypatch):
    nb["AUTO_LIQUID_POLICY"] = "enable_eligible"
    monkeypatch.setattr(ex, "read_po_enabled_for_table", Mock(return_value=True))
    monkeypatch.setattr(ex, "read_layout_for_table", Mock(return_value={
        "partition_columns": [], "clustering_columns": [], "cluster_by_auto": False}))
    monkeypatch.setattr(ex, "read_hint_inputs", Mock(return_value={
        "zorder_columns": ["k"], "columns": [{"name": "k", "type": {"name": "int"}}]}))
    sql = nb["spark"].sql.side_effect

    def lose_owner(query):
        result = sql(query)
        if query.startswith("ALTER"):
            nb["live"][FN]["operation_id"] = "rollback:other"
        return result

    nb["spark"].sql.side_effect = lose_owner
    with pytest.raises(lc.ClaimConflict):
        _run(nb, "optimize")
    assert [e for e in nb["events"] if e.startswith("ALTER")] == ["ALTER TABLE c.s.t CLUSTER BY (`k`);"]
    assert "ENABLE_AUTO_LIQUID:STARTED" in nb["events"]
    assert "optimize_run_at" not in nb["events"]
