"""Exercise the actual 03/05 selection, check and publication cells without Spark."""

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import migration
from migration import audit, authority, check_publication as cp, concurrency, lifecycle as lc, locations, run_ledger
from migration import path_access as pa, producer_evidence as pe


NOTEBOOKS = Path(__file__).resolve().parents[2] / "notebooks"
TABLE = "c.s.t"


class Row(dict):
    def asDict(self):
        return dict(self)


def frame(rows):
    df = Mock()
    df.where.return_value = df.select.return_value = df
    df.collect.return_value = rows
    return df


class Stage:
    """Record effects; let the production claim, checks, retry and audit builders run."""

    def __init__(self, name):
        self.dry_run = name == "03_dry_run"
        self.source = (NOTEBOOKS / f"{name}.py").read_text()
        self.pointer = "dry_run_operation_id" if self.dry_run else "validation_operation_id"
        self.current = Row(full_name=TABLE, catalog="c", schema="s", table_name="t", eligibility="ELIGIBLE",
                           state="DRY_RUN_OK" if self.dry_run else "CONVERTED", state_revision=None,
                           operation_id=None, blockers="other_stage", needs_compatibility_mode=True,
                           **{self.pointer: "prior"})
        if self.dry_run:
            self.current.update(producer_access=pe.receipt("a" * 32, True), has_path_based_access=False)
        self.selected = [Row(self.current)]
        self.events, self.audit, self.merges = [], [], []
        self.cache = ["previously accepted check"]
        self.params = {"operator": "reviewer"}
        self.functions, self.telemetry, self.display = Mock(), Mock(), Mock()
        self.spark = Mock()
        self.spark.conf.get.return_value = "17.3.x-scala2.13"
        self.spark.table.side_effect = self.table
        self.spark.sql.side_effect = self.query
        self.spark.createDataFrame.return_value.write.mode.return_value.saveAsTable.side_effect = (
            RuntimeError("cache unavailable"))
        self.before_merge = self.before_accept = self.before_finish = self.before_audit = None
        self.fail_check = False
        self.refresh = True
        self.refresh_error = None
        self.refreshed_version = "7"
        self.source_version = 7

    def table(self, name):
        if name == "c.s.table_manifest":
            self.events.append("select")
            return frame(self.selected)
        return frame([])

    def query(self, sql, args=None):
        if sql.startswith("DESCRIBE TABLE EXTENDED") and sql.endswith(" AS JSON"):
            return frame([('{"type":"MANAGED"}',)])
        if sql.startswith("DESCRIBE TABLE"):
            self.events.append(sql.split(".")[-1])
        elif sql.startswith("SELECT current_user"):
            return frame([Row(u="person")])
        elif sql.startswith("DESCRIBE DETAIL"):
            if self.dry_run and self.fail_check:
                return frame([])
            return frame([Row(numFiles=1, properties={"delta.universalFormat.enabledFormats": "compatibility"})])
        elif sql.startswith("SELECT * FROM") and self.fail_check:
            raise RuntimeError("read check failed")
        elif sql.startswith("DESCRIBE EXTENDED"):
            return frame([Row(col_name="Type", data_type="MANAGED"),
                          Row(col_name="Last Refreshed", data_type="2026-12-13"),
                          Row(col_name="Last Refreshed Version", data_type=self.refreshed_version)])
        elif sql.startswith("DESCRIBE HISTORY") and "LIMIT 1" in sql:
            self.events.append("latest_version")
            return frame([Row(version=self.source_version)])
        elif sql.startswith("REFRESH TABLE"):
            self.events.append("refresh")
            if self.refresh_error:
                raise self.refresh_error
        elif sql.startswith("DELETE FROM"):
            self.cache.clear()
        elif sql.startswith("MERGE INTO"):
            self.events.append("cache")
            self.merges.append((" ".join(sql.split()), args))
            if self.before_merge:
                self.before_merge()
            self.cache = self.spark.createDataFrame.call_args.args[0]
        return frame([])

    def manifest_merge(self, spark, source, sql, view):
        change, = source
        if self.pointer in change:
            self.events.append("accept")
            if self.before_accept:
                self.before_accept()
        elif change["operation_id"] is None:
            self.events.append("finish")
            if self.before_finish:
                self.before_finish()
        else:
            self.events.append("claim")
        expected = {k.removeprefix("expected_"): v for k, v in change.items() if k.startswith("expected_")}
        if lc.matches_snapshot(self.current, expected):
            self.current.update({k: v for k, v in change.items() if not k.startswith("expected_")})
            assert "t.updated_at = CURRENT_TIMESTAMP" in sql
            self.current["updated_at"] = datetime(2026, 1, 1, tzinfo=timezone.utc) + timedelta(
                seconds=change["state_revision"])

    def append(self, spark, catalog, schema, rows):
        if self.before_audit:
            self.before_audit(rows)
        self.audit.extend(rows)
        self.events.extend(("refresh:" if row["sql_command"] else "") + row["phase"] for row in rows)

    def run(self, *, report=False):
        # Normally stop after publication. O02 also exercises sign-off and fail-loud.
        imports = "\n".join(s for s in self.source.splitlines() if s.startswith("from migration import "))
        body = self.source.split("TM = tm.start(", 1)[1].split("\n", 1)[1]
        prefix, publish = body.split("# MAGIC ## Persist results", 1)
        code = body if report else prefix + publish.split("# COMMAND ----------", 2)[1]
        dbutils = SimpleNamespace(widgets=SimpleNamespace(get=self.params.get, getAll=self.params.copy))
        exec(imports + "\n" + code, dict(
            spark=self.spark, dbutils=dbutils, F=self.functions, datetime=datetime, timezone=timezone,
            TM=self.telemetry, display=self.display,
            MANIFEST_CATALOG="c", MANIFEST_SCHEMA="s", CURRENT_WORKSPACE_ID_PARAM="",
            SIZE_BAND_FILTER="*", SCHEMA_FILTER=self.params.get("schema_filter", "*"),
            CATALOG_FILTER=self.params.get("catalog_filter", "*"), RECENT_OPTIMIZE_MINUTES=120,
            REFRESH_UNIFORM=self.refresh, CONFIRM_STREAMING=False,
        ))


