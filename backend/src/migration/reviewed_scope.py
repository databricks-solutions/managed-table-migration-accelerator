"""Reviewed conversion identity. A digest compares snapshots; it never grants authority."""
from __future__ import annotations

from collections import defaultdict
from hashlib import sha256
import json
import re
import unicodedata

from . import audit, eligibility, lineage, manifest, parallelism
from .lineage import needs_inspection as needs_inspection
from .review_capability import require_capability as require_capability


def _require(ok):
    if not ok:
        raise ValueError("Incomplete or changed conversion scope; review again")


def _text(value):
    return (isinstance(value, str) and value and value.strip() == value
            and not any(unicodedata.category(c) in ("Cc", "Cs") for c in value))


def _id(value):
    return _text(value) and not re.search(r"[\s,;]", value)


def _digest(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value) is not None


def _hash(body):
    return sha256(json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()


def check_request(*, wave_ids, target_schema, bucket, expected_plan_run_id, expected_scope_digest,
                  allow_unreviewed):
    """Expert Jobs/CLI must opt in explicitly and cannot discard a partial review."""
    if allow_unreviewed == "true":
        _require(expected_plan_run_id == expected_scope_digest == "")
        return False  # resolve_wave_targets still enforces the explicit selector
    _require(allow_unreviewed == "false" and _id(wave_ids) and target_schema == ""
             and bucket in ("", "(all)") and _id(expected_plan_run_id) and _digest(expected_scope_digest))
    return True


def _member(row):
    name = row.get("full_name")
    _require(_text(name) and len(name.split(".")) == 3 and all(map(_text, name.split(".")))
             and row.get("state") in audit._TRANSITIONS
             and row.get("eligibility") in (eligibility.ELIGIBLE, eligibility.BLOCKED, eligibility.NEEDS_REVIEW)
             and "state_revision" in row)
    revision = row["state_revision"]
    if revision is not None:
        _require(type(revision) in (int, str) and re.fullmatch("0|[1-9][0-9]{0,18}", str(revision))
                 and int(revision) < 2**63)
    return dict(full_name=name, eligibility=row["eligibility"], state=row["state"],
                state_revision=None if revision is None else str(revision))


def wave_snapshot(plan, wave, rows):
    _require(_id(plan) and _id(wave) and rows)
    bucket = rows[0].get("bucket")
    _require(bucket in lineage.ALL_BUCKETS)
    members = []
    for row in rows:
        _require(row.get("plan_run_id") == plan and row.get("wave_id") == wave
                 and row.get("bucket") == bucket and row.get("operation_id", "") is None)
        members.append(_member(row))
    members.sort(key=lambda m: m["full_name"].encode())
    _require(len({m["full_name"] for m in members}) == len(members))
    tuples = [[m["full_name"], m["eligibility"], m["state"], m["state_revision"] or "0"] for m in members]
    actionable = [m["full_name"] for m in members if m["eligibility"] == eligibility.ELIGIBLE
                  and m["state"] in (audit.STATE_DRY_RUN_OK, audit.STATE_CONVERTING)]
    return dict(plan_run_id=plan, wave_id=wave, bucket=bucket, members=members, actionable=actionable,
                scope_digest=_hash(["scope-v1", plan, wave, bucket, tuples]))


def _batch_digest(plan, batch, pairs):
    _require(_id(plan) and _id(batch) and pairs)
    return _hash(["batch-v1", plan, batch, sorted(pairs)])


def batch_snapshot(plan, batch, waves):
    _require(waves and all(w["plan_run_id"] == plan for w in waves))
    waves = sorted(waves, key=lambda w: w["wave_id"].encode())
    names = [m["full_name"] for w in waves for m in w["members"]]
    _require(len(set(names)) == len(names) and len({w["wave_id"] for w in waves}) == len(waves)
             and len({w["bucket"] for w in waves}) == 1
             and (len(waves) == 1 or waves[0]["bucket"] != lineage.BUCKET_STREAMING))
    pairs = [[w["wave_id"], w["scope_digest"]] for w in waves]
    return dict(plan_run_id=plan, batch_id=batch, waves=waves, batch_digest=_batch_digest(plan, batch, pairs))


def _read_rows(spark, catalog, schema, plan, wave, batch=""):
    """One bounded statement. Unmatched batch and manifest members must remain visible."""
    _require(_id(plan) and (_id(wave) if not batch else _id(batch)))
    wp = lineage.wave_plan_fqn(catalog, schema)
    mf = manifest.manifest_fqn(catalog, schema)
    if batch:
        groups = parallelism.wave_parallel_groups_fqn(catalog, schema)
        source = (f"(SELECT wave_id FROM {groups} WHERE plan_run_id = ? AND batch_id = ?) g "
                  f"LEFT JOIN {wp} w ON w.wave_id = g.wave_id")
        args = [plan, batch]
    else:
        source = f"(SELECT * FROM {wp} WHERE wave_id = ?) w"
        args = [wave]
    rows = spark.sql(f"""
        WITH generation AS (
          SELECT CASE WHEN count(DISTINCT plan_run_id) = 1 AND count(plan_run_id) = count(*)
                      THEN min(plan_run_id) END AS current_plan FROM {wp}
        )
        SELECT current_plan, w.plan_run_id, w.wave_id, w.bucket, w.full_name,
               m.eligibility, m.state, m.state_revision, m.operation_id, m.last_operation_id
        FROM {source} LEFT JOIN {mf} m ON m.full_name = w.full_name
        CROSS JOIN generation
        LIMIT 10001
    """, args=args).collect()
    _require(0 < len(rows) <= 10000 and all(r["current_plan"] == plan for r in rows))
    return [r.asDict() for r in rows]


def read_wave(spark, catalog, schema, plan_run_id, wave_id):
    rows = _read_rows(spark, catalog, schema, plan_run_id, wave_id)
    return wave_snapshot(plan_run_id, wave_id, rows)


def read_batch(spark, catalog, schema, plan_run_id, batch_id):
    _require(_id(batch_id))
    by_wave = defaultdict(list)
    for row in _read_rows(spark, catalog, schema, plan_run_id, None, batch_id):
        by_wave[row["wave_id"]].append(row)
    return batch_snapshot(plan_run_id, batch_id, [wave_snapshot(plan_run_id, w, rows)
                                                 for w, rows in by_wave.items()])


def _selection(dbutils):
    """Independent selector output, not the caller-overridable notebook parameters."""
    get = dbutils.widgets.get
    plan, wave, digest = (get("selected_" + field) for field in ("plan_run_id", "wave_id", "scope_digest"))
    batch = get("batch_id")
    task = "select_batch" if batch else "select_waves"
    selection = dbutils.jobs.taskValues.get(taskKey=task, key="reviewed_selection")
    _require(_id(plan) and _id(wave) and _digest(digest) and isinstance(selection, dict)
             and selection.get("plan_run_id") == plan and selection.get("batch_id") == batch)
    pairs, targets = selection.get("waves"), selection.get("targets")
    _require(isinstance(pairs, list) and all(isinstance(p, list) and len(p) == 2 and _id(p[0])
                                            and _digest(p[1]) for p in pairs)
             and len(dict(pairs)) == len(pairs) and dict(pairs).get(wave) == digest
             and isinstance(targets, list) and wave in targets and len(set(targets)) == len(targets)
             and set(targets) <= dict(pairs).keys())
    expert = get("allow_unreviewed")
    _require(expert in ("true", "false") and selection.get("allow_unreviewed") is (expert == "true"))
    if batch:
        _require(expert == "false" and get("plan_run_id") == plan
                 and selection.get("batch_digest") == get("expected_batch_digest") == _batch_digest(plan, batch, pairs)
                 and get("expected_scope_digest") == get("expected_plan_run_id") == get("wave_ids") == "")
    else:
        _require(get("plan_run_id") == get("expected_batch_digest") == selection.get("batch_digest") == "")
        if expert == "false":
            _require(pairs == [[wave, digest]] and get("expected_plan_run_id") == plan
                     and get("expected_scope_digest") == digest and get("wave_ids") == wave)
        else:
            _require(get("expected_plan_run_id") == get("expected_scope_digest") == "")
    return plan, wave, digest


def _dict(row):
    return row.asDict() if hasattr(row, "asDict") else row


class DispatchReview:
    """Bind the initial worker read, the pre-claim read and each post-queue dispatch."""

    def __init__(self, dbutils, spark, catalog, schema, wave_rows, targets):
        self.plan, self.wave, self.digest = _selection(dbutils)
        self._control = spark, catalog, schema
        snap = self.before_claim()
        _require(not needs_inspection([snap]))
        members = {m["full_name"]: m for m in snap["members"]}
        _require(sorted(r["full_name"] for r in wave_rows) == sorted(members)
                 and all(r["bucket"] == snap["bucket"]
                         and r["full_name"].rpartition(".")[0] == f'{r["catalog"]}.{r["schema"]}'
                         for r in wave_rows)
                 and sorted(t["full_name"] for t in targets) == snap["actionable"] and targets)
        for target in targets:
            name = target["full_name"]
            _require(name == manifest.plain_full_name(target["catalog"], target["schema"], target["table_name"])
                     and _member(_dict(target)) == members[name] and target["operation_id"] is None)
        self._claimed = {name: members[name] for name in snap["actionable"]}

    def before_claim(self):
        snap = read_wave(*self._control, self.plan, self.wave)
        _require(snap["scope_digest"] == self.digest)
        return snap

    def before_dispatch(self, owner):
        # Normalize only this operation's known two writes: claim, then
        # CONVERTING (or an audited preflight refusal released as BLOCKED).
        # No normalization of unclaimed rows, including previously held members.
        rows = _read_rows(*self._control, self.plan, self.wave)
        original = []
        for row in rows:
            before = self._claimed.get(row["full_name"])
            if before:
                _require(owner and row["eligibility"] == before["eligibility"]
                         and row["state_revision"] == int(before["state_revision"] or 0) + 2
                         and ((row["operation_id"] == owner and row["state"] == audit.STATE_CONVERTING)
                              or (row["operation_id"] is None and row["last_operation_id"] == owner
                                  and row["state"] == audit.STATE_BLOCKED)))
                row = dict(row, **before, operation_id=None)
            original.append(row)
        _require(wave_snapshot(self.plan, self.wave, original)["scope_digest"] == self.digest)
