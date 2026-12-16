"""06 review and live gates. A historical impact is not a dispatch permit."""
from __future__ import annotations

import json

from . import authority, convert, cycles, lifecycle as lc, manifest, operation_recovery
from . import recovery, restore_scope, rollback_impact


def selector(full_name="", plan_run_id="", wave_id="", recover_operation_id=""):
    if not rollback_impact._valid_selector(full_name, plan_run_id, wave_id, recover_operation_id):
        raise ValueError("Select one exact table OR a historical plan_run_id + wave_id. "
                         "recover_operation_id requires one table.")
    return dict(full_name=full_name, plan_run_id=plan_run_id, wave_id=wave_id,
                recover_operation_id=recover_operation_id)


def require_review(impact, scope, expected):
    if (impact["complete"] is not True or not expected or impact["recovery_digest"] != expected
            or not impact["members"]):
        raise lc.ClaimConflict("Incomplete or changed rollback impact. Review the exact selector again.")
    action = "RECOVERY_PENDING" if scope["recover_operation_id"] else "ELIGIBLE"
    for m in impact["members"]:
        if (not m["proof"] or not m["uc_table_id"] or not m["conversion_cycle_id"]
                or m["disposition"] not in (action, "SUPERSEDED", "EXPIRED", "ALREADY_ROLLED_BACK")):
            raise lc.ClaimConflict(f"{m['full_name']}: unverifiable rollback member; inspect the cycle")
    if not any(m["disposition"] == action for m in impact["members"]):
        raise lc.ClaimConflict("No eligible rollback or matching interrupted operation.")
    return impact


def preview(impact, scope, *, limit=512_000):
    """Never leave a usable approval at the front of truncated Jobs output."""
    members = [{k: v for k, v in m.items() if k != "proof"} for m in impact["members"]]
    text = json.dumps(dict(selector=scope, complete=impact["complete"], evaluated_at=impact["evaluated_at"],
                           members=members), default=str, ensure_ascii=False)
    if len(text.encode("utf-8")) > limit:
        return "Incomplete display: impact exceeds the manual preview limit. Review a single table."
    try:
        require_review(impact, scope, impact["recovery_digest"])
    except lc.ClaimConflict as exc:
        return f"{text}\n{exc}"
    return f"{text}\nexpected_recovery_digest={impact['recovery_digest']}"


