"""The contract docs agree with the code they describe. No Spark, no network."""
import json
import os
import re
import sys
from hashlib import sha256
from pathlib import Path

import pytest
import yaml

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from migration import actions, audit, authority, conductor, executor, focus, manifest, optimization, ownership, resource_claims  # noqa: E402
from migration import bulk_decisions, operation_receipts, parallelism  # noqa: E402

ROOT = Path(__file__).resolve().parents[3]
JOBS_MD = (ROOT / "backend/docs/contracts/jobs.md").read_text()
JOB_API_MD = (ROOT / "backend/docs/integration/job-api.md").read_text()
CONTRACT_MD = (ROOT / "backend/docs/contracts/control-tables.md").read_text()
INTEGRATION_MD = (ROOT / "backend/docs/integration/control-tables.md").read_text()
AGENTS_MD = (ROOT / "AGENTS.md").read_text()
RESOURCES = ROOT / "backend/resources"

CODE_COLUMNS = {
    "table_manifest": manifest.MANIFEST_COLUMN_NAMES,
    "migration_actions": actions.ACTION_COLUMN_NAMES,
    "migration_next_actions": conductor.NEXT_ACTIONS_COLUMN_NAMES,
    "migration_next_actions_by_scope": focus.BY_SCOPE_COLUMN_NAMES,
    "migration_focus_pins": focus.PIN_EVENT_COLUMN_NAMES,
    "audit_log": audit.AUDIT_COLUMN_NAMES,
    "operation_receipts": operation_receipts.RECEIPT_COLUMN_NAMES,
    "freeze_ledger": executor.LEDGER_COLUMN_NAMES,
    "migration_resource_claims": resource_claims.RESOURCE_CLAIM_COLUMN_NAMES,
    "ownership_ledger": ownership.LEDGER_COLUMN_NAMES,
    "convert_authority": authority.AUTHORITY_COLUMN_NAMES,
}


def _registry(obj: str) -> list[str]:
    """The jobs.md "Control-column registry" list for ``obj``."""
    m = re.search(rf"^- `{obj}\[\*\]`:\n\s+`([^`]+)`", JOBS_MD, re.M)
    assert m, f"no {obj}[*] entry in the jobs.md registry"
    return [c.strip() for c in m.group(1).split(",")]


def _contract_rows(obj: str) -> list[str]:
    """The column names control-tables.md documents for ``obj`` (one table row each)."""
    return re.findall(rf"^\| {obj} \| ([a-z0-9_]+) \|", CONTRACT_MD, re.M)


@pytest.mark.parametrize("obj", sorted(CODE_COLUMNS))
def test_jobs_registry_lists_every_code_column(obj):
    assert sorted(_registry(obj)) == sorted(CODE_COLUMNS[obj])


@pytest.mark.parametrize("obj", sorted(CODE_COLUMNS))
def test_control_tables_contract_documents_every_code_column(obj):
    rows = _contract_rows(obj)
    assert len(rows) == len(set(rows)), sorted({c for c in rows if rows.count(c) > 1})
    assert sorted(set(rows)) == sorted(CODE_COLUMNS[obj])


def test_jobs_registry_wave_status_matches_the_contract_rows():
    assert sorted(_registry("wave_status")) == sorted(_contract_rows("wave_status"))


def _projection_names(select_list: str) -> list[str]:
    """Output column names of a SELECT list (top-level commas; ``AS x`` or a bare name)."""
    parts, depth, cur = [], 0, ""
    for ch in select_list:
        depth += ch == "("
        depth -= ch == ")"
        if ch == "," and depth == 0:
            parts.append(cur)
            cur = ""
        else:
            cur += ch
    parts.append(cur)
    names = []
    for p in (x.strip() for x in parts if x.strip()):
        m = re.search(r"\bAS\s+([a-z0-9_]+)\s*$", p, re.S) or re.match(r"^([a-z0-9_]+)$", p)
        assert m, p
        names.append(m.group(1))
    return names


def test_wave_status_view_columns_match_the_contract_rows():
    from migration import progress  # noqa: PLC0415

    sql = progress.create_wave_status_view_sql("c", "s")
    select_list = sql.split("FROM with_actions")[0].rsplit("\nSELECT\n", 1)[1]
    assert sorted(_projection_names(select_list)) == sorted(_contract_rows("wave_status"))


def test_bulk_decisions_projection_matches_both_contracts_and_reader():
    sql = bulk_decisions.create_bulk_decisions_view_sql("c", "s")
    projection = sql.rsplit("\nSELECT ", 1)[1].split("\nFROM waves w", 1)[0]
    columns = _projection_names(re.sub(r"\bw\.", "", projection))
    assert len(columns) == len(set(columns))
    assert columns == [name for _, name, _ in parallelism.BATCH_JOINED_COLUMNS]
    assert columns == _registry("bulk_decisions") == _contract_rows("bulk_decisions")


