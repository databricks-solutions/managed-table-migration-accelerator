"""H5: only the verified delta of this exact conversion may be reversed."""

import json
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest

from migration import actions as ax, audit, executor as ex, lifecycle as lc, optimization as opt


FN = "c.s.t"
PROOF = dict(conversion_cycle_id="cycle", uc_table_id="table", operation_id="convert:1")
PRE = dict(source="live", partition_columns=[], clustering_columns=["region"], cluster_by_auto=False)
POST = dict(PRE, cluster_by_auto=True)
OFF = dict(source="live", po_setting="DISABLE", po_enabled=False)
ON = dict(source="live", po_setting="ENABLE", po_enabled=True)


def _pair(kind, before=None, after=None):
    po = kind == opt.REVERSE_PO
    pre = before or (OFF if po else PRE)
    post = after or (ON if po else POST)
    data = dict(**PROOF, full_name=FN, phase="STARTED", from_state=json.dumps(pre),
                action=audit.ACTION_ENABLE_PREDICTIVE_OPTIMIZATION if po else audit.ACTION_ENABLE_AUTO_LIQUID,
                sql_command=opt.build_enable_po_sql(FN) if po else opt.build_enable_auto_liquid_sql(FN))
    data["operation_id"] = "optimize:1"
    return [data, dict(data, phase="SUCCESS", to_state=json.dumps(dict(post, verified=True)))]


@pytest.mark.parametrize("kind", [opt.REVERSE_PO, opt.REVERSE_AUTO_LIQUID])
def test_exact_cycle_beats_created_at_and_plan_membership(kind):
    old = [dict(row, conversion_cycle_id="previous", created_at="2099", wave_id="w") for row in _pair(kind)]
    assert opt.finalize_facts(old, {FN: PROOF}) == {}
    current = [dict(row, created_at="1999", wave_id="new") for row in _pair(kind)]
    facts = opt.finalize_facts([*old, *current, dict(current[0], phase="SKIPPED")], {FN: PROOF})
    assert facts[FN][kind]["before"] == (OFF if kind == opt.REVERSE_PO else PRE)
    assert facts[FN][kind]["after"] == (ON if kind == opt.REVERSE_PO else POST)


@pytest.mark.parametrize("kind", [opt.REVERSE_PO, opt.REVERSE_AUTO_LIQUID])
@pytest.mark.parametrize("defect", [
    "legacy", "wrong_table", "unpaired", "unfinished", "failed", "two_changes", "unverified", "string_true",
    "bad_json", "intent_mismatch", "blank_operation", "wrong_sql", "mixed", "not_a_change",
])
def test_no_automatic_adoption_or_ambiguous_terminal_evidence(kind, defect):
    rows = _pair(kind)
    first, last = rows
    if defect == "legacy":
        rows = [dict(last, conversion_cycle_id=None, detail="verified=True")]
    elif defect == "wrong_table":
        rows = [dict(r, uc_table_id="replaced") for r in rows]
    elif defect == "unpaired":
        rows = [last]
    elif defect == "unfinished":
        rows = [first]
    elif defect == "failed":
        last["phase"] = "FAILED"
    elif defect == "two_changes":
        rows += [dict(r, operation_id="optimize:2") for r in _pair(kind)]
    elif defect in ("unverified", "string_true"):
        last.update(detail="verified=True", to_state=json.dumps(dict(
            json.loads(last["to_state"]), verified=False if defect == "unverified" else "true")))
    elif defect == "bad_json":
        last["to_state"] = "{"
    elif defect == "intent_mismatch":
        first["operation_id"] = "optimize:2"
    elif defect == "blank_operation":
        first["operation_id"] = last["operation_id"] = None
    elif defect == "wrong_sql":
        first["sql_command"] = last["sql_command"] = opt.build_enable_po_sql("c.s.other")
    elif defect == "mixed":
        first["from_state"] = last["from_state"] = json.dumps(dict(json.loads(last["from_state"]), source="mixed"))
    elif defect == "not_a_change":
        first["from_state"] = last["from_state"] = json.dumps(ON if kind == opt.REVERSE_PO else POST)
    facts = opt.finalize_facts(rows, {FN: PROOF})
    assert facts[FN][kind]["inspection"]


