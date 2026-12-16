"""H1.2: execute profiler cells with recording Spark edges, never a workspace."""

import ast
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys
from unittest.mock import Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from migration import actions as ax, audit as au, external_writes as ew
from migration import eligibility as elig, layout as lay, lifecycle as lc, manifest as mf
from migration import path_access as pa, reconcile as rec, run_ledger as rl, streaming as st
from migration import consumer_runtime as cr, producer_evidence as pe, scoping as scp, writers as wr


SOURCE = (Path(__file__).resolve().parents[2] / "notebooks/00_profiler.py").read_text()
CELLS = SOURCE.split("# COMMAND ----------")
NOW = datetime(2026, 12, 13)


def _cell(marker):
    cell, = [c for c in CELLS if marker in c]
    return cell


class Row(dict):
    def asDict(self):
        return dict(self)


def _row(table="t", **fields):
    base = mf.build_manifest_row(catalog="c", schema="s", table_name=table,
                                 eligibility="ELIGIBLE", discovered_in_workspace_id="local")
    return Row({**base, **fields})


@pytest.fixture
def edge(monkeypatch):
    current = {}
    events = []
    spark = Mock()
    frame = spark.table.return_value
    frame.where.return_value = frame.select.return_value = frame
    frame.collect.side_effect = lambda: [Row(r) for r in current.values()]

    def merge(_, source, sql, view):
        matched = 0
        for item in source:
            row = current[item["full_name"]]
            expected = {key[9:]: v for key, v in item.items() if key.startswith("expected_")}
            if lc.matches_snapshot(row, expected):
                row.update({k: v for k, v in item.items() if not k.startswith("expected_")})
                assert "t.updated_at = CURRENT_TIMESTAMP" in sql
                row["updated_at"] = NOW
                events.append(("merge", dict(row)))
                matched += 1
        return matched

    monkeypatch.setattr(lc, "_read", lambda _, fqn, names: [current[n] for n in names])
    monkeypatch.setattr(lc, "_merge", merge)
    monkeypatch.setattr(au, "ensure_audit_table", Mock())
    monkeypatch.setattr(au, "append_audit_rows",
                        lambda *args: events.extend(("audit", r) for r in args[-1]))
    monkeypatch.setattr(mf, "merge_manifest_columns",
                        lambda *args, **kw: events.append(("unguarded", args[3])))
    monkeypatch.setattr(ax, "set_path_fix_status",
                        lambda *args, **kw: events.append(("reopen", current["c.s.t"]["operation_id"])) or [])
    dbutils = Mock()
    dbutils.widgets.get.side_effect = {"reconcile_lifecycle": "true", "max_reconcile_probes": "10"}.get
    ns = dict(spark=spark, dbutils=dbutils, ax=ax, au=au, lc=lc, mf=mf, rec=rec, st=st,
              scp=scp, wr=wr, cr=cr, pe=pe, _cand_pred="TRUE", LINEAGE_LOOKBACK_DAYS=90,
              ew=ew, pa=pa, lay=lay, elig=elig, MANIFEST_CATALOG="ops", MANIFEST_SCHEMA="control",
              PRINCIPAL="caller", WORKSPACE_ID="local", _now=lambda: NOW, manifest_fqn="manifest",
              CATALOG_FILTER="c", SCHEMA_FILTER="s", streaming_plan_fqn="streams")
    defs = [node for node in ast.parse(SOURCE).body if isinstance(node, ast.FunctionDef) and node.name != "_now"]
    exec(compile(ast.Module(body=defs, type_ignores=[]), "00_profiler.py", "exec"), ns)
    return ns, current, events


