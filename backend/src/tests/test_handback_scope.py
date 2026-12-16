"""H5: shared access belongs to the entire securable, not just the rows in a wave."""

import json
import sqlite3

import pytest

from migration import ownership as own
from migration import cleanup_guard as cg
from migration import provision as pv
from migration import provision_io as pio


def member(fn="c.s.a", state="CLEANED", **changes):
    c, s, t = fn.split(".")
    return dict({"catalog": c, "schema": s, "table_name": t, "full_name": fn, "state": state,
                 "operation_id": None}, **changes)


def counted(rows):
    return [{**r, "scope_rows": str(len(rows))} for r in rows]


def grant(fn="c.s.a", level="SCHEMA", **changes):
    name, privilege = {"TABLE": (fn, "SELECT"), "SCHEMA": ("c.s", "USE SCHEMA"),
                       "CATALOG": ("c", "USE CATALOG")}[level]
    op = {**member(fn), "op_kind": "GRANT", "scope": "TABLE", "securable_type": level,
          "securable_name": name, "privilege": privilege, "grantee": "jobs"}
    op["ledger_key"] = own.grant_ledger_key(fn, op)
    row = own.build_ownership_ledger_row(op, status="GRANTED", dry_run=False, added=True, prior_held=False)
    return {**row, **changes}


def installer(name="c.s", **changes):
    line = {"set": "Change", "securable_type": "SCHEMA" if "." in name else "CATALOG",
            "securable": name, "privilege": "MANAGE", "grantee": "jobs"}
    row = pv.ledger_row(line, installer="person", door="cli", pid="p", now=None, added=True, prior_held=False)
    return {**row, "status": "HANDBACK_READY", **changes}


@pytest.mark.parametrize("bad", [
    {}, {"c.s": {}}, {"c.s": {"CLEANED": 0}}, {"c.s": {"ROLLED_BACK": -1}},
    {"c.s": {"CLEANED": True}}, {"c.s": {"BLOCKED": 1}}, {"c.s": {"": 1}},
    {"c.s": {"UNRECOGNIZED": 1}}, {"c.s": {"DRY_RUN_OK": 1}}, {"c.s": {"DISCOVERED": 1}},
    {"c.s": {"CLEANED": 1, "ROLLING_BACK": 1}}, {"other.s": {"CLEANED": 1}},
])
def test_no_shortcut_for_ready_named_or_uninstall(bad):
    r = installer()
    assert not pv.handback_ready_keys([{**r, "status": "GRANTED"}], bad)
    for scopes in ([], ["c.s"], ["c.*"]):
        plan = pv.handback_plan([r], bad, scopes)
        assert not plan["revokes"] and plan["refused"]
    plan = pv.uninstall_plan([], [r], bad, installer="person")
    assert plan["refused"] and not plan["revokes"]


@pytest.mark.parametrize("changes", [
    {"prior_held": None}, {"dry_run": None}, {"prior_held": True}, {"added": "false"},
    {"ledger_key": "INSTALL|invalid"}, {"privilege": "SELECT"}, {"securable_type": "TABLE"},
    {"scope": "CATALOG"}, {"catalog": "other"}, {"grantee": ""}, {"op_kind": "LEASE"},
])
def test_only_exact_added_installer_grants(changes):
    r = installer(**changes)
    states = {"c.s": {"CLEANED": 1}}
    assert not pv.handback_ready_keys([{**r, "status": "GRANTED"}], states)
    assert not pv.handback_plan([r], states, ["c.*"])["revokes"]
    assert not pv.uninstall_plan([], [r], states, installer="person")["revokes"]


@pytest.mark.parametrize("rows", [
    [], [member(), member()], [member(), member("C.S.A")],
    [member(), member("c.s.b", operation_id="active")], [member(operation_id="")],
    [member(schema="elsewhere")], [member(table_name="")], [member(state=None)],
    [member(), member("c.s.b", "BLOCKED")], [member(), member("c.s.b", "CONVERTING")],
    [{k: v for k, v in member().items() if k != "operation_id"}],
])
def test_missing_ambiguous_or_claimed_members_hold_every_door(rows):
    states = pv.schema_states(counted(rows))
    assert not pv.handback_plan([installer()], states)["revokes"]
    assert not pv.handback_ready_keys([installer(status="GRANTED")], states)
    assert pv.uninstall_plan([], [installer()], states, installer="person")["refused"]
    assert not own.revoke_plan([grant()], counted(rows))["revokes"]


def test_terminal_names_or_truncated_rows_cannot_authorize_a_shared_grant():
    for evidence in ({"c.s.a"}, counted([member(), member("c.s.b", "BLOCKED")])[:1]):
        assert not own.revoke_plan([grant()], evidence)["revokes"]


