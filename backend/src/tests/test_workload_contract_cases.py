"""Execute the shared W01-W04 contracts against the same decisions as the jobs."""

from datetime import datetime
import json
from pathlib import Path

from migration import executor as ex, maintenance, parallelism as parallel


def test_workload_contracts():
    cases = {item["id"]: item for item in json.loads(
        (Path(__file__).parent / "fixtures/hardening_cases.json").read_text())}
    job = cases["W01"]
    observation = maintenance.JobObservation(ex.JOB_PRESENT,
                                             tuple(job["inputs"]["launch"].items()),
                                             tuple(job["inputs"]["runs"]))
    assert not observation.suspended and job["decision"] == "REFUSED"
    pending = cases["W02"]
    assert not ex.verified_freeze(pending["inputs"])
    assert pending["decision"] == "PENDING" and "repeat_effect" in pending["forbidden_effects"]
    po = cases["W03"]
    sources = [dict(catalog="c", schema=s, full_name=f"c.{s}.t", actor_kind="PREDICTIVE_OPTIMIZATION")
               for s in po["inputs"]["schemas"]]
    proof = dict(po["inputs"]["ledger"], verified_at=datetime(2026, 12, 13))
    gaps = ex.compaction_coverage_gap(sources, [proof])
    assert [r["tables"] for r in gaps] == [po["inputs"]["missing"]]
    assert po["decision"] == "REFUSED" and "convert" in po["forbidden_effects"]
    data = cases["W04"]["inputs"]
    fp = parallel.wave_fingerprints(data["waves"], data["compaction"], [], data["writers"])
    edges = parallel.wave_conflict_edges(fp)
    assert cases["W04"]["decision"] == "SERIAL" and len(parallel.safe_batches(fp, edges)) == 2
    assert parallel.conflict_reasons(fp, edges)["w1"] == [cases["W04"]["reason"]]