def _assess(ns, original, *, available=True, native=None, extra=(), external_seen=None,
            native_version="17.3", native_id="1"):
    path = "s3://example/test"
    native = available if native is None else native
    external = {path: [dict(entity_type="UNKNOWN", last_event_time=external_seen)]} if external_seen else {}
    ns.update(rl=rl, RUN_ID=rl.new_run_id(), SHARED_TABLES=set(), shares_available=True,
              native_path_available=native, lineage_available=available,
              native_path_rows=[dict(path=path, entity_type="JOB", entity_id=native_id, role="READ",
                                     dbr_versions=[native_version], last_event_time=NOW)] if native else [],
              writes_by_name={}, reads_by_name={}, write_paths={}, read_paths=external,
              write_path_entities={}, read_path_entities=external, rls_cls=set())
    # Exercise the notebook's real discovery projection. An omniscient fake
    # row would hide missing operation keys and lost prior access evidence.
    def select(*columns):
        assert len(columns) == len(set(columns))
        rows = [Row({k: r[k] for k in columns}) for r in (original, *extra) if r is not None]
        return Mock(collect=lambda: rows)

    def sql(statement):
        if "FROM system.information_schema.tables" in statement:
            tables = ["t", *(r["table_name"] for r in extra)]
            return Mock(collect=lambda: [
                Row(table_catalog="c", table_schema="s", table_name=table, table_type="EXTERNAL",
                    table_owner="fresh", data_source_format="DELTA") for table in tables
            ])
        if statement.startswith("DESCRIBE DETAIL"):
            return Mock(collect=lambda: [Row(location=path if statement.endswith("`t`") else "s3://example/other",
                                             partitionColumns=[], clusteringColumns=["id"])])
        if statement.startswith("DESCRIBE TABLE EXTENDED"):
            return Mock(collect=lambda: [('{"clusterByAuto": true}',)])
        assert "WHEN NOT MATCHED THEN INSERT" in statement
        return Mock(collect=lambda: [{"num_inserted_rows": 1}])

    ns["spark"].table.return_value.select.side_effect = select
    ns["spark"].sql.side_effect = sql
    exec(_cell("_discovery_snapshot = "), ns)
    exec(_cell("for t in discovered:"), ns)
    exec(_cell("access_rows = []"), ns)
    columns = ns["_profile_columns"]
    assert len(columns) == len(set(columns))
    assert not set(columns) & {"full_name", "state", "operation_id", "state_revision", "first_seen_at"}


def _active(**fields):
    consumers = pa.redirect_verdict([dict(entity_type="JOB", entity_id="1", role="READ",
                                          dbr_version="18.2")])["consumers"]
    return _row(path_redirect_optin_status="ACTIVE", path_redirect_verdict="REDIRECT_OK",
                path_redirect_consumers=pa.serialize_consumers(consumers),
                path_redirect_eligible=True, path_redirect_optin_fingerprint=pa.consumer_fingerprint(consumers),
                **fields)


@pytest.mark.parametrize(("version", "consumer", "verdict"), [
    ("17.3", "1", "BELOW_FLOOR"), ("18.2", "2", "REDIRECT_OK"),
])
def test_native_evidence_lapses_opt_in_even_when_lineage_fails(edge, version, consumer, verdict):
    ns, current, events = edge
    prior = _active(has_external_non_databricks_writer=True, has_path_based_access=False,
                    access_notes="retained", path_access_entities="previous", eligibility="NEEDS_REVIEW",
                    blockers=ew.BLOCKER_EXTERNAL_WRITER)
    assert pa.optin_valid(prior)
    current["c.s.t"] = Row(prior)
    _assess(ns, prior, available=False, native=True, native_version=version, native_id=consumer)
    result = current["c.s.t"]
    assert result["path_redirect_optin_status"] == "LAPSED"
    assert result["path_redirect_verdict"] == verdict
    assert result["path_access_last_seen_at"] == NOW
    assert result["blockers"] == f"{ew.BLOCKER_EXTERNAL_WRITER}, {ew.BLOCKER_PATH_REDIRECT_HOLD}"
    assert not pa.optin_valid(result)
    assert [kind for kind, _ in events] == ["audit", "merge", "audit", "reopen", "merge"]
    assert events[2][1]["operation_id"] == events[3][1] == events[1][1]["operation_id"]
    for key in ("has_external_non_databricks_writer", "has_path_based_access", "access_notes",
                "path_access_entities", "access_confidence", "needs_compatibility_mode", "compat_mode_sql"):
        assert result[key] == prior[key] and key not in ns["_profile_columns"]


def test_new_discovery_keeps_positive_native_evidence_without_lineage(edge, monkeypatch):
    ns, _, events = edge
    monkeypatch.setattr(mf, "manifest_struct_type", lambda: "schema")
    _assess(ns, None, available=False, native=True)
    row, = ns["spark"].createDataFrame.call_args.args[0]
    assert set(row) == set(mf.MANIFEST_COLUMN_NAMES)
    assert row["eligibility"] == "NEEDS_REVIEW" and row["blockers"] == ew.BLOCKER_PATH_REDIRECT_HOLD
    assert row["path_redirect_verdict"] == "BELOW_FLOOR" and row["path_redirect_eligible"] is False
    assert row["has_path_based_access"] is None and row["has_external_non_databricks_writer"] is None
    assert not events