def test_sql_preserves_orphaned_claims_and_07_checks_actual_scope():
    with sqlite3.connect(":memory:") as db:
        db.row_factory = sqlite3.Row
        db.execute("CREATE TABLE table_manifest(catalog, schema, table_name, full_name, state, operation_id)")
        db.execute("CREATE TABLE ownership_ledger(catalog, schema, table_name, full_name, scope, status)")
        db.execute("INSERT INTO table_manifest VALUES ('c', 's', 'a', 'c.s.a', 'CLEANED', NULL)")
        db.execute("INSERT INTO ownership_ledger VALUES ('c', 's', 'b', 'c.s.b', 'TABLE', 'LEASED')")
        stmt = pv.manifest_states_sql("ctl", "m").replace("ctl.m.", "")
        rows = [dict(r) for r in db.execute(stmt)]
        assert not pv.handback_plan([installer()], pv.schema_states(rows))["revokes"]
        assert not own.revoke_plan([grant()], rows)["revokes"]
        # Multiple rights for that same missing member must not invalidate unrelated scopes.
        db.execute("INSERT INTO ownership_ledger VALUES ('c', 's', 'b', 'c.s.b', 'TABLE', 'GRANTED')")
        rows = [dict(r) for r in db.execute(stmt)]
        assert pv.schema_states(rows) == {"c.s": {"CLEANED": 1, "UNKNOWN": 1}}
        assert [r["privilege"] for r in own.revoke_plan([grant(level="TABLE")], rows)["revokes"]] == ["SELECT"]
        db.execute("INSERT INTO table_manifest VALUES ('c', 's', 'b', 'c.s.b', 'ROLLED_BACK', NULL)")
        rows = [dict(r) for r in db.execute(stmt)]
        h = cg.Handback(rows, [grant(), installer()])
        plan = own.revoke_plan([grant()], h.tables.values())
        (candidate,) = plan["revokes"]
        assert not h.allows_revoke(candidate, {"c.s.a"})
        assert h.allows_revoke(candidate, set(h.tables))
        assert pv.handback_plan([installer()], pv.schema_states(rows))["revokes"]
        db.execute("INSERT INTO ownership_ledger VALUES ('c', 's', 'missing', 'c.s.a', 'TABLE', 'GRANTED')")
        rows = [dict(r) for r in db.execute(stmt)]
        assert not pv.handback_plan([installer()], pv.schema_states(rows))["revokes"]


def test_shared_grants_consider_unrecorded_siblings_only_on_the_same_securable():
    rows = [grant(level=l) for l in ("CATALOG", "TABLE", "SCHEMA")]
    for sibling, expected in [
        (member("c.s.b", "BLOCKED"), ["SELECT"]),
        (member("c.t.b", "VALIDATED"), ["SELECT", "USE SCHEMA"]),
        (member("other.s.b", "CONVERTING"), ["SELECT", "USE SCHEMA", "USE CATALOG"]),
        (member("c.s.b", "ROLLED_BACK"), ["SELECT", "USE SCHEMA", "USE CATALOG"]),
    ]:
        plan = own.revoke_plan(rows, counted([member(), sibling]))
        assert [r["privilege"] for r in plan["revokes"]] == expected
        assert len(plan["held_back"]) == len(rows) - len(expected)


@pytest.mark.parametrize("conflict", [
    grant("c.s.b"), grant(), grant("c.s.b", added=False, prior_held=True),
    grant("c.s.b", prior_held=None), grant("c.s.b", dry_run=None),
    grant("c.s.b", ledger_key="GRANT|wrong"), grant("c.t.a"),
])
def test_missing_or_conflicting_grant_member_fails_closed(conflict):
    rows = [member()] if conflict == grant("c.s.b") else [member(), member("c.s.b"), member("c.t.a")]
    assert not own.revoke_plan([grant(), conflict], counted(rows))["revokes"]


def test_unknown_prior_keeps_the_restore_action_open_after_partial_revoke():
    table = grant(level="TABLE")
    revoked = [table["ledger_key"]]
    assert not own.restore_actions_to_close([table, grant(prior_held=None)], revoked)
    assert own.restore_actions_to_close([table, grant(added=False, prior_held=True)], revoked)


def test_parent_waits_for_a_schema_known_only_to_the_install_ledger():
    rows = [installer("c", status="GRANTED"), installer("c.missing", status="GRANTED")]
    states = {"c.s": {"CLEANED": 1}}
    assert not pv.handback_ready_keys(rows, states)
    assert not pv.handback_plan(rows, states, ["c.*"])["revokes"]
    assert pv.uninstall_plan([], rows, states, installer="person")["refused"]


