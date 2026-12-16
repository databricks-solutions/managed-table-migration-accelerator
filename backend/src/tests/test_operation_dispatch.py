"""Execute the notebook dispatch cells against an in-memory manifest, never Spark."""

import ast
import json
from collections import namedtuple
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import suppress
from datetime import datetime, timedelta, timezone
from itertools import count
from pathlib import Path
from threading import current_thread, main_thread
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from migration import actions as ax, audit, authority as authz, cleanup as cl, convert as cv
from migration import cycles, recovery
from migration import eligibility as elig, executor as ex, external_writes as ew, gate_eval as ge, lifecycle as lc
from migration import lineage as lin, recency_evidence as revidence, stage_ledger as sl
from migration import locations as loc, manifest as mf, optimization as opt, path_access as pa, scoping as sc
from migration import maintenance as live_maintenance
from migration import operation_receipts as receipts
from migration import telemetry as tm, verifier as vf

from .test_maintenance import _ledger, _source
from .test_operational_outcomes import EXEC, SELECTOR, Spark as ReceiptStore
from .test_recency_evidence import Spark as HistorySpark


NOTEBOOKS = Path(__file__).resolve().parents[2] / "notebooks"
STAGES = {
    "convert": ("04_convert", "Pre-flight re-assert", "Record the run", "DRY_RUN_OK", "CONVERTED"),
    "rollback": ("06_rollback", "Roll back (UNSET MANAGED)", "Audit tail", "VALIDATED", "ROLLED_BACK"),
    "cleanup": ("07_post_convert_cleanup", "VACUUM (parallel)", "Audit tail", "VALIDATED", "CLEANED"),
}
NOW = datetime(2026, 12, 13, tzinfo=timezone.utc)
TypeRow = namedtuple("TypeRow", ["json_metadata"])


class Row(dict):
    def asDict(self):
        return dict(self)


class Driver:
    """Keep original selection separate from live rows. Only Spark edges are replaced."""

    def __init__(self, stage, names):
        self.stage = stage
        self.selected = [
            Row(full_name=f"c.s.{t}", catalog="c", schema="s", table_name=t,
                state=STAGES[stage][3], state_revision=3, operation_id=None,
                conversion_cycle_id=None if stage == "convert" else f"cycle:c.s.{t}",
                has_path_based_access=False, uniform_iceberg_enabled=False,
                optimize_run_at=NOW, optimize_po_declined=True)
            for t in names
        ]
        self.current = {r["full_name"]: dict(r) for r in self.selected}
        self.events = []
        self.prior_audit = []
        self.audit = []
        self.dispatched = []
        self.before_merge = self.after_dispatch = self.on_audit = None
        self.managed = set()
        self.uc = {n: "uc:" + n for n in self.current}
        self.unknown_type = set()
        self.properties = {}
        self.history = {}
        self.locations = loc.ML_CONFIGURED
        self.authority = {}
        self.authority_writes = []
        self.checked = []
        self.gates = []
        self.stage_rows = []

    def read_authority_facts(self, names, *, expected_actor, require_table_rows):
        self.checked.append((list(names), expected_actor, require_table_rows))
        rows = {}
        for name in names:
            owner = self.authority.get(name, "runner")
            if isinstance(owner, Exception):
                raise owner
            rows[name] = authz.AuthorityFacts(name, "runner", owner, "runner", "runner")
        return rows

    def read(self, names):
        self.events.append(("read", tuple(sorted(names))))
        return [dict(self.current[n]) for n in names]

    def merge(self, source):
        # SQL predicate parity is covered in test_lifecycle_claims. Here the real
        # Claim handles readback, subset removal, transitions and refusal audits.
        if self.before_merge:
            hook, self.before_merge = self.before_merge, None
            hook()
        for update in source:
            name = update["full_name"]
            old = self.current[name]
            expected = {k.removeprefix("expected_"): v for k, v in update.items() if k.startswith("expected_")}
            if lc.matches_snapshot(old, expected):
                old.update({k: v for k, v in update.items() if not k.startswith("expected_")})
                self.events.append(("write", name, old["state"], old["operation_id"]))

    def append(self, rows):
        for row in rows:
            if self.on_audit:
                self.on_audit(row)
            self.audit.append(row)
            self.events.append(("audit", row["full_name"], row["action"], row["phase"]))

    def sql(self, statement, args=()):
        if self.stage == "rollback" and statement.lstrip().startswith(("SELECT ", "WITH ")):
            if ".freeze_ledger " in statement:
                return SimpleNamespace(collect=list)  # _claimed_restore supplies the populated workload store
            return _rollback_read(self, statement, args)
        if statement.startswith("DESCRIBE TABLE EXTENDED") and statement.endswith(" AS JSON"):
            name = statement.split()[3].replace("`", "")
            if name in self.unknown_type:
                raise PermissionError("type lookup denied")
            managed = name in self.managed or (name in self.dispatched and self.stage == "convert")
            if self.stage == "rollback":
                managed = name not in self.dispatched
            kind = "MANAGED" if managed else "EXTERNAL"
            return SimpleNamespace(collect=lambda: [TypeRow(json_metadata=json.dumps({"type": kind}))])
        if statement.startswith("DESCRIBE DETAIL"):
            name = statement.split()[2].replace("`", "")
            props = self.properties.get(name, {})
            return SimpleNamespace(collect=lambda: [Row(numFiles=2, sizeInBytes=10, properties=props)])
        if statement.startswith("DESCRIBE HISTORY"):
            name = statement.split()[2].replace("`", "")
            rows = self.history.get(name, [Row(version=7, operation="SET TBLPROPERTIES", timestamp=NOW)])
            # Exercise the real reader and its aggregate over the same local SQL
            # adapter as E02. Only snapshot_pre_convert collects a raw tip row.
            frame = HistorySpark(rows).sql(statement)
            frame.collect = lambda: frame.rows
            return frame
        assert statement.startswith(("ALTER TABLE ", "VACUUM "))
        name = statement.split()[1 if self.stage == "cleanup" else 2].replace("`", "").rstrip(";")
        self.dispatched.append(name)
        self.events.append(("dispatch", name))
        if self.after_dispatch:
            self.after_dispatch(name)

    def cells(self, start, end=None):
        notebook = STAGES[self.stage][0]
        path = NOTEBOOKS / f"{notebook}.py"
        src = path.read_text(encoding="utf-8")
        first = src.index("# MAGIC ## " + start)
        last = src.index("# MAGIC ## " + end, first) if end else len(src)
        cells = ast.parse(src[first:last], filename=str(path))
        ast.increment_lineno(cells, src.count("\n", 0, first))
        return compile(cells, str(path), "exec")

    def run(self, **params):
        _, start, end, *_ = STAGES[self.stage]
        def table(full_name):
            managed = full_name in self.managed or full_name in self.dispatched
            return SimpleNamespace(full_name=full_name, table_id=self.uc[full_name],
                                   table_type="MANAGED" if managed else "EXTERNAL")

        workspace = SimpleNamespace(get_workspace_id=lambda: 11, tables=SimpleNamespace(get=table))
        ns = dict(
            globals(), spark=self, MANIFEST_CATALOG="control", MANIFEST_SCHEMA="m",
            _now=lambda: NOW, OPERATOR="operator", RAW_VERSION="serverless", PARALLELISM=1,
            PLAN_RUN_ID="p", WAVE_ID="w", ACTUAL_CORES=None, WAVE_RECOMMENDED_CORES=None,
            REQUIRE_OWNERSHIP_LEASED=True, RUN_AS="runner", JOB_RUN_ID="run", JOB_ID="job",
            _gate_context=dict(plan_run_id="p", wave_id="w", group_key="c.s", job_run_id="run",
                               source="04_convert", operator="operator"),
            WAVE_BUCKET="normal", WORKSPACE_ID="workspace", RUN_STARTED_AT=NOW, wave_rows=[{"group_key": "c.s"}],
            TM=MagicMock(), _reader_states=[], _wsv_counts={},
            CLUSTER_SIZE_STATUS="INFO", SUPPORTS_TRUNCATE_UNIFORM=True,
            RECENT_OPTIMIZE_MINUTES=0, RECENT_WRITE_MINUTES=0, RECENT_VACUUM_MINUTES=0,
            CONFIRM_VACUUM_WINDOW=True, CONFIRM_COMPACTION_PAUSED=True, REQUIRE_COMPACTION_FROZEN=True,
            compaction_source_rows=[], _workload_client=workspace, _actor_workspace_id="11",
            _pins=MagicMock(), _review=MagicMock(),
            actor_origin=SimpleNamespace(local_maintenance=MagicMock(return_value=set())),
            cov=SimpleNamespace(read_compaction_inputs=MagicMock(return_value=([], [], True))),
            maintenance=SimpleNamespace(suspension_verified=MagicMock(return_value=True)),
            targets=self.selected, plan_by_table={}, REASON="restore original location",
            RESTORE_PRIOR_STATE=False, RECONCILE_FINALIZE=False, refused=[], skipped=[],
            to_rollback=[(r.asDict(), {"days_elapsed": 1}) for r in self.selected],
            to_vacuum=[(r.asDict(), {"days_elapsed": 15}, cl.vacuum_decision(False)) for r in self.selected],
            end_by_table={n: NOW - timedelta(days=15) for n in self.current}, presize_by_table={},
        )
        ns.update(params)
        if self.stage == "convert":
            self.receipts = ReceiptStore()
            child = receipts.wave("p", "w")
            receipts.expect(self.receipts, "c", "s", SELECTOR, "convert", [child])
            ns["_operation"] = receipts.begin(self.receipts, "c", "s", EXEC, "convert", child, list(self.current))
        if self.stage == "cleanup":
            ns.update(CONFIRM_VACUUM=True, _cleanup_scope=frozenset(self.current),
                      _vacuum_check=lambda row, proof, operation_id: None,
                      _cleanup_proofs={n: dict(full_name=n, conversion_cycle_id="cycle:" + n,
                                               uc_table_id=self.uc[n], plan_run_id="p", wave_id="w",
                                               start_time=end_time - timedelta(seconds=1), end_time=end_time)
                                       for n, end_time in ns["end_by_table"].items()})
        self.ns = ns
        with pytest.MonkeyPatch.context() as patch:
            if self.stage == "rollback" and "_rollback_guard" not in ns:
                ns["_rollback_guard"] = _rollback_dispatch_fixture(self, ns, patch)
            exec(self.cells(start, end), ns)
        return ns

    def finish_convert(self):
        exec(self.cells("Record the run", "Post-conversion checklist"), self.ns)
        exec(self.cells("Fail loud on conversion errors"), self.ns)


