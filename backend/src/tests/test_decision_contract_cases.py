"""Shared D01–D04 contracts against estate and focused recommendation publication."""

import json
from pathlib import Path

import pytest

from migration import conductor as cd, focus as fx
from .test_conductor_decisions import wave


@pytest.mark.parametrize("case_id", ["D01", "D02", "D03", "D04"])
def test_decision_contract(case_id):
    cases = json.loads((Path(__file__).parent / "fixtures/hardening_cases.json").read_text())
    [case] = [item for item in cases if item["id"] == case_id]
    inputs = dict(case["inputs"])
    held = inputs.pop("held", 0)
    rows = [wave(**inputs)]
    counts = dict(discovered_tables=rows[0]["total_tables"] + held, ineligible_tables=held)
    estate = dict(fx.scope_estate(rows, **counts), evidence_complete=True)
    scopes = fx.resolve_scoped_steps(rows, has_plan=True, extras={"c.s": counts}, evidence_complete=True)
    pick = fx.resolve_with_pins(estate, rows, [], has_plan=True, scoped=scopes)
    estate.update(pick)
    kind, selected = pick["kind"], pick["wave"]
    publication = dict(as_of="T", snapshot_id="snapshot", plan_run_id="p")
    row = cd.build_next_action_row(
        **publication, estate=estate, next_step_kind=kind, next_wave=selected, implications={},
        blockers=cd.collect_blockers(rows), prev_summary="",
        directive=cd.build_directive(estate, kind, selected, {}, cd.collect_blockers(rows)),
        exact_command=cd.build_exact_command(dict(kind=kind, target_schema="c.s", plan_run_id="p", wave_id="w")))
    [focused] = fx.build_scoped_rows(scopes, rows, **publication)
    for result in (row, focused):
        assert result["disposition"] == case["decision"] == "REVIEW"
        assert case["reason"] in json.loads(result["remaining_reasons"])
        assert result["plan_finished"] is (case_id == "D03")
        assert result["evidence_complete"] and result["next_step_kind"] == cd.STEP_BLOCKED
        assert not result["next_job_alias"] and not result["exact_command"]
