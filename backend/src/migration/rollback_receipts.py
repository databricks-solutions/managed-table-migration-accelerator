"""Read back 06's exact receipts. No audit write acknowledgement authorizes an effect."""
from __future__ import annotations

import json

from . import audit, convert, cycles, lifecycle as lc, manifest, optimization as opt, writers


def require(ok, message):
    if not ok:
        raise lc.ClaimConflict(f"Recovery refused: {message}")


def text(value):
    return isinstance(value, str) and value and value == value.strip()


def worker(event):
    job, run = event["job_id"], event["job_run_id"]
    require(text(event["operator"]) and all(
        text(v) and v.isascii() and v.isdigit() and 0 < int(v) < 2**63 and str(int(v)) == v
        for v in (job, run)), "missing or invalid Jobs attribution")
    return job, run, event["operator"]


_ENABLE = (audit.ACTION_ENABLE_PREDICTIVE_OPTIMIZATION, audit.ACTION_ENABLE_AUTO_LIQUID)


def _read_many(spark, catalog, schema, names, owners):
    """One Delta snapshot for claims, conflicting outcomes and globally unique IDs."""
    fqn = audit.audit_log_fqn(catalog, schema)
    actions = "'CONVERT','ROLLBACK','RECONCILE','CLEANUP','ENABLE_PREDICTIVE_OPTIMIZATION','ENABLE_AUTO_LIQUID'"
    claims = (f" OR (action='LIFECYCLE_CLAIM' AND operation_id IN ({','.join('?' for _ in owners)}))"
              if owners else "")
    rows = spark.sql(
        "SELECT *, unix_micros(start_time) AS start_us, unix_micros(end_time) AS end_us, "
        "unix_micros(created_at) AS created_us "
        f"FROM (SELECT *, count(*) OVER (PARTITION BY audit_id) AS audit_id_count FROM {fqn}) a "
        f"WHERE lower(full_name) IN ({','.join('lower(?)' for _ in names)}) AND (action IN ({actions}){claims})",
        args=[*names, *owners]).collect()
    grouped = {name: ({}, {}) for name in names}
    seen = set()
    for raw in rows:
        row = raw.asDict() if hasattr(raw, "asDict") else dict(raw)
        key = row["audit_id"]
        require(row["full_name"] in grouped and text(key) and key not in seen
                and row.pop("audit_id_count", 1) == 1, "ambiguous audit receipts")
        events, receipts = grouped[row["full_name"]]
        seen.add(key)
        for field in ("start", "end", "created"):
            row["created_at" if field == "created" else field + "_time"] = cycles.instant(row.pop(field + "_us"))
        row = {field: row[field] for field in audit.AUDIT_COLUMN_NAMES}
        if row["action"] == audit.ACTION_LIFECYCLE_CLAIM:
            owner = row["operation_id"]
            require(owner in owners and owner not in receipts and row["phase"] == "STARTED"
                    and not row["error_class"] and not row["error_message"] and row["end_time"] is None
                    and row["sql_command"] is None, "ambiguous claim receipt")
            receipts[owner] = row
        else:
            events[key] = row
    require(all(receipts.keys() == set(owners) for _, receipts in grouped.values()), "missing claim receipt")
    return grouped


def read(spark, catalog, schema, name, *owners):
    return _read_many(spark, catalog, schema, [name], owners)[name]