@pytest.fixture
def driver(monkeypatch):
    # Record legacy edges too, so a regression exposes any effect attempted without ownership.
    monkeypatch.setattr(mf, "reconcile_manifest_columns", lambda *args: [])
    monkeypatch.setattr(mf, "merge_manifest_columns",
                        lambda spark, c, s, rows, columns: spark.events.append(("unguarded", rows)))
    monkeypatch.setattr(lc, "_read", lambda spark, fqn, names: spark.read(names))
    monkeypatch.setattr(lc, "_merge", lambda spark, source, sql, view: spark.merge(source))
    monkeypatch.setattr(audit, "append_audit_rows", lambda spark, c, s, rows: spark.append(rows))
    read = cycles.read_events
    monkeypatch.setattr(cycles, "read_events",
                        lambda spark, c, s, names: [dict(r) for r in spark.audit if r["full_name"] in names
                                                    and r["action"] == "CONVERT"]
                        if spark.stage == "convert" else read(spark, c, s, names))
    monkeypatch.setattr(loc, "resolve_metastore", lambda spark: {})
    monkeypatch.setattr(loc, "effective_managed_location_live", lambda spark, *a, **kw: {"status": spark.locations})
    monkeypatch.setattr(authz, "read_authority_facts", Driver.read_authority_facts)
    monkeypatch.setattr(authz, "merge_authority_rows",
                        lambda spark, c, s, rows: spark.authority_writes.append((current_thread(), rows)))
    monkeypatch.setattr(ge, "try_append_gate_eval_rows", lambda spark, c, s, rows: spark.gates.extend(rows))
    monkeypatch.setattr(sl, "append_stage_run_ledger_row", lambda spark, c, s, row: spark.stage_rows.append(row))
    monkeypatch.setattr(ex, "read_frozen_ledger_rows", lambda *a, **kw: [])
    monkeypatch.setattr(ax, "read_open_bracket_actions", lambda *a, **kw: [])
    return Driver


def _history(operation):
    return [Row(version=v, operation="SET TBLPROPERTIES", timestamp=NOW) for v in range(50, 0, -1)] + [
        Row(version=0, operation=operation, timestamp=NOW - timedelta(minutes=1))]


@pytest.mark.parametrize("when", ["before_claim", "before_dispatch"])
def test_review_drift_never_converts_a_substituted_member(driver, when):
    db = driver("convert", ["one"])
    fence = MagicMock()
    getattr(fence, when).side_effect = ValueError("review changed")
    with pytest.raises(RuntimeError, match="review"):
        db.run(_review=fence)
    assert not db.dispatched
    if when == "before_claim":
        assert all(not row.get("operation_id") for row in db.current.values())
    assert any(row["action"] == "REVIEWED_SCOPE_MISMATCH" for row in db.audit)


def test_review_refusal_stops_queued_conversions_even_if_next_read_would_pass(driver):
    db = driver("convert", "ab")
    fence = MagicMock()
    fence.before_dispatch.side_effect = [ValueError("drift"), None]
    with pytest.raises(RuntimeError, match="review"):
        db.run(_review=fence)
    assert not db.dispatched
    assert fence.before_dispatch.call_count == 1
    assert not any(r["phase"] == "SUCCESS" and r["action"] == "CONVERT" for r in db.audit)


@pytest.mark.parametrize("recorded,confirmed", [(True, True), (False, False), (False, True)])
def test_e02_default_window_needs_history_confirmation_and_verified_suspension(driver, recorded, confirmed):
    cases = json.loads((Path(__file__).parent / "fixtures/hardening_cases.json").read_text())
    case = next(c for c in cases if c["id"] == "E02")
    args = case["inputs"]
    db = driver("convert", args["clouds"])
    for row in db.selected:
        row["storage_location"] = "s3://example/t" if row["table_name"] == "aws_s3" else "abfss://example/t"
        history = _history(args["operation"] if recorded else "SET TBLPROPERTIES")
        assert len(history) == args["newer_commits"] + 1
        db.history[row["full_name"]] = history
    ns = db.run(RECENT_VACUUM_MINUTES=args["window_minutes"], RECENT_OPTIMIZE_MINUTES=120,
                CONFIRM_VACUUM_WINDOW=confirmed)
    if confirmed and not recorded:
        expected = next(c for c in cases if c["id"] == "E02_WINDOW")["inputs"]
        db.finish_convert()
        assert db.dispatched == list(db.current)
        assert ns["maintenance"].suspension_verified.call_count == 2 * len(db.current)
        for name in db.current:
            rows = [a for a in db.audit if a["full_name"] == name and a["action"] == "CONVERT"]
            assert [a["phase"] for a in rows] == ["STARTED", "SUCCESS"]
            assert rows[0]["operator"] == "operator"
            for row in rows:
                proof = json.loads(row["detail"])["vacuum_window"]
                assert proof == {**expected, "evaluated_at": NOW.isoformat()}
                assert proof["operator_confirmed"] is True and proof["maintenance_verified"] is True
        return
    assert not db.dispatched
    for name in db.current:
        _assert_refused(db, name, late=False, blocker=case["reason"] if recorded else "vacuum_window_unconfirmed")
    with pytest.raises(RuntimeError, match="refused"):
        db.finish_convert()
    assert db.stage_rows[0]["tables_skipped"] == len(db.current)
    assert db.stage_rows[0]["status"] == sl.STATUS_FAILED


def _assert_refused(db, name, *, late=True, blocker=None):
    row = db.current[name]
    assert name not in db.dispatched and row["state"] == "BLOCKED" and row["operation_id"] is None
    audits = [a for a in db.audit if a["full_name"] == name and a["action"] == "CONVERT"]
    assert [a["phase"] for a in audits] == (["STARTED", "SKIPPED"] if late else ["SKIPPED"])
    skip = audits[-1]
    assert skip["operation_id"] and skip["operation_id"] == audits[0]["operation_id"]
    assert skip["from_state"] == ("CONVERTING" if late else "DRY_RUN_OK")
    assert skip["to_state"] == "BLOCKED" and skip["detail"] and row["blockers"]
    if blocker:
        assert blocker in row["blockers"] and blocker in skip["detail"]
    assert db.events.index(("audit", name, "CONVERT", "SKIPPED")) < db.events.index(
        ("write", name, "BLOCKED", None))


@pytest.mark.parametrize("operation,blocker", [
    ("OPTIMIZE", "recent_compaction_activity"), ("MERGE", "recent_write_activity"),
])
def test_history_position_51_after_queue_wait_refuses_only_that_table(driver, operation, blocker):
    db = driver("convert", "ab")
    db.history["c.s.a"] = _history("SET TBLPROPERTIES")
    db.history["c.s.b"] = _history("SET TBLPROPERTIES")
    db.after_dispatch = lambda _: db.history.update({"c.s.b": _history(operation)})
    ns = db.run(RECENT_OPTIMIZE_MINUTES=120, RECENT_WRITE_MINUTES=5)
    assert db.dispatched == ["c.s.a"] and db.current["c.s.a"]["state"] == "CONVERTED"
    _assert_refused(db, "c.s.b", blocker=blocker)
    assert (ns["converted"], ns["failed"]) == (1, 0)
    with pytest.raises(RuntimeError, match="refused"):
        db.finish_convert()
    assert db.stage_rows[0]["status"] == sl.STATUS_FAILED
    assert db.stage_rows[0]["tables_converted"] == db.stage_rows[0]["tables_skipped"] == 1
    assert db.stage_rows[0]["tables_failed"] == 0


@pytest.mark.parametrize("optimize_during_detail", [True, False])
def test_dispatch_history_follows_last_metadata_before_final_claim_check(driver, optimize_during_detail):
    db = driver("convert", "a")
    name = "c.s.a"
    db.history[name] = _history("SET TBLPROPERTIES")
    sql = db.sql

    def record(statement):
        if db.current[name]["state"] == "CONVERTING" and not db.dispatched:
            if statement.startswith("DESCRIBE"):
                db.events.append(("metadata", statement))
            if statement.startswith("DESCRIBE DETAIL") and optimize_during_detail:
                db.history[name] = [Row(version=51, operation="OPTIMIZE", timestamp=NOW),
                                    *_history("SET TBLPROPERTIES")]
        return sql(statement)

    db.sql = record
    db.run(RECENT_OPTIMIZE_MINUTES=120)
    if optimize_during_detail:
        _assert_refused(db, name, blocker="recent_compaction_activity")
        with pytest.raises(RuntimeError, match="refused"):
            db.finish_convert()
    else:
        dispatch = db.events.index(("dispatch", name))
        first_history = next(i for i, e in enumerate(db.events)
                             if e[0] == "metadata" and e[1].startswith("DESCRIBE HISTORY"))
        assert any(e[0] == "metadata" and e[1].startswith("DESCRIBE DETAIL") for e in db.events[:first_history])
        assert all(e[0] == "metadata" and e[1].startswith("DESCRIBE HISTORY `c`.`s`.`a`")
                   for e in db.events[first_history:dispatch - 1])
        assert db.events[dispatch - 2:dispatch] == [
            ("metadata", "DESCRIBE HISTORY `c`.`s`.`a` LIMIT 1"),
            ("read", (name,)),
        ]


