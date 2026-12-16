"""03c selection and dispatch fences. Workloads owns all physical changes and ledger writes."""

from __future__ import annotations

import json

from . import actions as ax, audit, coverage as cov, executor as ex, resource_claims as rc
from . import restore_scope, scoping, workload_platform as platform


_OPEN = (ax.STATUS_OPEN, ax.STATUS_IN_PROGRESS)
_THAWED = (ex.LEDGER_UNFROZEN, ex.LEDGER_ROLLED_BACK)
_TARGET = ("scope", "catalog", "schema", "table_name", "full_name", "target_kind", "target_id")


def _require(condition, message):
    if not condition:
        raise rc.ResourceConflict(message)


def _marks(values):
    return ",".join("?" for _ in values)


def _index(rows, field):
    result = {r[field]: r for r in rows}
    _require(len(result) == len(rows) and all(result), f"Missing or duplicate {field}")
    return result


def _bracket(op):
    return op["action_key"], ex.paired_action_key(op)


def _verified_thaw(row, workspace_id):
    """A legacy terminal label alone cannot authorize reactivating a DONE bracket."""
    if row["status"] not in _THAWED:
        return False
    try:
        ex._validate_ledger_group([row])
        evidence = json.loads(row["evidence"])
        original = json.loads(row["original_json"])
        digest = original.pop("digest")
        target = platform._target(row)
        return (row["resource_key"] == rc.resource_key(row, workspace_id)
                and evidence["workspace_id"] == str(workspace_id)
                and evidence["ledger_key"] == row["ledger_key"]
                and evidence["origin"]["origin_digest"] and evidence["origin"]["workspace_decision"]
                and digest == platform._digest(original) and original["snapshot_id"]
                and row["op_kind"] in original["op_kinds"]
                and all(original[k] == v for k, v in target.items())
                and row["verified_at"] <= row["restore_started_at"] <= row["restore_verified_at"])
    except (KeyError, ValueError, TypeError):
        return False


