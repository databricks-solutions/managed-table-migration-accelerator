"""Immutable operational evidence, retained alongside audit_log (no expiry).

Selectors call expect with the exact wave/schema keys, workers call begin before
work and handle.complete(items) after publication. A single worker can do both
with begin(..., 'single', targets, single=True). Completion returns the child's
outcome, not Jobs status. read_outcome verifies the whole run/repair/stage.
Missing evidence never authorizes replay.

Readers: project RECEIPT_COLUMN_NAMES for exactly RUN_FIELDS + stage, including
all task attempts. Check the total before the cap. EXPECTED.keys_json contains
sorted child keys; STARTED.keys_json contains sorted target keys. RESULT binds
its CHECK/VERIFICATION rows by digest; COMPLETE binds STARTED and all results.
RUN uses the selector identity, check_num = non-RUN count, evidence_digest =
SHA256 of canonical JSON [outcome, all non-RUN _CONTENT rows sorted by receipt_id].
Use aggregate(rows, execution, stage, truncated=..., require_run=True) for a
durable read. MAX_ROWS includes the RUN itself.
"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from dataclasses import dataclass
from hashlib import sha256
from uuid import uuid4

from . import concurrency, executor, job_outcome, manifest, resource_claims, validate

MAX_ROWS = 50_000
MAX_CHILDREN = 1_000
RUN_FIELDS = ("workspace_id", "job_id", "job_run_id", "repair_count")
IDENTITY_FIELDS = RUN_FIELDS + ("task_key", "task_run_id", "execution_count")
STAGES = ("convert", "validate", "unfreeze")
OUTCOMES = ("SUCCEEDED", "FAILED", "REFUSED", "UNKNOWN", "NO_OP", "PARTIAL")
RECEIPT_COLUMNS = (
    ("receipt_id", "STRING"),
    *((field, "STRING") for field in IDENTITY_FIELDS),
    ("stage", "STRING"), ("receipt_kind", "STRING"), ("child_key", "STRING"),
    ("keys_json", "STRING"), ("target_key", "STRING"), ("full_name", "STRING"),
    ("operation_id", "STRING"), ("conversion_cycle_id", "STRING"), ("target_id", "STRING"),
    ("outcome", "STRING"), ("reason", "STRING"), ("check_num", "INT"),
    ("check_name", "STRING"), ("status", "STRING"), ("detail", "STRING"),
    ("evidence_digest", "STRING"), ("recorded_at", "TIMESTAMP"),
)
RECEIPT_COLUMN_NAMES = tuple(k for k, _ in RECEIPT_COLUMNS)
_CONTENT = RECEIPT_COLUMN_NAMES[:-1]  # recorded_at is assigned once by Delta, never used for selection
_ITEM_FIELDS = ("full_name", "operation_id", "conversion_cycle_id", "target_id", "outcome", "reason")
_CHECK_FIELDS = ("check_num", "check_name", "status", "detail")
_CHECKS = dict(enumerate(("type", "integrity", "rowcount", "readability", "history_retained",
                         "predictive_optimization", "streaming_restart", "compatibility_mode"), 1))
_TABLE = "operation_receipts"
_TASKS = {(t.stage, t.selector): t for t in job_outcome.RECEIPT_TASKS.values()}


def ensure_operation_receipts_table(spark, catalog, schema):
    columns = ", ".join(f"{name} {kind}" for name, kind in RECEIPT_COLUMNS)
    spark.sql(f"CREATE TABLE IF NOT EXISTS {manifest.make_full_name(catalog, schema, _TABLE)} "
              f"({columns}) USING DELTA TBLPROPERTIES "
              "('delta.appendOnly' = 'true', 'delta.isolationLevel' = 'Serializable')")
    return manifest.plain_full_name(catalog, schema, _TABLE)


def _require(ok, message):
    if not ok:
        raise ValueError(f"Operation receipts: {message}")


def _text(value):
    return isinstance(value, str) and bool(value) and value == value.strip()


def _positive_id(value):
    return _text(value) and re.fullmatch(r"[1-9][0-9]{0,18}", value) and int(value) < 2**63


def complete_identity(values):
    """Validate all seven canonical string fields, including the task attempt."""
    _require(isinstance(values, dict), "missing Jobs identity")
    result = {k: values.get(k) for k in IDENTITY_FIELDS}
    for key, value in result.items():
        if key == "task_key":
            valid = _text(value) and re.fullmatch(r"[\w-]+", value)
        else:
            valid = _positive_id(value) or (value == "0" and key.endswith("_count"))
        _require(valid, f"missing or invalid {key}")
    return result


def execution(dbutils):
    """Read the seven identity widgets plus the leaf's worker_task pin, if present."""
    widgets = dbutils.widgets
    if hasattr(widgets, "getAll"):
        widgets = widgets.getAll()  # undefined individual widgets raise in a manual notebook

    def widget(name):
        try:
            raw = widgets.get(name)
        except KeyError:
            raw = None
        _require(raw is None or isinstance(raw, str), f"invalid {name}")
        return raw

    values = {}
    for field in IDENTITY_FIELDS:
        name = field if field in ("job_id", "job_run_id") else "receipt_" + field
        values[field] = (widget(name) or "").strip()
    if not any(values.values()):
        return None
    identity = complete_identity(values)
    if identity["task_key"] == "check_outcome":
        # This pin is leaf context only, never part of a persisted task identity.
        # Both convert jobs use convert_one_wave but require different selectors.
        worker, stage = widget("worker_task"), widget("receipt_stage")
        if worker is not None or stage is not None:
            tasks = job_outcome.RECEIPT_TASKS.get(worker)
            _require(tasks and tasks.stage == stage, "inconsistent checker worker task or stage")
            identity["worker_task"] = worker
    return identity