def test_mixed_managed_wave_keeps_window_proof_without_recording_a_dispatch(driver):
    db = driver("convert", "ab")
    db.managed.add("c.s.a")
    db.history["c.s.b"] = _history("SET TBLPROPERTIES")
    with pytest.raises(RuntimeError, match="already MANAGED"):
        db.run(RECENT_VACUUM_MINUTES=120)
    assert not db.dispatched
    skipped, = [a for a in db.audit if a["full_name"] == "c.s.b" and a["action"] == "CONVERT"]
    assert skipped["phase"] == "SKIPPED" and skipped["sql_command"] is None and skipped["start_time"] is None
    detail = json.loads(skipped["detail"])
    assert "already MANAGED" in detail["message"]
    assert detail["vacuum_window"]["maintenance_verified"] is True
    assert detail["vacuum_window"]["client_logging"] == "UNVERIFIED"
    assert detail["vacuum_window"]["evaluated_at"] == NOW.isoformat()


def test_mixed_managed_wave_records_independent_blockers_before_releasing_any_claim(driver):
    db = driver("convert", "abc")
    db.managed.add("c.s.a")
    db.selected[1]["has_path_based_access"] = None
    with pytest.raises(RuntimeError, match="already MANAGED"):
        db.run()
    assert not db.dispatched
    _assert_refused(db, "c.s.b", late=False, blocker="access_evidence_unavailable")
    rows = [a for a in db.audit if a["action"] == "CONVERT"]
    assert {a["full_name"] for a in rows} == set(db.current)
    assert len(rows) == 3 and all(a["phase"] == "SKIPPED" for a in rows)
    assert len({a["operation_id"] for a in rows}) == 1
    assert all(r["operation_id"] is None for r in db.current.values())
    assert db.current["c.s.a"]["state"] == db.current["c.s.c"]["state"] == "DRY_RUN_OK"
    assert max(i for i, e in enumerate(db.events) if e[0] == "audit") < min(
        i for i, e in enumerate(db.events) if e[0] == "write" and e[-1] is None)


def test_driver_persists_exact_authority_denial_and_unknown_once(driver):
    db = driver("convert", "abc")
    db.authority = {"c.s.b": "other", "c.s.c": TimeoutError("permission facts unavailable")}
    ns = db.run()
    assert db.dispatched == ["c.s.a"] and db.current["c.s.a"]["state"] == "CONVERTED"
    _assert_refused(db, "c.s.b", blocker="convert_authority_denied")
    _assert_refused(db, "c.s.c", blocker="convert_authority_unknown")
    (thread, rows), = db.authority_writes
    assert thread is main_thread()
    writes = {r["full_name"]: r for r in rows}
    assert set(writes) == {"c.s.b", "c.s.c"}
    facts = authz.AuthorityFacts("c.s.b", "runner", "other", "runner", "runner")
    assert writes["c.s.b"] == authz.authority_row(
        authz.evaluate(facts), facts=facts, evaluated_at=NOW, source=authz.SOURCE_CONVERT,
        plan_run_id="p", wave_id="w", job_run_id="run")
    unknown = writes["c.s.c"]
    assert unknown["status"] == authz.STATUS_UNKNOWN and unknown["reads_ok"] is False
    assert unknown["actor"] == "runner" and unknown["source"] == authz.SOURCE_CONVERT
    assert unknown["grant_sql"] == [] and unknown["grant_requests"] == []
    with pytest.raises(lc.ClaimConflict):
        exec(db.cells("Record outcomes", "Record the run"), ns)
    assert len(db.authority_writes) == 1


def test_authority_write_failure_cannot_erase_any_outcomes(driver, monkeypatch, capsys):
    db = driver("convert", "abc")
    db.authority["c.s.c"] = "other"
    db.after_dispatch = _fail_b

    def fail(*_):
        raise RuntimeError("authority persistence interrupted")

    monkeypatch.setattr(authz, "merge_authority_rows", fail)
    db.run()
    assert "authority persistence interrupted" in capsys.readouterr().out
    _assert_refused(db, "c.s.c", blocker="convert_authority_denied")
    assert db.current["c.s.a"]["state"] == "CONVERTED"
    assert db.current["c.s.b"]["operation_id"] and db.current["c.s.b"]["state"] == "CONVERTING"
    assert db.dispatched == ["c.s.a", "c.s.b"]
    with pytest.raises(RuntimeError, match="refused"):
        db.finish_convert()


@pytest.mark.parametrize("history,blocker", [
    (_history("VACUUM START"), "recent_vacuum_activity"),
    (PermissionError("history denied"), "vacuum_history_unavailable"),
    ([Row(version=5, operation="SET TBLPROPERTIES", timestamp=NOW)], "vacuum_history_unavailable"),
])
def test_confirmation_never_overrides_a_vacuum_hit_or_bad_history(driver, history, blocker):
    db = driver("convert", "a")
    db.history["c.s.a"] = history
    db.run(RECENT_VACUUM_MINUTES=120)
    _assert_refused(db, "c.s.a", late=False, blocker=blocker)
    with pytest.raises(RuntimeError, match="refused"):
        db.finish_convert()


@pytest.mark.parametrize("verification", [False, None, 1, "true", TimeoutError("unreadable")])
@pytest.mark.parametrize("late", [False, True])
def test_vacuum_window_requires_verified_maintenance_even_after_wait(driver, verification, late):
    db = driver("convert", "a")
    db.history["c.s.a"] = _history("SET TBLPROPERTIES")
    verifier = MagicMock(side_effect=([True] if late else []) + [verification])
    ns = db.run(RECENT_VACUUM_MINUTES=120, maintenance=SimpleNamespace(suspension_verified=verifier))
    _assert_refused(db, "c.s.a", late=late, blocker="maintenance_suspension_unverified")
    calls = ns["cov"].read_compaction_inputs.call_args_list
    assert len(calls) == (2 if late else 1)
    assert all(c.kwargs["member_names"] == ["c.s.a"] for c in calls)


@pytest.mark.parametrize("change", ["before_intent", "after_intent", "enabled", "unknown", "unchanged"])
def test_sibling_po_requires_continuous_coverage_and_target_suspension(driver, monkeypatch, change):
    db = driver("convert", "a")
    db.history["c.s.a"] = _history("SET TBLPROPERTIES")
    sibling = _source("PREDICTIVE_OPTIMIZATION", None, "c.s.sibling")
    proof = _ledger(ex.OP_DISABLE_PO, None)
    stable = ([sibling], [proof], True)
    vanished = ([], [dict(proof, status="UNFROZEN")], True)
    reads = MagicMock(side_effect=[vanished if change == "before_intent" else stable,
                                   vanished if change == "after_intent" else stable])
    monkeypatch.setattr(ex, "workspace_client", lambda: object())
    target_po = {"enabled": True, "unknown": None}.get(change, False)
    observed = MagicMock(side_effect=lambda _, name: target_po if name == "c.s.a" else False)
    monkeypatch.setattr(ex, "read_effective_po_for_table", observed)
    db.run(RECENT_VACUUM_MINUTES=120, compaction_source_rows=[sibling],
           maintenance=live_maintenance, cov=SimpleNamespace(read_compaction_inputs=reads))
    if change == "unchanged":
        assert db.dispatched == ["c.s.a"]
        assert sorted(c.args[1] for c in observed.call_args_list) == ["c.s.a", "c.s.a", "c.s.sibling", "c.s.sibling"]
    else:
        _assert_refused(db, "c.s.a", late=change == "after_intent", blocker="maintenance_suspension_unverified")
        assert json.loads(db.audit[-1]["detail"])["vacuum_window"]["maintenance_verified"] is False


@pytest.mark.parametrize("disabled", [True, False])
def test_confirmation_cannot_replace_missing_or_disabled_coverage(driver, disabled):
    db = driver("convert", "a")
    db.history["c.s.a"] = _history("SET TBLPROPERTIES")
    reader = MagicMock(return_value=([], [], disabled))
    db.run(RECENT_VACUUM_MINUTES=120, REQUIRE_COMPACTION_FROZEN=not disabled,
           cov=SimpleNamespace(read_compaction_inputs=reader))
    _assert_refused(db, "c.s.a", late=False, blocker="maintenance_suspension_unverified")


@pytest.mark.parametrize("after,reason", [
    (_history("VACUUM END"), "recent_vacuum_activity"),
    (TimeoutError(), "vacuum_history_unavailable"),
])
def test_window_is_rechecked_after_worker_wait(driver, after, reason):
    db = driver("convert", "ab")
    for name in db.current:
        db.history[name] = _history("SET TBLPROPERTIES")
    db.after_dispatch = lambda _: db.history.update({"c.s.b": after})
    db.run(RECENT_VACUUM_MINUTES=120)
    assert db.dispatched == ["c.s.a"]
    _assert_refused(db, "c.s.b", blocker=reason)
    with pytest.raises(RuntimeError, match="refused"):
        db.finish_convert()


@pytest.mark.parametrize("unavailable", [True, False])
def test_new_live_verdict_replaces_only_convert_evidence_blockers(driver, unavailable):
    db = driver("convert", "t")
    old = "other_stage,uniform_evidence_unavailable,recent_compaction_activity"
    db.selected[0]["blockers"] = db.current["c.s.t"]["blockers"] = old
    if unavailable:
        db.unknown_type.add("c.s.t")
    db.run()
    expected = {"other_stage", "table_type_unavailable"} if unavailable else {"other_stage"}
    assert {b.strip() for b in db.current["c.s.t"]["blockers"].split(",")} == expected
    assert db.dispatched == ([] if unavailable else ["c.s.t"])


