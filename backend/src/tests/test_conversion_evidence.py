"""E01: run 04's real widget, selection and gate cells up to the first table recheck.

Only the Spark/SDK edges and evidence producers are replaced. A successful preflight
must reach the next cell; an unrelated exception is not a successful refusal.
"""

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import pytest

from migration import actions as ax, audit, authority as authz, coverage as cov, gate_eval as ge
from migration import compaction as cp, writers as wr
from migration import lifecycle as lc, locations as loc, producer_evidence as pe, streaming as st, telemetry as tm
from migration import operation_receipts as receipts
from .test_ledger_publication import ledger_projection
from .test_operational_outcomes import SELECTOR, Spark as ReceiptStore


BACKEND = Path(__file__).resolve().parents[2]
NOTEBOOK = BACKEND / "notebooks" / "04_convert.py"
SOURCE = NOTEBOOK.read_text(encoding="utf-8")
CELLS = compile(SOURCE[:SOURCE.index("# MAGIC ## Record outcomes")], str(NOTEBOOK), "exec")
NAMES = ["c.s.one", "c.s.two"]
DETAIL_TABLES = {"compaction": "compaction_sources", "writer": "writer_sources", "stream": "streaming_plan"}
GATES = [
    ("compaction", ge.GATE_COMPACTION_COVERAGE, "require_compaction_frozen"),
    ("stream", ge.GATE_STREAM_STOP_COVERAGE, "require_streams_stopped"),
    ("writer", ge.GATE_WRITER_STOP_COVERAGE, "require_writers_stopped"),
]


class Row(dict):
    def asDict(self):
        return dict(self)


class Frame:
    def __init__(self, rows, restart_rows=None):
        self.rows = rows
        self.restart_rows = restart_rows
        self.filters = []
        self.columns = ()

    def where(self, predicate):
        self.filters.append(predicate)
        return self

    def select(self, *cols):
        self.columns = cols
        if "restart_action" in cols and self.restart_rows is not None:
            self.rows = self.restart_rows
        return self

    def selectExpr(self, *expressions):
        return Frame(ledger_projection(self.rows, expressions))

    def collect(self):
        if isinstance(self.rows, Exception):
            raise self.rows
        if self.columns and isinstance(self.rows, list):
            return [Row({k: r[k] for k in self.columns}) for r in self.rows]
        return self.rows


class NextCell(Exception):
    """Stop at the actual per-table recheck, before any claim or SQL dispatch."""


def _authority(name):
    facts = authz.AuthorityFacts(name, "runner", "runner", "runner", "runner")
    return authz.authority_row(
        authz.evaluate(facts), facts=facts, evaluated_at=datetime.now(timezone.utc),
        source=authz.SOURCE_CONVERT, plan_run_id="p", wave_id="w", job_run_id="31",
    )


def _action(kind=ax.KIND_FIX_PATH_ACCESS, **changes):
    row = ax.build_action_row(
        action_kind=kind, phase=ax.PHASE_PRE_CONVERT, blocking=True, title="Check this action",
        scope=ax.SCOPE_TABLE, catalog="c", schema="s", full_name=NAMES[0],
    )
    return Row(row, **changes)


def _writer(job_id):
    classified = wr.classify_writers([dict(entity_type="JOB", entity_id=job_id, workspace_id="11")])
    return Row(wr.writer_source_rows(NAMES[0], "c", "s", classified, datetime.now(timezone.utc))[0])


def _maintenance(job_id):
    actor = dict(actor_kind=cp.ACTOR_JOB, actor_id=job_id, operation_class=cp.OP_CLASS_COMPACTION)
    return Row(cp.compaction_source_rows(NAMES[0], "c", "s", {"actors": [actor]}, datetime.now(timezone.utc))[0])


def _frozen(op, target, name):
    namespace = "PIPELINE" if op == "STOP_PIPELINE" else "JOB"
    return Row(op_kind=op, target_id=target, target_kind=namespace, status="FROZEN", dry_run=False,
               catalog="c", schema="s", full_name=name, scope="TABLE", ledger_key=f"{op}|{name}|{target}",
               resource_key=json.dumps(["11", namespace, target], separators=(",", ":")),
               operation_id=f"freeze:{target}", verified_at=datetime.now(timezone.utc),
               original_json="{}", plan_run_id="p", wave_id="w",
               evidence=json.dumps(dict(workspace_id="11", ledger_key=f"{op}|{name}|{target}",
                                        origin=dict(workspace_decision="local", origin_digest="d" * 64,
                                                    requires_confirmation=False, workspace_id="11"))))