@pytest.mark.parametrize("lineage,native", [(False, True), (True, False), (True, True)])
def test_unchanged_opt_in_survives_refresh_with_fresh_layout_and_provenance(edge, lineage, native):
    ns, current, events = edge
    prior = _active(first_seen_at=NOW - timedelta(days=2), storage_location="s3://example/old",
                    discovered_by_principal="previous", has_path_based_access=False)
    current["c.s.t"] = Row(prior)
    _assess(ns, prior, available=lineage, native=native, native_version="18.2")
    row = current["c.s.t"]
    assert pa.optin_valid(row) and row["eligibility"] == "ELIGIBLE" and not row["blockers"]
    assert row["first_seen_at"] == prior["first_seen_at"] and row["last_seen_at"] == NOW
    assert row["storage_location"] == "s3://example/test" and row["discovered_by_principal"] == "caller"
    assert row["clustering_columns"] == ["id"] and row["cluster_by_auto"] is True
    assert [kind for kind, _ in events] == ["audit", "merge", "merge"]


@pytest.mark.parametrize(("flag", "blocker"), [
    ("has_path_based_access", ew.BLOCKER_PATH_ACCESS),
    ("has_external_non_databricks_writer", ew.BLOCKER_EXTERNAL_WRITER),
])
def test_native_refresh_cannot_leave_retained_positive_lineage_flags_eligible(edge, flag, blocker):
    ns, current, _ = edge
    # A previous discovery-only write reset eligibility and tokens, but not the evidence.
    prior = _row(path_access_clean_at=NOW, **{flag: True})
    current["c.s.t"] = Row(prior)
    _assess(ns, prior, available=False, native=True)
    row = current["c.s.t"]
    assert row[flag] and row["eligibility"] == "NEEDS_REVIEW" and row["blockers"] == blocker


def test_native_success_reuses_unavailable_external_evidence_and_newer_timestamp(edge):
    ns, current, _ = edge
    later = NOW.replace(tzinfo=timezone.utc) + timedelta(minutes=2)
    prior = _row(has_path_based_access=True, path_access_last_seen_at=later,
                 blockers=ew.BLOCKER_PATH_ACCESS, eligibility="NEEDS_REVIEW")
    current["c.s.t"] = Row(prior)
    _assess(ns, prior, available=False, native=True, native_version="18.2")
    row = current["c.s.t"]
    assert row["path_redirect_verdict"] == "REDIRECT_OK"
    assert row["path_redirect_eligible"] is False and row["has_path_based_access"] is True
    assert row["path_access_last_seen_at"] == later
    assert row["blockers"] == f"{ew.BLOCKER_PATH_ACCESS}, {ew.BLOCKER_PATH_REDIRECT_HOLD}"


def test_positive_external_path_lapses_using_prior_native_evidence(edge):
    ns, current, _ = edge
    prior = _active()
    current["c.s.t"] = Row(prior)
    _assess(ns, prior, native=False, external_seen=NOW)
    row = current["c.s.t"]
    assert row["path_redirect_optin_status"] == "LAPSED"
    assert row["has_path_based_access"] is True and row["path_access_last_seen_at"] == NOW
    for key in ("path_redirect_verdict", "path_redirect_consumers"):
        assert row[key] == prior[key] and key not in ns["_profile_columns"]


def test_native_outage_cannot_clear_an_existing_hold_with_missing_runtime_detail(edge):
    ns, current, _ = edge
    prior = _row(eligibility="NEEDS_REVIEW", blockers=ew.BLOCKER_PATH_REDIRECT_HOLD,
                 path_access_last_seen_at=NOW)
    current["c.s.t"] = Row(prior)
    _assess(ns, prior, native=False)
    row = current["c.s.t"]
    assert row["eligibility"] == "NEEDS_REVIEW" and row["blockers"] == prior["blockers"]
    assert row["path_access_last_seen_at"] == NOW


def test_native_only_respects_clean_watermark(edge):
    ns, current, events = edge
    prior = _row(path_access_clean_at=NOW, path_redirect_verdict="NONE")
    current["c.s.t"] = Row(prior)
    _assess(ns, prior, available=False, native=True)
    row = current["c.s.t"]
    assert row["path_redirect_verdict"] == "NONE" and row["eligibility"] == "ELIGIBLE"
    assert row["path_access_last_seen_at"] is None and row["blockers"] is None
    assert not any(kind == "reopen" for kind, _ in events)