def test_open_freezes_expose_pending_evidence_in_both_registries():
    sql = executor.create_freeze_ledger_open_view_sql("c", "s")
    columns = _projection_names(sql.split("SELECT\n")[1].split("\nFROM ")[0])
    assert columns == _registry("freeze_ledger_open") == _contract_rows("freeze_ledger_open")
    for status in (executor.LEDGER_FREEZE_PENDING, executor.LEDGER_RESTORE_PENDING):
        assert status in sql and status in CONTRACT_MD and status in INTEGRATION_MD


def test_external_reader_readiness_view_columns_are_documented():
    from migration import compat  # noqa: PLC0415

    sql = compat.create_external_reader_readiness_view_sql("c", "s")
    view_cols = re.findall(r"\bAS ([a-z_]+)\b", sql.split(") r\n")[0].split("SELECT * FROM (")[1])
    documented = []
    for row in re.findall(r"^\| external_reader_readiness \| ([a-z0-9_ /]+) \|", CONTRACT_MD, re.M):
        documented += [c.strip() for c in row.split("/")]
    assert sorted(view_cols) == sorted(documented)


def test_next_step_kind_domain_matches_the_conductor():
    row = re.search(r"^\| migration_next_actions \| next_step_kind \|.*$", CONTRACT_MD, re.M).group(0)
    documented = {v.strip(" `") for v in re.search(r"Values: ([^.]+)\.", row).group(1).split(",")}
    code = {v for k, v in vars(conductor).items() if k.startswith("STEP_") and isinstance(v, str)}
    assert documented == code


def test_integration_audit_action_domain_lists_every_audit_action():
    row = re.search(r"^\| `action` \| STRING \|.*$", INTEGRATION_MD, re.M).group(0)
    documented = set(re.findall(r"`([A-Z_]+)`", row))
    code = {v for k, v in vars(audit).items() if k.startswith("ACTION_") and isinstance(v, str)}
    # The selectors and dispatch recheck emit these directly, outside audit.ACTION_*.
    code.update({"REVIEWED_SCOPE_MISMATCH", "WAVE_SELECTION_REFUSED", "BULK_SELECTION_REFUSED"})
    assert code <= documented, sorted(code - documented)


def test_convert_evidence_contract_distinguishes_conflicts_from_unavailable_history():
    from migration import convert  # noqa: PLC0415

    documented = set(re.findall(r"`([a-z_]+)`", CONTRACT_MD))
    assert convert.CONVERT_EVIDENCE_BLOCKERS <= documented
    audit_section = INTEGRATION_MD.split("## `audit_log`\n", 1)[1].split("\n## ", 1)[0]
    assert "`CONVERT/SKIPPED`" in audit_section
    for kind in ("compaction", "vacuum", "write"):
        assert f"`recent_{kind}_activity`" in audit_section
        assert f"`{kind}_history_unavailable`" in audit_section


def test_vacuum_confirmation_is_a_separate_operator_decision_not_a_logging_claim():
    assert "`confirm_vacuum_window`" in JOBS_MD.split("All Jobs API parameter values", 1)[0]
    for job in ("job_04_convert", "job_11_bulk_convert", "job_11e_bulk_cockpit"):
        section = JOBS_MD.split(f"**bundle_key:** `{job}`", 1)[1].split("\n## ", 1)[0]
        assert "`confirm_vacuum_window`" in section
    for doc in (CONTRACT_MD, INTEGRATION_MD):
        assert "`vacuum_window`" in doc
        assert "`NO_RECORDED_ACTIVITY`" in doc
        assert "`UNVERIFIED`" in doc


def test_reviewed_browser_launches_require_pins_and_independent_consent():
    section = JOBS_MD.split("### Reviewed conversion launches\n", 1)[1].split("\n### ", 1)[0]
    text = " ".join(section.split())
    assert "browser UI lacks" not in text
    assert "local browser sends the reviewed pins" in text
    for alias, pins in {
        "convert": {"wave_ids", "expected_plan_run_id", "expected_scope_digest"},
        "bulk_convert": {"plan_run_id", "batch_id", "expected_batch_digest"},
    }.items():
        row = section.split(f"- `{alias}`", 1)[1].splitlines()[0]
        assert set(re.findall(r"`(\w+)`", row)) == pins
    assert "independent operator confirmations" in text
    assert "`confirm_compaction_paused` and `confirm_vacuum_window`" in text
    assert "refuses legacy requests missing a pin or either confirmation" in text
    assert "Verify the deployed job graph" in text


def test_pinned_review_bounds_match_for_spark_and_server_not_ordinary_reads():
    section = CONTRACT_MD.split("### Reviewed conversion scope\n", 1)[1].split("\n### ", 1)[0]
    text = " ".join(section.split())
    assert "smaller limit" not in text
    assert "pinned review" in text and "Spark and the app server" in text
    assert "1–10,000 members per wave or entire batch" in text
    assert "one extra row to detect overflow" in text
    assert "`LIMIT 10001`" in text and "`row_limit=10001`" in text
    assert "Ordinary MCP reads are capped at 500 rows" in text
    assert "Never issue a digest for a truncated scope" in text