class Run:
    def __init__(self, monkeypatch):
        self.params = dict(selected_plan_run_id="p", selected_wave_id="w", current_workspace_id="11",
                           confirm_compaction_paused="true", confirm_vacuum_window="true",
                           job_id="21", job_run_id="31", operator="human", receipt_stage="convert",
                           receipt_task_key="convert_one_wave", receipt_workspace_id="11",
                           receipt_task_run_id="41", receipt_execution_count="1", receipt_repair_count="0")
        self.receipts = ReceiptStore()
        receipts.expect(self.receipts, "c", "s", SELECTOR, "convert", [receipts.wave("p", "w")])
        begin = receipts.begin
        monkeypatch.setattr(receipts, "begin", lambda spark, c, s, *args: begin(self.receipts, "c", "s", *args))
        self.restart_rows = None
        self.tables = {
            "wave_plan": [Row(full_name=n, catalog="c", schema="s", group_key="c.s",
                              bucket="normal", has_streaming=False, recommended_cores=None) for n in NAMES],
            "table_manifest": [Row(full_name=n, catalog="c", schema="s", table_name=n.split(".")[-1],
                                   eligibility="ELIGIBLE", state="DRY_RUN_OK", state_revision=2,
                                   discovered_in_workspace_id=None, operation_id=None,
                                   producer_access=pe.receipt("a" * 32, True),
                                   producer_actions=pe.receipt("a" * 32, True)) for n in NAMES],
            "migration_actions": [], "streaming_plan": [], "external_reader_readiness": [],
            "compaction_sources": [], "writer_sources": [], "freeze_ledger": [],
        }
        self.publish_details()
        self.federation = {"profiler_run_ledger": [], "table_manifest": []}
        self.reads, self.effects, self.audits, self.gates = [], [], [], []
        self.conf = SimpleNamespace(get=lambda key: "serverless")
        self.authority = Mock(return_value=[_authority(n) for n in NAMES])
        self.proven = Mock(wraps=pe.proven)
        self.jobs = Mock()
        self.get_workspace_id = Mock(return_value=11)
        self.inventory = [Row(workspace_id="11", status="RUNNING")]
        self.telemetry = tm.StageRun("04_convert", enabled=False)
        self.trip = Mock(wraps=self.telemetry.trip)
        self.telemetry.trip = self.trip
        self.record = Mock(side_effect=lambda spark, c, s, rows: self.gates.extend(rows))
        self.inputs = {}
        for kind, _, _ in GATES:
            reader = Mock(wraps=getattr(cov, f"read_{kind}_inputs"))
            self.inputs[kind] = reader
            monkeypatch.setattr(cov, f"read_{kind}_inputs", reader)
        monkeypatch.chdir(BACKEND)
        monkeypatch.syspath_prepend(str(BACKEND / "src"))
        monkeypatch.setitem(sys.modules, "pyspark.sql", SimpleNamespace(functions=MagicMock()))
        monkeypatch.setitem(sys.modules, "databricks.sdk", SimpleNamespace(WorkspaceClient=lambda: self))
        monkeypatch.setattr(pe, "proven", self.proven)
        monkeypatch.setattr(tm, "start", lambda *a: self.telemetry)
        monkeypatch.setattr(ge, "ensure_gate_eval_table", lambda *a: None)
        monkeypatch.setattr(ge, "try_append_gate_eval_rows", self.record)
        monkeypatch.setattr(authz, "refresh_authority", self.authority)
        monkeypatch.setattr(audit, "_RUN_CONTEXT", {})
        monkeypatch.setattr(audit, "append_audit_rows", lambda spark, c, s, rows: self.audits.extend(rows))
        monkeypatch.setattr(loc, "resolve_metastore", Mock(side_effect=NextCell))
        monkeypatch.setattr(lc, "claim", lambda *a, **kw: self.effects.append("claim"))

    def publish_details(self):
        """Seal each table's actual discovery snapshot, including empty sets."""
        for target in self.tables["table_manifest"]:
            details = {kind: [r for r in self.tables[source] if r["full_name"] == target["full_name"]]
                       for kind, source in DETAIL_TABLES.items()}
            for kind, rows in details.items():
                actors = details["compaction"] if kind in ("compaction", "writer") else None
                target[f"producer_{kind}"] = pe.receipt("a" * 32, True, actors=actors, kind=kind, details=rows)

    def table(self, fqn):
        name = fqn.split(".")[-1]
        frame = Frame(self.tables[name], self.restart_rows if name == "streaming_plan" else None)
        self.reads.append((name, frame))
        return frame

    def sql(self, query, args=None):
        if query.startswith("SELECT current_user()"):
            return Frame([Row(u="runner")])
        if query == "SELECT current_workspace_id()":
            return Frame([])
        if "WITH generation AS (" in query:
            assert args == ["w"]
            return Frame(self.review_rows())
        if "workspaces_latest" in query:
            return Frame(self.inventory)
        if "SELECT DISTINCT workspace_id" in query or "SELECT full_name, detail FROM" in query:
            return Frame([])
        if args and "WHERE full_name IN (" in query:
            name = query.split(" FROM ")[1].split()[0].rsplit(".", 1)[-1]
            return Frame([r for r in self.tables[name] if r["full_name"] in args])
        if query.startswith("SELECT") and " AS w " in query:
            rows = []
            for table, values in self.federation.items():
                if table in query:
                    if isinstance(values, Exception):
                        raise values
                    rows.extend(values)
            return Frame(rows)
        self.effects.append(query)
        raise AssertionError(query)

    def streaming(self, rows=None):
        for wave in self.tables["wave_plan"]:
            wave.update(bucket="streaming", has_streaming=True)
        if rows is None:
            rows = [Row(st.streaming_plan_for_table(full_name=n, streaming_history=True)[0]) for n in NAMES]
        for target in self.tables["table_manifest"]:
            target["has_streaming_writer"] = st.has_streaming_writer(
                r for r in rows if r["full_name"] == target["full_name"])
        self.tables["streaming_plan"] = rows
        self.publish_details()
        # Keep the second Spark read independent of the stop check's snapshot.
        self.restart_rows = [Row(r) for r in rows]
        return self.restart_rows

    def review_rows(self):
        return [Row(t, plan_run_id="p", wave_id="w", current_plan="p", bucket=w["bucket"])
                for w in self.tables["wave_plan"] for t in self.tables["table_manifest"]
                if t["full_name"] == w["full_name"]]

    def execute(self):
        from migration import reviewed_scope as review

        def declare(name, default, *args):
            self.params.setdefault(name, default)

        digest = review.wave_snapshot("p", "w", self.review_rows())["scope_digest"]
        self.params.update(wave_ids="w", expected_plan_run_id="p", expected_scope_digest=digest,
                           selected_scope_digest=digest)
        selection = dict(plan_run_id="p", batch_id="", batch_digest="", allow_unreviewed=False,
                         waves=[["w", digest]], targets=["w"])
        jobs = SimpleNamespace(taskValues=SimpleNamespace(get=Mock(return_value=selection)))
        widgets = SimpleNamespace(text=declare, dropdown=declare, get=self.params.__getitem__)
        self.ns = dict(spark=self, dbutils=SimpleNamespace(widgets=widgets, jobs=jobs))
        exec(CELLS, self.ns)

    def passes(self):
        with pytest.raises(NextCell):
            self.execute()
        assert not self.effects and not self.audits

    def refuses(self, gate):
        with pytest.raises(RuntimeError, match=gate) as err:
            self.execute()
        assert not self.effects
        assert [r["full_name"] for r in self.audits] == NAMES
        for row in self.audits:
            assert (row["action"], row["phase"]) == ("CONVERT", "SKIPPED")
            assert (row["plan_run_id"], row["wave_id"], row["job_run_id"]) == ("p", "w", "31")
            assert row["operator"] == "human" and row["operation_id"] is None
            assert gate in row["detail"]
            detail = json.loads(row["detail"])
            assert detail["dispatched"] is False and detail["gate"] == gate
            assert detail["message"] == str(err.value)
        assert self.trip.call_count == 1
        if not self.trip.side_effect:
            assert self.telemetry._gates == {gate: 1}
        return str(err.value)