def test_pure_outage_never_reinterprets_an_opt_in(edge):
    ns, current, events = edge
    prior = _active(path_access_last_seen_at=NOW)
    current["c.s.t"] = Row(prior)
    _assess(ns, prior, available=False)
    assert pa.optin_valid(current["c.s.t"])
    assert not any(k.startswith("path_") for k in ns["_profile_columns"])
    assert [kind for kind, _ in events] == ["audit", "merge", "merge"]


def test_pure_outage_keeps_prior_native_evidence_coupled_to_eligibility(edge):
    ns, current, events = edge
    prior = _row(path_redirect_verdict="BELOW_FLOOR", path_access_last_seen_at=NOW)
    current["c.s.t"] = Row(prior)
    _assess(ns, prior, available=False)
    row = current["c.s.t"]
    assert row["eligibility"] == "NEEDS_REVIEW" and row["blockers"] == ew.BLOCKER_PATH_REDIRECT_HOLD
    assert row["path_access_last_seen_at"] == NOW
    assert [kind for kind, _ in events] == ["audit", "merge", "merge"]


@pytest.mark.parametrize("fields", [
    {"operation_id": "convert:other"}, {"state": "ROLLING_BACK"}, {"state": "VALIDATED"},
])
def test_native_only_discovery_does_not_refresh_owned_or_progressed_rows(edge, fields):
    ns, current, events = edge
    prior = _active(**fields)
    current["c.s.t"] = Row(prior)
    _assess(ns, prior, available=False, native=True)
    assert current["c.s.t"] == prior and not events
    ns["spark"].createDataFrame.assert_not_called()


@pytest.mark.parametrize("lineage", [True, False])
def test_stale_discovery_never_rebases_or_lapses_an_opt_in(edge, lineage):
    ns, current, events = edge
    current["c.s.t"] = _active(state_revision=4, blockers="no_managed_location")
    with pytest.raises(lc.ClaimConflict):
        _assess(ns, _active(state_revision=2), available=lineage, native=True)
    assert current["c.s.t"]["blockers"] == "no_managed_location"
    assert [(kind, r["phase"]) for kind, r in events] == [("audit", "SKIPPED")]


def test_lineage_outage_keeps_path_hold_and_other_stages_blockers(edge):
    ns, current, events = edge
    original = _row(eligibility="NEEDS_REVIEW", blockers=f"no_managed_location, {ew.BLOCKER_PATH_ACCESS}",
                    has_path_based_access=True, path_access_entities="prior")
    current["c.s.t"] = Row(original)
    _assess(ns, original, available=False)
    final = current["c.s.t"]
    for key in ("eligibility", "blockers", "has_path_based_access", "path_access_entities"):
        assert final[key] == original[key]
    assert final["table_owner"] == "fresh" and final["updated_at"] == NOW
    assert final["state_revision"] == 2 and final["operation_id"] is None


def test_lapse_reopens_under_the_audited_owner_then_publishes_access(edge):
    ns, current, events = edge
    original = _row(path_redirect_optin_status="ACTIVE", blockers="no_managed_location",
                    storage_location="s3://example/test")
    current["c.s.t"] = Row(original)
    _assess(ns, original)
    assert [kind for kind, _ in events] == ["audit", "merge", "audit", "reopen", "merge"]
    assert events[2][1]["operation_id"] == events[3][1] == events[1][1]["operation_id"]
    assert current["c.s.t"]["path_redirect_optin_status"] == "LAPSED"
    assert current["c.s.t"]["blockers"] == f"no_managed_location, {ew.BLOCKER_PATH_REDIRECT_HOLD}"


def test_lapse_audit_failure_leaves_only_its_targets_claimed(edge, monkeypatch):
    ns, current, events = edge
    current["c.s.t"] = _row(path_redirect_optin_status="ACTIVE")
    current["c.s.other"] = _row("other")

    def append(_, catalog, schema, rows):
        if rows[0]["action"] == au.ACTION_PATH_REDIRECT_OPT_IN_LAPSED:
            raise RuntimeError("audit outage")

    monkeypatch.setattr(au, "append_audit_rows", append)
    with pytest.raises(RuntimeError, match="audit outage"):
        _assess(ns, Row(current["c.s.t"]), extra=[current["c.s.other"]])
    assert current["c.s.other"]["operation_id"] is None
    assert current["c.s.t"]["operation_id"].startswith("profile:")
    assert current["c.s.t"]["path_redirect_optin_status"] == "ACTIVE"
    assert not any(kind == "reopen" for kind, _ in events)


