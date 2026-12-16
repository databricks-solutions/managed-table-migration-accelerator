"""Durable control-plane ownership of physical workloads, not individual ledger rows.

An accepted acquire or restore claim is permission for that attempt only. Reading
pending work is NOT permission to replay a call. Drain the original worker and
compare live state with the ledger and audit before finalizing an interrupted
claim. No row is deleted and no owner expires.
"""

from __future__ import annotations

import json
from uuid import uuid4

from . import concurrency, manifest


RESOURCE_CLAIMS_TABLE = "migration_resource_claims"
RESOURCE_CLAIM_COLUMN_NAMES = (
    "resource_key", "operation_id", "ledger_keys", "status", "restore_operation_id",
    "revision", "pins", "write_id", "restore_from",
)
_REGISTRAR = "__REGISTRAR__"  # Not a JSON resource key.
_MAX_PIN_WRITES = 8
_PROJECTION = ", ".join(RESOURCE_CLAIM_COLUMN_NAMES)
_ARRAY_TYPES = {"ledger_keys": "ARRAY<STRING>", "pins": "ARRAY<STRUCT<token:STRING,write_id:STRING>>"}
_RELEASED = {"UNFROZEN", "ROLLED_BACK"}
_TRANSITIONS = {
    "FREEZE_PENDING": {"FROZEN"},
    "FROZEN": {"RESTORE_PENDING"},
    "RESTORE_PENDING": _RELEASED,
    "UNFROZEN": {"RESTORE_PENDING"},
    "ROLLED_BACK": set(),
}


class ResourceConflict(RuntimeError):
    """Ownership could not be proved; do not dispatch a workload operation."""


def _text(value, field):
    if not isinstance(value, str) or not value or value != value.strip():
        raise ValueError(f"Invalid {field}")
    return value


def _numeric_id(value, field):
    # The Jobs client casts to int. Reject alternate spellings of the same ID.
    if type(value) not in (int, str) or not str(value).isascii() or not str(value).isdigit():
        raise ValueError(f"Invalid {field}")
    if not 0 < int(value) < 2**63 or str(int(value)) != str(value):
        raise ValueError(f"Invalid {field}")
    return str(value)