@pytest.fixture
def run(monkeypatch):
    return Run(monkeypatch)


def test_o01_preclaim_refusal_is_neither_unknown_nor_noop(run):
    run.params["confirm_vacuum_window"] = "false"
    run.refuses("VACUUM_WINDOW")
    assert run.receipts.read() == "REFUSED"
    items = [r for r in run.receipts.rows() if r["receipt_kind"] == "RESULT"]
    assert sorted(r["target_key"] for r in items) == NAMES
    assert all(r["reason"] == "VACUUM_WINDOW" and not r["operation_id"] for r in items)


@pytest.mark.parametrize("field,value", [("receipt_task_key", "select_waves"), ("receipt_stage", "validate"),
                                          ("receipt_task_run_id", ""), ("receipt_repair_count", "{{broken}}")])
def test_o01_missing_worker_identity_prevents_claim(run, field, value):
    run.params[field] = value
    with pytest.raises(ValueError, match="receipt"):
        run.execute()
    assert not run.effects and run.receipts.read() == "UNKNOWN"


@pytest.mark.parametrize(("kind", "gate", "switch"), GATES)
def test_e01_required_unknown_is_not_a_verified_zero(run, kind, gate, switch):
    cases = json.loads((Path(__file__).parent / "fixtures/hardening_cases.json").read_text())
    case = next(c for c in cases if c["id"] == "E01")
    args = case["inputs"]
    run.inputs[kind].return_value = (args["sources"], args["ledger"], args["reads_ok"])
    run.refuses(gate)
    row = run.gates[-1]
    assert (row["source"], row["verdict"], row["passed"], row["item_count"]) == (
        args["source"], case["decision"], False, None)