@pytest.fixture(params=["03_dry_run", "05_validate"])
def stage(request, monkeypatch):
    return _stage(request.param, monkeypatch)


@pytest.fixture
def validation(monkeypatch):
    return _stage("05_validate", monkeypatch)


def _stage(name, monkeypatch):
    run = Stage(name)
    if not run.dry_run:
        from migration import executor, operation_receipts as receipts
        from .test_operational_outcomes import Spark, widgets

        run.params.update(widgets(receipt_task_key="validate", receipt_stage="validate").widgets)
        run.receipts = Spark()
        begin = receipts.begin

        def begin_with_delta_adapter(spark, *args, **kwargs):
            assert spark is run.spark
            return begin(run.receipts, *args, **kwargs)

        monkeypatch.setattr(receipts, "begin", begin_with_delta_adapter)
        monkeypatch.setattr(audit, "_RUN_CONTEXT", dict(job_id=None, job_run_id=None))

        end = datetime(2026, 12, 1, tzinfo=timezone.utc)
        run.proof = dict(full_name=TABLE, conversion_cycle_id="cycle", uc_table_id="original",
                         operation_id="convert:attempt", start_time=end - timedelta(seconds=10), end_time=end,
                         plan_run_id="plan", wave_id="wave", pre_convert_version=2,
                         pre_convert_num_files=1, pre_convert_size_bytes=1)
        run.cycles = SimpleNamespace(read_cycles=Mock(return_value={TABLE: run.proof}), require_live=Mock())
        monkeypatch.setattr(migration, "cycles", run.cycles, raising=False)
        monkeypatch.setattr(executor, "workspace_client", Mock(return_value="workspace"))
    monkeypatch.setitem(sys.modules, "pyspark.sql", SimpleNamespace(functions=Mock()))
    monkeypatch.setattr(lc, "_read", lambda *_: [Row(run.current)])
    monkeypatch.setattr(lc, "_merge", run.manifest_merge)
    monkeypatch.setattr(audit, "append_audit_rows", run.append)
    monkeypatch.setattr(run_ledger, "resolve_workspace_id", lambda *a, **k: None)
    monkeypatch.setattr(run_ledger, "distinct_workspace_ids", lambda *a: [])
    monkeypatch.setattr(authority, "refresh_authority", lambda *a, **k: run.events.append("authority") or [])
    monkeypatch.setattr(locations, "effective_managed_location_live", lambda *a, **k: {
        "status": locations.ML_CONFIGURED, "detail": "configured"})
    retry = concurrency.run_with_conflict_retry
    monkeypatch.setattr(concurrency, "run_with_conflict_retry", lambda f: retry(f, sleep=lambda _: None))
    return run