def history(events, proof, *, before, allow_observation=True):
    """Return command rows and potential reversals, never classify by action alone."""
    name, cycle = proof["full_name"], proof["conversion_cycle_id"]
    require(cycles.proven_cycle(name, cycle, events) == proof, "unproven or changed conversion cycle")
    command = convert.build_unset_command(manifest.make_full_name(*name.split(".")))
    commands, reversals, observation = [], [], None
    for event in events:
        action = event["action"]
        if action in _ENABLE:
            continue  # 08c is checked separately against the recorded reversal.
        if event["conversion_cycle_id"] != cycle:
            times = (event["start_time"], event["end_time"], event["created_at"])
            require(event["created_at"] and all(t < proof["start_time"] for t in times if t is not None)
                    and event["operation_id"] != proof["operation_id"], "ambiguous or superseding history")
            continue
        require(event["uc_table_id"] == proof["uc_table_id"], "different UC object in cycle")
        if action == audit.ACTION_CONVERT:
            continue
        if action == audit.ACTION_RECONCILE:
            prefix = f"RECONCILE_CONVERT: observed MANAGED; prior operation={proof['operation_id']}; reason='"
            require(allow_observation and not observation and event["phase"] == "SUCCESS"
                    and event["from_state"] == "CONVERTING" and event["to_state"] == "CONVERTED"
                    and event["sql_command"] is None and event["start_time"] is None
                    and text(event["operation_id"]) and event["operation_id"].startswith("convert:")
                    and event["operation_id"] != proof["operation_id"]
                    and not event["error_class"] and not event["error_message"] and worker(event)
                    and all(event[k] == proof[k] for k in ("plan_run_id", "wave_id"))
                    and proof["end_time"] <= event["end_time"] <= event["created_at"] <= before
                    and event["detail"].startswith(prefix) and event["detail"].endswith("'")
                    and text(event["detail"][len(prefix):-1]), "conflicting conversion observation")
            observation = event
        else:
            require(action == audit.ACTION_ROLLBACK, "conflicting cleanup")
            (commands if event["sql_command"] == command else reversals).append(event)
    return commands, reversals


def verified_reversals(events, proof, rows, terminal, *, stop=None):
    """A completed 08c reversal has its own exact pair, never a second UNSET."""
    if not rows:
        return
    require(terminal and terminal["phase"] == "SUCCESS" and terminal["to_state"] == "ROLLED_BACK",
            "reversal without a verified rollback")
    name = proof["full_name"]
    facts = opt.finalize_facts(events, {name: proof}).get(name, {})
    pending = list(rows)
    previous = terminal["created_at"]
    for kind in (opt.REVERSE_AUTO_LIQUID, opt.REVERSE_PO):
        fact = facts.get(kind, {})
        if "before" not in fact:
            continue
        sql = opt.reversal_statement(name, kind, fact["before"])
        pair = [r for r in pending if r["sql_command"] == sql]
        if not pair:
            continue
        require(len(pair) == 2 and {r["phase"] for r in pair} == {"STARTED", "SUCCESS"},
                "ambiguous finalize reversal")
        intent, result = sorted(pair, key=lambda r: r["phase"])
        for r in pair:
            require(worker(r) == worker(terminal) and all(r[k] == terminal[k] for k in (
                "operation_id", "conversion_cycle_id", "uc_table_id", "runtime_version", "plan_run_id", "wave_id"))
                and r["from_state"] is None and r["to_state"] is None
                and not r["error_class"] and not r["error_message"], "unbound finalize reversal")
            pending.remove(r)
        require(intent["end_time"] is None and result["start_time"] is None
                and previous <= intent["start_time"] <= intent["created_at"] <= result["end_time"] <= result["created_at"]
                and (not stop or result["created_at"] < stop)
                and intent["detail"].startswith(f"finalize-reconcile {kind} reason='")
                and result["detail"].startswith(f"finalize-reconcile {kind} verified=True :: "),
                "unverified finalize reversal")
        previous = result["created_at"]
    require(not pending, "unexpected rollback action")