def test_repaired_detail_does_not_lift_other_holds_during_lineage_outage(edge):
    ns, current, _ = edge
    original = _row(eligibility="BLOCKED", blockers=f"{elig.BLOCKER_CORRUPTED}, {ew.BLOCKER_PATH_ACCESS}",
                    has_path_based_access=True)
    current["c.s.t"] = Row(original)
    _assess(ns, original, available=False)
    assert current["c.s.t"]["blockers"] == ew.BLOCKER_PATH_ACCESS
    assert current["c.s.t"]["eligibility"] == "NEEDS_REVIEW"


def test_reconcile_audit_is_between_claim_and_finish_and_no_probe_for_interrupted(edge):
    ns, current, events = edge
    for row in (_row(), _row("busy", operation_id="convert:other"),
                _row("interrupted", state="ROLLING_BACK"), _row("missing")):
        current[row["full_name"]] = row

    def sql(statement):
        if "DESCRIBE TABLE" in statement:
            events.append(("probe", statement))
            raise RuntimeError("TABLE_OR_VIEW_NOT_FOUND")
        return Mock(collect=lambda: [Row(full_name="c.s.t", live_type="MANAGED")])

    ns["spark"].sql.side_effect = sql
    exec(_cell('dbutils.widgets.dropdown("reconcile_lifecycle"'), ns)
    assert [s for kind, s in events if kind == "probe"] == ["DESCRIBE TABLE `c`.`s`.`missing`"]
    assert current["c.s.missing"]["reconcile_probed_at"] == NOW
    assert current["c.s.missing"]["state"] == "DROPPED"
    assert current["c.s.busy"]["operation_id"] == "convert:other"
    assert current["c.s.interrupted"]["state_revision"] == 0
    trace = [(kind, r) for kind, r in events if kind in {"audit", "merge"} and r["full_name"] == "c.s.t"]
    assert [kind for kind, r in trace] == ["audit", "merge", "audit", "merge"]
    (_, intent), (_, owner), (_, audit), (_, final) = trace
    assert intent["action"] == "LIFECYCLE_CLAIM" and audit["action"] == "RECONCILE"
    assert owner["operation_id"] == audit["operation_id"] == intent["operation_id"]
    assert final["state"] == "CONVERTED_EXTERNAL" and final["operation_id"] is None


def test_reconcile_never_rebases_old_live_evidence_on_a_newer_snapshot(edge):
    ns, current, events = edge
    current["c.s.t"] = _row()

    def live_read(_):
        current["c.s.t"]["state_revision"] = 2
        return Mock(collect=lambda: [Row(full_name="c.s.t", live_type="MANAGED")])

    ns["spark"].sql.side_effect = live_read
    with pytest.raises(lc.ClaimConflict):
        exec(_cell('dbutils.widgets.dropdown("reconcile_lifecycle"'), ns)
    assert current["c.s.t"]["state"] == "DISCOVERED"
    assert [r["phase"] for kind, r in events if kind == "audit"] == ["SKIPPED"]


def test_stale_history_must_not_delete_stream_or_compaction_evidence(edge):
    ns, current, events = edge
    ns["cand_by_name"] = {"c.s.t": _row()}
    current["c.s.t"] = _row(state_revision=2)
    with pytest.raises(lc.ClaimConflict):
        ns["_write_batch"]([dict(full_name="c.s.t", plan=[], has_writer=False, stream_ok=True)])
    ns["spark"].sql.assert_not_called()
    assert events[-1][1]["phase"] == "SKIPPED"


def test_interrupted_detail_replacement_retains_owner_and_no_completion_marker(edge):
    ns, current, events = edge
    ns["cand_by_name"] = {"c.s.t": _row()}
    current["c.s.t"] = _row()
    ns["spark"].sql.side_effect = RuntimeError("interrupted detail replacement")
    with pytest.raises(RuntimeError, match="interrupted detail"):
        ns["_write_batch"]([dict(full_name="c.s.t", plan=[], has_writer=False, stream_ok=True)])
    assert events
    assert current["c.s.t"]["operation_id"] == events[0][1]["operation_id"]
    assert current["c.s.t"]["operation_id"].startswith("profile:")
    assert current["c.s.t"]["history_scanned_at"] is None