def test_validation_uses_only_the_proven_cycle_snapshot(validation):
    # A later STARTED without a success must not supply a different pre-convert version.
    validation.spark.table.side_effect = lambda name: (
        frame([Row(full_name=TABLE, created_at=datetime.now(timezone.utc), pre_convert_version=9)])
        if name == "c.s.audit_log" else validation.table(name))
    validation.run()
    versions = [c.args[0] for c in validation.spark.sql.call_args_list if "VERSION AS OF" in c.args[0]]
    assert versions == ["SELECT COUNT(*) AS c FROM `c`.`s`.`t` VERSION AS OF 2"]
    validation.cycles.require_live.assert_any_call("workspace", TABLE, validation.proof, "MANAGED")
    assert not any(c.args[0] == "c.s.audit_log" for c in validation.spark.table.call_args_list)
    assert any(row.get("conversion_cycle_id") == "cycle" and row.get("uc_table_id") == "original"
               and row["operation_id"] == validation.current["validation_operation_id"]
               for row in validation.audit)


@pytest.mark.parametrize("fault", ["unproven", "wrong_table", "replaced", "changed"])
def test_no_refresh_or_publication_against_another_conversion(validation, fault):
    if fault == "unproven":
        validation.cycles.read_cycles.return_value = {}
    elif fault == "wrong_table":
        validation.proof["full_name"] = "c.s.other"
    elif fault == "replaced":
        validation.cycles.require_live.side_effect = RuntimeError("different UC object")
    else:
        validation.cycles.read_cycles.side_effect = [
            {TABLE: validation.proof}, {TABLE: dict(validation.proof, conversion_cycle_id="new")}]
    with pytest.raises(RuntimeError):
        validation.run()
    assert "refresh" not in validation.events and not validation.merges
    assert validation.current["validation_operation_id"] == "prior"
    if fault != "changed":
        assert not validation.current["operation_id"]


def test_validation_rechecks_after_checks_even_without_refresh(validation):
    validation.refresh = False
    validation.cycles.read_cycles.side_effect = [
        {TABLE: validation.proof}, {TABLE: dict(validation.proof, uc_table_id="replacement")}]
    with pytest.raises(RuntimeError, match="Conversion changed"):
        validation.run()
    assert not validation.merges and validation.current["validation_operation_id"] == "prior"
    assert validation.current["operation_id"] and validation.current["state"] == "CONVERTED"


@pytest.mark.parametrize("receipt", [None, "PENDING:run", "OK:invalid", pe.receipt("b" * 32, False)])
def test_check_three_requires_access_proof_and_recovers_after_reprofiling(monkeypatch, receipt):
    run = _stage("03_dry_run", monkeypatch)
    run.current["producer_access"] = receipt
    run.selected = [Row(run.current)]
    run.run()
    check, = [r for r in run.cache if r["check_num"] == 3]
    assert check["status"] == "FAIL" and run.current["state"] == "BLOCKED"
    assert "UNKNOWN" in check["detail"] and "producer_access" in check["detail"]
    assert "path_based_access_must_be_fixed_first" not in run.current["blockers"]

    run.current["producer_access"] = pe.receipt("c" * 32, True)
    run.selected = [Row(run.current)]
    run.run()
    check, = [r for r in run.cache if r["check_num"] == 3]
    assert check["status"] == "PASS" and run.current["state"] == "DRY_RUN_OK"
    assert run.current["blockers"] == "other_stage"


