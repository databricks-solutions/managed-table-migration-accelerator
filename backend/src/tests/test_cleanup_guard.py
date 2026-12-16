"""Stage 07 policy. No SDK, Spark, real clock or platform calls."""

from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from migration import cleanup_guard as guard, executor as ex, ownership as own, provision as pv


def table(name="c.s.t", state="CLEANED", **changes):
    cat, sch, t = name.split(".")
    return dict(dict(full_name=name, catalog=cat, schema=sch, table_name=t, state=state,
                     state_revision=1, operation_id=None), **changes)


def grant(name="c.s.t", level="TABLE", **changes):
    securable = {"TABLE": name, "SCHEMA": name.rsplit(".", 1)[0], "CATALOG": name.split(".")[0]}[level]
    row = dict(table(name), scope="TABLE", op_kind="GRANT", status="GRANTED", dry_run=False,
               securable_type=level, securable_name=securable, grantee="runner", added=True,
               prior_held=False, privilege="SELECT" if level == "TABLE" else f"USE {level}")
    row.update(changes)
    return dict(row, ledger_key=own.grant_ledger_key(name, row))


def installer(level="SCHEMA", **changes):
    row = pv.ledger_row(dict(securable_type=level, securable="c.s" if level == "SCHEMA" else "c",
                             privilege="MANAGE", grantee=changes.pop("grantee", "runner")), installer="operator",
                        door="test", pid="plan", now=None, added=True, prior_held=False)
    return dict(row, **changes)


def lease(name="c.s.t", **changes):
    row = dict(table(name), ledger_key=own.ledger_key(name), scope="TABLE", op_kind="LEASE",
               status="LEASED", dry_run=False, new_owner="runner", prior_owner="prior")
    return dict(row, **changes)


@pytest.mark.parametrize("bad", ["", " ", None, "c.s", "c.s.*", "c.s.t,a.b.c", "c.s. t", "c.s.t;", "a.b.c.d"])
def test_interactive_never_defaults_to_the_estate(bad):
    with pytest.raises(ValueError):
        guard.selector(bad, allow_estate=True, scheduled=False)


def test_only_explicit_scheduled_blank_selects_the_estate():
    assert guard.selector("  c.s.t  ", allow_estate=True, scheduled=True) == "c.s.t"
    assert guard.selector("", allow_estate=True, scheduled=True) == ""
    for allow, scheduled in [(False, True), (True, None), (True, 1), ("true", True)]:
        with pytest.raises(ValueError):
            guard.selector("", allow_estate=allow, scheduled=scheduled)
    with pytest.raises(ValueError):
        guard.selector("   ", allow_estate=True, scheduled=True)


@pytest.mark.parametrize("change", [
    {}, {"trigger": "ONE_TIME"}, {"trigger": None}, {"job_id": 9}, {"run_id": 99},
    {"repair_history": [1]}, {"state": None}, {"trigger": "PERIODICALLY"},
])
def test_schedule_provenance_is_current_run_not_widget_or_old_periodic_run(change):
    dbutils, workspace = MagicMock(), MagicMock()
    ctx = dbutils.notebook.entry_point.getDbutils().notebook().getContext()
    ctx.tags.return_value.get.side_effect = lambda k: SimpleNamespace(get=lambda: {"jobId": "7", "jobRunId": "8"}[k])
    run = dict(job_id=7, run_id=8, trigger=SimpleNamespace(value="PERIODIC"), repair_history=[],
               state=SimpleNamespace(life_cycle_state=SimpleNamespace(value="RUNNING")))
    workspace.jobs.get_run.return_value = SimpleNamespace(**dict(run, **change))
    assert guard.is_scheduled(dbutils, workspace, "7", "8") is (not change)
    assert not guard.is_scheduled(dbutils, workspace, "7", "99")
    workspace.jobs.get_run.side_effect = PermissionError()
    assert not guard.is_scheduled(dbutils, workspace, "7", "8")
    ctx.tags.side_effect = ValueError()
    assert not guard.is_scheduled(dbutils, workspace, "7", "8")