@pytest.mark.parametrize("job", ["job_04_convert", "job_11_bulk_convert", "job_11e_bulk_cockpit"])
def test_review_parameters_and_launch_templates_match_job(job):
    spec = yaml.safe_load((RESOURCES / f"{job}.yml").read_text())["resources"]["jobs"][job]
    defaults = {p["name"]: p["default"] for p in spec["parameters"]}
    contract = JOBS_MD.split(f"**bundle_key:** `{job}`", 1)[1].split("\n## ", 1)[0]
    api = re.split(rf"^##+ `{job}`:", JOB_API_MD, flags=re.M)[1]
    api = re.split(r"^##+ ", api, maxsplit=1, flags=re.M)[0]
    documented = dict(re.findall(r"^\| `(\w+)` \| `([^`]+)` \|", api, re.M))
    wave = {"wave_ids": "<wave_id>", "expected_plan_run_id": "<plan_run_id>",
            "expected_scope_digest": "<scope_digest>"}
    batch = {"plan_run_id": "<plan_run_id>", "batch_id": "<batch_id>", "expected_batch_digest": "<batch_digest>"}
    pins = wave if job == "job_04_convert" else batch
    fields = wave.keys() | batch.keys() | {"allow_unreviewed"}
    expected = (wave.keys() | {"allow_unreviewed"}) if job == "job_04_convert" else batch.keys()
    assert fields & defaults.keys() == expected
    assert fields & documented.keys() == expected
    assert fields & set(re.findall(r"^- `(\w+)`:", contract, re.M)) == expected
    for name in expected:
        assert documented[name] == (defaults[name] or '""')

    # Examples are reviewed submissions. Neither confirmation may be filled in for the user.
    examples = re.findall(rf"bundle run {job} .*?\\\n\s+--params (\S+)", api)
    assert examples
    if job == "job_11e_bulk_cockpit":
        confirmations = {"action": "advance", "confirm_convert": "<approval>"}
    else:
        confirmations = {"confirm_compaction_paused": "<pause>"}
        assert f"mtm_review: {spec['tags']['mtm_review']}" in JOBS_MD
    for example in examples:
        pairs = example.split(",")
        args = dict(pair.split("=", 1) for pair in pairs)
        assert len(pairs) == len(args) and args.keys() <= defaults.keys()
        assert args == {**pins, **confirmations, "confirm_vacuum_window": "<window>"}


def test_cockpit_convert_widgets_do_not_expose_expert_or_batch_selection():
    notebook = (ROOT / "backend/notebooks/09_cockpit.py").read_text()
    contract = JOBS_MD.split("`09_cockpit` interactive surface", 1)[1].split("### Reads", 1)[0]
    api = JOB_API_MD.split("## `09_cockpit`:", 1)[1].split("\n## ", 1)[0]
    for field in ("expected_plan_run_id", "expected_scope_digest"):
        assert f'dbutils.widgets.text("{field}", ""' in notebook
        assert f"`{field}`" in contract and f'| `{field}` | `""` |' in api
    for field in ("allow_unreviewed", "expected_batch_digest"):
        assert f"`{field}`" not in contract and f"`{field}`" not in api


def test_review_digest_examples_are_exact_utf8_inputs():
    fixture = json.loads((Path(__file__).parent / "fixtures/reviewed_scope_cases.json").read_text())
    wave, batch = re.findall(r'^\["(?:scope|batch)-v1",.*\]$', CONTRACT_MD, re.M)
    waves = {w["wave_id"]: w["scope_digest"] for w in fixture["waves"]}
    assert sha256(wave.encode("utf-8")).hexdigest() == waves[json.loads(wave)[2]]
    assert sha256(batch.encode("utf-8")).hexdigest() == fixture["expected_batch_digest"]


def test_integration_doc_does_not_count_the_deferred_defaults():
    assert "Every key of `manifest._DEFERRED_DEFAULTS`" in INTEGRATION_MD
    assert not re.search(r"\b\d+\s+keys of\s+`(manifest\.)?_DEFERRED_DEFAULTS`", INTEGRATION_MD, re.S)


def test_agents_md_recompute_tail_list_matches_the_bundle():
    tailed = {re.match(r"job_(\w+?)_", p.name).group(1)
              for p in RESOURCES.glob("job_*.yml") if "task_key: recompute_next_step" in p.read_text()}
    sentence = re.search(r"`run_if: ALL_DONE`\):(.*?)\(and", AGENTS_MD, re.S).group(1)
    assert set(re.findall(r"`(\w+)`", sentence)) == tailed


def test_agents_md_names_the_live_stamp_function():
    assert "optimization.tables_to_stamp" not in AGENTS_MD
    assert "optimization.optimize_stamp_rows" in AGENTS_MD
    assert callable(optimization.optimize_stamp_rows)
