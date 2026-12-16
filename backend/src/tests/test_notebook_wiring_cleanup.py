"""Exercise the actual stage 07 cells with fake Delta, UC and Jobs edges."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
import yaml

from migration import actions as ax, audit, cleanup as cl, cleanup_guard as cg, executor as ex
from migration import lifecycle as lc, manifest as mf, ownership as own, provision as pv, resource_claims as rc
from migration import recovery, telemetry as tm

from .test_cleanup_guard import grant, installer, lease, table

BACKEND = Path(__file__).resolve().parents[2]
SOURCE = (BACKEND / "notebooks/07_post_convert_cleanup.py").read_text()
NOW = datetime(2026, 12, 13, tzinfo=timezone.utc)
NAME = "c.s.t"


def cells(first, last=None):
    start = SOURCE.index("# MAGIC ## " + first)
    end = SOURCE.index("# MAGIC ## " + last, start) if last else len(SOURCE)
    return compile(SOURCE[start:end], "07_post_convert_cleanup.py", "exec")


def test_job_and_widgets_require_independent_literal_confirmations():
    resource = yaml.safe_load((BACKEND / "resources/job_07_post_convert_cleanup.yml").read_text())
    job = resource["resources"]["jobs"]["job_07_post_convert_cleanup"]
    assert job["tags"]["mtm_recovery"] == "cycle-v1"
    task, = job["tasks"]
    params = {p["name"]: p["default"] for p in job["parameters"]}
    base = task["notebook_task"]["base_parameters"]
    assert job["schedule"]["pause_status"] == "PAUSED"
    assert task["max_retries"] == 0 and task["disable_auto_optimization"] is True
    for name in ("confirm_vacuum", "confirm_execute", "allow_estate_cleanup"):
        assert params[name] == "false" and base[name] == "{{job.parameters." + name + "}}"
        assert f'dbutils.widgets.dropdown("{name}", "false"' in SOURCE
    assert "force_vacuum_po_tables" not in SOURCE and "force_vacuum_po_tables" not in base
    for raw in (True, "", "1", "yes", "True", " true ", "false", "true"):
        dbutils = MagicMock()
        dbutils.widgets.get.side_effect = dict(params, confirm_execute="true", confirm_vacuum=raw,
                                                parallelism="1", manifest_catalog="c", manifest_schema="s").get
        ns = dict(dbutils=dbutils)
        exec(cells("Widgets", "Bootstrap"), ns)
        assert ns["CONFIRM_VACUUM"] is (raw == "true")


class Frame:
    def __init__(self, rows):
        self.rows = rows

    def select(self, *args):
        return Frame([{k: r.get(k) for k in args} for r in self.rows])

    def collect(self):
        return [SimpleNamespace(asDict=lambda row=row: row.copy()) for row in self.rows]


class Local:
    def __init__(self, monkeypatch):
        self.manifest = [table(state="VALIDATED", po_enabled=False, conversion_cycle_id="cycle")]
        self.ledger, self.audit, self.freeze, self.effects = [], [], [], []
        self.pending_actions = []
        self.scopes, self.truncated = [], None
        self.now = NOW
        self.po = "DISABLE"
        self.on_intent = lambda: None
        self.on_handback = lambda: None
        self.on_vacuum = lambda: None
        self.proof = dict(full_name=NAME, conversion_cycle_id="cycle", uc_table_id="id", plan_run_id="p", wave_id="w",
                          start_time=NOW - timedelta(days=16), end_time=NOW - timedelta(days=15),
                          pre_convert_version=10, pre_convert_size_bytes=123, pre_convert_num_files=2)
        self.client = MagicMock()
        self.uc = dict(full_name=NAME, table_type=SimpleNamespace(value="MANAGED"), table_id="id")
        self.client.tables.get.side_effect = lambda **kw: SimpleNamespace(
            **self.uc, enable_predictive_optimization="INHERIT", effective_predictive_optimization_flag={"value": self.po})
        self.store = MagicMock()
        self.store.read.return_value = None
        monkeypatch.setattr(rc, "ResourceStore", lambda *args: self.store)
        monkeypatch.setattr(ex, "workspace_client", lambda: self.client)
        monkeypatch.setattr(lc, "_read", lambda spark, fqn, names:
                            [r.copy() for r in self.manifest if r["full_name"] in names])
        monkeypatch.setattr(lc, "_merge", self.merge)
        monkeypatch.setattr(audit, "append_audit_rows", self.append)
        monkeypatch.setattr(ax, "set_action_progress", MagicMock())
        monkeypatch.setattr(ax, "merge_action_rows", MagicMock())
        monkeypatch.setattr(own, "read_direct_grants", lambda *a: [])
        monkeypatch.setattr(own, "mark_revoked", MagicMock())
        monkeypatch.setattr(own, "mark_restored", MagicMock())
        monkeypatch.setattr(own, "read_leased_ledger_rows", lambda *a:
                            [r for r in self.ledger if r["status"] == "LEASED"])
        monkeypatch.setattr(own, "read_table_owner", MagicMock(side_effect=["runner", "prior"]))

    def table(self, fqn):
        assert fqn == "manifest"
        return Frame(self.manifest)

    def sql(self, statement, args=None):
        if "FROM audit" in statement:
            rows = [r for r in self.audit if f"'{r['action']}'" in statement
                    and r["full_name"].lower() == args["name"].lower()]
            return Frame([dict(r, scope_rows=len(rows) + (self.truncated == "audit")) for r in rows])
        if "FROM c.s.freeze_ledger" in statement:
            n = len(self.freeze) + (self.truncated == "freeze")
            return Frame([dict(r, scope_rows=n) for r in self.freeze])
        if statement.startswith("SELECT") and "scope_rows" in statement:
            for source, rows in (("table_manifest", self.manifest), ("ownership_ledger", self.ledger),
                                 ("migration_scope", self.scopes), ("migration_actions", self.pending_actions)):
                if source in statement:
                    size = len(rows) + (source == self.truncated)
                    return Frame([dict(r, scope_rows=size) for r in rows])
        assert statement.startswith(("VACUUM ", "REVOKE ", "ALTER TABLE ", "UPDATE ", "WITH installer AS"))
        self.effects.append(statement)
        if statement.startswith("VACUUM "):
            self.on_vacuum()
        if statement.startswith("UPDATE ") and "HANDBACK_READY" in statement:
            for r in self.ledger:
                if r["ledger_key"] in statement and r["status"] == "GRANTED":
                    r["status"] = "HANDBACK_READY"
            self.on_handback()

    def merge(self, spark, source, *args):
        for change in source:
            row, = [r for r in self.manifest if r["full_name"] == change["full_name"]]
            row.update({k: v for k, v in change.items() if not k.startswith("expected_")})

    def append(self, spark, catalog, schema, rows):
        self.audit.extend(rows)
        for row in rows:
            if (row["action"], row["phase"]) == ("CLEANUP", "STARTED"):
                self.on_intent()
            if row["action"] in ("REVOKE_PRIVILEGE", "RESTORE_OWNERSHIP") and row["phase"] == "STARTED":
                self.on_handback()

    def run(self, *, confirm=True, execute=False, name=NAME, cap=50, handback=False):
        proofs = SimpleNamespace(read_cycles=lambda *args: {NAME: self.proof.copy()} if self.proof else {})
        ns = dict(globals(), spark=self, cycles=proofs, recovery=recovery, _now=lambda: self.now,
                  MANIFEST_CATALOG="c", MANIFEST_SCHEMA="s", manifest_fqn="manifest", audit_fqn="audit",
                  _workspace=self.client, OPERATOR="runner", RAW_VERSION="serverless", PARALLELISM=1,
                  FULL_NAME=name, MAX_TABLES=cap, CONFIRM_VACUUM=confirm, CONFIRM_EXECUTE=execute,
                  TM=MagicMock())
        exec(cells("Select VALIDATED", "Audit tail"), ns)
        if handback:
            exec(cells("Convert permission revoke"), ns)
        return ns


@pytest.fixture
def run(monkeypatch):
    return Local(monkeypatch)


def test_confirm_execute_alone_never_claims_vacuums_or_marks_cleaned(run):
    run.run(confirm=False, execute=True)
    run.client.tables.get.assert_not_called()
    assert run.effects == [] and run.audit == [] and run.manifest[0]["state_revision"] == 1


def test_explicit_irreversible_request_fails_loud_when_proof_is_unknown(run):
    run.proof = None
    with pytest.raises(RuntimeError, match="refused"):
        run.run(handback=True)
    assert not run.effects


def test_age_rechecked_with_fresh_clock_after_wait(run):
    run.on_intent = lambda: setattr(run, "now", run.proof["end_time"] + timedelta(days=14))
    run.run()
    assert not run.effects and run.audit[-1]["phase"] == "SKIPPED"
    assert run.manifest[0]["operation_id"] is None


def test_proven_effective_inherited_off_only_and_cycle_bound_audit(run):
    run.run()
    assert run.effects == ["VACUUM `c`.`s`.`t`"]
    assert run.manifest[0]["state"] == "CLEANED"
    assert run.client.tables.get.call_count == 2
    rows = [r for r in run.audit if r["action"] == "CLEANUP"]
    assert [r["phase"] for r in rows] == ["STARTED", "SUCCESS"]
    assert all(r["conversion_cycle_id"] == "cycle" and r["uc_table_id"] == "id" for r in rows)


@pytest.mark.parametrize("when", ["selection", "dispatch"])
@pytest.mark.parametrize("changes", [
    {}, {"phase": "STARTED"}, {"phase": "FAILED"}, {"phase": "SKIPPED", "to_state": "ROLLED_BACK"},
    {"uc_table_id": "replacement"}, {"full_name": NAME.upper()}, {"conversion_cycle_id": None},
    {"action": "RECONCILE", "from_state": "ROLLING_BACK", "to_state": "ROLLED_BACK"},
])
def test_rollback_history_vetoes_even_if_manifest_and_uc_still_look_managed(run, when, changes):
    event = dict(full_name=NAME, action="ROLLBACK", operation_id="rollback:old", phase="SUCCESS",
                 conversion_cycle_id="cycle", uc_table_id="id")
    event.update(changes)
    if when == "selection":
        run.audit.append(event)
    else:
        run.on_intent = lambda: run.audit.append(event)
    run.run()
    assert not run.effects and run.manifest[0]["state"] == "VALIDATED"
    assert run.manifest[0]["operation_id"] is None
    if when == "selection":
        assert run.manifest[0]["state_revision"] == 1
    else:
        assert run.audit[-1]["phase"] == "SKIPPED"


def test_rollback_on_previous_cycle_does_not_block_current_cycle(run):
    run.audit.append(dict(full_name=NAME, action="ROLLBACK", operation_id="rollback:old", phase="SUCCESS",
                          conversion_cycle_id="earlier", uc_table_id="id"))
    run.run()
    assert run.manifest[0]["state"] == "CLEANED"


@pytest.mark.parametrize("change", [dict(table_id="replacement"), dict(full_name="c.s.other"),
                                    dict(table_type="EXTERNAL"), dict(table_id=None)])
def test_final_po_and_identity_must_come_from_one_uc_response(run, change):
    good = SimpleNamespace(**run.uc, effective_predictive_optimization_flag={"value": "DISABLE"})
    bad = SimpleNamespace(**dict(run.uc, **change), effective_predictive_optimization_flag={"value": "DISABLE"})
    run.client.tables.get.side_effect = [good, bad, good, good]
    run.run()
    assert not run.effects and run.audit[-1]["phase"] == "SKIPPED"
    assert run.client.tables.get.call_count == 2


def test_manifest_cycle_must_match_the_selected_proof_before_claim(run):
    run.manifest[0]["conversion_cycle_id"] = "different"
    run.run()
    assert not run.audit and not run.effects


def test_cycle_drift_after_final_live_read_cannot_dispatch(run):
    def live(**kwargs):
        if run.client.tables.get.call_count == 2:
            run.manifest[0]["conversion_cycle_id"] = "different"
        return SimpleNamespace(**run.uc, effective_predictive_optimization_flag={"value": "DISABLE"})

    run.client.tables.get.side_effect = live
    with pytest.raises(lc.ClaimConflict):
        run.run()
    assert not run.effects


def test_lost_ack_never_retries_even_if_someone_clears_the_manifest_owner(run):
    run.on_vacuum = MagicMock(side_effect=TimeoutError("lost ack"))
    run.run()
    assert run.audit[-1]["phase"] == "FAILED" and run.audit[-1]["conversion_cycle_id"] == "cycle"
    assert run.manifest[0]["operation_id"] and run.manifest[0]["state"] == "VALIDATED"
    run.manifest[0]["operation_id"] = None
    run.run()
    assert run.on_vacuum.call_count == 1


@pytest.mark.parametrize("problem", ["age", "cycle", "rolled_back", "po", "inherit", "identity",
                                     "freeze", "owner", "prior", "resource", "ledger_unavailable",
                                     "partial_audit", "partial_freeze"])
def test_reassertion_after_intent_rejects_stale_or_unknown_evidence(run, problem):
    def mutate():
        if problem == "age":
            run.proof["end_time"] = NOW - timedelta(days=14)
        elif problem == "cycle":
            run.proof["conversion_cycle_id"] = "replacement"
        elif problem == "rolled_back":
            run.proof = None
        elif problem in ("po", "inherit"):
            run.po = "ENABLE" if problem == "po" else "INHERIT"
        elif problem == "identity":
            run.uc["table_id"] = "recreated"
        elif problem == "freeze":
            run.freeze.append(dict(op_kind="DISABLE_PO", status="RESTORE_PENDING", dry_run=False))
        elif problem == "owner":
            run.manifest[0]["operation_id"] = "rollback"
        elif problem == "prior":
            run.audit.append(dict(run.audit[-1], operation_id="older", phase="FAILED"))
        elif problem == "resource":
            run.store.read.return_value = dict(status="FREEZE_PENDING")
        elif problem == "partial_audit":
            run.truncated = "audit"
        elif problem == "partial_freeze":
            run.truncated = "freeze"
            run.freeze.append(dict(scope="SCHEMA", catalog="c", schema="s", op_kind="DISABLE_PO",
                                   ledger_key=ex.ledger_key("DISABLE_PO", "c.s", None),
                                   status="PLANNED", dry_run=True))
        else:
            run.store.read.side_effect = PermissionError("unavailable")

    run.on_intent = mutate
    if problem == "owner":
        with pytest.raises(lc.ClaimConflict):
            run.run()
        assert run.manifest[0]["operation_id"] == "rollback"
    else:
        run.run()
        assert run.audit[-1]["phase"] == "SKIPPED" and run.manifest[0]["operation_id"] is None
    assert run.effects == [] and run.manifest[0]["state"] == "VALIDATED"


@pytest.mark.parametrize("issue", ["no_cycle", "boundary", "uncertain", "prior_owner", "enabled", "unresolved"])
def test_unsafe_selection_never_reaches_a_claim(run, issue):
    if issue == "no_cycle":
        run.proof = None
    elif issue == "boundary":
        run.proof["end_time"] = NOW - timedelta(days=14)
    elif issue == "uncertain":
        run.audit.append(dict(full_name=NAME, action="CLEANUP", phase="STARTED", operation_id="old"))
    elif issue == "prior_owner":
        run.manifest[0]["operation_id"] = "lost"
    else:
        run.po = "ENABLE" if issue == "enabled" else "INHERIT"
    run.run()
    assert not run.effects and run.manifest[0]["state_revision"] == 1


def test_handback_execution_cannot_widen_a_table_request_to_shared_or_other_rights(run):
    run.manifest = [table(), table("c.s.u")]
    run.ledger = [grant(), grant(level="SCHEMA"), grant("c.s.u"), installer(),
                  installer(status="HANDBACK_READY", grantee="other"), lease("c.s.u")]
    run.run(confirm=False, execute=True, handback=True)
    assert run.effects == ["REVOKE SELECT ON TABLE c.s.t FROM `runner`"]
    assert own.mark_revoked.call_args.args[3] == [grant()["ledger_key"]]
    ax.merge_action_rows.assert_not_called()
    own.mark_restored.assert_not_called()


def revoked(target):
    row = pv.ledger_row(dict(securable_type="SCHEMA", securable=target, grantee="runner", privilege="MANAGE"),
                        installer="human", door="test", pid="plan", now=NOW, added=True, prior_held=False)
    return dict(row, status="REVOKED", revoked_at=NOW)


@pytest.mark.parametrize("execute", [False, True])
def test_07_reconciles_only_the_requested_installer_key_with_no_new_ready_rows(run, execute):
    run.manifest = [table(), table("d.s.u")]
    selected, other = run.ledger = [revoked("c.s"), revoked("d.s")]
    run.pending_actions = [dict(action_key=pv.handback_action_key(r)) for r in run.ledger]
    ns = run.run(confirm=False, execute=execute, handback=True)
    assert ns["_ready"] == []
    sql, = run.effects
    assert "UPDATE c.s.migration_actions" in sql
    assert selected["ledger_key"] in sql and other["ledger_key"] not in sql
    own.mark_revoked.assert_not_called()
    ax.merge_action_rows.assert_not_called()


def test_estate_reconciliation_skips_closed_actions_and_never_splits_the_budget(run):
    run.manifest = [table(), table("d.s.u"), table("d.s.v", "ROLLED_BACK"), table("e.s.x")]
    closed, first, second = run.ledger = [revoked("c.s"), revoked("d.s"), revoked("e.s")]
    run.pending_actions = [dict(action_key=pv.handback_action_key(r)) for r in [first, second]]
    ns = run.run(confirm=False, name="", cap=2, handback=True)
    assert ns["_cleanup_scope"] == {"d.s.u", "d.s.v"}
    sql, = run.effects
    assert first["ledger_key"] in sql and all(r["ledger_key"] not in sql for r in [closed, second])
    run.effects.clear()
    ns = run.run(confirm=False, name="", cap=1, handback=True)
    assert ns["_cleanup_scope"] == {"e.s.x"}
    sql, = run.effects
    assert second["ledger_key"] in sql and first["ledger_key"] not in sql


def test_reconciliation_does_not_get_a_second_budget_after_vacuum(run):
    run.manifest.append(table("d.s.u"))
    run.ledger = [revoked("d.s")]
    run.pending_actions = [dict(action_key=pv.handback_action_key(run.ledger[0]))]
    run.run(name="", cap=1, handback=True)
    assert run.effects == ["VACUUM `c`.`s`.`t`"]


@pytest.mark.parametrize("issue", ["scope_collision", "duplicate_action", "truncated"])
def test_ambiguous_reconciliation_inputs_cannot_close_an_action(run, issue):
    run.manifest, run.ledger = [table()], [revoked("c.s")]
    run.pending_actions = [dict(action_key=pv.handback_action_key(run.ledger[0]))]
    if issue == "scope_collision":
        run.scopes = [dict(scope="c.s"), dict(scope="C.S")]
    elif issue == "duplicate_action":
        run.pending_actions *= 2
    else:
        run.truncated = "migration_actions"
    if issue == "truncated":
        with pytest.raises(ValueError, match="incomplete"):
            run.run(confirm=False, handback=True)
    else:
        run.run(confirm=False, handback=True)
    assert not run.effects


@pytest.mark.parametrize("drift", ["claim", "lost_member", "regrant"])
def test_reconciliation_rechecks_initial_membership_after_other_cleanup_work(run, drift):
    run.manifest = [table(), table("c.s.u"), table("d.s.u")]
    run.ledger = [revoked("c.s"), grant("d.s.u")]
    run.pending_actions = [dict(action_key=pv.handback_action_key(run.ledger[0]))]

    def change():
        run.on_handback = lambda: None  # only race the first effect, not subsequent readiness publication
        if drift == "claim":
            run.manifest[0]["operation_id"] = "new-owner"
        elif drift == "lost_member":
            run.manifest.pop(1)
        else:
            run.ledger[0]["status"] = "GRANTED"

    run.on_handback = change
    run.run(name="", confirm=False, execute=True, handback=True)
    assert any(s.startswith("REVOKE SELECT ON TABLE d.s.u") for s in run.effects)
    assert not any(s.startswith("WITH installer AS") for s in run.effects)


@pytest.mark.parametrize("issue", ["shared", "claimed", "missing", "unknown", "conflict", "prior", "unverified"])
def test_no_reconciliation_without_complete_authority_in_scope(run, issue):
    row = installer("CATALOG", status="REVOKED", revoked_at=NOW)
    run.manifest, run.ledger = [table()], [row]
    run.pending_actions = [dict(action_key=pv.handback_action_key(row))]
    if issue == "shared":
        run.manifest.append(table("c.other.u"))
    elif issue == "claimed":
        run.manifest[0]["operation_id"] = "new-owner"
    elif issue == "missing":
        run.scopes = [dict(scope="c.other")]
    elif issue == "unknown":
        run.manifest[0]["state"] = None
    elif issue == "conflict":
        run.ledger.append(dict(row, ledger_key="INSTALL|bad", status="GRANTED"))
    elif issue == "prior":
        row["prior_held"] = True
    else:
        row["revoked_at"] = None
    run.run(confirm=False, execute=True, handback=True)
    assert not run.effects


def test_handback_legacy_and_installer_paths_share_the_budget_with_vacuum(run):
    run.manifest.append(table("d.s.u"))
    run.ledger = [grant("d.s.u"), lease("d.s.u"), installer()]
    run.run(confirm=True, execute=True, name="", cap=1, handback=True)
    assert run.effects[0] == "VACUUM `c`.`s`.`t`"
    assert any("HANDBACK_READY" in sql for sql in run.effects)
    assert not any(sql.startswith(("REVOKE", "ALTER TABLE")) for sql in run.effects)
    assert ax.merge_action_rows.call_args.args[3][0]["schema"] == "s"
    own.mark_revoked.assert_not_called()
    own.mark_restored.assert_not_called()


@pytest.mark.parametrize("execute,prior", [(True, None), (False, "prior"), (True, "prior")])
def test_legacy_lease_without_immutable_id_is_manual_even_for_matching_owner(run, execute, prior, capsys):
    run.manifest = [table()]
    run.ledger = [lease(prior_owner=prior)]
    # This API checks owners and dependencies, not which UC object the lease covered.
    assert own.legacy_restore_allowed(run.ledger[0], run.ledger, [table(scope_rows=1)], "runner") == bool(prior)
    run.uc["table_id"] = "same-name-replacement"
    run.run(confirm=True, execute=execute, handback=True)
    assert "[MANUAL]" in capsys.readouterr().out
    assert not run.effects and run.ledger[0]["status"] == "LEASED"
    assert [a["phase"] for a in run.audit] == (["SKIPPED"] if execute else [])
    own.mark_restored.assert_not_called()
    ax.set_action_progress.assert_not_called()


def test_separate_grant_handback_does_not_close_legacy_restore_action(run):
    run.manifest = [table()]
    run.ledger = [grant(), lease()]
    run.run(confirm=False, execute=True, handback=True)
    assert run.effects == ["REVOKE SELECT ON TABLE c.s.t FROM `runner`"]
    own.mark_revoked.assert_called_once()
    own.mark_restored.assert_not_called()
    ax.set_action_progress.assert_not_called()


@pytest.mark.parametrize("source", ["table_manifest", "ownership_ledger", "migration_scope"])
def test_partial_read_blocks_all_handback_including_legacy(run, source):
    run.manifest = [table()]
    run.ledger = [lease(), grant(), installer()]
    run.scopes = [dict(scope="c.s")]
    run.truncated = source
    with pytest.raises(ValueError, match="incomplete"):
        run.run(confirm=False, execute=True, handback=True)
    assert not run.effects


def test_catalog_rights_wait_for_known_missing_schema(run):
    run.manifest = [table()]
    run.ledger = [grant(level="CATALOG"), installer("CATALOG")]
    run.scopes = [dict(scope="c.s"), dict(scope="c.other")]
    run.run(confirm=False, execute=True, handback=True)
    assert not run.effects
    ax.merge_action_rows.assert_not_called()


def test_unknown_installer_schema_does_not_disappear_when_request_is_narrowed(run):
    run.manifest = [table()]
    missing = pv.ledger_row(dict(securable_type="SCHEMA", securable="c.missing", grantee="runner",
                                 privilege="MANAGE"), installer="human", door="test", pid="p", now=NOW,
                            added=True, prior_held=False)
    run.ledger = [grant(level="CATALOG"), installer("CATALOG"), missing]
    run.run(confirm=False, execute=True, handback=True)
    assert not run.effects
    ax.merge_action_rows.assert_not_called()


def test_conflicting_installer_row_stays_visible_before_any_status_write(run):
    run.manifest = [table()]
    run.ledger = [installer(), installer(ledger_key="INSTALL|bad", prior_held=True)]
    run.run(confirm=False, execute=True, handback=True)
    assert not run.effects
    ax.merge_action_rows.assert_not_called()


@pytest.mark.parametrize("row", [grant(), installer()])
def test_rechecks_authority_dependencies_before_effect_or_ready_publication(run, row):
    run.manifest = [table()]
    run.ledger = [row.copy()]
    run.on_handback = lambda: run.manifest[0].update(operation_id="other")
    with pytest.raises(RuntimeError):
        run.run(confirm=False, execute=True, handback=True)
    assert not any(s.startswith(("REVOKE ", "ALTER TABLE ")) for s in run.effects)
    ax.merge_action_rows.assert_not_called()
    own.mark_revoked.assert_not_called()
    own.mark_restored.assert_not_called()