@pytest.mark.parametrize("change,blocker", [
    ("managed", "already_managed_at_dispatch"), ("uniform", "uniform_changed_at_dispatch"),
    ("missing_properties", "uniform_evidence_unavailable"), ("location", "managed_location_unresolved"),
    ("authority", "convert_authority_denied"), ("authority_error", "convert_authority_unknown"),
    ("history_error", "compaction_history_unavailable"), ("unknown_type", "table_type_unavailable"),
])
def test_changes_after_intent_refuse_without_mutation(driver, change, blocker):
    db = driver("convert", "a")
    name = "c.s.a"
    db.history[name] = _history("SET TBLPROPERTIES")

    def change_evidence(a):
        if (a["action"], a["phase"]) != ("CONVERT", "STARTED"):
            return
        if change == "managed":
            db.managed.add(name)
        elif change == "unknown_type":
            db.unknown_type.add(name)
        elif change == "uniform":
            db.properties[name] = {"delta.universalFormat.enabledFormats": "iceberg"}
        elif change == "missing_properties":
            db.properties[name] = None
        elif change == "location":
            db.locations = loc.ML_UNRESOLVED
        elif change.startswith("authority"):
            db.authority[name] = "other" if change == "authority" else TimeoutError("unavailable")
        else:
            db.history[name] = PermissionError("unavailable")

    db.on_audit = change_evidence
    ns = db.run(RECENT_OPTIMIZE_MINUTES=120)
    _assert_refused(db, name, blocker=blocker)
    if change.startswith("authority"):
        assert db.checked == [([name], "runner", True)]
        assert db.gates[-1]["passed"] is False
        assert db.gates[-1]["verdict"] == (ge.VERDICT_FAIL if change == "authority" else ge.VERDICT_UNKNOWN)
    assert ns["failed"] == ns["converted"] == 0
    with pytest.raises(RuntimeError, match="refused") as failure:
        db.finish_convert()
    assert "still CONVERTING" not in str(failure.value)
    with pytest.raises(lc.ClaimConflict):
        ns["_convert_one"](ns["work"][0])
    assert not db.dispatched


def test_unknown_type_after_dispatch_is_uncertain_not_a_refusal(driver):
    db = driver("convert", "a")
    db.after_dispatch = db.unknown_type.add
    ns = db.run()
    assert db.dispatched == ["c.s.a"]
    assert ns["failed"] == 1 and not ns["skipped_state"]
    assert db.audit[-1]["phase"] == "FAILED"
    assert db.current["c.s.a"]["state"] == "CONVERTING" and db.current["c.s.a"]["operation_id"]
    with pytest.raises(RuntimeError, match="still CONVERTING"):
        db.finish_convert()


@pytest.mark.parametrize("path", [None, 0, ""])
def test_path_requires_real_boolean_and_refusal_fails_the_run(driver, path):
    db = driver("convert", "a")
    db.selected[0]["has_path_based_access"] = path
    db.run()
    _assert_refused(db, "c.s.a", late=False, blocker="access_evidence_unavailable")
    with pytest.raises(RuntimeError, match="refused") as failure:
        db.finish_convert()
    assert "still CONVERTING" not in str(failure.value)
    assert db.stage_rows[0]["status"] == sl.STATUS_FAILED


def test_stale_profile_uses_live_uniform_and_respects_explicit_authority_waiver(driver):
    db = driver("convert", "a")
    db.properties["c.s.a"] = {"delta.universalFormat.enabledFormats": "iceberg"}
    db.run(REQUIRE_OWNERSHIP_LEASED=False)
    assert db.dispatched == ["c.s.a"] and not db.checked
    assert "TRUNCATE UNIFORM HISTORY" in db.audit[-1]["sql_command"]


@pytest.mark.parametrize("names", ["", "a"])
def test_clean_or_empty_wave_still_completes_and_reports_noop_accurately(driver, names):
    db = driver("convert", names)
    db.run()
    db.finish_convert()
    assert db.stage_rows[0]["status"] == sl.STATUS_SUCCESS
    assert db.stage_rows[0]["no_op"] is (not names)
    assert len(db.dispatched) == len(names)


def test_claim_lost_during_dispatch_evidence_read_never_dispatches(driver, monkeypatch):
    db = driver("convert", "a")
    original = authz.read_authority_facts

    def steal(*args, **kwargs):
        db.current["c.s.a"]["state_revision"] += 1
        return original(*args, **kwargs)

    monkeypatch.setattr(authz, "read_authority_facts", steal)
    with pytest.raises(lc.ClaimConflict):
        db.run()
    assert not db.dispatched


def test_late_refusal_is_not_a_prior_uncertain_failure(driver):
    db = driver("convert", "abc")

    def change(name):
        if name == "c.s.a":
            db.managed.add("c.s.b")
            raise TimeoutError("uncertain")

    db.after_dispatch = change
    ns = db.run()
    assert db.dispatched == ["c.s.a", "c.s.c"]
    assert db.current["c.s.a"]["operation_id"] and db.current["c.s.a"]["state"] == "CONVERTING"
    _assert_refused(db, "c.s.b")
    assert db.current["c.s.c"]["state"] == "CONVERTED"
    assert ns["failed"] == ns["converted"] == len(ns["skipped_state"]) == 1
    with pytest.raises(RuntimeError, match="refused"):
        db.finish_convert()
    assert db.stage_rows[0]["tables_failed"] == 1


def test_late_refusal_audit_failure_does_not_release_or_replay(driver):
    db = driver("convert", "a")

    def interrupt(row):
        if row["action"] == "CONVERT":
            if row["phase"] == "STARTED":
                db.managed.add("c.s.a")
            elif row["phase"] == "SKIPPED":
                raise RuntimeError("skip evidence interrupted")

    db.on_audit = interrupt
    with pytest.raises(RuntimeError, match="skip evidence interrupted"):
        db.run()
    assert db.current["c.s.a"]["operation_id"] and db.current["c.s.a"]["state"] == "CONVERTING"
    db.managed.clear()
    with pytest.raises(lc.ClaimConflict):
        db.ns["_convert_one"](db.ns["work"][0])
    assert not db.dispatched


@pytest.mark.parametrize("stage", STAGES)
def test_replaying_dispatch_cell_cannot_repeat_or_substitute_a_target(driver, stage):
    db = driver(stage, "ab")
    db.after_dispatch = lambda _: (_ for _ in ()).throw(RuntimeError("uncertain"))
    ns = db.run()
    worker, inputs = {
        "convert": ("_convert_one", "work"),
        "rollback": ("_rollback_one", "to_rollback"),
        "cleanup": ("_vacuum_one", "to_vacuum"),
    }[stage]
    with pytest.raises(lc.ClaimConflict):
        ns[worker](ns[inputs][0])
    assert db.dispatched == ["c.s.a", "c.s.b"]


def test_orphan_retirement_holds_the_original_conversion_claim(driver, monkeypatch):
    db = driver("convert", "a")
    seen = []
    monkeypatch.setattr(ax, "read_open_bracket_actions",
                        lambda *a, **kw: seen.append(db.current["c.s.a"]["operation_id"]) or [])
    db.run()
    assert len(seen) == 1 and seen[0]
    assert db.current["c.s.a"]["operation_id"] is None


@pytest.mark.parametrize("outcome", ["clean", "stale", "uncertain", "conflict"])
def test_conversion_requires_physical_pins_through_publication(driver, outcome):
    db = driver("convert", "a")
    pins = MagicMock()
    seen = []

    def record(stage):
        row = db.current["c.s.a"]
        seen.append((stage, row["state"], row["operation_id"]))
        if (stage, outcome) in (("verify", "stale"), ("acquire", "conflict")):
            raise RuntimeError("lost workload claim")

    pins.acquire.side_effect = lambda token: record("acquire")
    pins.verify.side_effect = lambda name: record("verify")
    pins.release.side_effect = lambda: record("release")
    if outcome == "uncertain":
        db.after_dispatch = lambda name: (_ for _ in ()).throw(TimeoutError("uncertain"))
    if outcome == "conflict":
        with pytest.raises(RuntimeError, match="lost workload claim"):
            db.run(_pins=pins)
        assert db.current["c.s.a"]["operation_id"] is None
        assert not db.dispatched and not pins.verify.called
        assert db.audit[-1]["phase"] == audit.PHASE_SKIPPED
        return
    db.run(_pins=pins)
    assert seen[0][0:2] == ("acquire", "DRY_RUN_OK")
    pins.acquire.assert_called_once_with(seen[0][2])
    pins.verify.assert_called_once_with("c.s.a")
    assert seen[1] == ("verify", "CONVERTING", seen[0][2])
    assert db.dispatched == ([] if outcome == "stale" else ["c.s.a"])
    if outcome == "uncertain":
        pins.release.assert_not_called()
    else:
        assert seen[-1] == ("release", "BLOCKED" if outcome == "stale" else "CONVERTED", None)


def _fail_b(name):
    if name == "c.s.b":
        raise TimeoutError("uncertain")


def _bracket_edges(monkeypatch, key="STOP_STREAM|c.s.a|42"):
    marked = []
    bracket = dict(action_key=key, full_name="c.s.a", scope="TABLE", action_kind="STOP_STREAM", target_id="42")
    monkeypatch.setattr(ax, "read_open_bracket_actions", lambda *a, **kw: [bracket])
    monkeypatch.setattr(ax, "mark_obsolete", lambda *a, **kw: marked.extend(a[3]))
    return marked


@pytest.mark.parametrize("stage", STAGES)
def test_wrong_table_parts_refuse_before_any_dispatch(driver, stage):
    db = driver(stage, "ab")
    db.selected[1]["table_name"] = "other"
    with pytest.raises(lc.ClaimConflict):
        db.run()
    assert not db.dispatched
    assert not any(a["action"] == stage.upper() for a in db.audit)


@pytest.mark.parametrize("stage", ["convert", "cleanup"])
def test_replaying_outcomes_cannot_use_failed_sibling_to_publish_again(driver, monkeypatch, stage):
    db = driver(stage, "ab")
    db.after_dispatch = _fail_b
    ns = db.run()
    assert db.current["c.s.a"]["operation_id"] is None and db.current["c.s.b"]["operation_id"]
    marked = _bracket_edges(monkeypatch)
    n = len(db.audit)
    with pytest.raises(lc.ClaimConflict):
        exec(db.cells("Record outcomes", STAGES[stage][2]), ns)
    assert not marked
    assert not any(a["action"] == stage.upper() for a in db.audit[n:])


def test_retirement_cannot_obsolete_another_tables_key(driver, monkeypatch):
    db = driver("convert", "ab")
    db.after_dispatch = _fail_b
    marked = _bracket_edges(monkeypatch, "STOP_STREAM|c.s.b|42")
    with pytest.raises(lc.ClaimConflict):
        db.run()
    assert not marked