class FreezeScope:
    """Capture a reviewed set once; never substitute a new member or action on a retry."""

    def __init__(self, spark, catalog, schema, *, workspace_id, plan, wave, target_schema):
        if bool(plan) != bool(wave):
            raise ValueError("Provide both plan_run_id and wave_id; refusing partial wave selector")
        if not plan and (target_schema.count(".") != 1 or not all(target_schema.split("."))):
            raise ValueError("Provide plan_run_id + wave_id or target_schema (catalog.schema)")
        self.spark, self.catalog, self.schema = spark, catalog, schema
        self.workspace_id = workspace_id
        self.plan, self.wave, self.target_schema = plan, wave, target_schema
        self.store = rc.ResourceStore(spark, catalog, schema)
        self.members, self.schemas = self._members()
        self.actions = self._actions()
        candidates = [r for r in self.actions.values() if r["phase"] == ax.PHASE_PRE_CONVERT
                      and r["status"] in (*_OPEN, ax.STATUS_DONE)]
        selected = ax.select_wave_freeze_actions(
            candidates, member_full_names=self.members, wave_schemas=self.schemas)
        _require(len(selected) == len(candidates), "Malformed or out-of-scope freeze action")
        ops, manual = ex.plan_freeze(selected)
        self.manual = [r for r in manual if r["status"] in _OPEN]
        self.prior = self._ledger(ops)
        self.dependents = {}
        self.groups = {}
        self.reopen = set()
        self.thawed_claims = {}
        self.tables = {}
        for op in ops:
            op.update(plan_run_id=plan or None, wave_id=wave or None)
            row = self.prior.get(op["ledger_key"])
            pre = self.actions[op["action_key"]]
            if pre["status"] == ax.STATUS_DONE and (not row or row["status"] == ex.LEDGER_PLANNED):
                continue  # An operator decision, not our completed or interrupted bracket.
            key = rc.resource_key(op, workspace_id)
            self.dependents.setdefault(key, []).append(op)
        for key, group in self.dependents.items():
            snapshot = self._tables(group)
            self.tables[key] = snapshot
            current = {n for n, (state, _) in snapshot.items() if n in self.members
                       and state not in ax.MIGRATED_STATES and state != audit.STATE_DROPPED}
            if not current:
                continue
            applicable = []
            for op in group:
                if op["op_kind"] == ex.OP_DISABLE_PO:
                    # The whole schema can veto the change via the snapshot, but only
                    # selected, still-to-convert members can supply its origin proof.
                    op["po_members"] = tuple(sorted(current))
                elif op["full_name"] not in current:
                    continue
                self._check_bracket(op, key)
                applicable.append(op)
            if applicable:
                self.groups[key] = applicable
        self.ops = [op for group in self.groups.values() for op in group]

    def _members(self):
        if self.plan:
            names, schemas = scoping.read_wave_members(
                self.spark, self.catalog, self.schema, self.plan, self.wave)
        else:
            catalog, schema = self.target_schema.split(".")
            schemas = [(catalog, schema)]
            rows = self.spark.sql(
                f"SELECT full_name FROM {self.catalog}.{self.schema}.table_manifest "
                "WHERE catalog = ? AND schema = ?", args=[catalog, schema]).collect()
            names = [row["full_name"] for row in rows]
        _require(names and len(set(names)) == len(names)
                 and {n.rpartition(".")[0] for n in names} == {f"{c}.{s}" for c, s in schemas},
                 "Incomplete or ambiguous freeze scope")
        return set(names), set(schemas)

    def _tables(self, group):
        return restore_scope.table_snapshot(
            self.spark, self.catalog, self.schema, group, members=self.members)

    def _actions(self, keys=None):
        if keys is None:
            predicate = scoping.wave_member_predicate(self.members, self.schemas)
            kinds = [*ax.FREEZE_KIND_PAIRS, *ax.FREEZE_KIND_PAIRS.values()]
            predicate += f" AND action_kind IN ({_marks(kinds)})"
            args = kinds
        else:
            predicate, args = f"action_key IN ({_marks(keys)})", keys
        columns = sorted(ax.IDENTITY_COLUMNS | {"status", "title"})
        rows = self.spark.sql(
            f"SELECT {', '.join(columns)} FROM {ax.actions_fqn(self.catalog, self.schema)} "
            f"WHERE {predicate}", args=args).collect()
        return _index([r.asDict() for r in rows], "action_key")

    def _ledger(self, ops, *, related=False):
        if not ops:
            return {}
        args = [op["ledger_key"] for op in ops]
        predicate = f"ledger_key IN ({_marks(args)})"
        if related:
            # Job roles share a physical key. Include legacy siblings without a key
            # and any conflicting publication for one of the same action keys.
            predicate += (f" OR action_key IN ({_marks(ops)}) OR resource_key = ? OR "
                          "(target_id = ? AND (target_kind IS NULL OR target_kind = 'JOB' "
                          "OR op_kind IN ('PAUSE_JOB','PAUSE_WRITER_JOB','STOP_STREAM_JOB')))")
            args.extend(op["action_key"] for op in ops)
            args.extend([rc.resource_key(ops[0], self.workspace_id), ops[0]["target_id"]])
        rows = ex.select_ledger_rows(
            self.spark, ex.freeze_ledger_fqn(self.catalog, self.schema), predicate, args)
        return _index(rows, "ledger_key")

    def _check_bracket(self, op, key):
        pre_key, post_key = _bracket(op)
        pre, post = self.actions[pre_key], self.actions.get(post_key)
        ref = op["full_name"] or f"{op['catalog']}.{op['schema']}"
        _require(pre["action_id"] and pre_key == ax.action_key(pre["action_kind"], ref, op["target_id"])
                 and (op["full_name"] == f"{op['catalog']}.{op['schema']}.{op['table_name']}" if op["full_name"]
                      else op["table_name"] is None)
                 and post and post["action_id"] and post["phase"] == ax.PHASE_POST_CONVERT
                 and post["action_kind"] == ax.FREEZE_KIND_PAIRS[pre["action_kind"]]
                 and all(post[k] == pre[k] for k in _TARGET),
                 f"Missing or inconsistent freeze bracket: {pre_key}")
        prior = self.prior.get(op["ledger_key"])
        if prior:
            _require(all(prior[k] == op[k] for k in ex.LEDGER_IDENTITY_COLUMNS)
                     and prior["resource_key"] in (None, key), "Freeze ledger identity changed")
        if prior and prior["status"] in _THAWED:
            if key not in self.thawed_claims:
                self.thawed_claims[key] = self.store.read(key)
            claim = self.thawed_claims[key]
            _require(_verified_thaw(prior, self.workspace_id) and claim and not claim["pins"]
                     and all(claim[k] == prior[k] for k in ("operation_id", "restore_operation_id", "status"))
                     and prior["ledger_key"] in claim["ledger_keys"], "Unverified prior restore; inspect before freeze")
            # A verified 06 exact restore stamps the ledger ROLLED_BACK and obsoletes the pair on
            # purpose (RB-M4); a second conversion must be able to start a new bracket. Any other
            # OBSOLETE action (for example a cleared signal) stays retired.
            reopenable = {ax.STATUS_DONE} | ({ax.STATUS_OBSOLETE} if prior["status"] == ex.LEDGER_ROLLED_BACK else set())
            self.reopen.update(r["action_key"] for r in (pre, post) if r["status"] in reopenable)
        _require(post["status"] in _OPEN or post_key in self.reopen,
                 "Restore action is no longer available for this bracket")

    def check(self, group, *, before_effect=False, obsolete=False):
        key = rc.resource_key(group[0], self.workspace_id)
        _require(self._members() == (self.members, self.schemas)
                 and self._tables(self.dependents[key]) == self.tables[key],
                 "Freeze scope or manifest changed; review the current plan")
        if not before_effect:
            expected = {o["ledger_key"]: self.prior[o["ledger_key"]] for o in group if o["ledger_key"] in self.prior}
            _require(self._ledger(group) == expected, "Freeze ledger changed during selection")
            if key in self.thawed_claims:
                self.store.verify(self.thawed_claims[key])
        keys = [k for op in group for k in _bracket(op)]
        observed = self._actions(keys)
        for op in group:
            for key in _bracket(op):
                expected = self.actions[key]
                if before_effect and (key == op["action_key"] or key in self.reopen):
                    expected = dict(expected, status=ax.STATUS_IN_PROGRESS)
                elif obsolete and expected["status"] in _OPEN:
                    expected = dict(expected, status=ax.STATUS_OBSOLETE)
                _require(observed.get(key) == expected, "Freeze action changed or status write was not confirmed")

    def check_deleted(self, group):
        """A typed not-found does not discharge pending or legacy physical work."""
        claim = self.store.read(rc.resource_key(group[0], self.workspace_id))
        rows = list(self._ledger(group, related=True).values())
        _require((not claim or claim["status"] in _THAWED and not claim["pins"])
                 and ex.valid_coverage_ledger(rows)
                 and all((r["status"] == ex.LEDGER_PLANNED and all(r[k] is None for k in ex._PROOF_FIELDS))
                         or _verified_thaw(r, self.workspace_id) for r in rows),
                 "Deleted job has unresolved workload obligations; inspect the ledger and resource claim")