@pytest.mark.parametrize("live", [
    None, dict(POST, clustering_columns=None), dict(POST, cluster_by_auto=None),
    dict(POST, clustering_columns=["owner_key"]), dict(POST, partition_columns=["owner_partition"]),
    dict(POST, cluster_by_auto=False, clustering_columns=["owner_key"]), dict(POST, cluster_by_auto=1),
])
def test_unread_or_unrelated_live_layout_is_never_overwritten(live):
    facts = opt.finalize_facts(_pair(opt.REVERSE_AUTO_LIQUID), {FN: PROOF})
    row = dict(facts[FN], full_name=FN, layout_live=live)
    ops, manual, skipped = opt.plan_reverse_auto_liquid([row], reconcile=True)
    assert not ops and not skipped and len(manual) == 1
    assert manual[0]["statement"] is None


@pytest.mark.parametrize("live", [None, dict(ON, po_setting="INHERIT"), dict(ON, po_enabled=1)])
def test_inherited_on_is_not_our_table_override(live):
    facts = opt.finalize_facts(_pair(opt.REVERSE_PO), {FN: PROOF})
    row = dict(facts[FN], full_name=FN, po_live=live)
    ops, manual, skipped = opt.plan_reverse_po([row], reconcile=True)
    assert not ops and not skipped and len(manual) == 1
    assert manual[0]["statement"] is None


def test_live_po_requires_consistent_raw_setting_effective_flag_and_identity():
    table = NS(table_id="table", full_name=FN, enable_predictive_optimization=NS(value="ENABLE"),
               effective_predictive_optimization_flag=NS(value=NS(value="ENABLE")))
    ws = NS(tables=NS(get=Mock(return_value=table)))
    assert opt.read_table_po(ws, FN, PROOF) == ON
    table.enable_predictive_optimization = "DISABLE"
    assert opt.read_table_po(ws, FN, PROOF) is None
    table.enable_predictive_optimization = "INHERIT"
    assert opt.read_table_po(ws, FN, PROOF) == dict(ON, po_setting="INHERIT")
    table.table_id = "replaced"
    assert opt.read_table_po(ws, FN, PROOF) is None
    ws.tables.get.side_effect = PermissionError("unavailable")
    assert opt.read_table_po(ws, FN, PROOF) is None


class _Row(dict):
    def asDict(self):
        return dict(self)


def _reverse(monkeypatch, kind, states, *, rows=None, proofs=None, identity_error=None):
    """Execute only the actual finalize cell. All platform reads and writes are local doubles."""
    ns = dict(globals(), claim=Mock(operation_id="rollback:1"), _rollback_operation="rollback:1",
              _ok_rows=[dict(full_name=FN, catalog="c", schema="s", **PROOF)], _successful={FN: ("c", "s")},
              _verify_rollback_scope=Mock(), RECONCILE_FINALIZE=True, OPERATOR="operator", REASON="restore",
              MANIFEST_CATALOG="control", MANIFEST_SCHEMA="m", _now=Mock(), _reverse_plan={},
              _rollback_audit=lambda **kw: kw, F=Mock(), spark=Mock(), audit_fqn="audit", TM=Mock())
    ns["cycles"] = Mock()
    ns["cycles"].read_cycles.return_value = {FN: PROOF} if proofs is None else proofs
    ns["cycles"].require_live.side_effect = identity_error
    frame = ns["spark"].table.return_value
    frame.where.return_value = frame.select.return_value = frame
    frame.collect.return_value = [_Row(r) for r in (_pair(kind) if rows is None else rows)]
    ns["audits"] = []
    monkeypatch.setattr(audit, "append_audit_rows", lambda *args: ns["audits"].extend(args[-1]))
    monkeypatch.setattr(ex, "workspace_client", Mock(return_value=object()))
    monkeypatch.setattr(ax, "mark_obsolete", Mock())
    monkeypatch.setattr(opt, "read_table_po", Mock(side_effect=states if kind == opt.REVERSE_PO else []))
    monkeypatch.setattr(ex, "read_layout_for_table", Mock(side_effect=states if kind == opt.REVERSE_AUTO_LIQUID else []))
    source = (Path(__file__).parents[2] / "notebooks/06_rollback.py").read_text()
    cell = source.split("# MAGIC ## Reconcile finalize", 1)[1].split("# COMMAND ----------")[1]
    try:
        exec(cell, ns)
    except opt.FinalizeInspection as err:
        ns["inspection"] = err
    return ns