def test_retirement_is_single_use_while_finish_is_interrupted(driver, monkeypatch):
    db = driver("convert", "a")
    marked = _bracket_edges(monkeypatch)
    db.after_dispatch = lambda name: setattr(db, "before_merge", _interrupt_finish)
    with pytest.raises(RuntimeError, match="interrupted finish"):
        db.run()
    # Skipping a stop cannot prove that the mandatory restart happened.
    assert set(marked) == {"STOP_STREAM|c.s.a|42"}
    marked.clear()
    with pytest.raises(lc.ClaimConflict):
        exec(db.cells("Record outcomes", "Record the run"), db.ns)
    assert not marked and sum(r["phase"] == "SUCCESS" for r in db.audit) == 1


def _interrupt_finish():
    raise RuntimeError("interrupted finish")


@pytest.mark.parametrize("names,refused,failed,outcome", [
    ("", "", False, "NO_OP"), ("a", "", False, "SUCCEEDED"), ("a", "a", False, "REFUSED"),
    ("ab", "b", False, "PARTIAL"), ("b", "", True, "FAILED"), ("ab", "", True, "PARTIAL"),
])
def test_o01_dispatch_reports_exact_child_outcome(driver, names, refused, failed, outcome):
    db = driver("convert", names)
    if refused:
        db.selected[-1]["has_path_based_access"] = True
    if failed:
        db.after_dispatch = _fail_b
    db.run()
    assert db.receipts.read() == outcome
    results = [r for r in db.receipts.rows() if r["receipt_kind"] == "RESULT"]
    assert sorted(r["target_key"] for r in results) == sorted(db.current)
    for r in results:
        row = db.current[r["full_name"]]
        assert r["operation_id"] == (row["operation_id"] or row["last_operation_id"])
        assert r["conversion_cycle_id"] == row["conversion_cycle_id"]
    if outcome in {"PARTIAL", "FAILED", "REFUSED"}:
        with pytest.raises(RuntimeError):
            db.finish_convert()


def test_o01_lost_result_after_dispatch_never_reissues_the_command(driver):
    db = driver("convert", "a")
    db.after_dispatch = lambda _: setattr(db.receipts, "lose", "RESULT")
    with pytest.raises(ValueError, match="readback"):
        db.run()
    assert db.receipts.read() == "UNKNOWN" and db.dispatched == ["c.s.a"]
    assert db.current["c.s.a"]["state"] == "CONVERTED"
    with pytest.raises(lc.ClaimConflict):
        db.run()
    assert db.dispatched == ["c.s.a"]


@pytest.mark.parametrize("interrupted", [False, True])
def test_r01_actual_conversion_can_prove_original_cycle_even_after_interruption(driver, interrupted):
    db = driver("convert", "a")
    name = "c.s.a"
    if interrupted:
        db.after_dispatch = lambda _: setattr(db, "before_merge", _interrupt_finish)
        with pytest.raises(RuntimeError, match="interrupted finish"):
            db.run()
    else:
        db.run()
    row = db.current[name]
    assert row["state"] == ("CONVERTING" if interrupted else "CONVERTED")
    proof = cycles.proven_cycle(name, row["conversion_cycle_id"], db.audit)
    assert proof and proof["uc_table_id"] == db.uc[name]
    assert proof["pre_convert_version"] == 7 and proof["end_time"] == NOW
    assert proof["operation_id"] == (row["operation_id"] or row["last_operation_id"])
    assert db.dispatched == [name]


@pytest.mark.parametrize("problem", ["snapshot", "during_snapshot", "queued", "after"])
def test_r01_never_credit_incomplete_or_swapped_table(driver, monkeypatch, problem):
    db = driver("convert", "a")
    name = "c.s.a"
    change = lambda: db.uc.update({name: "other"})
    if problem == "after":
        db.after_dispatch = lambda _: change()
    elif problem == "queued":
        db.on_audit = lambda event: change() if event["action"] == "CONVERT" else None
    else:
        snapshot = cv.snapshot_pre_convert

        def capture(*args):
            values = snapshot(*args)
            if problem == "snapshot":
                values["version"] = None
            else:
                change()
            return values

        monkeypatch.setattr(cv, "snapshot_pre_convert", capture)
    with suppress(ValueError, lc.ClaimConflict):
        db.run()
    assert db.dispatched == ([name] if problem == "after" else [])
    assert not any(r["action"] == "CONVERT" and r["phase"] == "SUCCESS" for r in db.audit)
    if problem == "after":
        assert db.current[name]["operation_id"] and db.current[name]["state"] == "CONVERTING"


@pytest.mark.parametrize("phase", ["STARTED", "SUCCESS"])
@pytest.mark.parametrize("fault", ["duplicate", "missing", "wrong"])
def test_r01_acknowledged_audit_is_not_positive_readback(driver, phase, fault):
    db = driver("convert", "a")
    append = db.append

    def persist(rows):
        for row in rows:
            if row["action"] == "CONVERT" and row["phase"] == phase:
                if fault == "duplicate":
                    append([row])
                elif fault == "missing":
                    continue
                else:
                    row = dict(row, uc_table_id="replacement")
            append([row])

    db.append = persist
    with pytest.raises(lc.ClaimConflict, match="receipt"):
        db.run()
    assert db.dispatched == ([] if phase == "STARTED" else ["c.s.a"])
    assert db.current["c.s.a"]["operation_id"]
    assert db.current["c.s.a"]["state"] != "CONVERTED"


@pytest.mark.parametrize("during_capture", [True, False])
def test_r01_snapshot_tip_changes_require_fresh_review(driver, during_capture):
    db = driver("convert", "a")
    name = "c.s.a"

    def change():
        db.history[name] = [Row(version=8, operation="WRITE", timestamp=NOW)]

    if during_capture:
        sql = db.sql

        def observe(statement):
            if statement.startswith("DESCRIBE DETAIL") and any(
                    e[0] == "tip" for e in db.events):
                change()
            if statement.startswith("DESCRIBE HISTORY"):
                db.events.append(("tip",))
            return sql(statement)
        db.sql = observe
    else:
        db.on_audit = lambda event: change() if event["action"] == "CONVERT" else None
    db.run()
    _assert_refused(db, name, late=not during_capture, blocker="conversion_evidence_unavailable")


def _restore_edges(monkeypatch, ledger):
    effects = []
    monkeypatch.setattr(ex, "workspace_client", lambda: object())
    monkeypatch.setattr(ex, "read_restorable_ledger_rows", lambda *a, **kw: [ledger])
    monkeypatch.setattr(ex, "start_pipeline", lambda w, target, **kw: effects.append(target) or "started")
    monkeypatch.setattr(ex, "enable_po", lambda spark, cat, sch: effects.append(f"{cat}.{sch}"))
    monkeypatch.setattr(ex, "mark_rolled_back", lambda *a, **kw: effects.append("ledger"))
    monkeypatch.setattr(ax, "mark_obsolete", lambda *a, **kw: effects.append("actions"))
    return effects


def _pipeline(name="c.s.a"):
    return dict(scope="TABLE", full_name=name, catalog="c", schema="s", target_id="42",
                action_key=ax.action_key(ax.KIND_STOP_STREAM, name, "42"),
                op_kind=ex.OP_STOP_PIPELINE, ledger_key=ex.ledger_key(ex.OP_STOP_PIPELINE, name, "42"))


def _po(schema="s"):
    return dict(scope="SCHEMA", catalog="c", schema=schema, full_name=None,
                action_key=ax.action_key(ax.KIND_FREEZE_COMPACTION, f"c.{schema}", None),
                op_kind=ex.OP_DISABLE_PO, prior_po_enabled=True,
                ledger_key=ex.ledger_key(ex.OP_DISABLE_PO, f"c.{schema}", None))


# Only the rollback tests below need the local workload ledger and fake SDK.
from migration import rollback_guard, rollback_impact  # noqa: E402
from migration.cycles import read_events  # noqa: E402
from .test_workload_restore_edges import edge as restore_edge, local  # noqa: E402,F401


def _rollback_read(db, statement, args):
    """Execute the actual review, cycle and receipt SQL on one snapshot per read."""
    import sqlite3
    from contextlib import closing
    from .test_rollback_impact import Control

    # A worker may run in a different thread. Keep each SQLite connection local
    # to its reader, and include the whole log for the global audit_id counts.
    with closing(sqlite3.connect(":memory:")) as connection:
        control = Control(connection)
        for row in db.current.values():
            control.insert("table_manifest", **{k: v for k, v in row.items() if k in mf.MANIFEST_COLUMN_NAMES})
        for event in [*db.prior_audit, *db.audit]:
            control.insert("audit_log", **event)
        prefix = f"{db.ns['MANIFEST_CATALOG']}.{db.ns['MANIFEST_SCHEMA']}."
        rows = control.sql(statement.replace("FROM " + prefix, "FROM "), args).collect()
    return SimpleNamespace(collect=lambda: [Row(r) for r in rows])


def _conversion_proofs(db, end, plan="p", wave="w", *, expired=()):
    """Persist the same paired 04 facts used to derive the review and every readback."""
    proofs = {}
    for selected in db.selected:
        name = selected["full_name"]
        cycle = selected["conversion_cycle_id"]
        finish = end - timedelta(days=14) if name in expired else end
        start = finish - timedelta(seconds=1)
        event = dict(full_name=name, action=audit.ACTION_CONVERT, conversion_cycle_id=cycle,
                     uc_table_id=db.uc[name], operation_id="convert:original", plan_run_id=plan, wave_id=wave,
                     runtime_version="serverless", operator="converter", job_id="10", job_run_id="82",
                     sql_command=cv.build_convert_command(mf.make_full_name(*name.split(".")), False))
        pair = [
            audit.build_audit_row(**event, phase="STARTED", from_state="DRY_RUN_OK", to_state="CONVERTING",
                                  start_time=start, created_at=start, pre_convert_version=7,
                                  pre_convert_num_files=2, pre_convert_size_bytes=10),
            audit.build_audit_row(**event, phase="SUCCESS", from_state="CONVERTING", to_state="CONVERTED",
                                  start_time=finish - timedelta(milliseconds=500), end_time=finish, created_at=finish),
        ]
        db.prior_audit.extend(pair)
        proofs[name] = cycles.proven_cycle(name, cycle, pair)
        assert proofs[name] is not None
    return proofs


