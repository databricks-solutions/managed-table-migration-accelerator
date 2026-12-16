"""Latest per-table discovery outcomes, independent of scan times.

Only a completed publication can issue OK. An unavailable/disabled read replaces
the receipt, not the detail. Each upstream publication invalidates action proof.
03b can refresh maintenance without repeating WRITE lineage only when the set
of jobs excluded from writer attribution has not changed.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Iterable
from datetime import datetime

from . import compaction as cp, scoping, streaming as st, writers as wr


INPUTS = ("access", "stream", "compaction", "writer")
KINDS = (*INPUTS, "actions")
COLUMNS = tuple(f"producer_{kind}" for kind in KINDS)
DETAIL_KEYS = {
    "compaction": ("full_name", "actor_kind", "actor_id", "catalog", "schema"),
    "stream": ("full_name", *st.STREAM_IDENTITY),
    "writer": ("full_name", *wr.WRITER_IDENTITY),
}
# Even an empty legacy writer publication may have dropped a foreign job by
# local id. Reject it and pre-namespace stream receipts before resume/retirement.
_DETAIL_TAG = {"compaction": "compaction", "stream": "stream:v2", "writer": "writer:v2"}
_ACTOR_KINDS = (cp.ACTOR_JOB, cp.ACTOR_PIPELINE, cp.ACTOR_NOTEBOOK, cp.ACTOR_USER,
                cp.ACTOR_PREDICTIVE_OPTIMIZATION, cp.ACTOR_UNKNOWN)


def basis(actors):
    ids = sorted(wr.compaction_job_actor_ids(actors))
    return hashlib.sha256(json.dumps(ids).encode()).hexdigest()


def _detail_digest(kind, details, name=None):
    """Canonical multiset, not a set: repeated identities are distinct rows.

    All keys must be present. An explicit null target is a manual obligation.
    Sort serialized tuples so null and string targets are comparable.
    """
    if not isinstance(details, (list, tuple)):
        return None
    keys = DETAIL_KEYS[kind]
    required = set(keys)
    encoded = []
    for detail in details:
        if not isinstance(detail, dict) or not required.issubset(detail):
            return None
        identity = []
        for key in keys:
            value = detail[key]
            nullable = key.endswith("_id") or (
                kind == "stream" and key == "entity_type" and detail["job_or_pipeline_id"] is None
            )
            if not (nullable and value is None):
                if not isinstance(value, str) or not value.strip():
                    return None
            identity.append(value)
        if name is None:
            name = detail["full_name"]
        if detail["full_name"] != name:
            return None
        if kind == "compaction":
            scope = f'{detail["catalog"]}.{detail["schema"]}'
            if detail["actor_kind"] not in _ACTOR_KINDS or name.rpartition(".")[0] != scope:
                return None
        if kind == "stream" and (detail["type"] not in (st.TYPE_DLT, st.TYPE_STRUCTURED_STREAMING, st.TYPE_UNKNOWN)
                                 or detail["role"] not in (st.ROLE_READ, st.ROLE_WRITE)):
            return None
        if kind == "writer" and detail["writer_class"] not in wr.WRITER_CLASSES:
            return None
        attributed = (kind == "stream" and detail["job_or_pipeline_id"] is not None) or (
            kind == "writer" and detail["entity_id"] is not None
            and detail["writer_class"] in (wr.WRITER_SCHEDULED_JOB, wr.WRITER_EVENT_JOB)
        )
        if attributed and wr.canonical_workspace_id(detail["actor_workspace_id"]) is None:
            return None
        encoded.append(json.dumps(identity, separators=(",", ":")))
    return hashlib.sha256(json.dumps([kind, sorted(encoded)]).encode()).hexdigest()


def receipt(operation_id, ok, *, actors=None, kind=None, details=None):
    """Bind one publication to its detail identities; [] means verified empty.

    Writer attribution additionally depends on the compaction JOB exclusion
    set. Access and actions have no detail projection and use scalar receipts.
    """
    failed = f"FAILED:{operation_id}"
    if ok is not True:
        return failed
    value = f"OK:{operation_id}"
    if kind not in DETAIL_KEYS:
        return value if kind in (None, "access", "actions") and actors is None and details is None else failed
    digest = _detail_digest(kind, details)
    if digest is None:
        return failed
    value += f":{_DETAIL_TAG[kind]}:{digest}"
    if kind == "compaction":
        exclusion = basis(details)
        if actors is not None and basis(actors) != exclusion:
            return failed
        return f"{value}:{exclusion}"
    if kind == "writer":
        return failed if actors is None else f"{value}:{basis(actors)}"
    return value


def _ok(row, kind):
    value = row.get(f"producer_{kind}")
    pattern = r"OK:(?:profile:)?[0-9a-f]{32}"
    if kind in DETAIL_KEYS:
        pattern += f":{_DETAIL_TAG[kind]}:" + r"[0-9a-f]{64}"
    if kind in ("compaction", "writer"):
        pattern += r":[0-9a-f]{64}"
    if not isinstance(value, str) or not re.fullmatch(pattern, value):
        return False
    if kind == "writer":
        return _ok(row, "compaction") and row["producer_compaction"].rsplit(":", 1)[1] == value.rsplit(":", 1)[1]
    if kind == "actions":
        return inputs_complete(row)
    return True


def details_match(row, kind, details):
    """Compare one table's current read with the published receipt, even under
    the publishing claim. Callers check lifecycle ownership and scope separately.
    """
    if not isinstance(row, dict) or kind not in DETAIL_KEYS or not _ok(row, kind):
        return False
    name = row.get("full_name")
    if not isinstance(name, str) or not name.strip():
        return False
    digest = _detail_digest(kind, details, name)
    if digest is None:
        return False
    suffix = f":{_DETAIL_TAG[kind]}:{digest}"
    if kind == "compaction":
        suffix += f":{basis(details)}"
    elif kind == "writer":
        suffix += ":" + row["producer_compaction"].rsplit(":", 1)[1]
    return row[f"producer_{kind}"].endswith(suffix)


def inputs_complete(row):
    return all(_ok(row, kind) for kind in INPUTS)


def proven(rows, names, kind):
    """One positive receipt for every expected table, with no extras or duplicates.

    This proves publication of the discovered set, never workload inactivity.
    The caller must separately verify current reads and lifecycle ownership.
    """
    if (kind not in KINDS or not isinstance(rows, Iterable)
            or not isinstance(names, Iterable) or isinstance(names, (str, dict))):
        return False
    expected = list(names)
    if not expected or any(not isinstance(n, str) or not n.strip() for n in expected):
        return False
    remaining = set(expected)
    if len(remaining) != len(expected):
        return False
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("full_name"), str):
            return False
        # An interrupted producer may already have started replacing its detail.
        # Other lifecycle stages can legitimately read under their own claim.
        if str(row.get("operation_id") or "").startswith("profile:"):
            return False
        if row["full_name"] not in remaining or not _ok(row, kind):
            return False
        remaining.remove(row["full_name"])
    return not remaining


def history_rows(frame):
    """Reject incomplete projections before an empty summary can replace detail."""
    cols = cp.select_history_columns(frame.columns)
    if not set(cp.BASE_HISTORY_COLUMNS) <= set(cols):
        raise ValueError("Missing required history columns")
    rows = frame.select(*cols).collect()
    for row in rows:
        if not isinstance(row["operation"], str) or not row["operation"].strip() or not isinstance(
            row["timestamp"], datetime
        ):
            raise ValueError("Malformed operation or timestamp in history")
    return cols, rows


def compaction_complete(summary):
    return (isinstance(summary, dict) and summary.get("compaction_count") is not None
            and summary.get("notes") != cp.NOTE_ATTRIBUTION_UNAVAILABLE)


def begin_replacement(op, names, *sources):
    """Invalidate old proof *before* the first detail/queue write, even for
    readers projecting only receipts. An uncertain write retains the H1 claim.
    """
    pending = {f"producer_{s}": f"PENDING:{op.operation_id}" for s in (*sources, "actions")}
    op.advance([dict(full_name=name, **pending) for name in names], list(pending))


def augment_streams(name, events, prior):
    """Late lineage adds relationships but cannot disprove a previous one.

    Replace a generic structured-streaming placeholder only when the same
    history signal can now be attributed to a writer.
    """
    sh, mb = st.prior_history_flags(prior)
    fresh = st.streaming_plan_for_table(full_name=name, lineage_events=events,
                                        streaming_history=sh, microbatch=mb)

    # The planner deduplicates fresh events. Keep every prior occurrence.
    existing = {st.stream_identity(r) for r in prior}
    combined = list(prior) + [r for r in fresh if st.stream_identity(r) not in existing]
    if any(r["type"] == st.TYPE_STRUCTURED_STREAMING and r["role"] == st.ROLE_WRITE
           and r["job_or_pipeline_id"] for r in combined):
        placeholder = st.build_plan_row(name, None, st.TYPE_STRUCTURED_STREAMING, st.ROLE_WRITE, None, "high")
        generic = st.stream_identity(placeholder)
        combined = [r for r in combined if st.stream_identity(r) != generic]
    return combined


def read_detail(spark, fqn, columns, names):
    """Strict full-name-only edge. Unlike the best-effort reporting helper, never
    translates missing, malformed or unreadable data into an empty detail table.
    """
    expected = set(names)
    rows = (spark.table(fqn).where(scoping.full_name_in_predicate(names))
            .select("full_name", *columns).collect())
    grouped = {}
    for r in rows:
        d = r.asDict()
        if d["full_name"] not in expected or not set(columns) <= d.keys():
            raise ValueError(f"Unexpected detail projection or scope: {fqn}")
        if "actor_kind" in columns and d["actor_kind"] not in _ACTOR_KINDS:
            raise ValueError("Malformed compaction actor")
        if "writer_class" in columns and d["writer_class"] not in wr.WRITER_CLASSES:
            raise ValueError("Malformed writer classification")
        if "type" in columns and (d["type"] not in (st.TYPE_DLT, st.TYPE_STRUCTURED_STREAMING, st.TYPE_UNKNOWN)
                                  or d["role"] not in (st.ROLE_READ, st.ROLE_WRITE)):
            raise ValueError("Malformed streaming relationship")
        grouped.setdefault(d["full_name"], []).append(d)
    return grouped


def action_inputs(spark, names, streams, actors, writers):
    """All mandatory detail reads must succeed before retiring any action."""
    return (
        read_detail(spark, streams, [*st.STREAM_IDENTITY, "owner", "confidence"], names),
        read_detail(spark, actors, ["catalog", "schema", "actor_kind", "actor_id", "actor_name",
                                    "cluster_id", "confidence"], names),
        read_detail(spark, writers, [*wr.WRITER_IDENTITY, "confidence"], names),
    )


def retirement_scope(rows, actors, streams, writers, busy_schemas=()):
    """Partial inputs may add obligations but cannot remove table or shared obligations."""
    complete = set()
    schemas, blocked = set(), set(busy_schemas)
    for row in rows:
        name = row["full_name"]
        schema = row["catalog"], row["schema"]
        schemas.add(schema)
        if (_ok(row, "access")
                and details_match(row, "compaction", actors.get(name, []))
                and details_match(row, "stream", streams.get(name, []))
                and details_match(row, "writer", writers.get(name, []))):
            complete.add(name)
        else:
            blocked.add(schema)
    return complete, schemas - blocked


def open_actions(spark, catalog, schema, predicate):
    from . import actions as ax

    statuses = ", ".join(f"'{s}'" for s in ax.RUNBOOK_ACTION_STATUSES)
    rows = (spark.table(ax.actions_fqn(catalog, schema)).where(predicate).where(f"status IN ({statuses})")
            .select("action_key", "action_kind", "scope", "full_name", "catalog", "schema").collect())
    out = []
    for r in rows:
        d = r.asDict()
        if (not d["action_key"] or d["action_kind"] not in ax.ALL_KINDS
                or d["scope"] not in (ax.SCOPE_TABLE, ax.SCOPE_SCHEMA)
                or (d["scope"] == ax.SCOPE_TABLE and not d["full_name"])
                or (d["scope"] == ax.SCOPE_SCHEMA and not (d["catalog"] and d["schema"]))):
            raise ValueError("Malformed action identity")
        out.append(d)
    return out


def retirable_keys(actions, complete, schemas, brackets, frozen, manifest_rows):
    """Only this generator's own obligations, with positive evidence of a full refresh."""
    from . import actions as ax

    protected = {r["action_key"] for r in brackets if str(r.get("target_id")) in frozen}
    # Neither scanner supplies authority_by_table. Only Authorize and cleanup
    # can establish that their grant and hand-back obligations are complete.
    other_producers = ax.EXECUTOR_EMITTED_KINDS.union(ax.OWNERSHIP_KIND_PAIRS, ax.OWNERSHIP_KIND_PAIRS.values())
    by_name = {r["full_name"]: r for r in manifest_rows}
    keys = []
    for r in actions:
        kind, name = r["action_kind"], r["full_name"]
        if kind in other_producers or r["action_key"] in protected:
            continue
        if r["scope"] == ax.SCOPE_SCHEMA:
            if (r["catalog"], r["schema"]) not in schemas:
                continue
        elif name not in complete:
            continue
        elif kind == ax.KIND_RESHARE_D2D and by_name[name].get("is_delta_shared") is None:
            continue
        elif kind == ax.KIND_UPGRADE_CONSUMER_DBR and by_name[name].get("has_below_floor_consumer") is None:
            continue
        keys.append(r["action_key"])
    return keys


def finish_actions(op, names, successful, *, enabled):
    """Publish queue proof last, including successful zero-action generations."""
    updates = [
        {"full_name": name, "producer_actions": (
            receipt(op.operation_id, name in successful) if enabled else f"DISABLED:{op.operation_id}"
        )}
        for name in names
    ]
    op.finish(updates, ["producer_actions"])