def _json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def wave(plan_run_id, wave_id):
    _require(_text(plan_run_id) and _text(wave_id), "invalid wave")
    return _json(["wave", plan_run_id, wave_id])


def schema(catalog, schema):
    _require(_text(catalog) and _text(schema), "invalid schema")
    return _json(["schema", catalog, schema])


def combine(outcomes):
    """Fold only an already-proven complete set; an explicit empty set is a no-op."""
    kinds = set(outcomes) - {"NO_OP"}
    _require(kinds.issubset(OUTCOMES), "invalid outcome")
    if "UNKNOWN" in kinds:
        return "UNKNOWN"
    if "PARTIAL" in kinds or ("SUCCEEDED" in kinds and len(kinds) > 1):
        return "PARTIAL"
    return "FAILED" if "FAILED" in kinds else next(iter(kinds), "NO_OP")


def conversion_items(events, *, refusal=None):
    """Use actual terminal audit facts, never infer a conversion from manifest state."""
    outcomes = {"SUCCESS": "SUCCEEDED", "FAILED": "FAILED", "SKIPPED": "REFUSED"}
    items = []
    for event in events:
        _require(event["action"] == "CONVERT", "not a conversion event")
        if event["phase"] == "STARTED":
            continue
        outcome = outcomes[event["phase"]]
        _require(not refusal or outcome == "REFUSED", "conflicting refusal")
        name = event["full_name"]
        items.append(dict(key=name, full_name=name, operation_id=event["operation_id"],
                          conversion_cycle_id=event["conversion_cycle_id"], outcome=outcome,
                          reason=refusal or event["error_class"] or event["phase"]))
    return items


def _keys(values, limit):
    _require(isinstance(values, (list, tuple, set, frozenset)) and len(values) <= limit
             and all(_text(v) for v in values) and len(set(values)) == len(values),
             "missing, duplicate or oversized key set")
    return sorted(values)


def _digest(value):
    return sha256(_json(value).encode()).hexdigest()