def _live_table(db, name, po="DISABLE"):
    return SimpleNamespace(full_name=name, table_id=db.uc[name],
                           table_type="EXTERNAL" if name in db.dispatched else "MANAGED",
                           enable_predictive_optimization=po, effective_predictive_optimization_flag={"value": po})


def _rollback_dispatch_fixture(db, ns, patch):
    """Rebuild the preceding cell's historical review and run 06's real gates."""
    import migration

    # The shared 04 and workload fixtures have separate event sources. For 06
    # use the same SQL-backed log for live cycle checks and rollback receipts.
    patch.setattr(migration, "cycles", cycles)
    patch.setattr(cycles, "read_events", read_events)
    patch.setattr(lc, "datetime", SimpleNamespace(now=lambda tz: ns["_now"]()))
    patch.setattr(audit, "_RUN_CONTEXT", {})
    widgets = ns["dbutils"].widgets if "dbutils" in ns else None
    ns.update(JOB_ID=widgets.get("job_id") if widgets else "12",
              JOB_RUN_ID=widgets.get("job_run_id") if widgets else "81")
    audit.set_run_context(job_id=ns["JOB_ID"], job_run_id=ns["JOB_RUN_ID"])
    if not db.prior_audit:
        _conversion_proofs(db, NOW - timedelta(days=1), ns["PLAN_RUN_ID"], ns["WAVE_ID"],
                           expired={r["full_name"] for r, _ in ns["refused"]})
    workspace = ns.get("_rollback_workspace") or SimpleNamespace(
        get_workspace_id=lambda: 7, tables=SimpleNamespace(get=lambda full_name: _live_table(db, full_name)))
    control = db, ns["MANIFEST_CATALOG"], ns["MANIFEST_SCHEMA"]
    scope = rollback_guard.selector(plan_run_id=ns["PLAN_RUN_ID"], wave_id=ns["WAVE_ID"])
    impact = rollback_impact.read_impact(*control, **scope, now=ns["_now"]())
    rollback_guard.require_review(impact, scope, impact["recovery_digest"])
    guard = rollback_guard.RollbackGuard(
        *control, workspace, selector=scope, impact=impact, now=ns["_now"], actor=ns["RUN_AS"],
        operator=ns["OPERATOR"], job_id=ns["JOB_ID"], run_id=ns["JOB_RUN_ID"], workspace_id="7")
    ns["end_by_table"] = guard.converted_at
    # The legacy refusal cell also writes an audit row for the excluded member.
    for member in impact["members"]:
        if member["disposition"] == "EXPIRED":
            guard.proofs[member["full_name"]] = member["proof"]
    return guard


def _claimed_restore(db, edge, kind):
    """Run a real freeze and couple H3's recording control store to H1's live manifest."""
    from .test_workload_recovery import PO, STREAM, op
    from .test_workload_restore_edges import _pool

    store, ws = edge.db, edge.ws
    edge.proofs = _conversion_proofs(db, edge.converted_at, "old", "wave")
    ws.tables.get = lambda full_name: _live_table(db, full_name)
    effects = store.events
    store.append = lambda rows: store.insert("audit_log", rows)
    if kind == ex.OP_STOP_PIPELINE:
        operation = op(name="a", target="PIPELINE")
        store.seed([operation])
        pipeline = ws.pipelines.get.return_value
        pipeline.pipeline_id = "42"
        update = ws.pipelines.get_update.return_value.update
        update.pipeline_id = "42"
        update.creation_time = ws.jobs.run.start_time

        def post(method, path, *, headers, data):
            assert method == "POST"
            if path.endswith("/pipelines/42/stop"):
                pipeline.state, pipeline.latest_updates = "IDLE", []
                return {}
            assert path.endswith("/pipelines/42/updates") and json.loads(data.read())["full_refresh"] is False
            effects.append("42")
            pipeline.state, pipeline.latest_updates = "RUNNING", [update]
            return {"update_id": update.update_id}

        ws.api_client.do = post
    else:
        operation = {ex.OP_DISABLE_PO: PO, ex.OP_STOP_STREAM_JOB: STREAM}[kind]
    assert edge.freeze(operation)[0]["verified"]
    effects.clear()
    table_sql, append = db.sql, db.append

    def sql(statement, args=()):
        if (statement.startswith(("ALTER TABLE", "DESCRIBE TABLE")) or "FROM c.s.table_manifest" in statement
                or "AS audit_id_count" in statement):
            return table_sql(statement, args=args)
        if statement.startswith("ALTER SCHEMA"):
            assert statement == "ALTER SCHEMA `c`.`s` INHERIT PREDICTIVE OPTIMIZATION"
            effects.append("c.s")
        return store.sql(statement, args=args)

    def record(rows):
        append(rows)
        if rows and rows[0]["action"] in (audit.ACTION_UNFREEZE, audit.ACTION_RESTART_STREAM):
            store.append(rows)  # the worker reads back its own STARTED intent

    db.sql, db.append = sql, record
    db.catalog, db.createDataFrame = store.catalog, store.createDataFrame
    return dict(RESTORE_PRIOR_STATE=True, MANIFEST_CATALOG="c", MANIFEST_SCHEMA="s",
                dbutils=edge.ns["dbutils"], _rollback_workspace=ws, PLAN_RUN_ID="old", WAVE_ID="wave",
                _now=edge.ns["_now"], ThreadPoolExecutor=_pool)


def _assert_one_closeout(edge, target):
    row, = edge.db.read()
    assert row["status"] == edge.db.claim(row)["status"] == "ROLLED_BACK"
    assert row["restore_verified_at"] is not None
    assert edge.db.action(row, post=True) == "OBSOLETE"
    assert edge.db.events.count(target) == edge.db.events.count("OBSOLETE") == 1
    assert edge.db.events.count("ROLLED_BACK") == 1
    assert edge.db.events.index(target) < edge.db.events.index("OBSOLETE") < edge.db.events.index("ROLLED_BACK")
    bindings = json.loads(row["evidence"])["conversion_cycles"]
    assert bindings == {"c.s.a": {k: edge.proofs["c.s.a"][k]
                                  for k in ("conversion_cycle_id", "uc_table_id", "operation_id")}}


@pytest.mark.parametrize("ledger", [_pipeline(), _po()])
def test_completed_rollback_cannot_restore_using_failed_sibling(driver, restore_edge, ledger):
    db = driver("rollback", "ab")
    failed = "c.s.b"
    if ledger["op_kind"] == ex.OP_DISABLE_PO:
        # A failed sibling inside the same schema must block PO (covered separately).
        failed = "c.other.b"
        db.selected[1].update(schema="other", full_name=failed, conversion_cycle_id="cycle:" + failed)
        db.uc[failed] = "uc:" + failed
        db.current.pop("c.s.b")
        db.current[failed] = dict(db.selected[1])

    def fail_sibling(name):
        if name == failed:
            raise TimeoutError("uncertain")

    db.after_dispatch = fail_sibling
    ns = db.run(**_claimed_restore(db, restore_edge, ledger["op_kind"]))
    _assert_one_closeout(restore_edge, ledger.get("target_id") or "c.s")
    assert db.current["c.s.a"]["operation_id"] is None and db.current[failed]["operation_id"]
    before = list(restore_edge.db.events)
    n = len(db.audit)
    with pytest.raises(lc.ClaimConflict):
        exec(db.cells("Restore pre-migration", "Reconcile finalize"), ns)
    assert restore_edge.db.events == before and not any(r["action"] == "ROLLBACK" for r in db.audit[n:])


def test_failed_same_schema_sibling_keeps_po_frozen(driver, restore_edge):
    db = driver("rollback", "ab")
    db.after_dispatch = _fail_b
    with pytest.raises(RuntimeError, match="exact-restore is unresolved"):
        db.run(**_claimed_restore(db, restore_edge, ex.OP_DISABLE_PO))
    assert db.current["c.s.b"]["operation_id"] and not restore_edge.alters
    assert restore_edge.db.read()[0]["status"] == "FROZEN"
    assert not restore_edge.db.events


@pytest.mark.parametrize("late", [False, True])
@pytest.mark.parametrize("kind", [ex.OP_STOP_PIPELINE, ex.OP_DISABLE_PO, ex.OP_STOP_STREAM_JOB])
def test_legacy_freeze_without_claim_is_not_dispatchable(driver, restore_edge, kind, late):
    db = driver("rollback", "t" if kind == ex.OP_STOP_STREAM_JOB else "a")
    options = _claimed_restore(db, restore_edge, kind)

    def lose_claim(_name=None):
        restore_edge.db.db.execute("UPDATE ledger SET operation_id=NULL, resource_key=NULL, verified_at=NULL")

    if late:
        db.after_dispatch = lose_claim  # still exercise exact restore after a valid quiescence check
    else:
        lose_claim()
    with pytest.raises(RuntimeError, match="exact-restore is unresolved" if late else "Legacy or foreign workload"):
        db.run(**options)
    assert db.dispatched == (list(db.current) if late else [])
    assert not restore_edge.db.events and not restore_edge.alters and not restore_edge.ws.jobs.effects
    assert restore_edge.db.read()[0]["status"] == "FROZEN"


@pytest.mark.parametrize("ledger", [
    _pipeline("c.s.b"), _po("other"), dict(_pipeline(), target_id="99"),
    dict(_pipeline(), action_key="STOP_STREAM|c.s.b|42"),
])
def test_rollback_rejects_substituted_or_unsuccessful_ledger_target(driver, monkeypatch, ledger):
    db = driver("rollback", "ab")
    db.after_dispatch = _fail_b
    effects = _restore_edges(monkeypatch, ledger)
    with pytest.raises(lc.ClaimConflict):
        db.run(RESTORE_PRIOR_STATE=True)
    assert db.dispatched == ["c.s.a", "c.s.b"]
    assert not effects