class GuardedSchemaSQL:
    """Recheck PO scope immediately before ALTER, including after live settings reads."""

    def __init__(self, spark, check):
        self.spark, self.check = spark, check

    def __getattr__(self, name):
        return getattr(self.spark, name)

    def sql(self, statement, *args, **kwargs):
        if statement.lstrip().upper().startswith("ALTER SCHEMA "):
            self.check()
        return self.spark.sql(statement, *args, **kwargs)


def waived_ids(spark, catalog, schema, wave, skipped):
    """The advisory accepts IDs only. Withhold an ID if any role/member lacks exact proof."""
    names = [r["full_name"] for r in wave]
    schemas = {(r["catalog"], r["schema"]) for r in wave}
    keys = {o["ledger_key"] for o in skipped if o["full_name"] in names}
    if not keys:
        return set()
    args = spark, catalog, schema
    waived, refused = set(), set()
    for (rows, _, ok), unit_for in (
        (cov.read_compaction_inputs(*args, schemas, member_names=names), ex.required_freeze_unit),
        (cov.read_stream_inputs(*args, names), ex.required_stream_stop_unit),
        (cov.read_writer_inputs(*args, names), ex.required_writer_stop_unit),
    ):
        if not ok:
            return set()
        for row in rows:
            unit = unit_for(row)
            if unit and unit["op_kind"] not in (ex.OP_STOP_PIPELINE, ex.OP_DISABLE_PO):
                target = unit["target_id"]
                key = ex.ledger_key(unit["op_kind"], row["full_name"], target)
                (waived if key in keys else refused).add(target)
    return waived - refused
