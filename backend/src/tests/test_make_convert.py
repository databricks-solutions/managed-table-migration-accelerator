"""Exercise Make launch guards in an isolated directory with recording-only CLI and SDK doubles."""

import json
from pathlib import Path
import shutil
import subprocess
import sys
from uuid import UUID

import pytest


MAKEFILE = Path(__file__).resolve().parents[3] / "Makefile"
REVIEW = dict(PROFILE="offline", WAVES="wave_01", EXPECTED_PLAN_RUN_ID="p",
              EXPECTED_SCOPE_DIGEST="a" * 64, CONFIRM_COMPACTION_PAUSED="true",
              CONFIRM_VACUUM_WINDOW="true")


@pytest.fixture
def run_make(tmp_path):
    # Nothing from the workstation's PATH, profile or Python site-packages is available.
    cli = tmp_path / "databricks"
    cli.write_text("""#!/bin/sh
case "$*" in
  "bundle validate -t dev --profile offline -o json")
    printf '{"workspace":{"host":"%s"},"variables":{"manifest_catalog":{"value":"%s"},"manifest_schema":{"value":"%s"}}}\\n' \
      "${CONFIG_HOST:-https://example.invalid}" "${CONTROL_CATALOG-review_catalog}" "${CONTROL_SCHEMA-review_schema}" ;;
  "bundle summary -t dev --profile offline -o json")
    if [ "$CONDUCTOR" = missing ]; then
      printf '%s\\n' '{"workspace":{"host":"https://example.invalid"},"resources":{"jobs":{"job_04_convert":{"id":"4"}}}}'
    else
      printf '{"workspace":{"host":"https://example.invalid"},"resources":{"jobs":{"job_04_convert":{"id":"4"},"job_08_conductor":{"id":"%s"}}}}\\n' "${CONDUCTOR:-83}"
    fi ;;
  *) echo "unexpected CLI launch: $*" ;;
esac
""")
    cli.chmod(0o700)
    python = tmp_path / "python"
    python.write_text(f"""#!{sys.executable} -S
import json, os, sys
from types import SimpleNamespace

def run_now(**request):
    print("submit", json.dumps(request))
    state = SimpleNamespace(result_state=SimpleNamespace(value="SUCCESS"))
    return SimpleNamespace(run_id=7, result=lambda: SimpleNamespace(state=state))

def check(client, job_id, *, conductor_id, manifest_catalog, manifest_schema, bulk=False):
    assert client is workspace and job_id == 4 and not bulk
    assert (manifest_catalog, manifest_schema) == ("review_catalog", "review_schema")
    if conductor_id != 83:
        raise ValueError("mismatched conductor")
    print("capability checked")
    if os.environ.get("UNSUPPORTED_JOB"):
        raise ValueError("old deployment")

workspace = SimpleNamespace(config=SimpleNamespace(host=os.environ.get("HOST_OVERRIDE", "https://example.invalid")),
                            jobs=SimpleNamespace(run_now=run_now))
def client(*, profile):
    assert profile == "offline"
    return workspace

sys.modules["databricks.sdk"] = SimpleNamespace(WorkspaceClient=client)
sys.modules["migration"] = SimpleNamespace(reviewed_scope=SimpleNamespace(require_capability=check))
assert sys.argv[1] == "-c"
exec(sys.argv[2])
""")
    python.chmod(0o700)

    def invoke(target="convert", **overrides):
        defaults = REVIEW if target == "convert" else {}
        args = [f"{key}={value}" for key, value in {**defaults, **overrides}.items()]
        return subprocess.run([shutil.which("make"), "-f", MAKEFILE, target, *args], cwd=tmp_path,
                              env={"PATH": str(tmp_path)}, capture_output=True, text=True, timeout=10)

    return invoke