def test_rejected_cell_replay_cannot_replace_audited_restore_plan(driver, monkeypatch, restore_edge):
    from migration.workload_recovery import Workloads

    db = driver("rollback", "a")
    options = _claimed_restore(db, restore_edge, ex.OP_STOP_PIPELINE)
    ledger, = restore_edge.db.read()
    guards = []
    restore = Workloads.restore

    def capture_guard(self, *args, **kwargs):
        guards.append(kwargs["before_effect"])
        return restore(self, *args, **kwargs)

    monkeypatch.setattr(Workloads, "restore", capture_guard)
    db.after_dispatch = lambda name: setattr(db, "before_merge", _interrupt_finish)
    with pytest.raises(RuntimeError, match="interrupted finish"):
        db.run(**options)
    original = dict(ledger)
    ledger.update(target_id="99", ledger_key=ex.ledger_key(ex.OP_STOP_PIPELINE, "c.s.a", "99"),
                  action_key=ax.action_key(ax.KIND_STOP_STREAM, "c.s.a", "99"))
    monkeypatch.setattr(ex, "read_restorable_ledger_rows", lambda *a, **kw: [ledger])
    with pytest.raises(lc.ClaimConflict):
        exec(db.cells("Restore pre-migration", "Reconcile finalize"), db.ns)
    with pytest.raises(lc.ClaimConflict, match="differs from original"):
        guards[0]([ledger])
    assert db.ns["_restore_plan"] == {original["ledger_key"]: original}
    _assert_one_closeout(restore_edge, "42")


def _finalize_edges(db, monkeypatch, kind=opt.REVERSE_PO, *, verify=True):
    name = "c.s.a"
    end = NOW - timedelta(days=1)
    proofs = _conversion_proofs(db, end)
    prior = dict(partition_columns=[], clustering_columns=["region"], cluster_by_auto=False)
    auto = dict(prior, cluster_by_auto=True)
    if kind == opt.REVERSE_PO:
        action = audit.ACTION_ENABLE_PREDICTIVE_OPTIMIZATION
        enable, reverse = opt.build_enable_po_sql(name), opt.build_disable_po_sql(name)
        before, after = opt.po_state_json("DISABLE", False), opt.po_state_json("ENABLE", True, verified=True)
    else:
        action = audit.ACTION_ENABLE_AUTO_LIQUID
        enable, reverse = opt.build_enable_auto_liquid_sql(name), opt.build_cluster_by_columns_sql(name, ["region"])
        before, after = opt.layout_state_json(prior, "live"), opt.layout_state_json(auto, "live", verified=True)
    change = dict(full_name=name, action=action, operation_id="optimize:original",
                  **opt.cycle_identity(proofs[name]), sql_command=enable, from_state=before,
                  operator="optimizer", job_id="13", job_run_id="83")
    start = end + timedelta(minutes=1)
    finish = start + timedelta(seconds=1)
    db.prior_audit.extend([
        audit.build_audit_row(**change, phase="STARTED", start_time=start, created_at=start),
        audit.build_audit_row(**change, phase="SUCCESS", to_state=after, end_time=finish, created_at=finish),
    ])
    frame = MagicMock()
    frame.where.return_value = frame.select.return_value = frame
    frame.collect.side_effect = lambda: [Row(r) for r in [*db.prior_audit, *db.audit]
                                         if r["action"] in (action, audit.ACTION_ROLLBACK)]
    db.table = lambda name: frame

    # Only the exact reversal can change live state; an accepted SQL call alone is not proof.
    sql = db.sql
    db.reversals, db.obsolete = [], []

    def dispatch(statement, args=()):
        result = sql(statement, args=args)
        if statement == reverse:
            db.reversals.append(statement)
        return result

    def table(full_name):
        po = "DISABLE" if kind == opt.REVERSE_PO and db.reversals and verify else "ENABLE"
        return _live_table(db, full_name, po)

    db.sql = dispatch
    workspace = SimpleNamespace(get_workspace_id=lambda: 7, tables=SimpleNamespace(get=table))
    monkeypatch.setattr(ex, "workspace_client", lambda: workspace)
    monkeypatch.setattr(ex, "read_layout_for_table", lambda spark, fn: prior if db.reversals and verify else auto)
    monkeypatch.setattr(ax, "mark_obsolete", lambda spark, c, s, keys, **kw: db.obsolete.extend(keys))
    return dict(RECONCILE_FINALIZE=True, F=MagicMock(), audit_fqn="audit", _rollback_workspace=workspace)


@pytest.mark.parametrize("followup", ["restore", "reverse"])
def test_rollback_followup_is_single_use_even_before_publication(driver, monkeypatch, followup, request):
    db = driver("rollback", "a")
    if followup == "restore":
        restore_edge = request.getfixturevalue("restore_edge")
        options = _claimed_restore(db, restore_edge, ex.OP_STOP_PIPELINE)
        effects = restore_edge.db.events
        cell = db.cells("Restore pre-migration", "Reconcile finalize")
    else:
        options = _finalize_edges(db, monkeypatch)
        effects = db.obsolete
        cell = db.cells("Reconcile finalize", "Record outcomes")

    db.after_dispatch = lambda name: setattr(db, "before_merge", _interrupt_finish)
    with pytest.raises(RuntimeError, match="interrupted finish"):
        db.run(**options)
    assert db.current["c.s.a"]["operation_id"]
    if followup == "restore":
        _assert_one_closeout(restore_edge, "42")
    else:
        assert db.dispatched == ["c.s.a", "c.s.a"]
        assert len(effects) == 1
    before = (list(effects), list(db.dispatched), len(db.audit))
    with pytest.raises(lc.ClaimConflict):
        exec(cell, db.ns)
    assert (effects, db.dispatched) == before[:2]
    assert not any(a["action"] == "ROLLBACK" for a in db.audit[before[2]:])


@pytest.mark.parametrize("kind", [opt.REVERSE_PO, opt.REVERSE_AUTO_LIQUID])
def test_reversal_replay_cannot_use_failed_sibling(driver, monkeypatch, kind):
    db = driver("rollback", "ab")
    db.after_dispatch = _fail_b
    ns = db.run(**_finalize_edges(db, monkeypatch, kind))
    assert db.dispatched == ["c.s.a", "c.s.b", "c.s.a"]
    statement, = db.reversals
    receipts = [a for a in db.audit if a["sql_command"] == statement]
    assert [a["phase"] for a in receipts] == ["STARTED", "SUCCESS"]
    assert all(a["conversion_cycle_id"] == "cycle:c.s.a" and a["uc_table_id"] == "uc:c.s.a" for a in receipts)
    assert "verified=True" in receipts[-1]["detail"]
    assert len(db.obsolete) == 1
    with pytest.raises(lc.ClaimConflict):
        exec(db.cells("Reconcile finalize", "Record outcomes"), ns)
    assert db.dispatched == ["c.s.a", "c.s.b", "c.s.a"]
    assert len(db.obsolete) == 1


@pytest.mark.parametrize("kind", [opt.REVERSE_PO, opt.REVERSE_AUTO_LIQUID])
def test_unverified_reversal_keeps_claim_and_actions(driver, monkeypatch, kind):
    db = driver("rollback", "a")
    with pytest.raises(opt.FinalizeInspection, match="Unverified reversal readback"):
        db.run(**_finalize_edges(db, monkeypatch, kind, verify=False))
    assert db.dispatched == ["c.s.a", "c.s.a"] and not db.obsolete
    assert db.current["c.s.a"]["operation_id"]
    assert db.audit[-1]["phase"] == "FAILED" and "verified=False" in db.audit[-1]["detail"]


@pytest.mark.parametrize("substitution", ["statement", "failed_table"])
def test_reversal_must_target_the_successful_table(driver, monkeypatch, substitution):
    db = driver("rollback", "ab")
    db.after_dispatch = _fail_b
    plan = opt.plan_reverse_po

    def wrong_target(*args, **kw):
        ops, manual, skipped = plan(*args, **kw)
        ops[0]["statement"] = opt.build_disable_po_sql("c.s.b")
        if substitution == "failed_table":
            ops[0]["full_name"] = "c.s.b"
        return ops, manual, skipped

    monkeypatch.setattr(opt, "plan_reverse_po", wrong_target)
    with pytest.raises(lc.ClaimConflict):
        db.run(**_finalize_edges(db, monkeypatch))
    assert db.dispatched == ["c.s.a", "c.s.b"]


@pytest.mark.parametrize("stage", STAGES)
def test_intent_before_advance_and_terminal_audit_before_finish(driver, stage, monkeypatch):
    ticks = count()

    def clock(*_):
        return NOW + timedelta(seconds=next(ticks))

    monkeypatch.setattr(lc, "datetime", SimpleNamespace(now=clock))
    run = driver(stage, "t")
    run.run(_now=clock)
    assert run.audit[0]["action"] == audit.ACTION_LIFECYCLE_CLAIM
    claim, started, terminal = run.audit
    name = "c.s.t"
    op = claim["operation_id"]
    assert op and started["operation_id"] == terminal["operation_id"] == op
    assert claim["created_at"] < started["start_time"] <= started["created_at"] < terminal["created_at"]
    assert started["sql_command"] == terminal["sql_command"]
    before = [("audit", name, audit.ACTION_LIFECYCLE_CLAIM, "STARTED"),
              ("write", name, STAGES[stage][3], op), ("audit", name, stage.upper(), "STARTED")]
    if stage == "rollback":
        assert "restore original location" in started["detail"]
        before.append(("write", name, "ROLLING_BACK", op))
        assert run.current[name]["optimize_run_at"] is None
        assert run.current[name]["optimize_po_declined"] is None
    elif stage == "convert":
        assert started["pre_convert_version"] == 7
        before.append(("write", name, "CONVERTING", op))
    assert [e for e in run.events if e[0] != "read"] == [
        *before, ("dispatch", name), ("audit", name, stage.upper(), "SUCCESS"),
        ("write", name, STAGES[stage][4], None),
    ]
    assert run.events[run.events.index(("dispatch", name)) - 1] == ("read", (name,))


@pytest.mark.parametrize("stage", STAGES)
def test_fresh_state_with_new_revision_does_not_replace_original_selection(driver, stage):
    run = driver(stage, "t")
    if stage == "rollback":
        # Race after 06 rechecks the reviewed generation, at the first lifecycle read.
        read = run.read

        def drift(names):
            run.read = read
            run.current["c.s.t"]["state_revision"] += 2
            return read(names)

        run.read = drift
    else:
        run.current["c.s.t"]["state_revision"] += 2
    with pytest.raises(lc.ClaimConflict):
        run.run()
    assert not run.dispatched
    assert run.audit[-1]["detail"] == "stale_lifecycle_snapshot"