@pytest.mark.parametrize(("kind", "gate", "switch"), GATES)
@pytest.mark.parametrize("change", ["unchanged", "missing", "substituted", "subtype"])
def test_e01_current_details_must_match_receipt_even_with_no_freeze_gaps(run, kind, gate, switch, change):
    # Both ids have a real freeze. Neither an empty read nor a different covered
    # unit may clear the gate just because there is no visible gap.
    if kind == "stream":
        run.streaming([Row(st.build_plan_row(n, "17", st.TYPE_DLT, st.ROLE_READ, None, "high",
                                             entity_type="PIPELINE", actor_workspace_id="11"))
                       for n in NAMES])
        op, key, subtype = "STOP_PIPELINE", "job_or_pipeline_id", dict(role=st.ROLE_WRITE)
    elif kind == "compaction":
        run.tables["compaction_sources"] = [_maintenance("17")]
        op, key, subtype = "PAUSE_JOB", "actor_id", dict(actor_kind=cp.ACTOR_NOTEBOOK)
    else:
        run.tables["writer_sources"] = [_writer("17")]
        op, key, subtype = "PAUSE_WRITER_JOB", "entity_id", dict(writer_class=wr.WRITER_EVENT_JOB)
    run.tables["freeze_ledger"] = [_frozen(op, jid, name) for jid in ("17", "18") for name in NAMES]
    run.publish_details()
    assert pe.proven(run.tables["table_manifest"], NAMES, kind)
    rows = run.tables[DETAIL_TABLES[kind]]
    if change == "unchanged":
        run.passes()
        assert any(r["gate_kind"] == gate and r["passed"] for r in run.gates)
        return
    if change == "missing":
        rows.clear()
    elif change == "substituted":
        rows[0][key] = "18"
    else:
        rows[0].update(subtype)
    assert "job_03c_freeze" not in run.refuses(gate)
    row = run.gates[-1]
    assert (row["gate_kind"], row["verdict"], row["passed"], row["item_count"]) == (gate, "UNKNOWN", False, None)
    assert not run.authority.called


@pytest.mark.parametrize("change", ["missing", "substituted"])
def test_manual_detail_drift_is_not_hidden_by_an_empty_compaction_job_set(run, change):
    actor = _maintenance("17")
    actor["actor_kind"] = cp.ACTOR_NOTEBOOK
    run.tables["compaction_sources"] = [actor]
    run.publish_details()
    assert wr.compaction_job_actor_ids([actor]) == set()
    assert pe.details_match(run.tables["table_manifest"][0], "compaction", [actor])
    if change == "missing":
        run.tables["compaction_sources"].clear()
    else:
        actor["actor_id"] = "18"
    run.refuses(ge.GATE_COMPACTION_COVERAGE)
    assert run.gates[-1]["verdict"] == "UNKNOWN"
    run.jobs.get.assert_not_called()


@pytest.mark.parametrize("key", [
    "require_pre_convert_actions_cleared", "require_ownership_leased", "require_owning_workspace",
    "require_compaction_frozen", "require_streams_stopped", "require_writers_stopped",
    "allow_restart", "confirm_compaction_paused", "confirm_vacuum_window",
])
@pytest.mark.parametrize("value", ["", "False", " true ", "0"])
def test_malformed_safety_switch_never_becomes_an_override(run, key, value):
    run.params[key] = value
    with pytest.raises(ValueError, match=key):
        run.execute()
    assert not run.effects and not run.reads


@pytest.mark.parametrize("key", ["recent_write_minutes", "recent_optimize_minutes", "recent_vacuum_minutes"])
@pytest.mark.parametrize("value", ["-1", "", "1.5"])
def test_only_an_explicit_zero_disables_a_window(run, key, value):
    run.params[key] = value
    with pytest.raises(ValueError, match=key):
        run.execute()
    assert not run.effects and not run.reads