class RollbackGuard:
    """Retain the initial full impact through claim, and exact cycle facts through publication."""

    def __init__(self, spark, catalog, schema, workspace, *, selector, impact, now,
                 actor, operator, job_id, run_id, workspace_id):
        self.control = spark, catalog, schema
        self.workspace = workspace
        self.selector = selector
        self.impact = impact
        self.now = now
        self.actor, self.operator, self.run_id = actor, operator, run_id
        self.workspace_id = workspace.get_workspace_id()
        restore_scope.check_identity(self.workspace_id, job_id, run_id, execute=True)
        if (not actor or not actor.strip() or not operator or not operator.strip()
                or (workspace_id and str(self.workspace_id) != str(workspace_id))):
            raise lc.ClaimConflict("Missing actor or wrong rollback workspace")
        self.operation_id = selector["recover_operation_id"]
        self.members = {m["full_name"]: m for m in impact["members"]
                        if m["disposition"] in ("ELIGIBLE", "RECOVERY_PENDING")}
        self.proofs = {n: m["proof"] for n, m in self.members.items()}
        self.converted_at = {n: p["end_time"] for n, p in self.proofs.items()}
        self.scope = {n: tuple(n.split(".")[:2]) for n in self.members}
        self._workloads = None

    def before_claim(self, rows):
        self._workloads = None
        if not self.members or sorted(r["full_name"] for r in rows) != sorted(self.members):
            raise lc.ClaimConflict("Rollback selection differs from reviewed targets")
        for row in rows:
            name = row["full_name"]
            member = self.members[name]
            if (name != manifest.plain_full_name(row["catalog"], row["schema"], row["table_name"])
                    or not lc.matches_snapshot(row, member)):
                raise lc.ClaimConflict(f"{name}: reviewed manifest snapshot changed")

        mode = workloads = None
        if self.operation_id:
            row, = rows
            mode = operation_recovery.prepare(
                *self.control, self.workspace, row=row, proof=self.proofs[row["full_name"]],
                operation_id=self.operation_id, now=self.now(), operator=self.operator)
        if mode in (None, operation_recovery.RETRY_ROLLBACK):
            workloads = restore_scope.require_quiescent(*self.control, self.workspace, self.scope, self.converted_at)
            for name in self.members:
                self._managed(name)
        # Include even non-actionable siblings. The evaluation clock may move,
        # but neither a deadline crossing nor a changed proof can be normalized away.
        fresh = rollback_impact.read_impact(*self.control, **self.selector, now=self.now())
        require_review(fresh, self.selector, self.impact["recovery_digest"])
        if fresh["members"] != self.impact["members"]:
            raise lc.ClaimConflict("Historical rollback evidence changed before claim")
        self._workloads = workloads
        return mode

    def _verify_wave_claim(self):
        """Only a fresh multi-table rollback can have siblings awaiting publication."""
        spark, catalog, schema = self.control
        names = sorted(self.members)
        rows = spark.sql(
            f"SELECT full_name, state, state_revision, operation_id, conversion_cycle_id "
            f"FROM {manifest.manifest_fqn(catalog, schema)} WHERE full_name IN ({','.join('?' for _ in names)})",
            args=names).collect()
        if sorted(r["full_name"] for r in rows) != names:
            raise lc.ClaimConflict("Missing or duplicate rollback claim")
        owner = rows[0]["operation_id"]
        for row in rows:
            member = self.members[row["full_name"]]
            # The fresh claim and advance to ROLLING_BACK each increment the revision once.
            expected = dict(state="ROLLING_BACK", operation_id=owner,
                            state_revision=(member["state_revision"] or 0) + 2,
                            conversion_cycle_id=member["conversion_cycle_id"])
            if not (owner or "").startswith("rollback:") or not lc.matches_snapshot(row, expected):
                raise lc.ClaimConflict("Lost or changed shared rollback claim")

    def _authority(self, name):
        proof = self.proofs[name]
        facts = authority.read_authority_facts(self.control[0], [name], expected_actor=self.actor,
                                               require_table_rows=True)[name]
        # Use 04's exact validation contract in memory; do not publish 06 as a convert.
        context = dict(source=authority.SOURCE_CONVERT, evaluated_at=self.now(), job_run_id=self.run_id,
                       plan_run_id=proof["plan_run_id"], wave_id=proof["wave_id"])
        row = authority.authority_row(authority.evaluate(facts), facts=facts, **context)
        gate, gaps = authority.build_gate_row([row], expected_names=[name], expected_actor=self.actor,
                                              group_key=name.rpartition(".")[0], **context)
        if gaps != [] or gate["passed"] is not True or gate["verdict"] != "PASS":
            raise lc.ClaimConflict(f"{name}: rollback authority not proven")

    def _live(self, name, kind):
        proof = self.proofs[name]
        if cycles.read_cycles(*self.control, [name]) != {name: proof}:
            raise lc.ClaimConflict(f"{name}: conversion proof changed")
        cycles.require_live(self.workspace, name, proof, kind)

    def check_age(self, name):
        proof = self.proofs[name]
        if not recovery.age_permissions(proof["start_time"], proof["end_time"], self.now())["rollback"]:
            raise lc.ClaimConflict(f"{name}: rollback deadline reached or unavailable")

    def _managed(self, name):
        self._authority(name)
        if not convert.verify_managed(self.control[0], manifest.make_full_name(*name.split("."))):
            raise lc.ClaimConflict(f"{name}: Spark did not confirm MANAGED")
        self._live(name, "MANAGED")
        self.check_age(name)

    def before_dispatch(self, name):
        if name not in self.members or self._workloads is None:
            raise lc.ClaimConflict("No reviewed rollback workload selection")
        shared = len(self.members) > 1
        options = {"reviewed_proofs": self.proofs} if shared else {}
        current = restore_scope.require_quiescent(
            *self.control, self.workspace, self.scope, self.converted_at, **options)
        if current != self._workloads:
            raise lc.ClaimConflict("Rollback workload selection changed after review")
        if shared:
            # consume_dispatch subsequently verifies the actual owner on every held row.
            self._verify_wave_claim()
        self._managed(name)

    def external(self, name):
        self._live(name, "EXTERNAL")