def test_queue_producer_unknown_is_advisory_even_without_a_wave(monkeypatch, capsys):
    run = _stage("03_dry_run", monkeypatch)
    run.run()
    assert run.current["state"] == "DRY_RUN_OK"
    assert any("producer_actions" in line and "UNKNOWN" in line and "advisory" in line
               for line in capsys.readouterr().out.splitlines())


def test_check_three_keeps_positive_path_evidence_without_a_receipt(monkeypatch):
    run = _stage("03_dry_run", monkeypatch)
    run.current.update(producer_access=None, has_path_based_access=True)
    run.selected = [Row(run.current)]
    run.run()
    assert run.current["state"] == "BLOCKED"
    assert "path_based_access_must_be_fixed_first" in run.current["blockers"]


@pytest.mark.parametrize("proof,flag,expected", [
    (None, False, "FAIL"), (pe.receipt("a" * 32, True), None, "FAIL"),
    (pe.receipt("a" * 32, True), False, "PASS"),
])
def test_redirect_opt_in_does_not_replace_access_discovery(monkeypatch, proof, flag, expected):
    run = _stage("03_dry_run", monkeypatch)
    consumers = [dict(entity_type="JOB", entity_id="1", role="READ", status=pa.CONSUMER_OK)]
    run.current.update(producer_access=proof, has_path_based_access=flag, path_redirect_verdict=pa.REDIRECT_OK,
                       path_redirect_consumers=json.dumps(consumers), path_redirect_optin_status=pa.OPTIN_ACTIVE,
                       path_redirect_optin_fingerprint=pa.consumer_fingerprint(consumers))
    assert pa.optin_valid(run.current)
    run.selected = [Row(run.current)]
    run.run()
    check, = [r for r in run.cache if r["check_num"] == 3]
    assert check["status"] == expected


def test_interrupted_replacement_never_erases_previous_checks(stage):
    stage.before_merge = Mock(side_effect=RuntimeError("cache unavailable"))
    with pytest.raises(RuntimeError, match="cache unavailable"):
        stage.run()
    assert stage.cache == ["previously accepted check"]
    owner = stage.current["operation_id"]
    assert owner and stage.current[stage.pointer] == owner and stage.current["state_revision"] == 2
    assert "finish" not in stage.events
    assert stage.events[-3:] == ["SUCCESS", "accept", "cache"]
    assert any(r["action"] == audit.ACTION_VALIDATE and r["phase"] == "STARTED"
               and r["operation_id"] == owner and not r["sql_command"] for r in stage.audit)


@pytest.mark.parametrize("race", ["same_state_new_revision", "owned"])
def test_stale_original_selection_never_dispatches_or_publishes(stage, race):
    if race == "owned":
        stage.current["operation_id"] = "other"
    else:
        stage.current["state_revision"] = 2
    before = dict(stage.current)
    with pytest.raises(lc.ClaimConflict):
        stage.run()
    assert stage.current == before
    assert stage.cache == ["previously accepted check"]
    assert not {"authority", "refresh", "accept", "cache", "finish"} & set(stage.events)
    assert stage.audit[-1]["phase"] == "SKIPPED"