def test_conflicting_installer_identity_or_stale_reopen_key_cannot_publish():
    r = installer()
    conflict = installer(ledger_key="INSTALL|broken", prior_held=True)
    assert not pv.handback_plan([r, conflict], {"c.s": {"CLEANED": 1}})["revokes"]
    assert not pv.handback_reopen_keys([r], [r["ledger_key"]], {"c.s": {"UNKNOWN": 1}})


def test_installer_sql_retains_ambiguous_peers_for_the_planner():
    with sqlite3.connect(":memory:") as db:
        db.execute("CREATE TABLE ownership_ledger(ledger_key, dry_run)")
        db.executemany("INSERT INTO ownership_ledger VALUES (?, ?)", [
            ("INSTALL|one", False), ("INSTALL|two", None), ("install|one", False),
            ("INSTALL|dry", True), ("GRANT|table", False)])
        result = db.execute(pv.installer_ledger_sql("ctl", "m").replace("ctl.m.", ""))
        assert {r[0] for r in result} == {"INSTALL|one", "INSTALL|two", "install|one"}


def test_stored_scope_case_collision_cannot_authorize_handback():
    states = pv.schema_states(counted([member()]), ["c.s", "C.S"])
    assert not pv.handback_plan([installer()], states)["revokes"]


def test_legacy_lease_requires_single_cleaned_unclaimed_member_and_live_owner():
    lease = {**member(), "op_kind": "LEASE", "scope": "TABLE", "status": "LEASED", "dry_run": False,
             "ledger_key": "OWNERSHIP|c.s.a", "prior_owner": "original", "new_owner": "jobs"}
    for manifest, leases, live in [
        ([], [lease], "jobs"), ([member(), member()], [lease], "jobs"),
        ([member(state="ROLLED_BACK")], [lease], "jobs"),
        ([member(operation_id="op")], [lease], "jobs"), ([member()], [lease, lease], "jobs"),
        ([member()], [{**lease, "prior_owner": " "}], "jobs"), ([member()], [lease], None),
        ([member()], [lease], "unrelated"), ([member()], [{**lease, "new_owner": None}], "jobs"),
    ]:
        assert not own.legacy_restore_allowed(leases[0], leases, counted(manifest), live)
    assert own.legacy_restore_allowed(lease, [lease], counted([member()]), "JOBS")


def test_uninstall_does_not_resurrect_a_change_grant_from_audit():
    r = installer(added=False, prior_held=True)
    line = {"set": "Change", "securable_type": "SCHEMA", "securable": "c.s",
            "privilege": "MANAGE", "grantee": "jobs", "added": True, "prior_held": False}
    a = {"action": "INSTALL_GRANT", "phase": "SUCCESS", "created_at": "2026-01-01 10:00:00",
         "detail": json.dumps(line)}
    states = {"c.s": {"CLEANED": 1}}
    for ledger in ([], [r], [installer(status="REVOKED")], [installer(), installer()]):
        assert not pv.uninstall_plan([a], ledger, states, installer="person")["revokes"]
    for changes in ({"prior_held": None}, {"prior_held": True}, {"added": "false"}):
        audit = [{**a, "detail": json.dumps({**line, "set": "Read", "privilege": "SELECT", **changes})}]
        assert not pv.uninstall_plan(audit, [], states, installer="person")["revokes"]


class Records:
    def __init__(self):
        self.ledger = counted([installer()])
        self.manifest = counted([member()])
        self.scopes = counted([{"scope": "c.s"}])
        self.audit = []
        self.calls = []
        self.fail = None

    def __call__(self, s):
        self.calls.append(s)
        if s.startswith("SELECT"):
            if self.fail and self.fail in s:
                raise RuntimeError("read denied")
            for name, rows in (("table_manifest", self.manifest), ("ownership_ledger", self.ledger),
                               ("migration_scope", self.scopes), ("action, phase, detail", self.audit)):
                if name in s:
                    return rows
        return []

    def prep(self):
        return {"records": pio.read_records(self, "ctl", "m"), "context": {"user": "person"}}


@pytest.mark.parametrize("failure", ["table_manifest", "ownership_ledger", "migration_scope", "action, phase, detail"])
def test_record_read_failure_disables_uninstall_and_handback(failure):
    sql = Records()
    sql.fail = failure
    prep = sql.prep()
    assert pio.uninstall_prepare(prep)["refused"]
    assert not pio.handback_prepare(prep, {})["revokes"]