def _row(identity, stage, kind, child=None, **values):
    _require(stage in STAGES, "invalid stage")
    row = dict.fromkeys(_CONTENT)
    row.update(complete_identity(identity), stage=stage, receipt_kind=kind, child_key=child, **values)
    # Mutable facts are deliberately NOT keys: conflicting re-publication must fail readback.
    row["receipt_id"] = _digest([row[k] for k in (
        *IDENTITY_FIELDS, "stage", "receipt_kind", "child_key", "target_key", "check_num")])
    return row


def _expected(identity, stage, children):
    keys = _keys(children, MAX_CHILDREN)
    tasks = _TASKS.get((stage, complete_identity(identity)["task_key"]))
    _require(tasks and tasks.fanout == (keys != ["single"]), "inconsistent selector or fan-out")
    _require(2 + 2 * len(keys) <= MAX_ROWS, "selector exceeds run receipt capacity")
    plans = set()
    for key in keys:
        if key == "single":
            _require(len(keys) == 1, "mixed single and fan-out children")
            continue
        parts = json.loads(key)
        _require(isinstance(parts, list) and len(parts) == 3, "invalid child")
        if stage == "validate":
            _require(key == schema(*parts[1:]), "validation must fan out by schema")
        else:
            _require(key == wave(*parts[1:]), "expected a wave")
            plans.add(parts[1])
    _require(len(plans) <= 1, "mixed plan generations")
    return _row(identity, stage, "EXPECTED", keys_json=_json(keys), outcome=None if keys else "NO_OP")


def _check_worker(selector, start):
    """Only single-task jobs share the selector's exact attempt."""
    tasks = _TASKS[selector["stage"], selector["task_key"]]
    if tasks.fanout:
        _require(start["task_key"] == tasks.worker and start["task_run_id"] != selector["task_run_id"],
                 "invalid fan-out worker or reused selector attempt")
    else:
        _require(complete_identity(start) == complete_identity(selector), "unrelated single task")