@pytest.mark.parametrize("failed", [False, True])
def test_accepted_checks_survive_retry_with_atomic_verdict_and_pointer(stage, failed):
    stage.fail_check = failed
    stage.before_merge = Mock(side_effect=[RuntimeError("DELTA_CONCURRENT_APPEND"), None])
    stage.run()
    events = stage.events
    assert max(events.index("table_manifest"), events.index("audit_log")) < events.index("select")
    effect = "authority" if stage.dry_run else "refresh"
    assert events.index("claim") < events.index(effect) < events.index("cache")
    assert events.count(effect) == 1
    assert len(stage.merges) == 2 and stage.merges[0] == stage.merges[1]
    sql, args = stage.merges[0]
    assert "ON t.full_name = s.full_name AND t.check_num = s.check_num" in sql
    assert "WHEN MATCHED THEN UPDATE" in sql and "WHEN NOT MATCHED THEN INSERT" in sql
    assert "WHEN NOT MATCHED BY SOURCE AND t.full_name IN (?) THEN DELETE" in sql
    assert args == [TABLE]
    assert stage.current["state_revision"] == 3 and stage.current["operation_id"] is None
    if stage.dry_run:
        assert stage.current["state"] == ("BLOCKED" if failed else "DRY_RUN_OK")
        assert "other_stage" in stage.current["blockers"]
    else:
        assert stage.current["state"] == ("CONVERTED" if failed else "VALIDATED")
        assert stage.current["validation_failed"] is failed
    op_id = stage.current[stage.pointer]
    assert op_id and op_id != "prior"
    assert {r["operation_id"] for r in stage.audit} == {op_id}
    assert {r["operator"] for r in stage.audit} == ({"person"} if stage.dry_run else {"reviewer"})
    evidence = [r for r in stage.audit if r["action"] == audit.ACTION_VALIDATE and not r["sql_command"]]
    checks = [json.loads(r["detail"]) for r in evidence if r["phase"] == "STARTED"
              and json.loads(r["detail"])["kind"] == "check"]
    assert len(checks) == len(stage.cache) == (14 if stage.dry_run else 8)
    timestamp = "checked_at" if stage.dry_run else "validated_at"
    assert checks == [
        {**row, "stage": "dry_run" if stage.dry_run else "validate", "kind": "check",
         timestamp: row[timestamp].isoformat()}
        for row in stage.cache
    ]
    stage.spark.catalog.dropTempView.assert_called_once()
    assert evidence[-1]["phase"] == ("FAILED" if failed else "SUCCESS")
    assert evidence[-1]["to_state"] == stage.current["state"]
    assert json.loads(evidence[-1]["detail"])["kind"] == "verdict"
    assert events[-5:] == [evidence[-1]["phase"], "accept", "cache", "cache", "finish"]


def test_lost_ownership_during_conflict_backoff_stops_retry(stage):
    def lose_claim():
        stage.current["operation_id"] = "other"
        raise RuntimeError("DELTA_CONCURRENT_APPEND")

    stage.before_merge = lose_claim
    with pytest.raises(lc.ClaimConflict):
        stage.run()
    assert len(stage.merges) == 1 and "finish" not in stage.events
    assert stage.current[stage.pointer] == stage.audit[0]["operation_id"] != "prior"
    assert stage.current["operation_id"] == "other"
    assert stage.cache == ["previously accepted check"]
    assert stage.audit[-1]["phase"] == "SKIPPED"


def test_acceptance_rejects_owner_change_even_after_terminal_evidence(stage):
    stage.before_accept = lambda: stage.current.update(operation_id="other")
    with pytest.raises(lc.ClaimConflict):
        stage.run()
    assert stage.current[stage.pointer] == "prior" and stage.current["operation_id"] == "other"
    assert stage.events[-3:] == ["SUCCESS", "accept", "SKIPPED"]
    assert not stage.merges and stage.cache == ["previously accepted check"]


def test_loss_after_acceptance_prevents_first_cache_write(stage, monkeypatch):
    advance = lc.Claim.advance

    def lose_after_readback(op, updates, columns):
        accepted = advance(op, updates, columns)
        stage.current["operation_id"] = "other"
        return accepted

    monkeypatch.setattr(lc.Claim, "advance", lose_after_readback)
    with pytest.raises(lc.ClaimConflict):
        stage.run()
    assert stage.current[stage.pointer] == stage.audit[0]["operation_id"]
    assert stage.current["operation_id"] == "other"
    assert not stage.merges and "finish" not in stage.events
    assert stage.cache == ["previously accepted check"]


def test_release_cannot_clear_another_owner_after_cache_projection(stage):
    stage.before_finish = lambda: stage.current.update(operation_id="other")
    with pytest.raises(lc.ClaimConflict):
        stage.run()
    assert stage.current[stage.pointer] == stage.audit[0]["operation_id"] != "prior"
    assert stage.current["operation_id"] == "other"
    assert stage.events[-4:] == ["accept", "cache", "finish", "SKIPPED"]