@pytest.mark.parametrize("kind,live,prior,sql", [
    (opt.REVERSE_PO, ON, OFF, "DISABLE PREDICTIVE OPTIMIZATION;"),
    (opt.REVERSE_AUTO_LIQUID, POST, PRE, "CLUSTER BY (`region`);"),
])
def test_reversal_rechecks_live_before_dispatch_and_audits_only_verified_effects(monkeypatch, kind, live, prior, sql):
    ns = _reverse(monkeypatch, kind, [live, live, prior])
    assert "inspection" not in ns
    ns["spark"].sql.assert_called_once_with(f"ALTER TABLE {FN} {sql}")
    assert [r["phase"] for r in ns["audits"]] == ["STARTED", "SUCCESS"]
    assert all(r["conversion_cycle_id"] == "cycle" and r["uc_table_id"] == "table" for r in ns["audits"])
    assert ns["cycles"].require_live.call_args.args[-1] == "EXTERNAL"
    ax.mark_obsolete.assert_called_once()


@pytest.mark.parametrize("kind,states", [
    (opt.REVERSE_PO, [ON, dict(ON, po_setting="INHERIT")]),
    (opt.REVERSE_AUTO_LIQUID, [POST, dict(POST, clustering_columns=["other"])]),
    (opt.REVERSE_AUTO_LIQUID, [dict(POST, clustering_columns=["other"])]),
])
def test_reversal_refuses_drift_including_between_intent_and_dispatch(monkeypatch, kind, states):
    ns = _reverse(monkeypatch, kind, states)
    assert "inspection" in ns
    ns["spark"].sql.assert_not_called()
    ax.mark_obsolete.assert_not_called()
    assert ns["audits"][-1]["error_class"] == "FINALIZE_INSPECTION_REQUIRED"


@pytest.mark.parametrize("kind,live", [(opt.REVERSE_PO, ON), (opt.REVERSE_AUTO_LIQUID, POST)])
def test_unverified_reverse_never_succeeds_or_closes_actions(monkeypatch, kind, live):
    ns = _reverse(monkeypatch, kind, [live, live, None])
    assert "inspection" in ns
    assert [r["phase"] for r in ns["audits"]] == ["STARTED", "FAILED"]
    ax.mark_obsolete.assert_not_called()


@pytest.mark.parametrize("prior,kind", [(OFF, opt.REVERSE_PO), (PRE, opt.REVERSE_AUTO_LIQUID)])
def test_already_restored_and_other_cycle_are_noops(monkeypatch, prior, kind):
    for rows in (_pair(kind), [dict(row, conversion_cycle_id="previous") for row in _pair(kind)]):
        ns = _reverse(monkeypatch, kind, [prior], rows=rows)
        assert "inspection" not in ns
        ns["spark"].sql.assert_not_called()
        ax.mark_obsolete.assert_not_called()


@pytest.mark.parametrize("kind,live,prior,sql", [
    (opt.REVERSE_PO, ON, OFF, opt.build_disable_po_sql(FN)),
    (opt.REVERSE_AUTO_LIQUID, POST, PRE, opt.build_cluster_by_columns_sql(FN, ["region"])),
])
@pytest.mark.parametrize("phase", ["STARTED", "FAILED", "SUCCESS"])
def test_recovery_cannot_reapply_a_prior_reversal_after_operator_change(monkeypatch, kind, live, prior, sql, phase):
    # Recovery sees the 08c layout again. A previous reversal may already have
    # landed and been deliberately undone by someone else; do not replay it.
    reversal = dict(PROOF, full_name=FN, operation_id="rollback:prior", action="ROLLBACK",
                    phase=phase, sql_command=sql)
    rows = [*_pair(kind), reversal]
    ns = _reverse(monkeypatch, kind, [live, live, prior], rows=rows)
    assert "inspection" in ns
    ns["spark"].sql.assert_not_called()
    restored = _reverse(monkeypatch, kind, [prior], rows=rows)
    assert "inspection" not in restored
    restored["spark"].sql.assert_not_called()


@pytest.mark.parametrize("options", [
    {"proofs": {}}, {"proofs": {FN: dict(PROOF, conversion_cycle_id="different")}},
    {"identity_error": ValueError("replacement")},
])
def test_uncertain_identity_never_dispatches(monkeypatch, options):
    ns = _reverse(monkeypatch, opt.REVERSE_PO, [ON, ON], **options)
    assert "inspection" in ns
    ns["spark"].sql.assert_not_called()
    ax.mark_obsolete.assert_not_called()
