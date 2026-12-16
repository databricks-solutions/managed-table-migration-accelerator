"""Deleted writer jobs never deadlock a convert, or erase a real restore obligation.

Lineage keeps a WRITE edge ~90 days after its job is deleted. The profiler must drop those rows
before ``writer_sources`` is written (so no blocking STOP_WRITER_JOB is generated), and 03c must
close any job-targeted bracket whose job was deleted after the last profile, audit first. Both
use the same STRICT existence probe as the conversion coverage gates.
"""
import json
import os
import sys
from unittest.mock import Mock

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from migration import audit, coverage as cov, executor as ex  # noqa: E402
from .test_freeze_dispatch import edge, local, MAINT, OTHER, WRITER, _origins, freeze, worker  # noqa: F401,E402

_NB = os.path.join(os.path.dirname(__file__), "..", "..", "notebooks")


def _read(name):
    with open(os.path.join(_NB, name), encoding="utf-8") as f:
        return f.read()


def _strip_comments(src):
    return "\n".join(line for line in src.splitlines() if not line.lstrip().startswith("#"))


def test_profiler_probes_strictly_and_excludes_before_writer_sources_rows():
    src = _strip_comments(_read("00_profiler.py"))
    probe = src.index("ex.probe_job_existence(")
    exclude = src.index("wr.exclude_deleted_job_writers(")
    detail = src.index("wr.writer_source_rows(")
    assert probe < exclude < detail
    assert "ex.deleted_job_ids(ex.probe_job_existence(" in src
    assert "wr.with_deleted_job_note(" in src
    # the strict probe follows the compaction-actor exclusion on the same per-table rows
    assert src.index("wr.exclude_compaction_actor_writers(") < exclude


class ResourceDoesNotExist(Exception):
    pass


@pytest.mark.parametrize("extra", [None, "other_member", "other_role"])
def test_typed_deletion_audits_exact_bracket_before_closing_it(edge, monkeypatch, extra):
    edge.ws.jobs.get.side_effect = ResourceDoesNotExist()
    sources = [dict(actor_kind="JOB", actor_id="42", full_name="c.s.m")]
    if extra == "other_member":
        edge.db.db.execute("UPDATE wave_plan SET wave_id='w' WHERE full_name='c.s.n'")
        edge.status(OTHER, "DONE")
        sources.append(dict(sources[0], full_name="c.s.n"))
    writers = [] if extra != "other_role" else [
        dict(full_name="c.s.m", entity_type="JOB", entity_id="42", writer_class="SCHEDULED_JOB")]
    for name, rows in [("compaction", sources), ("writer", writers), ("stream", [])]:
        monkeypatch.setattr(cov, f"read_{name}_inputs", Mock(return_value=(rows, [], True)))
    edge.run()
    edge.ws.jobs.get.assert_called_once_with(job_id=42)
    assert not edge.ws.jobs.effects and not edge.db.read()
    assert edge.db.events == ["SUCCESS", "OBSOLETE"]
    event, = edge.db.log()
    assert event["action"] == audit.ACTION_SKIP_DELETED_JOB and event["full_name"] == "c.s.m"
    assert (event["plan_run_id"], event["wave_id"]) == ("p", "w")
    expected = _origins(None, "c", "s", [MAINT], workspace_id=7, confirmation="", execute=True)
    assert json.loads(event["detail"]) == {"target_id": "42", "ledger_key": MAINT["ledger_key"],
                                            "origin": expected[MAINT["ledger_key"]]}
    assert edge.db.action(MAINT) == edge.db.action(MAINT, True) == "OBSOLETE"
    assert edge.db.action(WRITER) == "OPEN"
    assert edge.coverage.call_args.kwargs["absent_target_ids"] == (set() if extra else {"42"})


def test_not_found_message_does_not_excuse_a_denied_job(edge):
    edge.ws.jobs.get.side_effect = PermissionError("not found or denied")
    edge.ws.jobs.raw_job = Mock(side_effect=PermissionError())
    with pytest.raises(RuntimeError):
        edge.run()
    assert edge.db.action(MAINT) == "OPEN" and not edge.ws.jobs.effects
    assert not any(r["action"] == audit.ACTION_SKIP_DELETED_JOB for r in edge.db.log())


@pytest.mark.parametrize("kind", ["legacy", "pending", "frozen", "restoring", "grouped", "orphan_claim"])
def test_deletion_cannot_close_a_related_physical_obligation(edge, kind):
    audit.set_run_context(job_id="11", job_run_id="79")
    if kind == "legacy":
        edge.db.insert("ledger", [dict(OTHER, status="FROZEN", dry_run=None)])
    else:
        if kind == "pending":
            edge.ws.jobs.ids = (11,)
        freeze(worker((edge.db, edge.ws), run="79"), *([OTHER, WRITER] if kind == "grouped" else [OTHER]))
        if kind == "restoring":
            edge.db.db.execute("UPDATE ledger SET status='RESTORE_PENDING'")
        if kind == "orphan_claim":
            edge.db.db.execute("UPDATE ledger SET target_id='8', resource_key=NULL")
    edge.ws.jobs.get.side_effect = ResourceDoesNotExist()
    prior = edge.db.read()
    with pytest.raises(RuntimeError):
        edge.run()
    assert edge.db.action(MAINT) == edge.db.action(MAINT, True) == "OPEN"
    assert edge.db.read() == prior
    assert not any(r["action"] == audit.ACTION_SKIP_DELETED_JOB for r in edge.db.log())


def test_failed_skip_audit_leaves_both_halves_untouched(edge, monkeypatch):
    edge.ws.jobs.get.side_effect = ResourceDoesNotExist()
    monkeypatch.setattr(audit, "append_audit_rows", Mock(side_effect=RuntimeError("audit unavailable")))
    with pytest.raises(RuntimeError, match="audit unavailable"):
        edge.run()
    assert edge.db.action(MAINT) == edge.db.action(MAINT, True) == "OPEN"


def test_changed_actor_receipt_after_skip_audit_cannot_close_bracket(edge):
    def verify(*args, **kwargs):
        if edge.db.log():
            raise RuntimeError("stale actor")
        return _origins(*args, **kwargs)

    edge.authorize.side_effect = verify
    edge.ws.jobs.get.side_effect = ResourceDoesNotExist()
    with pytest.raises(RuntimeError, match="stale actor"):
        edge.run()
    assert edge.db.action(MAINT) == edge.db.action(MAINT, True) == "OPEN"