def test_installer_cannot_ignore_known_missing_schema_or_partial_membership():
    sql = Records()
    sql.ledger = counted([installer("c")])
    sql.scopes = counted([{"scope": "c.s"}, {"scope": "c.t"}])
    assert not pio.handback_prepare(sql.prep(), {})["revokes"]
    assert pio.uninstall_prepare(sql.prep())["refused"]
    sql.scopes = counted([{"scope": "c.s"}])
    sql.manifest[0]["scope_rows"] = "2"
    assert not pio.handback_prepare(sql.prep(), {})["revokes"]
    assert pio.uninstall_prepare(sql.prep())["refused"]


@pytest.mark.parametrize("action,prior", [("INSTALL_REVOKE", False), ("INSTALL_GRANT", None),
                                           ("INSTALL_GRANT", True)])
def test_older_installer_ledger_cannot_override_conflicting_audit(action, prior):
    sql = Records()
    detail = dict(set="Change", grantee="jobs", securable="c.s", securable_type="SCHEMA",
                  privilege="MANAGE", added=True, prior_held=prior)
    sql.audit = counted([dict(action=action, phase="SUCCESS", detail=json.dumps(detail),
                              created_at="2026-01-01 00:00:00")])
    assert not pio.handback_prepare(sql.prep(), {})["revokes"]
    assert pio.uninstall_prepare(sql.prep())["refused"]


def test_unknown_prior_does_not_turn_into_added_rights_on_the_ledger():
    sql = Records()
    line = dict(set="Change", grantee="jobs", securable="c.s", securable_type="SCHEMA",
                privilege="MANAGE", outcome="granted", added=True, prior_held=None)
    pio.record_ledger(sql, catalog="ctl", schema="m", results=[line], operator="person", door="cli", pid="p")
    assert "CAST(NULL AS BOOLEAN) AS prior_held, false AS added" in sql.calls[-1]


def test_no_revoke_under_a_different_installer_permission_set():
    sql = Records()
    detail = dict(set="Read", grantee="jobs", securable="c.s", securable_type="SCHEMA",
                  privilege="MODIFY", added=True, prior_held=False)
    sql.audit = counted([dict(action="INSTALL_GRANT", phase="SUCCESS", detail=json.dumps(detail),
                              created_at="2026-01-01 00:00:00")])
    assert pio.uninstall_prepare(sql.prep())["refused"]


@pytest.mark.parametrize("change", ["claimed", "denied", "prior", "duplicate", "unknown_prior"])
def test_revoke_rechecks_after_intent_without_closing_actions_on_refusal(change):
    sql = Records()
    plan = pio.handback_prepare(sql.prep(), {})
    assert len(plan["revokes"]) == 1

    def run(s):
        if s.startswith("INSERT") and "'STARTED'" in s:
            if change == "claimed":
                sql.manifest[0]["operation_id"] = "other"
            elif change == "denied":
                sql.fail = "table_manifest"
            elif change == "duplicate":
                sql.ledger = counted([installer(), installer()])
            else:
                sql.ledger[0]["prior_held"] = True if change == "prior" else "unknown"
        return sql(s)

    out = pio.revoke_items(run, plan["revokes"], catalog="ctl", schema="m", door="cli",
                           pid=plan["plan_id"], operator="person")
    assert out[0]["outcome"] == "not_run"
    assert any("'FAILED'" in s for s in sql.calls)
    assert not any(s.startswith(("REVOKE", "UPDATE")) for s in sql.calls)


@pytest.mark.parametrize("action", [pv.ACTION_UNINSTALL, pv.ACTION_REVOKE_CONVERT])
def test_new_claim_between_revokes_preserves_the_parent_grant(action):
    sql = Records()
    sql.ledger = counted([installer(), installer("c")])
    prep = sql.prep()
    plan = pio.uninstall_prepare(prep) if action == pv.ACTION_UNINSTALL else pio.handback_prepare(prep, {})
    assert [i["securable"] for i in plan["revokes"]] == ["c.s", "c"]

    def run(s):
        if s.startswith("UPDATE ctl.m.ownership_ledger"):
            sql.ledger[0]["status"] = "REVOKED"
            sql.manifest[0]["operation_id"] = "other"
        return sql(s)

    results = pio.revoke_items(run, plan["revokes"], catalog="ctl", schema="m", door="cli",
                               pid=plan["plan_id"], operator="person", action=action)
    assert [r["outcome"] for r in results] == ["revoked", "not_run"]
    assert [s for s in sql.calls if s.startswith("REVOKE")] == [plan["revokes"][0]["statement"]]