def test_unaccepted_retry_cannot_destroy_last_accepted_evidence(stage):
    stage.fail_check = True
    stage.current[stage.pointer] = None
    stage.selected = [Row(stage.current)]
    stage.run()
    accepted = dict(stage.current)
    saved = list(stage.audit)
    saved_cache = list(stage.cache)

    def fail_terminal(rows):
        if rows[0]["phase"] == audit.PHASE_SUCCESS and not rows[0]["sql_command"]:
            raise RuntimeError("interrupted terminal audit")

    stage.selected = [Row(stage.current)]
    stage.fail_check = False
    stage.before_audit = fail_terminal
    with pytest.raises(RuntimeError, match="interrupted terminal audit"):
        stage.run()
    # Only the claim and its freshness watermark changed; the accepted
    # verdict and the original audit/check timestamps still belong to attempt 1.
    assert stage.current["state_revision"] == accepted["state_revision"] + 1
    assert stage.current["updated_at"] > accepted["updated_at"]
    for col in set(accepted) - {"updated_at", "state_revision", "operation_id"}:
        assert stage.current[col] == accepted[col]
    owner = stage.current["operation_id"]
    assert owner and owner != accepted[stage.pointer]
    assert [r for r in stage.audit if r["operation_id"] == accepted[stage.pointer]] == saved
    assert any(r["operation_id"] == owner and r["action"] == audit.ACTION_VALIDATE
               and not r["sql_command"] for r in stage.audit)
    assert stage.cache == saved_cache
    stage.selected = [Row(stage.current)]
    with pytest.raises(lc.ClaimConflict):
        stage.run()
    assert stage.current["operation_id"] == owner


@pytest.mark.parametrize("name,refresh", [
    ("03_dry_run", False), ("05_validate", False), ("05_validate", True),
])
def test_terminal_audit_crash_preserves_first_legacy_cache(name, refresh, monkeypatch):
    stage = _stage(name, monkeypatch)
    stage.refresh = refresh
    stage.current[stage.pointer] = None
    stage.selected = [Row(stage.current)]

    def crash(rows):
        if rows[0]["phase"] == audit.PHASE_SUCCESS and not rows[0]["sql_command"]:
            raise RuntimeError("terminal audit unavailable")

    stage.before_audit = crash
    with pytest.raises(RuntimeError, match="terminal audit unavailable"):
        stage.run()
    assert stage.cache == ["previously accepted check"]
    assert stage.current[stage.pointer] is None and stage.current["operation_id"]
    assert not stage.merges


def test_empty_or_past_dry_run_scope_has_no_effects(stage):
    stage.selected = [Row(stage.current, state="VALIDATED")] if stage.dry_run else []
    stage.run()
    assert not stage.merges and not stage.audit
    assert not {"authority", "refresh", "finish", "claim"} & set(stage.events)


def test_loss_after_claim_readback_stops_authority_or_refresh(stage, monkeypatch):
    claim = lc.claim

    def lose(*a, **kw):
        op = claim(*a, **kw)
        stage.current["operation_id"] = "other"
        return op

    monkeypatch.setattr(lc, "claim", lose)
    with pytest.raises(lc.ClaimConflict):
        stage.run()
    assert not {"authority", "refresh", "cache", "finish"} & set(stage.events)
    assert stage.audit[-1]["phase"] == "SKIPPED"


@pytest.mark.parametrize("fault", ["outside_scope", "duplicate", "illegal_state"])
def test_malformed_publication_cannot_touch_the_cache(stage, monkeypatch, fault):
    publish = cp.publish

    def corrupt(op, checks, updates):
        if fault == "outside_scope":
            checks[0]["full_name"] = "c.s.outside"
        elif fault == "duplicate":
            checks.append(checks[0])
        else:
            updates[0]["state"] = "CLEANED"
            for row in checks:
                row["dry_run_state" if stage.dry_run else "overall_state"] = "CLEANED"
        return publish(op, checks, updates)

    monkeypatch.setattr(cp, "publish", corrupt)
    with pytest.raises(ValueError):
        stage.run()
    assert not stage.merges and "finish" not in stage.events