@pytest.mark.parametrize("target,job,required", [
    ("rollback", "job_06_rollback", "expected_recovery_digest"),
    ("cleanup", "job_07_post_convert_cleanup", "confirm_vacuum"),
])
@pytest.mark.parametrize("params", [
    {}, dict(PLAN_RUN_ID="p", WAVE="wave_01", REASON="sensitive notes"),
    dict(FULL_NAME="c.s.t", REASON="sensitive notes", EXPECTED_RECOVERY_DIGEST="a" * 64,
         CONFIRM_EXECUTE="true", CONFIRM_VACUUM="true"),
])
def test_make_recovery_never_submits_even_a_preview(run_make, target, job, required, params):
    result = run_make(target, **params)
    message = result.stdout + result.stderr
    assert result.returncode != 0
    assert "unexpected CLI" not in message and "submit" not in message and "sensitive notes" not in message
    assert "mtm_recovery=cycle-v1" in message and job in message and required in message
    assert "full_name" in message


@pytest.mark.parametrize("bad", [
    dict(WAVES=""), dict(WAVES="wave_01,wave_02"), dict(WAVES="", SCHEMA="c.s"),
    dict(SCHEMA="c.s"), dict(BUCKET="normal"), dict(EXPECTED_PLAN_RUN_ID=""),
    dict(EXPECTED_SCOPE_DIGEST=""), dict(EXPECTED_SCOPE_DIGEST="partial"),
    dict(EXPECTED_PLAN_RUN_ID="", EXPECTED_SCOPE_DIGEST=""), dict(ALLOW_UNREVIEWED="true"),
    dict(ALLOW_UNREVIEWED="true", EXPECTED_SCOPE_DIGEST=""),
    dict(ALLOW_UNREVIEWED="True", EXPECTED_SCOPE_DIGEST="", EXPECTED_PLAN_RUN_ID=""),
    dict(ALLOW_UNREVIEWED="TRUE"), dict(INCLUDE_STREAMING="yes"), dict(HOST_OVERRIDE="https://other.invalid"),
    dict(CONFIRM_COMPACTION_PAUSED="false"), dict(CONFIRM_VACUUM_WINDOW="false"),
    dict(CONFIRM_VACUUM_WINDOW="True"), dict(PROFILE=""), dict(UNSUPPORTED_JOB="1"),
    dict(CONDUCTOR="missing"), dict(CONDUCTOR="84"),
    dict(CONFIG_HOST="https://other.invalid"), dict(CONTROL_CATALOG=""), dict(CONTROL_SCHEMA=""),
    dict(CONTROL_CATALOG="different"), dict(CONTROL_SCHEMA="different"),
])
def test_make_refuses_unconfirmed_ambiguous_or_unsupported_requests(run_make, bad):
    result = run_make(**bad)
    assert result.returncode != 0 and "submit" not in result.stdout and "unexpected CLI" not in result.stdout


def test_make_submits_only_checked_wave_job_with_both_confirmations(run_make):
    result = run_make()
    assert result.returncode == 0, result.stderr
    assert result.stdout.index("capability checked") < result.stdout.index("submit ")
    assert result.stdout.count("submit ") == 1
    request = json.loads(result.stdout.split("submit ")[1].splitlines()[0])
    token = request.pop("idempotency_token")
    assert UUID(token).version == 4 and UUID(token).hex == token
    again = run_make()
    assert again.returncode == 0, again.stderr
    assert json.loads(again.stdout.split("submit ")[1].splitlines()[0])["idempotency_token"] != token
    assert request == dict(job_id=4, job_parameters=dict(
        wave_ids="wave_01", include_streaming="false", expected_plan_run_id="p",
        expected_scope_digest=REVIEW["EXPECTED_SCOPE_DIGEST"], confirm_vacuum_window="true",
        confirm_compaction_paused="true"))


def test_make_expert_path_requires_literal_opt_in_without_review_fields(run_make):
    result = run_make(WAVES="", SCHEMA="c.s", EXPECTED_PLAN_RUN_ID="", EXPECTED_SCOPE_DIGEST="",
                      ALLOW_UNREVIEWED="true")
    assert result.returncode == 0, result.stderr
    assert result.stdout.index("capability checked") < result.stdout.index("submit ")
    request = json.loads(result.stdout.split("submit ")[1].splitlines()[0])
    token = request["idempotency_token"]
    assert UUID(token).version == 4 and UUID(token).hex == token
    params = request["job_parameters"]
    assert params["target_schema"] == "c.s" and params["allow_unreviewed"] == "true"
    assert params["confirm_compaction_paused"] == params["confirm_vacuum_window"] == "true"
    assert not {"expected_plan_run_id", "expected_scope_digest"} & params.keys()