@pytest.mark.parametrize("flag", [None, True, 0, "DISABLE"])
def test_unknown_or_enabled_effective_po_vetoes_even_if_manifest_says_off(flag):
    with pytest.raises(ValueError):
        guard.require_po_off(flag, [], None)


@pytest.mark.parametrize("status", ["FREEZE_PENDING", "RESTORE_PENDING", "FROZEN", "FAILED", None, "???"])
@pytest.mark.parametrize("prior", [True, False, None])
def test_transient_po_off_is_not_a_cleanup_decision(status, prior):
    row = dict(scope="SCHEMA", catalog="c", schema="s", op_kind=ex.OP_DISABLE_PO,
               ledger_key=ex.ledger_key(ex.OP_DISABLE_PO, "c.s", None), status=status,
               prior_po_enabled=prior, dry_run=False)
    with pytest.raises(ValueError):
        guard.require_po_off(False, [row], None)
    with pytest.raises(ValueError):
        guard.require_po_off(False, [], {"status": status})


def test_release_requires_consistent_ledger_and_resource_history():
    key = ex.ledger_key(ex.OP_DISABLE_PO, "c.s", None)
    row = dict(scope="SCHEMA", catalog="c", schema="s", op_kind=ex.OP_DISABLE_PO,
               ledger_key=key, prior_po_enabled=True, dry_run=False, status="UNFROZEN",
               operation_id="op", resource_key='["PO","c","s"]')
    resource = dict(status="UNFROZEN", operation_id="op", ledger_keys=[key], resource_key=row["resource_key"])
    guard.require_po_off(False, [row], resource)
    for rows, claim in [([], resource), ([row], None), ([row], dict(resource, operation_id="other")),
                        ([row], dict(resource, ledger_keys=[]))]:
        with pytest.raises(ValueError):
            guard.require_po_off(False, rows, claim)
    guard.require_po_off(False, [dict(row, status="PLANNED", dry_run=True)], None)
    guard.require_po_off(False, [], None)


def history(phase, operation_id="old", **changes):
    return dict(dict(action="CLEANUP", full_name="c.s.t", phase=phase, operation_id=operation_id,
                     conversion_cycle_id="cycle", uc_table_id="uc"), **changes)


def test_only_non_rollback_recovery_and_unchanged_refusal_are_clear():
    proof = dict(full_name="c.s.t", conversion_cycle_id="cycle", uc_table_id="uc")
    refused = history("SKIPPED", action="ROLLBACK", from_state="VALIDATED", to_state="VALIDATED")
    converted = history("SUCCESS", action="RECONCILE", from_state="CONVERTING", to_state="CONVERTED")
    guard.require_history_clear([refused, converted], proof)
    for row in (dict(refused, sql_command="UNSET MANAGED"), dict(refused, uc_table_id="other"),
                dict(refused, conversion_cycle_id="CYCLE"), dict(converted, to_state="ROLLED_BACK"),
                dict(converted, phase="FAILED")):
        with pytest.raises(ValueError):
            guard.require_history_clear([row], proof)


@pytest.mark.parametrize("bad", [
    [history("FAILED")], [history("STARTED")], [history("SUCCESS")], [history("other")],
    [history("STARTED"), history("SKIPPED", "different")],
    [history("STARTED"), history("SKIPPED"), history("FAILED")],
    [history("STARTED"), history("SKIPPED", uc_table_id="other")],
    [history("STARTED", conversion_cycle_id=None)], [history("STARTED", None)],
])
def test_uncertain_or_completed_cleanup_never_replays(bad):
    proof = dict(full_name="c.s.t", conversion_cycle_id="cycle", uc_table_id="uc")
    with pytest.raises(ValueError):
        guard.require_history_clear(bad, proof)


def test_dispatch_requires_exactly_one_matching_intent_and_no_uncertain_predecessor():
    proof = dict(full_name="c.s.t", conversion_cycle_id="cycle", uc_table_id="uc")
    prior = [history("STARTED"), history("SKIPPED")]
    current = history("STARTED", "this")
    guard.require_history_clear(prior, proof)
    guard.require_history_clear([current, *prior], proof, "this")
    for rows in [[], [current, current], [current, history("STARTED")],
                 [dict(current, uc_table_id="other")], [dict(current, conversion_cycle_id="other")]]:
        with pytest.raises(ValueError):
            guard.require_history_clear(rows, proof, "this")