@pytest.mark.parametrize("provided", [None, "false"])
@pytest.mark.parametrize("minutes", ["120", "0"])
def test_vacuum_window_requires_its_own_confirmation_before_claim(run, provided, minutes):
    run.params.pop("confirm_vacuum_window")
    if provided is not None:
        run.params["confirm_vacuum_window"] = provided
    run.params["recent_vacuum_minutes"] = minutes
    assert "confirm_vacuum_window" in run.refuses("VACUUM_WINDOW")
    assert run.params["confirm_vacuum_window"] == "false"
    assert not run.inputs["compaction"].called


def test_defaults_and_successful_empty_discovery_reach_table_rechecks(run):
    run.tables["external_reader_readiness"] = PermissionError("advisory")
    run.tables["table_manifest"][0]["writer_schedule_verdict"] = "MUST_STOP"
    run.passes()
    assert [run.ns[f"RECENT_{k}_MINUTES"] for k in ("OPTIMIZE", "VACUUM", "WRITE")] == [120, 120, 0]
    assert [r["gate_kind"] for r in run.gates] == [g for _, g, _ in GATES] + [ge.GATE_OWNERSHIP_COVERAGE]
    assert all(r["source"] == "04_convert" and r["verdict"] == "PASS" for r in run.gates)
    assert run.inputs["compaction"].call_args.kwargs["member_names"] == NAMES
    assert [c.args for c in run.proven.call_args_list[:2]] == [
        (run.tables["table_manifest"], NAMES, kind) for kind in ("access", "actions")]
    assert [c.args[-1] for c in run.proven.call_args_list[2:]] == ["compaction", "stream", "writer"]


@pytest.mark.parametrize(("kind", "gate", "switch"), GATES)
@pytest.mark.parametrize("source", ["detail", "ledger", "producer"])
def test_real_coverage_edges_read_failures(run, kind, gate, switch, source):
    run.params["require_pre_convert_actions_cleared"] = "false"
    for other, _, param in GATES:
        if other != kind:
            run.params[param] = "false"
    if source == "producer":
        run.tables["table_manifest"][0][f"producer_{kind}"] = None
    elif source == "ledger":
        run.tables["freeze_ledger"] = PermissionError("denied")
    else:
        table = "streaming_plan" if kind == "stream" else f"{kind}_sources"
        run.tables[table] = TimeoutError("timed out")
    run.refuses(gate)
    assert run.gates[-1]["verdict"] == "UNKNOWN"


@pytest.mark.parametrize("kind", ["access", "actions"])
@pytest.mark.parametrize("result", [False, None, TimeoutError("producer unknown")])
def test_required_producer_evidence(run, kind, result):
    run.params["require_pre_convert_actions_cleared"] = "false" if kind == "access" else "true"

    def proof(rows, names, signal):
        if signal != kind:
            return True
        if isinstance(result, Exception):
            raise result
        return result

    run.proven.side_effect = proof
    message = run.refuses("PRE_CONVERT_ACTIONS")
    assert "job_03c_freeze" not in message


@pytest.mark.parametrize("rows", [
    PermissionError("queue denied"), TimeoutError("queue timeout"), None, {},
    [_action(status=None)], [_action(status="UNRECOGNIZED")], [_action(status="DEFERRED")],
    [_action(phase=None)], [_action(blocking=None)], [_action(blocking="false")],
    [_action(action_key=None)], [_action(action_kind=None)], [_action(), _action()],
    [_action(action_key="FIX_PATH_ACCESS|", status="DONE")],
    [_action(scope=None, status="DONE")], [_action(full_name="c.s.other", status="DONE")],
    [_action(phase="POST_CONVERT")],
    [Row(status="DONE")],
])
def test_unreadable_or_malformed_action_evidence_is_not_empty(run, rows):
    run.tables["migration_actions"] = rows
    assert "job_03c_freeze" not in run.refuses("PRE_CONVERT_ACTIONS")
    assert not run.authority.called


@pytest.mark.parametrize("kind", [ax.KIND_LEASE_OWNERSHIP, ax.KIND_FIX_PATH_ACCESS])
def test_action_remedy_does_not_offer_freeze_for_permission_or_path(run, kind):
    run.tables["migration_actions"] = [_action(kind, status="IN_PROGRESS")]
    message = run.refuses("PRE_CONVERT_ACTIONS")
    assert kind in message and "job_03c_freeze" not in message