def test_c02_partial_wave_has_no_dispatch_or_foreign_release(driver):
    run = driver("convert", "tu")
    run.before_merge = lambda: run.current["c.s.u"].update(operation_id="other", state_revision=4)
    with pytest.raises(lc.ClaimConflict):
        run.run()
    assert not run.dispatched
    assert run.current["c.s.t"]["operation_id"] is None
    assert run.current["c.s.u"]["operation_id"] == "other"
    assert run.audit[-1]["detail"] == "incomplete_lifecycle_claim"


@pytest.mark.parametrize("owner", [None, "other"])
def test_interrupted_conversion_refuses_the_entire_wave(driver, owner):
    run = driver("convert", "tu")
    run.selected[1].update(state="CONVERTING", operation_id=owner)
    run.current["c.s.u"].update(run.selected[1])
    with pytest.raises(lc.ClaimConflict, match="inspect"):
        run.run()
    assert not run.dispatched and run.current["c.s.u"]["operation_id"] == owner


def test_already_managed_refuses_without_fabricating_conversion_success(driver):
    run = driver("convert", "tu")
    run.managed.add("c.s.u")
    with pytest.raises(RuntimeError, match="inspect"):
        run.run()
    assert not run.dispatched
    assert not any(a["action"] == "CONVERT" and a["phase"] in {"SUCCESS", "STARTED"} for a in run.audit)
    assert any(a["phase"] == "SKIPPED" and a["operation_id"] and "MANAGED" in a["detail"] for a in run.audit)
    assert all(r["state"] == "DRY_RUN_OK" and not r["operation_id"] for r in run.current.values())


def test_blocked_subset_is_audited_then_removed_from_verified_keys(driver):
    run = driver("convert", "tu")
    run.selected[0]["has_path_based_access"] = True
    run.run()
    assert run.dispatched == ["c.s.u"]
    assert run.events.index(("audit", "c.s.t", "CONVERT", "SKIPPED")) < run.events.index(
        ("write", "c.s.t", "BLOCKED", None))
    assert run.events[run.events.index(("dispatch", "c.s.u")) - 1] == ("read", ("c.s.u",))
    assert "path_based_access_must_be_fixed_first" in run.current["c.s.t"]["blockers"]


def test_rollback_refusal_keeps_prior_state_and_is_not_dispatched(driver):
    run = driver("rollback", "tu")
    t, u = run.selected
    run.run(refused=[(t, {"reason": "expired"})], to_rollback=[(u, {"days_elapsed": 1})])
    assert run.dispatched == ["c.s.u"]
    skip, = [a for a in run.audit if a["phase"] == "SKIPPED"]
    assert "expired" in skip["detail"] and "restore original location" in skip["detail"]
    assert skip["operation_id"] == run.audit[-1]["operation_id"]
    assert run.events.index(("audit", "c.s.t", "ROLLBACK", "SKIPPED")) < run.events.index(
        ("write", "c.s.t", "VALIDATED", None))
    assert run.current["c.s.t"]["optimize_run_at"] == NOW
    assert run.events[run.events.index(("dispatch", "c.s.u")) - 1] == ("read", ("c.s.u",))


@pytest.mark.parametrize("stage", STAGES)
def test_queued_worker_rechecks_whole_outstanding_set_after_wait(driver, stage):
    run = driver(stage, "tu")
    run.after_dispatch = lambda name: run.current[name].update(operation_id="other")
    with pytest.raises(lc.ClaimConflict):
        run.run()
    assert run.dispatched == ["c.s.t"]
    assert run.current["c.s.t"]["operation_id"] == "other"
    assert any(a["phase"] == "SUCCESS" and a["full_name"] == "c.s.t" for a in run.audit)


@pytest.mark.parametrize("stage", STAGES)
@pytest.mark.parametrize("phase", ["STARTED", "SUCCESS"])
def test_audit_failure_prevents_advance_or_terminal_publication(driver, stage, phase):
    run = driver(stage, "t")

    def crash(row):
        if (row["action"], row["phase"]) == (stage.upper(), phase):
            raise RuntimeError("audit interrupted")

    run.on_audit = crash
    with pytest.raises(RuntimeError, match="audit interrupted"):
        run.run()
    row = run.current["c.s.t"]
    if phase == "STARTED":
        assert not run.dispatched and row["state"] == STAGES[stage][3]
    else:
        assert run.dispatched == ["c.s.t"] and row["operation_id"]
        assert row["state"] != STAGES[stage][4]


@pytest.mark.parametrize("stage", STAGES)
def test_uncertain_effect_is_audited_and_never_released_or_retried(driver, stage):
    run = driver(stage, "tu")

    def lost_ack(name):
        if name == "c.s.t":
            raise TimeoutError("lost acknowledgement")

    run.after_dispatch = lost_ack
    run.run()
    assert run.dispatched == ["c.s.t", "c.s.u"]
    assert run.current["c.s.u"]["state"] == STAGES[stage][4]
    failed, = [a for a in run.audit if a["phase"] == "FAILED"]
    assert failed["operation_id"] and run.current["c.s.t"]["operation_id"] == failed["operation_id"]
    assert failed["to_state"] == run.current["c.s.t"]["state"] == failed["from_state"]
    assert "lost acknowledgement" in failed["error_message"]


@pytest.mark.parametrize("stage", STAGES)
def test_stale_finish_after_terminal_audit_cannot_overwrite_owner(driver, stage):
    run = driver(stage, "t")

    def change_owner(row):
        if row["phase"] == "SUCCESS":
            run.current["c.s.t"].update(operation_id="other")

    run.on_audit = change_owner
    with pytest.raises(lc.ClaimConflict):
        run.run()
    assert run.dispatched == ["c.s.t"]
    assert run.current["c.s.t"]["operation_id"] == "other"
    assert run.current["c.s.t"]["state"] != STAGES[stage][4]
    assert run.audit[-2]["phase"] == "SUCCESS" and run.audit[-1]["phase"] == "SKIPPED"


def test_cleanup_reassertion_refusal_records_skip_then_releases_unused_claim(driver):
    run = driver("cleanup", "t")
    run.run(end_by_table={"c.s.t": NOW})
    assert not run.dispatched and run.current["c.s.t"]["operation_id"] is None
    assert run.events.index(("audit", "c.s.t", "CLEANUP", "SKIPPED")) < run.events.index(
        ("write", "c.s.t", "VALIDATED", None))


def test_rollback_rechecks_between_schedule_restore_and_stream_restart(driver, restore_edge):
    run = driver("rollback", "t")
    options = _claimed_restore(run, restore_edge, ex.OP_STOP_STREAM_JOB)
    jobs = restore_edge.ws.jobs
    start = jobs.run_now

    def lose_owner(**kwargs):
        # H3 restarts under the pause, then restores the schedule. Only the
        # first external call may land if the H1 permit is lost between them.
        result = start(**kwargs)
        run.current["c.s.t"].update(operation_id="other")
        return result

    jobs.run_now = lose_owner
    with pytest.raises(lc.ClaimConflict):
        run.run(**options)
    assert run.dispatched == ["c.s.t"] and jobs.effects == [("start", 42)]
    assert jobs.blocks["schedule"]["pause_status"] == "PAUSED"
    assert run.audit[-1]["phase"] == "SKIPPED"
    pending, = restore_edge.db.read()
    assert pending["status"] == "RESTORE_PENDING" and pending["restore_operation_id"]
    intent, = [a for a in run.audit if a["phase"] == "STARTED" and a["action"] == "RESTART_STREAM"]
    assert intent["operation_id"] == pending["restore_operation_id"]
    assert intent["conversion_cycle_id"] == "cycle:c.s.t" and intent["uc_table_id"] == "uc:c.s.t"
    assert json.loads(intent["detail"])["restore"]["policy"] == ex.POLICY_ROLLBACK_EXACT


@pytest.mark.parametrize("changed", ["selection", "ledger", "resource"])
def test_rollback_rechecks_selected_workload_before_second_post(driver, restore_edge, changed):
    run = driver("rollback", "t")
    options = _claimed_restore(run, restore_edge, ex.OP_STOP_STREAM_JOB)
    jobs = restore_edge.ws.jobs
    start = jobs.run_now

    def change_after_restart(**kwargs):
        result = start(**kwargs)
        if changed == "selection":
            next(iter(run.ns["_restore_plan"].values()))["target_id"] = "99"
        elif changed == "ledger":
            restore_edge.db.db.execute("UPDATE ledger SET action_key='other'")
        else:
            restore_edge.db.resources.db.execute(
                "UPDATE claims SET restore_operation_id='other' WHERE status='RESTORE_PENDING'")
        return result

    jobs.run_now = change_after_restart
    with pytest.raises(RuntimeError):
        run.run(**options)
    assert jobs.effects == [("start", 42)]
    assert restore_edge.db.read()[0]["status"] == "RESTORE_PENDING"


@pytest.mark.parametrize("kind", [ex.OP_STOP_PIPELINE, ex.OP_DISABLE_PO])
def test_rollback_rechecks_after_last_live_read_before_workload_write(driver, restore_edge, kind):
    run = driver("rollback", "a")
    options = _claimed_restore(run, restore_edge, kind)
    read = (restore_edge.ws.schemas if kind == ex.OP_DISABLE_PO else restore_edge.ws.pipelines).get

    def lose_owner(**kwargs):
        if restore_edge.db.read()[0]["status"] == "RESTORE_PENDING":
            run.current["c.s.a"]["operation_id"] = "other"
        return read.return_value

    read.side_effect = lose_owner
    with pytest.raises(lc.ClaimConflict):
        run.run(**options)
    assert not restore_edge.alters and "42" not in restore_edge.db.events
    assert restore_edge.db.read()[0]["status"] == "RESTORE_PENDING"
    assert run.audit[-1]["phase"] == "SKIPPED"