@pytest.mark.parametrize("level,sibling", [("SCHEMA", "c.s.u"), ("CATALOG", "c.other.u")])
def test_shared_rights_require_complete_terminal_in_scope_membership(level, sibling):
    rows = [table(), table(sibling, "ROLLED_BACK")]
    ledger = [grant(level=level), installer(level)]
    both = {"c.s.t", sibling}
    h = guard.Handback(rows, ledger)
    assert h.allowed(ledger[0], both) and h.allowed(ledger[1], both)
    for scope in [set(), {"c.s.t"}, {sibling}]:
        assert not h.allowed(ledger[0], scope) and not h.allowed(ledger[1], scope)
    for changes in [dict(state=None), dict(state="VALIDATED"), dict(operation_id="live")]:
        unsafe = guard.Handback([table(), dict(rows[1], **changes)], ledger)
        assert all(not unsafe.allowed(r, both) for r in ledger)
    # Missing manifest member still referenced by the ledger. Do not infer "all done".
    incomplete = guard.Handback([table()], [*ledger, grant(sibling, level)])
    assert all(not incomplete.allowed(r, both) for r in ledger)


def test_no_vacuous_installer_readiness_or_stale_reopen():
    ready = installer(status="HANDBACK_READY")
    assert not guard.Handback([], [ready]).allowed(ready, {"c.s.t"})
    assert not guard.Handback([table(state="VALIDATED")], [ready]).allowed(ready, {"c.s.t"})
    assert guard.Handback([table()], [ready]).allowed(ready, {"c.s.t"})


@pytest.mark.parametrize("bad", [dict(prior_held=None), dict(prior_held=True), dict(added=None),
                                  dict(dry_run=None), dict(added=False), dict(status="FAILED")])
def test_no_uncertain_grant_or_installer_row_can_be_handed_back(bad):
    rows = [grant(**bad), installer(**bad)]
    h = guard.Handback([table()], rows)
    assert all(not h.allowed(r, {"c.s.t"}) for r in rows)


def test_only_cleaned_exact_table_can_surface_manual_lease():
    lr = lease()
    h = guard.Handback([table()], [lr])
    assert h.allowed(lr, {"c.s.t"})
    assert not h.allowed(lr, {"c.s.other"})
    assert not guard.Handback([table(state="ROLLED_BACK")], [lr]).allowed(lr, {"c.s.t"})
    assert not h.allowed(dict(lr, prior_owner="substitute"), {"c.s.t"})


def test_manual_lease_cannot_consume_last_handback_slot_before_installer():
    rows = [table("a.s.legacy"), table()]
    h = guard.Handback(rows, [lease("a.s.legacy"), installer()])
    assert h.capped_scope("", 1, []) == {"c.s.t"}


def test_single_cap_covers_vacuum_grants_leases_and_installer_dependencies():
    rows = [table("c.s.a", "VALIDATED"), table("c.s.b"), table("c.s.c"), table("d.s.d")]
    rights = [grant("c.s.b"), lease("c.s.c"), installer()]
    h = guard.Handback(rows, rights)
    assert h.capped_scope("", 1, ["c.s.a"]) == {"c.s.a"}
    assert h.capped_scope("c.s.c", 10, []) == {"c.s.c"}
    scope = h.capped_scope("", 2, ["c.s.a"])
    assert len(scope) == 2 and "c.s.a" in scope and "d.s.d" not in scope
    assert not h.allowed(rights[2], scope)
    with pytest.raises(ValueError):
        h.capped_scope("missing.schema.table", 1, [])
    with pytest.raises(ValueError):
        h.capped_scope("", 0, [])


def test_duplicate_or_malformed_evidence_cannot_be_projected_away():
    for rows, ledger in [([table(), table()], []), ([table()], [grant(), grant()]),
                         ([table(schema="other")], []), ([table()], [dict(grant(), ledger_key=None)])]:
        with pytest.raises(ValueError):
            guard.Handback(rows, ledger)