def _json(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def resource_key(op: dict, workspace_id) -> str:
    """One local job across all roles, a distinct pipeline, or estate-wide schema PO."""
    from . import executor as ex

    if not isinstance(op, dict):
        raise ValueError("Expected a physical freeze operation")
    kind, target, scope = op.get("op_kind"), op.get("target_id"), op.get("scope")
    if kind == ex.OP_DISABLE_PO:
        if scope != "SCHEMA" or op.get("target_kind") != "NONE" or target is not None:
            raise ValueError("Invalid schema PO target")
        return _json(["PO", _text(op.get("catalog"), "catalog"), _text(op.get("schema"), "schema")])

    workspace = _numeric_id(workspace_id, "workspace_id")
    if scope == "TABLE" and kind == ex.OP_STOP_PIPELINE and op.get("target_kind") == "PIPELINE":
        pipeline = _numeric_id(target, "pipeline_id") if type(target) is int else _text(target, "pipeline_id")
        return _json([workspace, "PIPELINE", pipeline])
    if (scope == "TABLE" and op.get("target_kind") == "JOB"
            and kind in (ex.OP_PAUSE_JOB, ex.OP_STOP_STREAM_JOB, ex.OP_PAUSE_WRITER_JOB)):
        return _json([workspace, "JOB", _numeric_id(target, "job_id")])
    raise ValueError("Inconsistent freeze operation and target")


def _validate_key(key):
    parts = json.loads(_text(key, "resource_key"))
    if not isinstance(parts, list) or len(parts) != 3 or _json(parts) != key:
        raise ValueError("Noncanonical resource key")
    first, kind, target = (_text(v, "resource key component") for v in parts)
    if first != "PO":
        _numeric_id(first, "workspace_id")
        if kind == "JOB":
            _numeric_id(target, "job_id")
        elif kind != "PIPELINE":
            raise ValueError("Unknown local resource kind")


def _ordered(values, field):
    if not isinstance(values, (list, tuple, set, frozenset)):
        raise ValueError(f"Expected a collection of {field}")
    result = sorted(_text(value, field) for value in values)
    if len(result) != len(set(result)):
        raise ValueError(f"Duplicate {field}")
    return result


def _validate_record(row):
    if (row.keys() != set(RESOURCE_CLAIM_COLUMN_NAMES) or type(row["revision"]) is not int
            or not 0 < row["revision"] < 2**63 or row["status"] not in _TRANSITIONS):
        raise ValueError("Invalid resource record")
    _text(row["operation_id"], "operation_id")
    _text(row["write_id"], "write_id")
    if not row["ledger_keys"] or row["ledger_keys"] != _ordered(row["ledger_keys"], "ledger_keys"):
        raise ValueError("Missing or unordered ledger keys")
    pins = row["pins"]
    if not isinstance(pins, list) or (pins and row["status"] != "FROZEN"):
        raise ValueError("Invalid resource pins")
    for pin in pins:
        if not isinstance(pin, dict) or pin.keys() != {"token", "write_id"}:
            raise ValueError("Invalid pin record")
        _text(pin["write_id"], "pin write_id")
    tokens = [pin["token"] for pin in pins]
    if tokens != _ordered(tokens, "pin tokens"):
        raise ValueError("Unordered pins")
    restore = row["restore_operation_id"]
    source = row["restore_from"]
    if row["status"] in ("FREEZE_PENDING", "FROZEN"):
        if restore is not None or source is not None:
            raise ValueError("Unexpected restore owner")
    else:
        if _text(restore, "restore_operation_id") == row["operation_id"] or source not in ("FROZEN", "UNFROZEN"):
            raise ValueError("Invalid restore owner or origin")
        if source == "UNFROZEN" and row["status"] == "UNFROZEN":
            raise ValueError("Reopened restore can only complete as an exact rollback")


def create_resource_claims_table_sql(catalog: str, schema: str) -> str:
    """Seed the permanent registrar as part of creation, never as a later INSERT."""
    fqn = manifest.make_full_name(catalog, schema, RESOURCE_CLAIMS_TABLE)
    return f"""CREATE TABLE IF NOT EXISTS {fqn} USING DELTA
        TBLPROPERTIES ('delta.isolationLevel' = 'Serializable', 'delta.enableDeletionVectors' = 'true')
        AS SELECT '{_REGISTRAR}' AS resource_key, CAST(NULL AS STRING) AS operation_id,
                  CAST(array() AS {_ARRAY_TYPES['ledger_keys']}) AS ledger_keys, 'REGISTRAR' AS status,
                  CAST(NULL AS STRING) AS restore_operation_id, CAST(0 AS BIGINT) AS revision,
                  CAST(array() AS {_ARRAY_TYPES['pins']}) AS pins, CAST(NULL AS STRING) AS write_id,
                  CAST(NULL AS STRING) AS restore_from"""


def ensure_resource_claims_table(spark, catalog: str, schema: str) -> str:
    spark.sql(create_resource_claims_table_sql(catalog, schema))
    return f"{catalog}.{schema}.{RESOURCE_CLAIMS_TABLE}"


def _bind(row, args, prefix=""):
    """Bind values as scalar markers, including arrays via typed JSON expressions."""
    expressions = {}
    for column in RESOURCE_CLAIM_COLUMN_NAMES:
        name = prefix + column
        if column in _ARRAY_TYPES:
            args[name] = _json(row[column])
            expressions[column] = f"from_json(:{name}, '{_ARRAY_TYPES[column]}')"
        else:
            args[name] = row[column]
            expressions[column] = f":{name}"
    return expressions


class ResourceStore:
    """One durable row per physical key, plus a permanent first-registration fence."""

    def __init__(self, spark, catalog: str, schema: str):
        self.spark = spark
        self.fqn = manifest.make_full_name(catalog, schema, RESOURCE_CLAIMS_TABLE)

    def read(self, key: str) -> dict | None:
        """Check both identities in one snapshot. Missing registrar never means free."""
        _validate_key(key)
        sql = (f"SELECT {_PROJECTION} FROM {self.fqn} "
               "WHERE resource_key IN (:key, :registrar) LIMIT 3")
        rows = self.spark.sql(sql, args={"key": key, "registrar": _REGISTRAR}).collect()
        index = {}
        for row in rows:
            row = row.asDict(recursive=True) if hasattr(row, "asDict") else row
            name = row["resource_key"]
            if name in index or name not in (key, _REGISTRAR):
                raise ResourceConflict("Ambiguous resource or registrar; inspect migration_resource_claims")
            index[name] = row
        registrar = index.get(_REGISTRAR)
        if (not registrar or registrar["status"] != "REGISTRAR"
                or type(registrar["revision"]) is not int or not 0 <= registrar["revision"] < 2**63
                or registrar["ledger_keys"] != [] or registrar["pins"] != []
                or any(registrar[c] is not None for c in ("operation_id", "restore_operation_id",
                                                           "write_id", "restore_from"))):
            raise ResourceConflict("Missing or invalid registrar; inspect migration_resource_claims")
        if key in index:
            try:
                _validate_record(index[key])
            except ValueError as exc:
                raise ResourceConflict("Invalid persisted resource claim; inspect before recovery") from exc
        return index.get(key)

    def verify(self, record: dict) -> None:
        if self.read(record["resource_key"]) != record or type(record["revision"]) is not int:
            raise ResourceConflict("Resource claim changed; inspect before dispatch")

    def _cas(self, previous, new):
        # A distinct nonce per CAS invocation prevents two identical contenders
        # mistaking the same successor for their own, even without DML metrics.
        new = {**new, "revision": previous["revision"] + 1 if previous else 1, "write_id": uuid4().hex}
        _validate_record(new)
        args = {}
        values = _bind(new, args)
        if previous is None:
            # BOTH source keys are in one Serializable MERGE. Racing first
            # registrations must write the same existing registrar row. Once
            # the resource exists this statement can never overwrite it.
            args["registrar"] = _REGISTRAR
            values["resource_key"] = ("CASE WHEN s.resource_key = :registrar "
                                      "THEN raise_error('Missing registrar') ELSE s.resource_key END")
            sql = f"""MERGE INTO {self.fqn} AS t
                USING (SELECT :registrar AS resource_key UNION ALL SELECT :resource_key AS resource_key) AS s
                ON t.resource_key = s.resource_key
                WHEN MATCHED AND s.resource_key = :registrar THEN UPDATE SET revision = t.revision + 1
                WHEN NOT MATCHED THEN INSERT ({_PROJECTION}) VALUES ({', '.join(values.values())})"""
        else:
            expected = _bind(previous, args, "expected_")
            where = " AND ".join(f"{c} <=> {value}" for c, value in expected.items())
            assignments = ", ".join(f"{c} = {value}" for c, value in values.items() if c != "resource_key")
            sql = f"UPDATE {self.fqn} SET {assignments} WHERE {where}"
        # Retry only this fixed conditional statement, never a platform call or
        # a new decision using a refreshed owner.
        concurrency.run_with_conflict_retry(lambda: self.spark.sql(sql, args=args).collect())
        return new

    def _write(self, previous, new):
        new = self._cas(previous, new)
        self.verify(new)
        return new

    def acquire(self, key: str, operation_id: str, ledger_keys) -> dict:
        """Supply a fresh freeze attempt ID and all logical obligations together."""
        owner = _text(operation_id, "operation_id")
        keys = _ordered(ledger_keys, "ledger_keys")
        if not keys:
            raise ValueError("Missing ledger keys")
        old = self.read(key)
        if old and (old["status"] not in _RELEASED
                    or owner in (old["operation_id"], old["restore_operation_id"])):
            raise ResourceConflict("Resource already claimed or operation ID reused")
        return self._write(old, dict(resource_key=key, operation_id=owner, ledger_keys=keys,
                                     status="FREEZE_PENDING", restore_operation_id=None, pins=[],
                                     restore_from=None))

    def transition(self, record: dict, status: str, *, restore_operation_id=None) -> dict:
        self.verify(record)
        if status not in _TRANSITIONS[record["status"]]:
            raise ValueError(f"Illegal resource transition: {record['status']} -> {status}")
        restore = record["restore_operation_id"]
        source = record["restore_from"]
        if status == "RESTORE_PENDING":
            if record["pins"]:
                raise ResourceConflict("Dependent conversions still require this freeze")
            if _text(restore_operation_id, "restore_operation_id") in (record["operation_id"], restore):
                raise ValueError("Restore requires a new attempt ID")
            restore = restore_operation_id
            source = record["status"]
        elif restore_operation_id is not None and restore_operation_id != restore:
            raise ResourceConflict("Wrong restore owner")
        return self._write(record, {**record, "status": status, "restore_operation_id": restore,
                                    "restore_from": source})

    def pin(self, record: dict, token: str) -> dict:
        """Reserve a freeze for one unique dependent. Never reuse tokens between workers."""
        _validate_record(record)
        if record["status"] != "FROZEN":
            raise ResourceConflict("Can pin only a verified freeze")
        return self._change_pin(record, _text(token, "pin token"), add=True)

    def unpin(self, key: str, operation_id: str, token: str) -> None:
        """Release only this dependent, after it has stopped needing the freeze."""
        token = _text(token, "pin token")
        record = self.read(key)
        if not record or record["operation_id"] != operation_id or record["status"] != "FROZEN":
            raise ResourceConflict("Cannot unpin a missing, changed or released freeze")
        self._change_pin(record, token, add=False)

    def _change_pin(self, record, token, *, add):
        # Sibling workers may commit *between* our CAS and readback. Each pin
        # therefore retains its own nonce independently of the last row write.
        nonce = uuid4().hex if add else None
        current = self.read(record["resource_key"]) if add else record
        original = {p["token"]: p["write_id"] for p in record["pins"]}
        expected = None
        for attempt in range(_MAX_PIN_WRITES + 1):
            if (not current or current["status"] != "FROZEN"
                    or current["operation_id"] != record["operation_id"]
                    or current["ledger_keys"] != record["ledger_keys"]
                    or current["revision"] < record["revision"]
                    or (current["revision"] == record["revision"] and current != record)):
                raise ResourceConflict("Freeze changed while coordinating dependent conversions")
            pins = {p["token"]: p["write_id"] for p in current["pins"]}
            if pins.get(token) == nonce:
                if expected and current["revision"] <= expected["revision"] and current != expected:
                    raise ResourceConflict("Could not confirm the pin update")
                return current
            if (add and token in pins) or (not add and pins[token] != original.get(token)):
                raise ResourceConflict("Dependent token reused by another worker")
            if attempt == _MAX_PIN_WRITES:
                raise ResourceConflict("Pin changes did not settle; inspect dependent conversions")
            if add:
                pins[token] = nonce
            else:
                del pins[token]
            updated = [{"token": k, "write_id": v} for k, v in sorted(pins.items())]
            expected = self._cas(current, {**current, "pins": updated})
            current = self.read(record["resource_key"])