@pytest.mark.parametrize("kind", ["writer", "consumer"])
def test_detail_source_read_race_cannot_publish_or_be_swallowed_as_an_outage(edge, monkeypatch, kind):
    ns, current, events = edge
    current["c.s.t"] = _row()
    ns.update(cand_by_name={"c.s.t": _row()}, compaction_sources_fqn="compact", SCAN_WRITER_SCHEDULE=False)
    monkeypatch.setattr(wr, "ensure_writer_sources_table", lambda *_: "writers")
    monkeypatch.setattr(scp, "read_detail_by_full_name", lambda *_: {})
    ns["dbutils"].widgets.get.side_effect = lambda _: "true"
    ns["spark"].table.return_value.schema.fieldNames.return_value = ["entity_type", "entity_id", "workspace_id"]

    def sql(statement):
        if "system.access.table_lineage" in statement:
            current["c.s.t"]["operation_id"] = "convert:other"
        if statement.startswith("DELETE"):
            events.append(("delete", statement))
        return Mock(collect=lambda: [])

    ns["spark"].sql.side_effect = sql
    marker = "writer_sources_fqn = " if kind == "writer" else 'dbutils.widgets.dropdown("scan_consumer_runtime"'
    with pytest.raises(lc.ClaimConflict):
        exec(_cell(marker), ns)
    assert [kind for kind, _ in events] == ["audit"]
    assert events[0][1]["phase"] == "SKIPPED"


def test_action_retirement_excludes_owned_tables_and_their_shared_schema(edge, monkeypatch):
    ns, current, events = edge
    current["c.s.busy"] = _row("busy", operation_id="convert:other")
    current["c.s.t"] = _row(**{
        f"producer_{kind}": pe.receipt(rl.new_run_id(), True, kind=kind,
                                      actors=[] if kind == "writer" else None,
                                      details=None if kind == "access" else [])
        for kind in pe.INPUTS
    })
    current["c.s.unrelated"] = _row("unrelated")
    ns.update(REFRESH_ACTIONS=True, OWNER_ASSIGNEE_MAP={}, compaction_sources_fqn="compaction",
              writer_sources_fqn="writers", consumer_runtime_fqn="consumers", control_fqns={},
              ex=Mock(frozen_target_ids=Mock(return_value=set())))
    for name in ("ensure_actions_table", "merge_action_rows", "read_open_bracket_actions", "mark_obsolete"):
        monkeypatch.setattr(ax, name, Mock(return_value=[]))
    actions = Mock()
    actions.where.return_value = actions.select.return_value = actions
    actions.collect.return_value = [Row(action_key="STOP_WRITER_JOB|c.s.t|2", action_kind="STOP_WRITER_JOB",
                                        scope="TABLE", full_name="c.s.t")]
    detail = Mock()
    detail.where.return_value = detail.select.return_value = detail
    detail.collect.return_value = []
    ns["spark"].table.side_effect = lambda fqn: (
        actions if fqn == ax.actions_fqn("ops", "control") else
        ns["spark"].table.return_value if fqn == "manifest" else detail
    )
    table_action = dict(action_key="STOP_WRITER_JOB|c.s.t|1", scope="TABLE", full_name="c.s.t")
    schema_action = dict(action_key="FREEZE_COMPACTION|c.s|-", scope="SCHEMA", catalog="c", schema="s")
    monkeypatch.setattr(ax, "generate_actions", Mock(return_value=[table_action, schema_action]))
    exec(_cell("if not REFRESH_ACTIONS:"), ns)
    assert [m["full_name"] for m in ax.generate_actions.call_args.args[0]] == ["c.s.t", "c.s.unrelated"]
    assert actions.where.call_args_list[0].args == (scp.wave_member_predicate(["c.s.t"], []),)
    assert ax.merge_action_rows.call_args.args[-1] == [table_action]
    assert ax.mark_obsolete.call_args.args[-1] == ["STOP_WRITER_JOB|c.s.t|2"]
    assert ax.read_open_bracket_actions.call_args.kwargs["where_predicate"] == scp.wave_member_predicate(
        ["c.s.t"], [])
    assert current["c.s.busy"]["operation_id"] == "convert:other"
    assert current["c.s.t"]["operation_id"] is None
    assert not pe.proven([current["c.s.t"]], ["c.s.t"], "actions")
    assert current["c.s.unrelated"]["state_revision"] == 0
    assert not pe.proven([current["c.s.unrelated"]], ["c.s.unrelated"], "actions")