def test_action_read_scopes_by_membership_but_never_prefilters_null_status(run):
    run.tables["migration_actions"] = [
        _action(status="DONE"), _action(ax.KIND_STOP_STREAM, blocking=False),
        _action(ax.KIND_ENABLE_COMPAT, blocking=False, phase="POST_CONVERT", status="DEFERRED"),
        Row(ax.build_action_row(action_kind=ax.KIND_FREEZE_COMPACTION, phase=ax.PHASE_PRE_CONVERT,
                                scope=ax.SCOPE_SCHEMA, catalog="c", schema="s", title="Pause PO",
                                status=ax.STATUS_DONE, blocking=True)),
    ]
    run.passes()
    (predicate,) = next(f.filters for name, f in run.reads if name == "migration_actions")
    assert "full_name IN" in predicate and "scope = 'SCHEMA'" in predicate and "status" not in predicate


@pytest.mark.parametrize(("kind", "gate", "switch"), GATES)
@pytest.mark.parametrize("failure", ["unavailable", "exception", "bad_verdict", "non_bool", "null_reason"])
def test_no_gaps_is_insufficient_for_required_coverage(run, monkeypatch, kind, gate, switch, failure):
    if failure == "exception":
        run.inputs[kind].side_effect = TimeoutError("read failed")
    elif failure == "unavailable":
        run.inputs[kind].return_value = ([], [], False)
    else:
        builder = getattr(cov, f"build_{kind}_coverage_row")

        def inconsistent(**kw):
            row, *rest = builder(**kw)
            if failure == "null_reason":
                row.update(verdict="UNKNOWN", passed=False, reason=None)
            else:
                row.update(verdict="UNKNOWN" if failure == "bad_verdict" else "PASS",
                           passed=True if failure == "bad_verdict" else None)
            return (row, *rest)

        monkeypatch.setattr(cov, f"build_{kind}_coverage_row", inconsistent)
    message = run.refuses(gate)
    assert "job_03c_freeze" not in message
    if failure == "unavailable":
        assert run.gates[-1]["verdict"] == "UNKNOWN" and run.gates[-1]["passed"] is False
        assert run.gates[-1]["source"] == "04_convert"


def test_telemetry_and_gate_eval_outages_do_not_change_refusal(run):
    run.tables["writer_sources"] = [_writer("41")]
    run.publish_details()
    run.record.side_effect = TimeoutError("gate publication failed")
    run.trip.side_effect = TimeoutError("trip failed")
    message = run.refuses(ge.GATE_WRITER_STOP_COVERAGE)
    assert "41" in message and "job_03c_freeze" in message


def test_real_compaction_gap_still_reports_its_manual_remedy(run):
    run.tables["compaction_sources"] = [_maintenance("17")]
    run.publish_details()
    message = run.refuses(ge.GATE_COMPACTION_COVERAGE)
    assert "17" in message and "job_03c_freeze" in message
    assert run.gates[-1]["verdict"] == "FAIL"
    assert run.gates[-1]["item_count"] == 1


def test_gate_eval_write_cannot_change_a_refusal_by_mutating_its_input(run):
    run.inputs["writer"].return_value = ([], [], False)

    def broken_writer(spark, c, s, rows):
        rows[0]["verdict"] = "PASS"
        raise TimeoutError("reporting failed")

    run.record.side_effect = broken_writer
    run.refuses(ge.GATE_WRITER_STOP_COVERAGE)


def test_gate_eval_append_failure_is_not_a_new_gate(run):
    run.record.side_effect = PermissionError("reporting denied")
    run.passes()
    assert run.record.call_count == 4


def test_audit_outage_still_stops_the_wave(run, monkeypatch):
    run.tables["migration_actions"] = PermissionError("queue denied")
    append = Mock(side_effect=TimeoutError("audit unavailable"))
    monkeypatch.setattr(audit, "append_audit_rows", append)
    with pytest.raises(RuntimeError, match="PRE_CONVERT_ACTIONS") as err:
        run.execute()
    assert append.called and not run.effects
    assert "audit" in str(err.value) and "queue denied" in str(err.value)


def test_explicit_overrides_skip_only_their_named_evidence(run):
    for kind, _, switch in GATES:
        run.params[switch] = "false"
    run.params.update(require_owning_workspace="false", require_ownership_leased="false",
                      require_pre_convert_actions_cleared="false", recent_optimize_minutes="0")
    run.tables["migration_actions"] = PermissionError("queue denied")
    run.federation["table_manifest"] = PermissionError("manifest denied")
    run.passes()
    assert not run.authority.called and not any(r.called for r in run.inputs.values())
    assert run.proven.call_count == 1 and run.proven.call_args.args[-1] == "access"
    assert run.ns["RECENT_OPTIMIZE_MINUTES"] == 0


@pytest.mark.parametrize("handoff", ["", "11", "22"])
def test_configured_owner_cannot_replace_the_sdk_workspace(run, handoff):
    run.params.update(current_workspace_id="22", owning_workspace=handoff)
    for row in run.tables["table_manifest"]:
        row["discovered_in_workspace_id"] = "22"
    run.federation["table_manifest"] = [Row(w="22")]
    assert "current_workspace_id" in run.refuses("OWNING_WORKSPACE")


