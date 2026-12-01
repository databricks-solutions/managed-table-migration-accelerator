"""Text guards: deleted writer jobs never deadlock a convert (notebooks need Spark).

Lineage keeps a WRITE edge ~90 days after its job is deleted. The profiler must drop those rows
before ``writer_sources`` is written (so no blocking STOP_WRITER_JOB is generated), and 03c must
close any job-targeted bracket whose job was deleted after the last profile, audit first. Both
use the STRICT existence probe, never the message-matching ``absent_job_ids``.
"""
import os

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


def test_freeze_closes_deleted_job_brackets_execute_only_and_audit_first():
    src = _strip_comments(_read("03c_freeze.py"))
    block_start = src.index("_deleted_close_keys: list = []")
    block = src[block_start:src.index("def _po_enabled_for_schema", block_start)]
    assert "if CONFIRM_EXECUTE and action_rows:" in block
    assert "ex.deleted_job_ids(ex.probe_job_existence(" in block
    assert "ax.deleted_job_bracket_keys(action_rows, _deleted_ids)" in block
    assert "audit.ACTION_SKIP_DELETED_JOB" in block
    # audit rows are written before the keys flip OBSOLETE (never set_action_progress -> DONE rows safe)
    write_audit = src.index("audit_rows.extend(_deleted_audit_rows)")
    append = src.index("audit.append_audit_rows(", write_audit)
    obsolete = src.index("ax.mark_obsolete(spark, MANIFEST_CATALOG, MANIFEST_SCHEMA, _deleted_close_keys")
    assert write_audit < append < obsolete