def _started(identity, stage, child, targets):
    per_target = {"convert": 1, "validate": len(_CHECKS) + 1, "unfreeze": 2}
    _require(stage in STAGES, "invalid stage")
    # Reserve EXPECTED, STARTED, COMPLETE and RUN even for one child.
    keys = _keys(targets, (MAX_ROWS - 4) // per_target[stage])
    if stage == "validate" and child != "single":
        _, catalog, name = json.loads(child)
        _require(all(key.rpartition(".")[0] == f"{catalog}.{name}" for key in keys),
                 "validation target outside selected schema")
    return _row(identity, stage, "STARTED", child, keys_json=_json(keys))


def _check_rows(result, checks):
    _require(isinstance(checks, list) and len(checks) <= len(_CHECKS), "invalid validation checks")
    _require(not checks or result["outcome"] != "NO_OP", "validation checks are not a no-op")
    seen = set()
    rows = []
    for check in checks:
        _require(isinstance(check, dict) and all(k in check for k in _CHECK_FIELDS), "missing check fields")
        num = check["check_num"]
        _require(type(num) is int and num in _CHECKS and num not in seen and _CHECKS[num] == check["check_name"]
                 and check["status"] in (validate.PASS, validate.FAIL, validate.WARN, validate.INFO)
                 and isinstance(check["detail"], str), "invalid validation check")
        seen.add(num)
        link = {k: result[k] for k in ("full_name", "operation_id", "conversion_cycle_id")}
        _require(all(check.get(k, v) == v for k, v in link.items()), "check for another table or cycle")
        rows.append(_row(result, result["stage"], "CHECK", result["child_key"], target_key=result["target_key"],
                         **link, **{k: check[k] for k in _CHECK_FIELDS}))
    if result["outcome"] == "SUCCEEDED":
        _require(seen == _CHECKS.keys() and not validate.finalize_validation(rows)[1],
                 "missing or failing validation checks")
    return rows


def _verification(result, proof):
    """Preserve the H3 restore owner and its actual bindings, not today's manifest."""
    _require(isinstance(proof, dict), "missing restore proof")
    key = result["target_key"]
    scope = f"{proof['catalog']}.{proof['schema']}"
    schema_po = proof["op_kind"] == executor.OP_DISABLE_PO
    name = scope if schema_po else proof["full_name"]
    _require(_text(name) and (result["full_name"] == name or (schema_po and result["full_name"] is None))
             and key == proof["ledger_key"] == executor.ledger_key(proof["op_kind"], name, proof["target_id"])
             and proof["workspace_id"] == result["workspace_id"] and _positive_id(proof["restore_job_run_id"])
             and result["target_id"] == proof["target_id"]
             and proof["resource_key"] == resource_claims.resource_key(proof, result["workspace_id"]),
             "unrelated restore target")
    started, verified = proof["restore_started_at_us"], proof["restore_verified_at_us"]
    _require(proof["status"] == executor.LEDGER_UNFROZEN and proof["dry_run"] == 0
             and _text(proof["operation_id"]) and proof["operation_id"] != result["operation_id"]
             and proof["restore_operation_id"] == result["operation_id"]
             and type(started) is int and type(verified) is int and 0 < started <= verified,
             "unverified restore")
    if proof["op_kind"] in (executor.OP_STOP_STREAM_JOB, executor.OP_STOP_PIPELINE):
        _require(_text(proof["restart_id"]), "missing restart identity")
    cycles = proof["conversion_cycles"]
    _require(isinstance(cycles, dict), "missing restore bindings")
    for table, binding in cycles.items():
        _require((table.rpartition(".")[0] == scope if schema_po else table == name)
                 and isinstance(binding, dict) and all(_text(binding.get(k)) for k in (
                     "conversion_cycle_id", "operation_id", "uc_table_id")), "invalid restore binding")
    # An explicit empty map is H3's verified pre-conversion abort. Schema PO can
    # cover multiple cycles, so it has no synthetic single-table cycle.
    cycle = cycles.get(name, {}).get("conversion_cycle_id")
    _require(result["conversion_cycle_id"] == cycle, "unrelated restore cycle")
    return _row(result, "unfreeze", "VERIFICATION", result["child_key"], target_key=key,
                full_name=name, operation_id=result["operation_id"], conversion_cycle_id=cycle,
                target_id=proof["target_id"], status=proof["status"], detail=_json(proof))


def _check_cycles(proofs):
    """All restores for a table must refer to one cycle (or one proven abort)."""
    seen = {}
    for proof in proofs:
        bindings = proof["conversion_cycles"]
        if not bindings and proof["scope"] == "TABLE":
            bindings = {proof["full_name"]: None}
        for table, binding in bindings.items():
            _require(seen.setdefault(table, binding) == binding, "conflicting restore cycles")


def _terminal(start, items, proofs):
    """Rebuilt on read as well as write; COMPLETE seals the exact set, including detail."""
    stage, child = start["stage"], start["child_key"]
    _require(isinstance(items, list) and all(isinstance(i, dict) for i in items), "invalid items")
    targets = json.loads(start["keys_json"])
    _require(_keys([i.get("key") for i in items], MAX_ROWS) == targets, "results do not match targets")
    results, evidence = [], []
    for item in items:
        key, outcome = item["key"], item.get("outcome")
        _require(outcome in OUTCOMES, "invalid outcome")
        if stage != "unfreeze":
            _require(item.get("full_name") == key, "table does not match target key")
        if outcome == "SUCCEEDED":
            _require(_text(item.get("operation_id")), "success without operation")
            if stage != "unfreeze":
                _require(_text(item.get("conversion_cycle_id")), "success without cycle")
        result = _row(start, stage, "RESULT", child, target_key=key, **{k: item.get(k) for k in _ITEM_FIELDS})
        detail = []
        if stage == "validate":
            detail = _check_rows(result, item.get("checks", []))
        else:
            _require(not item.get("checks"), "unexpected checks")
        if stage == "unfreeze" and outcome == "SUCCEEDED":
            proof = proofs.get(key)
            if proof and result["target_id"] is None:
                result["target_id"] = proof["target_id"]
            detail = [_verification(result, proof)]
        # Seal each check set before appending its rows. A conflicting second
        # publication cannot append extra checks to an already completed result.
        result["evidence_digest"] = _digest(sorted(detail, key=lambda r: r["receipt_id"]))
        results.append(result)
        evidence.extend(detail)
    _check_cycles(proofs.values())
    outcome = combine(item["outcome"] for item in items)
    digest = _digest([start, *sorted(results, key=lambda r: r["receipt_id"])])
    return results, evidence, _row(start, stage, "COMPLETE", child, outcome=outcome, evidence_digest=digest)


def _by_id(rows):
    result = {r["receipt_id"]: r for r in rows}
    _require(len(result) == len(rows), "duplicate receipt ID")
    return result


def _one(rows, kind):
    matches = [r for r in rows if r["receipt_kind"] == kind]
    _require(len(matches) == 1, f"missing or ambiguous {kind}")
    return matches[0]


def _selector(rows):
    row = _one(rows, "EXPECTED")
    children = json.loads(row["keys_json"])
    _require(row == _expected(row, row["stage"], children), "invalid selector")
    return children


def _verified_run(rows, execution, stage, *, truncated=False, require_run=False):
    """Return a deterministic seal or None. Explicit UNKNOWN is a valid, distinct verdict."""
    try:
        identity = complete_identity(execution)
        _require(not truncated and 0 < len(rows) <= MAX_ROWS and stage in STAGES, "incomplete read")
        groups = defaultdict(list)
        body, seals = [], []
        for row in rows:
            _require(row["stage"] == stage and all(row[k] == identity[k] for k in RUN_FIELDS)
                     and row["recorded_at"] is not None, "unrelated receipt")
            content = {k: row[k] for k in _CONTENT}
            if row["receipt_kind"] == "RUN":
                seals.append(content)
            else:
                body.append(content)
                groups[row["child_key"]].append(content)
        _require(len(seals) == 1 or (not seals and not require_run), "missing or ambiguous RUN")
        selectors = groups.pop(None)
        children = _selector(selectors)
        _require(len(selectors) == 1 and groups.keys() == set(children), "inexact fan-out")
        selector = selectors[0]
        targets, attempts, outcomes, restores = set(), {}, [], []
        for child, group in groups.items():
            start = _one(group, "STARTED")
            _check_worker(selector, start)
            keys = json.loads(start["keys_json"])
            _require(start == _started(start, stage, child, keys) and not targets.intersection(keys)
                     and start["task_run_id"] not in attempts, "overlapping targets or attempts")
            targets.update(keys)
            attempts[start["task_run_id"]] = complete_identity(start)
            checks, proofs = defaultdict(list), {}
            for row in group:
                if row["receipt_kind"] == "CHECK":
                    checks[row["target_key"]].append(row)
                if row["receipt_kind"] == "VERIFICATION":
                    proofs[row["target_key"]] = json.loads(row["detail"])
            items = [dict(key=r["target_key"], checks=checks[r["target_key"]], **{k: r[k] for k in _ITEM_FIELDS})
                     for r in group if r["receipt_kind"] == "RESULT"]
            results, evidence, complete = _terminal(start, items, proofs)
            _require(_by_id(group) == _by_id([start, *results, *evidence, complete]), "inconsistent child evidence")
            restores.extend(proofs.values())
            outcomes.append(complete["outcome"])
        attempts[selector["task_run_id"]] = complete_identity(selector)
        if identity["task_key"] == "check_outcome":
            _require(identity["task_run_id"] not in attempts, "checker reused a producer attempt")
            if "worker_task" in execution:
                _require(job_outcome.RECEIPT_TASKS[execution["worker_task"]] == _TASKS[stage, selector["task_key"]],
                         "checker and selector belong to different jobs")
        else:
            # Publication and pure callers can use an actual producer, not a
            # different execution of the same task or an unrelated task.
            _require(attempts.get(identity["task_run_id"]) == identity, "unknown producer attempt")
        _check_cycles(restores)
        body.sort(key=lambda r: r["receipt_id"])
        outcome = combine(outcomes)
        seal = _row(selector, stage, "RUN", check_num=len(body), outcome=outcome,
                    evidence_digest=_digest([outcome, body]))
        _require(not seals or (type(seals[0]["check_num"]) is int and seals[0] == seal), "invalid RUN")
        return seal
    except (AttributeError, IndexError, KeyError, TypeError, ValueError, RecursionError):
        return None


def aggregate(rows, execution, stage, *, truncated=False, require_run=False):
    """Fold the complete scoped body. Verify RUN when present; require it at the leaf."""
    seal = _verified_run(rows, execution, stage, truncated=truncated, require_run=require_run)
    return seal["outcome"] if seal else "UNKNOWN"


# Spark edges. Only the insert-only receipt MERGE can be retried, never an operation.
def _bounded(spark, columns, source, limit, args=None):
    sql = f"SELECT {columns}, count(*) OVER () AS receipt_count FROM {source} LIMIT {limit + 1}"
    frame = spark.sql(sql, args=args) if args else spark.sql(sql)
    rows = [r.asDict() for r in frame.collect()]
    _require(len(rows) <= limit and all(r.pop("receipt_count") == len(rows) for r in rows),
             "ambiguous or truncated read")
    return rows


def _insert(spark, table, rows):
    if not rows:
        return
    wanted = _by_id(rows)
    view = "_receipts_" + uuid4().hex
    ddl = ", ".join(f"{k} {t}" for k, t in RECEIPT_COLUMNS[:-1])
    spark.createDataFrame(rows, schema=ddl).createOrReplaceTempView(view)
    try:
        sql = (f"MERGE INTO {table} t USING (SELECT *, current_timestamp() AS recorded_at FROM {view}) s "
               "ON t.receipt_id = s.receipt_id WHEN NOT MATCHED THEN INSERT *")
        concurrency.run_with_conflict_retry(lambda: spark.sql(sql))
        projection = ", ".join(f"t.{k}" for k in RECEIPT_COLUMN_NAMES)
        source = f"{table} t JOIN {view} s ON t.receipt_id = s.receipt_id"
        stored = _bounded(spark, projection, source, len(rows))
        _require(all(r.pop("recorded_at") is not None for r in stored) and _by_id(stored) == wanted,
                 "missing or conflicting readback; inspect evidence, do not replay work")
    finally:
        spark.catalog.dropTempView(view)


def _read(spark, table, identity, stage, *, selector_only=False, wait_for_children=0):
    _require(stage in STAGES, "invalid stage")
    fields = complete_identity(identity)
    where = " AND ".join(f"{k} = ?" for k in RUN_FIELDS) + " AND stage = ?"
    args = [*(fields[k] for k in RUN_FIELDS), stage]
    if wait_for_children > 1:
        # Cheap fan-out hint only. Never authorize a seal from this count: the
        # following single Delta snapshot must independently prove the whole set.
        source = f"{table} WHERE {where} AND receipt_kind = 'COMPLETE'"
        counts = _bounded(spark, "count(*) AS completed", source, 1, args)
        if not counts or counts[0]["completed"] != wait_for_children:
            return []
    if selector_only:
        where += " AND receipt_kind = 'EXPECTED'"
    limit = 1 if selector_only else MAX_ROWS
    return _bounded(spark, ", ".join(RECEIPT_COLUMN_NAMES), f"{table} WHERE {where}", limit, args)


def _publish_run(spark, table, identity, stage, child_count):
    rows = _read(spark, table, identity, stage, wait_for_children=child_count)
    if not rows or any(r["receipt_kind"] == "RUN" for r in rows):
        return  # Never replace an existing seal, even when later evidence invalidates it.
    seal = _verified_run(rows, identity, stage)
    if seal is not None:
        _require(len(rows) < MAX_ROWS, "no room for RUN within receipt capacity")
        # Concurrent finishers derive identical content and use the selector's ID.
        _insert(spark, table, [seal])


def expect(spark, catalog, schema, execution, stage, children):
    """Persist the selector exactly once for this attempt, including zero children."""
    table = manifest.make_full_name(catalog, schema, _TABLE)
    selector = _expected(execution, stage, children)
    _insert(spark, table, [selector])
    if not children:
        _publish_run(spark, table, selector, stage, 0)


def _read_restores(spark, ledger, items):
    verified = [item for item in items if item["outcome"] == "SUCCEEDED"]
    keys = _keys([item["key"] for item in verified], MAX_ROWS)
    if not keys:
        return {}
    columns = ("ledger_key, catalog, schema, full_name, scope, op_kind, target_kind, target_id, "
               "resource_key, operation_id, restore_operation_id, restart_id, status, CAST(dry_run AS INT) AS dry_run, "
               "unix_micros(restore_started_at) AS restore_started_at_us, "
               "unix_micros(restore_verified_at) AS restore_verified_at_us, evidence")
    source = f"{ledger} WHERE ledger_key IN ({', '.join('?' for _ in keys)})"
    rows = _bounded(spark, columns, source, len(keys), keys)
    _require(sorted(r["ledger_key"] for r in rows) == keys, "missing or ambiguous ledger proof")
    for row in rows:
        evidence = json.loads(row.pop("evidence"))
        _require(isinstance(evidence, dict) and evidence.get("ledger_key") == row["ledger_key"],
                 "unrelated ledger evidence")
        row.update({k: evidence.get(k) for k in ("workspace_id", "conversion_cycles", "restore_job_run_id")})
    proofs = {r["ledger_key"]: r for r in rows}
    for item in verified:
        proof = proofs[item["key"]]
        # A non-null run or matching cycle string alone cannot identify the
        # worker's restart, the UC object, or every member of a PO restore.
        _require(all(k in item and item[k] == proof[k] for k in ("conversion_cycles", "restart_id")),
                 "restore bindings or restart differ from worker verification")
    return proofs


@dataclass(frozen=True)
class _Handle:
    spark: object
    table: str
    ledger: str
    start: dict
    child_count: int

    def complete(self, items):
        """Publish one item per key: full_name, operation_id, conversion_cycle_id,
        outcome, optional reason/target_id/checks. Unfreeze uses the ledger key
        and restore_operation_id; success must also supply the worker's complete
        conversion_cycles and restart_id (including null). Return negative outcomes;
        raise on bad evidence.
        """
        proofs = _read_restores(self.spark, self.ledger, items) if self.start["stage"] == "unfreeze" else {}
        results, evidence, complete = _terminal(self.start, items, proofs)
        _insert(self.spark, self.table, results)
        _insert(self.spark, self.table, evidence)
        _insert(self.spark, self.table, [complete])
        _publish_run(self.spark, self.table, self.start, self.start["stage"], self.child_count)
        return complete["outcome"]


def begin(spark, catalog, schema, execution, stage, child, targets, *, single=False):
    """Require a durable selection before recording this task's exact logical targets."""
    table = manifest.make_full_name(catalog, schema, _TABLE)
    start = _started(execution, stage, child, targets)
    if single:
        _require(child == "single", "single task requires the single child")
        expect(spark, catalog, schema, execution, stage, [child])
    rows = _read(spark, table, execution, stage, selector_only=True)
    _require(all(r.pop("recorded_at") is not None for r in rows), "missing selector timestamp")
    children = _selector(rows)
    _require(child in children, "child not selected")
    _check_worker(rows[0], start)
    _insert(spark, table, [start])
    ledger = manifest.make_full_name(catalog, schema, executor.FREEZE_LEDGER_TABLE)
    return _Handle(spark, table, ledger, start, len(children))


def read_outcome(spark, catalog, schema, execution, stage):
    """Read this run/repair/stage only; a missing table, denied or capped read is UNKNOWN."""
    try:
        _require(complete_identity(execution)["task_key"] == "check_outcome", "not the outcome checker")
        table = manifest.make_full_name(catalog, schema, _TABLE)
        return aggregate(_read(spark, table, execution, stage), execution, stage, require_run=True)
    except Exception:
        return "UNKNOWN"
