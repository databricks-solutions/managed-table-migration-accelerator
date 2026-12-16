"""The dry run never re-verdicts a table that is already past it (no Spark).

Without the guard, a dry run over a schema holding converted tables MERGEd them back to DRY_RUN_OK
(fevm e2e_real_silver: 15 VALIDATED tables at risk, found 2026-12-01), and could reset an interrupted
CONVERTING table that 04_convert resumes.
"""
import os
import re
import sys
from pathlib import Path

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from migration import audit  # noqa: E402
from migration import eligibility as elig  # noqa: E402
from migration import progress  # noqa: E402

NOTEBOOK = Path(__file__).resolve().parents[2] / "notebooks" / "03_dry_run.py"

ALLOWED = {"DISCOVERED", "ASSESSED", "ELIGIBLE", "BLOCKED", "DRY_RUN_OK", "ROLLED_BACK"}
REFUSED = {"CONVERTING", "CONVERTED", "VALIDATED", "CLEANED", "ROLLING_BACK", "CONVERTED_EXTERNAL", "DROPPED"}


@pytest.mark.parametrize("state", sorted(ALLOWED))
def test_states_before_the_convert_are_restated(state):
    assert elig.dry_run_may_restate(state)
    assert elig.dry_run_may_restate(state.lower())


@pytest.mark.parametrize("state", sorted(REFUSED))
def test_states_past_the_dry_run_are_skipped(state):
    assert not elig.dry_run_may_restate(state)


@pytest.mark.parametrize("state", [None, "", "  "])
def test_a_row_with_no_state_is_restated(state):
    assert elig.dry_run_may_restate(state)


def test_every_manifest_state_is_classified():
    states = {v for k, v in vars(audit).items() if k.startswith("STATE_") and isinstance(v, str)}
    assert states == ALLOWED | REFUSED, "a new STATE_* needs a dry-run decision"
    assert elig.DRY_RUN_RESTATE_STATES == frozenset(ALLOWED)


def test_every_migrated_state_is_refused():
    migrated = set(re.findall(r"'([A-Z_]+)'", progress.MIGRATED_STATES))
    assert migrated and migrated <= REFUSED


def test_notebook_filters_before_any_check_or_write():
    src = NOTEBOOK.read_text()
    guard = src.index("elig.dry_run_may_restate(")
    assert src.index("_eligible_rows = candidates_df.collect()") < guard < src.index("lc.claim(")
    assert src.index("lc.claim(") < src.index("op.verify()") < src.index("authz.refresh_authority(")
    assert src.index("authz.refresh_authority(") < src.index("for r in candidates:") < src.index("cp.publish(")
    assert "mf.merge_manifest_columns(" not in src
    assert '"skipped": tm.size(skipped_by_state)' in src