class Receipts:
    """Pin the before-image and the exact rows submitted by this worker, including their IDs."""

    def __init__(self, spark, catalog, schema, workspace, rows, proofs, *, mode=None, now=None):
        self.control = spark, catalog, schema
        self.rows = {r["full_name"]: dict(r) for r in rows}
        self.proofs, self.mode = proofs, mode
        self.origin = workspace.get_workspace_id()
        self.prior, self.claims, self.expected = {}, {}, {n: [] for n in self.rows}
        if mode is not None:
            self.prior[mode.evidence.snapshot["full_name"]] = mode.evidence.history
            return
        require(self.rows, "no rollback targets")
        for name, (events, _) in _read_many(*self.control, self.rows, ()).items():
            commands, other = history(list(events.values()), proofs[name], before=now)
            require(not commands and not other, "orphan rollback evidence; inspect before claiming")
            self.prior[name] = events

    def expect(self, rows):
        for r in rows:
            self.expected[r["full_name"]].append(dict(r))

    def verify(self, name, owner, stage):
        self.verify_many([name], owner, stage)

    def verify_many(self, names, owner, stage):
        """Use one snapshot for a whole-wave barrier, one table for queued dispatch."""
        owners = [owner] if self.mode is None else [owner, self.mode.evidence.owner]
        try:
            for name, (events, claims) in _read_many(*self.control, names, owners).items():
                self._verify(name, owner, stage, events, claims)
        except lc.ClaimConflict:
            raise
        except Exception as exc:
            raise lc.ClaimConflict(f"{owner}: cannot verify persisted {stage} receipts") from exc

    def _verify(self, name, owner, stage, events, claims):
        mode, proof, row = self.mode, self.proofs[name], self.rows[name]
        receipt = claims[owner]
        if mode is not None:
            require(claims[mode.evidence.owner] == mode.evidence.receipt, "original claim changed")
        else:
            info = json.loads(receipt["detail"])
            require(info["kind"] == "claim_requested" and writers.same_workspace(info["workspace_id"], self.origin)
                    and type(info["expected_revision"]) is int and info["expected_revision"] == (row["state_revision"] or 0)
                    and receipt["from_state"] == row["state"] and receipt["to_state"] is None
                    and receipt["conversion_cycle_id"] == proof["conversion_cycle_id"]
                    and receipt["uc_table_id"] in (None, proof["uc_table_id"])
                    and proof["end_time"] <= receipt["start_time"] <= receipt["created_at"], "wrong rollback claim")
        require(self.claims.setdefault(name, receipt) == receipt, "claim changed")
        prior = {k: r for k, r in events.items() if r["operation_id"] != owner}
        require(prior == self.prior[name], "prior audit history changed")
        expected = self.expected[name]
        if stage == "claimed":
            require(not expected and prior == events, "unexpected recovery outcome")
            return
        terminal = stage == "terminal"
        observation = mode in ("RECONCILE_CONVERT", "FINISH_ROLLBACK")
        phases = ["SUCCESS"] if observation else ["STARTED", "SUCCESS"] if terminal else ["STARTED"]
        require([r["phase"] for r in expected] == phases, "missing exact command or observation")
        for r in expected:
            require(events.get(r["audit_id"]) == r and worker(r) == worker(receipt)
                    and r["operation_id"] == owner and not r["error_class"] and not r["error_message"]
                    and all(r[k] == proof[k] for k in ("conversion_cycle_id", "uc_table_id", "plan_run_id", "wave_id")),
                    "unconfirmed or mismatched submitted receipt")
        start, end = expected[0], expected[-1]
        if observation:
            converting = mode == "RECONCILE_CONVERT"
            require(terminal and end["action"] == "RECONCILE" and end["sql_command"] is None
                    and end["from_state"] == ("CONVERTING" if converting else "ROLLING_BACK")
                    and end["to_state"] == ("CONVERTED" if converting else "ROLLED_BACK")
                    and receipt["created_at"] <= end["end_time"] <= end["created_at"], "invalid observation")
        else:
            command = convert.build_unset_command(manifest.make_full_name(*name.split(".")))
            require(all(r["action"] == "ROLLBACK" and r["sql_command"] == command for r in expected)
                    and start["from_state"] == (row["state"] if mode is None else "ROLLING_BACK")
                    and start["to_state"] == "ROLLING_BACK" and start["end_time"] is None
                    and receipt["created_at"] <= start["start_time"] <= start["created_at"], "invalid rollback intent")
            if terminal:
                require(end["from_state"] == "ROLLING_BACK" and end["to_state"] == "ROLLED_BACK"
                        and start["created_at"] <= end["start_time"] <= end["end_time"] <= end["created_at"]
                        and end["detail"] == start["detail"] and end["runtime_version"] == start["runtime_version"],
                        "unverified rollback outcome")
        extra = [r for k, r in events.items() if k not in prior and r not in expected]
        require(not extra or (terminal and all(r["action"] == "ROLLBACK" for r in extra)),
                "conflicting command evidence")
        verified_reversals(list(events.values()), proof, extra, end)