@pytest.mark.parametrize("sdk_id", [None, 0, "011", PermissionError("unavailable")])
def test_missing_or_invalid_sdk_workspace_cannot_fall_back_to_config(run, sdk_id):
    run.params["owning_workspace"] = "11"
    run.get_workspace_id.side_effect = [sdk_id]
    assert "SDK" in run.refuses("OWNING_WORKSPACE")


def test_sdk_owner_is_used_without_widget_or_spark_probe(run):
    run.params["current_workspace_id"] = ""
    run.conf.get = lambda key: "serverless" if key.endswith("computeType") else None
    for row in run.tables["table_manifest"]:
        row["discovered_in_workspace_id"] = "11"
    run.federation["table_manifest"] = [Row(w="11")]
    run.passes()


@pytest.mark.parametrize("source", ["profiler_run_ledger", "table_manifest"])
@pytest.mark.parametrize("failure", [PermissionError("denied"), [Row(w=None)], [Row(no_id="missing")],
                                     [Row(w="invalid")]])
def test_federation_outage_is_not_a_single_workspace_read(run, source, failure):
    run.federation[source] = failure
    assert "job_03c_freeze" not in run.refuses("OWNING_WORKSPACE")


def test_genuine_federation_still_blocks_unattributed_rows(run):
    run.federation.update(profiler_run_ledger=[Row(w="11")], table_manifest=[Row(w="22")])
    run.refuses("OWNING_WORKSPACE")


def test_valid_federation_handoff_still_works(run):
    run.federation.update(profiler_run_ledger=[Row(w="11")], table_manifest=[Row(w="22")])
    run.params["owning_workspace"] = "11"
    run.passes()


@pytest.mark.parametrize("count", [0, 2])
def test_ancestor_privileges_cannot_authorize_missing_or_duplicate_live_table_facts(count):
    from .test_authority_edge import _tier2_spark

    sp = _tier2_spark()
    sp.data["tables"] *= count
    sp.data["schema_privileges"].append(
        dict(grantee="sp", catalog_name="c", schema_name="s", privilege_type="MODIFY"))
    rows = authz.refresh_authority(sp, "main", "migration", ["c.s.t"], source=authz.SOURCE_CONVERT)
    assert rows[0]["status"] == authz.STATUS_UNKNOWN and not rows[0]["reads_ok"]


@pytest.mark.parametrize("case", [
    "unreadable", "empty", "missing", "duplicate", "substitution", "actor", "status", "reads_ok",
    "basis", "missing_grant", "source", "plan_run_id", "wave_id", "missing_key",
])
def test_authority_requires_exactly_one_live_verdict_per_target(run, case):
    rows = run.authority.return_value
    if case == "unreadable":
        run.authority.side_effect = TimeoutError("permission facts unavailable")
    elif case == "empty":
        rows.clear()
    elif case == "missing":
        rows.pop()
    elif case == "duplicate":
        rows.append(rows[0])
    elif case == "substitution":
        rows[1] = _authority("c.s.other")
    elif case == "missing_key":
        del rows[1]["full_name"]
    elif case == "missing_grant":
        rows[1]["missing"] = ["MODIFY"]
    else:
        rows[1][case] = {"reads_ok": False, "actor": "other", "source": "03_dry_run"}.get(case)
    assert "job_03c_freeze" not in run.refuses(ge.GATE_OWNERSHIP_COVERAGE)
    assert run.gates[-1]["gate_kind"] == ge.GATE_OWNERSHIP_COVERAGE
    assert run.gates[-1]["passed"] is False and run.gates[-1]["source"] == "04_convert"


def test_authority_gap_prints_grants_and_refuses_before_claim(run, capsys):
    facts = authz.AuthorityFacts(NAMES[1], "runner", "other", "runner", "runner")
    run.authority.return_value[1] = authz.authority_row(
        authz.evaluate(facts), facts=facts, evaluated_at=datetime.now(timezone.utc),
        source=authz.SOURCE_CONVERT, plan_run_id="p", wave_id="w", job_run_id="31")
    message = run.refuses(ge.GATE_OWNERSHIP_COVERAGE)
    assert "job_03d_lease_ownership" in message and "job_03c_freeze" not in message
    assert "GRANT MODIFY" in capsys.readouterr().out and run.gates[-1]["verdict"] == "FAIL"