def test_verified_refresh_has_durable_intent_and_result_before_acceptance(validation):
    validation.run()
    events = validation.events
    assert events.count("refresh") == 1
    assert events.index("refresh:STARTED") < events.index("refresh") < events.index("latest_version")
    assert events.index("latest_version") < events.index("refresh:SUCCESS") < events.index("accept")
    intent, result = [row for row in validation.audit if row["sql_command"]]
    for row in (intent, result):
        assert row["action"] == audit.ACTION_VALIDATE
        assert row["sql_command"] == "REFRESH TABLE `c`.`s`.`t` SYNC UNIFORM"
        assert json.loads(row["detail"])["kind"] == "refresh_uniform"
        assert row["operation_id"] == validation.current[validation.pointer]
    assert json.loads(result["detail"])["source_version"] == 7
    assert json.loads(result["detail"])["refreshed_version"] == "7"


@pytest.mark.parametrize("fault", ["dispatch", "stale_version", "timestamp_only", "unknown_version"])
def test_uncertain_refresh_is_terminally_audited_and_retains_owner(validation, fault):
    if fault == "dispatch":
        validation.refresh_error = RuntimeError("DELTA_CONCURRENT_APPEND")
    elif fault == "stale_version":
        validation.refreshed_version = "6"
    elif fault == "timestamp_only":
        validation.refreshed_version = None
    else:
        validation.source_version = None
    with pytest.raises(RuntimeError):
        validation.run()
    owner = validation.current["operation_id"]
    assert owner and validation.current[validation.pointer] == "prior"
    assert not validation.merges and not {"accept", "finish"} & set(validation.events)
    assert validation.events[-1] == "refresh:FAILED"
    assert validation.audit[-1]["error_message"]
    assert validation.audit[-1]["operation_id"] == owner
    validation.selected = [Row(validation.current)]
    with pytest.raises(lc.ClaimConflict):
        validation.run()
    assert validation.events.count("refresh") == 1


@pytest.mark.parametrize("phase", ["STARTED", "SUCCESS"])
def test_refresh_audit_interruption_stops_before_next_write(validation, phase):
    def crash(rows):
        if rows[0]["sql_command"] and rows[0]["phase"] == phase:
            raise RuntimeError("refresh audit unavailable")

    validation.before_audit = crash
    with pytest.raises(RuntimeError, match="refresh audit unavailable"):
        validation.run()
    assert validation.events.count("refresh") == int(phase == "SUCCESS")
    assert validation.current["operation_id"] and validation.current[validation.pointer] == "prior"
    assert not validation.merges and "finish" not in validation.events


def test_owner_lost_after_refresh_intent_cannot_dispatch(validation):
    def lose(rows):
        if rows[0]["sql_command"] and rows[0]["phase"] == "STARTED":
            validation.current["operation_id"] = "other"

    validation.before_audit = lose
    with pytest.raises(lc.ClaimConflict):
        validation.run()
    assert "refresh:STARTED" in validation.events and "refresh" not in validation.events
    assert validation.current["operation_id"] == "other" and not validation.merges


def test_same_operation_cannot_repeat_uncertain_refresh(validation):
    op = lc.claim(validation.spark, "c", "s", validation.selected, stage="validate", operator="reviewer")
    validation.refresh_error = RuntimeError("lost acknowledgement")
    with pytest.raises(RuntimeError, match="lost acknowledgement"):
        cp.refresh_uniform(op, validation.selected[0])
    validation.refresh_error = None
    with pytest.raises(lc.ClaimConflict):
        cp.refresh_uniform(op, validation.selected[0])
    assert validation.events.count("refresh") == 1 and validation.events[-1] == "refresh:SKIPPED"
    assert validation.current["operation_id"] == op.operation_id


def test_default_refresh_off_needs_no_refresh_proof(validation):
    validation.refresh = False
    validation.refreshed_version = None
    validation.run()
    assert "refresh" not in validation.events and "latest_version" not in validation.events
    assert not any(r["sql_command"] for r in validation.audit)
    assert validation.current["state"] == "VALIDATED"