@pytest.mark.parametrize("override", ["true", "false"])
@pytest.mark.parametrize("case", ["partial", "empty", "blank", "no_role", "wrong_role", "unavailable"])
def test_restart_plan_is_required_per_streaming_target_even_with_stop_override(run, override, case):
    rows = run.streaming()
    run.params["require_streams_stopped"] = override
    if case == "partial":
        rows.pop()
    elif case == "empty":
        rows.clear()
    elif case == "blank":
        rows[1]["restart_action"] = " "
    elif case == "no_role":
        rows[1]["role"] = None
    elif case == "wrong_role":
        rows[1]["role"] = st.ROLE_READ
    else:
        run.restart_rows = PermissionError("restart plan denied")
    run.refuses("STREAMING_PLAN_UNAVAILABLE")
    if override == "true":
        assert any(r["gate_kind"] == ge.GATE_STREAM_STOP_COVERAGE and r["passed"] for r in run.gates)


def test_unattributed_streams_with_restart_instructions_stay_advisory(run, capsys):
    run.streaming()
    run.passes()
    assert "UNATTRIBUTED" in capsys.readouterr().out
    assert set(run.ns["plan_by_table"]) == set(NAMES)


def test_new_streaming_relationship_after_stop_check_cannot_ride_a_previous_pass(run):
    rows = run.streaming()
    rows.append(Row(st.build_plan_row(NAMES[1], "42", st.TYPE_STRUCTURED_STREAMING,
                                      st.ROLE_WRITE, None, "high")))
    run.refuses("STREAMING_PLAN_UNAVAILABLE")


@pytest.mark.parametrize("stop_required", [True, False])
@pytest.mark.parametrize("change", ["drop_read", "duplicate_read", "workspace", "reorder"])
def test_restart_checks_both_roles_of_the_same_pipeline(run, change, stop_required):
    rows = run.streaming([Row(st.build_plan_row(n, "pipeline", st.TYPE_DLT, role, None, "high",
                                               entity_type="PIPELINE", actor_workspace_id="11"))
                          for n in NAMES for role in (st.ROLE_WRITE, st.ROLE_READ)])
    if stop_required:
        run.tables["freeze_ledger"] = [_frozen("STOP_PIPELINE", "pipeline", name) for name in NAMES]
    else:
        run.params["require_streams_stopped"] = "false"
    if change == "reorder":
        rows.reverse()
        run.passes()
    else:
        if change == "drop_read":
            rows.pop()  # WRITE remains, but the READ relationship is no longer on the checklist.
        elif change == "workspace":
            rows[-1]["actor_workspace_id"] = "22"
        else:
            rows.append(rows[-1])
        assert "streaming_plan changed" in run.refuses("STREAMING_PLAN_UNAVAILABLE")
    assert run.inputs["stream"].called is stop_required


def test_live_streaming_writer_cannot_ride_nonstreaming_wave(run):
    run.tables["table_manifest"][1]["has_streaming_writer"] = True
    run.refuses("STREAMING_LEAK")


class NotFound(Exception):
    pass


@pytest.mark.parametrize("error", [NotFound(), PermissionError("not found"), TimeoutError("timeout")])
def test_only_typed_deletion_proof_can_remove_an_attributed_job(run, error):
    run.jobs.get.side_effect = error
    run.tables["writer_sources"] = [_writer("42")]
    run.publish_details()
    if isinstance(error, NotFound):
        run.passes()
    else:
        run.refuses(ge.GATE_WRITER_STOP_COVERAGE)
    run.jobs.get.assert_called_once_with(job_id=42)


@pytest.mark.parametrize("kind", ["writer", "compaction"])
def test_wrong_workspace_never_looks_up_or_waives_local_job_even_with_ownership_override(run, kind):
    run.params.update(owning_workspace="11", current_workspace_id="11")
    run.jobs.get.side_effect = NotFound()
    run.tables["writer_sources"] = [_writer("42")]
    run.tables["writer_sources"][0]["actor_workspace_id"] = "22"
    if kind == "compaction":
        run.tables["compaction_sources"] = [_maintenance("42")]
    run.publish_details()
    run.refuses(ge.GATE_COMPACTION_COVERAGE if kind == "compaction" else ge.GATE_WRITER_STOP_COVERAGE)
    run.jobs.get.assert_not_called()


def test_multiple_workspace_inventory_no_skip_from_local_not_found(run):
    run.inventory.append(Row(workspace_id="22", status="RUNNING"))
    run.jobs.get.side_effect = NotFound()
    run.tables["compaction_sources"] = [_maintenance("42")]
    run.publish_details()
    assert "03c" in run.refuses(ge.GATE_COMPACTION_COVERAGE)
    run.jobs.get.assert_not_called()
