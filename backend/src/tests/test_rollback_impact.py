"""R03: run the actual impact read and the app SQL on the same offline evidence."""
from __future__ import annotations

import hashlib
import json
import math
import re
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

from migration import audit, cycles, manifest, optimization as opt, recovery, rollback_impact


QUERIES = Path(__file__).resolve().parents[3] / "app/config/queries"
CASES = json.loads((Path(__file__).parent / "fixtures/recovery_age_cases.json").read_text())
WIRE = json.loads((Path(__file__).parent / "fixtures/rollback_impact_cases.json").read_text())
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
START = datetime(2026, 1, 1, microsecond=123456, tzinfo=timezone.utc)
END = START + timedelta(seconds=19, microseconds=7)
NOW = START + timedelta(days=2)
NAME = "c.s.t"
TABLE = dict(full_name=NAME, plan_run_id="", wave_id="", recover_operation_id="")
WAVE = dict(full_name="", plan_run_id="plan-a", wave_id="w", recover_operation_id="")


def micros(value):
    return (value - EPOCH) // timedelta(microseconds=1) if value is not None else None


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


class Collect:
    def __init__(self):
        self.items = []

    def step(self, value):
        self.items.append(json.loads(value))

    def finalize(self):
        return compact(self.items)


class Control:
    """Only adapt SQL dialect/serialization functions; exercise joins, gates and digest as written."""

    def __init__(self, db):
        self.db = db
        db.row_factory = sqlite3.Row
        for table, columns in [("table_manifest", manifest.MANIFEST_COLUMNS), ("audit_log", audit.AUDIT_COLUMNS)]:
            db.execute(f"CREATE TABLE {table} ({','.join('`' + c + '`' for c, _ in columns)})")
        db.create_function("regexp", 2, lambda p, s: bool(s and re.search(p, s)))
        db.create_function("unix_micros", 1, lambda us: us)
        db.create_function("timestamp_micros", 1, lambda us: us)
        db.create_function("clock_us", 0, lambda: micros(self.now))
        db.create_function("get_json_object", 2, lambda s, key: _json_value(s, key[2:]))
        db.create_function("typed_field", 2, _typed_field)
        db.create_function("size", 1, lambda s: len(json.loads(s)) if s else None)
        db.create_function("distinct_keys", 1, lambda s: len({k.lower() for k in json.loads(s or "[]")}))
        db.create_function("populated", 1, lambda s: all(k.strip() for k in json.loads(s or "[]")))
        db.create_function("quoted_keys", 1, lambda s: ", ".join(
            "`" + k.replace("`", "``") + "`" for k in json.loads(s or "[]")))
        db.create_function("regexp_extract", 3, lambda s, p, n: m[n] if (m := re.search(p, s or "")) else "")
        db.create_function("claim_revision", 1, _claim_revision)
        db.create_function("concat", -1, lambda *args: "".join(args))
        db.create_function("floor", 1, math.floor)
        db.create_function("array", -1, lambda *args: compact(args))
        db.create_function("to_json", 1, lambda s: s)
        db.create_aggregate("collect_list", 1, Collect)
        db.create_function("sort_array", 1, lambda s: compact(sorted(json.loads(s or "[]"))))
        db.create_function("sha2", 2, lambda s, bits: hashlib.new(f"sha{bits}", s.encode()).hexdigest())
        db.create_function("date_add", 2, lambda day, n: (datetime.fromisoformat(day) + timedelta(days=n)).date().isoformat())
        self.now = NOW

    def sql(self, statement, args):
        sql = re.sub(r"IDENTIFIER\(:catalog \|\| '\.' \|\| :schema \|\| '\.(\w+)'\)", r"\1", statement)
        sql = sql.replace(" AS STRING)", " AS TEXT)").replace("current_timestamp()", "clock_us()")
        sql = sql.replace("DATE '1970-01-01'", "'1970-01-01'").replace("REGEXP r'", "REGEXP '")
        sql = sql.replace("regexp_extract(detail, r'", "regexp_extract(detail, '")
        sql = sql.replace("(?U)", "").replace(r"\z", r"\Z").replace(r"\p{L}\p{N}_", r"\w")
        sql = sql.replace(r"\p{Cc}\p{Cs}", r"\x00-\x1f\x7f-\x9f\ud800-\udfff")
        sql = sql.replace("from_json(detail, 'expected_revision BIGINT').expected_revision", "claim_revision(detail)")
        sql = re.sub(r"from_json\((\w+_state), '[^']+'\)", r"\1", sql)
        sql = re.sub(r"s\.(pre|post)\.(\w+)", r"typed_field(s.\1, '\2')", sql)
        for field in ("old_keys", "new_keys"):
            sql = sql.replace(f"size(array_distinct(transform({field}, k -> lower(k))))", f"distinct_keys({field})")
            sql = sql.replace(f"forall({field}, k -> length(trim(k)) > 0)", f"populated({field})")
            sql = sql.replace(f"concat_ws(', ', transform({field}, k -> concat('`', replace(k,'`','``'), '`')))",
                              f"quoted_keys({field})")
        return SimpleNamespace(collect=lambda: [dict(r) for r in self.db.execute(sql, args)])

    def app(self, query, **scope):
        args = dict(catalog="cat", schema="sch", refresh_token="fresh", **scope)
        return self.sql((QUERIES / f"{query}.sql").read_text(), args).collect()

    def insert(self, table, **values):
        if table == "audit_log":
            values.setdefault("audit_id", uuid4().hex)
        self.db.execute(f"INSERT INTO {table} ({','.join('`' + k + '`' for k in values)}) "
                        f"VALUES ({','.join('?' for _ in values)})",
                        [micros(v) if isinstance(v, datetime) else v for v in values.values()])

    def table(self, name=NAME, state="VALIDATED", cycle="a", owner=None, last=None, rev=7, blockers=None):
        self.insert("table_manifest", full_name=name, catalog="c", schema="s", table_name=name.split(".")[-1],
                    state=state, state_revision=rev, operation_id=owner, last_operation_id=last,
                    conversion_cycle_id=cycle, po_enabled=False, blockers=blockers)

    def pair(self, name=NAME, cycle="a", start=START, end=END, **success):
        facts = dict(full_name=name, conversion_cycle_id=cycle, action="CONVERT", operation_id=f"convert:{cycle}",
                     uc_table_id=f"uc:{cycle}", runtime_version="serverless", plan_run_id=f"plan-{cycle}",
                     wave_id="w", sql_command="ALTER TABLE `" + name.replace(".", "`.`") + "` SET MANAGED;",
                     start_time=start, operator="worker", job_id="1", job_run_id="2")
        rows = [dict(facts, phase="STARTED", from_state="DRY_RUN_OK", to_state="CONVERTING",
                     created_at=start, pre_convert_version=2, pre_convert_num_files=0, pre_convert_size_bytes=12),
                dict(facts, phase="SUCCESS", from_state="CONVERTING", to_state="CONVERTED",
                     created_at=end, end_time=end) | success]
        for row in rows:
            row.setdefault("audit_id", uuid4().hex)
            self.insert("audit_log", **row)
        return rows

    def read(self, scope):
        return rollback_impact.read_impact(self, "cat", "sch", **scope, now=self.now)

    def compare(self, scope=TABLE):
        result = self.read(scope)
        rows = self.app("rollback_impact", **scope)
        assert result["evaluated_at"] == self.now
        assert rows and all(bool(r["complete"]) is result["complete"] for r in rows)
        assert all(r["recovery_digest"] == result["recovery_digest"] for r in rows)
        if not result["complete"]:
            assert result["recovery_digest"] is None
            assert not result["members"] and len(rows) == 1 and rows[0]["full_name"] is None
            return result
        assert all(r["member_count"] == len(rows) for r in rows)
        assert len(rows) == len(result["members"])
        for row, member in zip(rows, result["members"]):
            assert row["evaluated_at"] == micros(self.now)
            for key in ("full_name", "state", "operation_id", "conversion_cycle_id", "uc_table_id",
                        "disposition", "reason"):
                assert row[key] == member[key], key
            assert row["state_revision"] == str(member["state_revision"])
            for key in ("rollback_deadline", "cleanup_deadline"):
                assert row[key] == micros(member[key])
                assert row[f"{key}_us"] == (None if member[key] is None else str(micros(member[key])))
        return result


@pytest.fixture
def control():
    db = sqlite3.connect(":memory:")
    try:
        yield Control(db)
    finally:
        db.close()


def test_full_historical_set_precedes_current_cycle_filter(control):
    for name, state in [("z", "VALIDATED"), ("s", "CONVERTED"), ("e", "VALIDATED"),
                        ("u", "VALIDATED"), ("r", "ROLLED_BACK"), ("c", "CONVERTED")]:
        fn = f"c.s.{name}"
        control.table(fn, state, cycle="b" if name == "s" else "a",
                      owner="validate:busy" if name == "c" else None)
        if name == "e":
            control.pair(fn, start=START - timedelta(days=18), end=END - timedelta(days=18))
        else:
            control.pair(fn, runtime_version="different" if name == "u" else "serverless")
    control.pair("c.s.s", "b", START + timedelta(days=1), END + timedelta(days=1))
    impact = control.compare(WAVE)
    assert impact["complete"] and len(impact["recovery_digest"]) == 64
    assert [(m["full_name"], m["disposition"]) for m in impact["members"]] == [
        ("c.s.c", "UNVERIFIABLE"), ("c.s.e", "EXPIRED"), ("c.s.r", "ALREADY_ROLLED_BACK"),
        ("c.s.s", "SUPERSEDED"), ("c.s.u", "UNVERIFIABLE"), ("c.s.z", "ELIGIBLE")]
    assert impact["members"][3]["proof"]["conversion_cycle_id"] == "b"
    assert impact["members"][4]["proof"] is None
    assert control.compare(dict(WAVE, plan_run_id="plan-b"))["members"][0]["disposition"] == "ELIGIBLE"


def test_review_wire_format_exact_bigint_and_stable_clock(control):
    control.table(rev=2**53 + 1)
    events = control.pair()
    result = control.compare()
    member = result["members"][0]
    assert member["proof"] == cycles.proven_cycle(NAME, "a", events)
    payload = [["recovery-v1", NAME, "", "", ""],
               [[NAME, "VALIDATED", "9007199254740993", None, "a", "uc:a",
                 str(micros(START + timedelta(days=14))), str(micros(END + timedelta(days=14))), "ELIGIBLE"]]]
    digest = hashlib.sha256(compact(payload).encode()).hexdigest()
    assert result["recovery_digest"] == digest
    control.now += timedelta(seconds=10)
    assert control.compare()["recovery_digest"] == digest
    assert control.compare(WAVE)["recovery_digest"] != digest
    control.db.execute("UPDATE table_manifest SET state_revision=state_revision+1")
    assert control.compare()["recovery_digest"] != digest
    control.db.execute("UPDATE table_manifest SET state_revision=NULL")
    assert control.compare()["members"][0]["state_revision"] == 0


def test_non_actionable_members_and_utc_microseconds_are_bound_to_review(control):
    for name in ("c.s.é", "c.s.z"):
        control.table(name, owner="other" if name.endswith("é") else None)
        control.pair(name)
    result = control.compare(WAVE)
    assert [r["full_name"] for r in result["members"]] == ["c.s.z", "c.s.é"]
    digests = [result["recovery_digest"]]
    for update in (
        "UPDATE table_manifest SET operation_id='changed' WHERE full_name='c.s.é'",
        "UPDATE audit_log SET end_time=end_time+1 WHERE full_name='c.s.é'",
        "UPDATE audit_log SET uc_table_id='recreated' WHERE full_name='c.s.é'",
        "UPDATE audit_log SET start_time=start_time-1 WHERE phase='STARTED'",
    ):
        control.db.execute(update)
        digests.append(control.compare(WAVE)["recovery_digest"])
    control.now = START + timedelta(days=14, microseconds=-1)
    digests.append(control.compare(WAVE)["recovery_digest"])
    assert None not in digests and len(set(digests)) == len(digests)


def test_partial_transport_cannot_become_a_review(control, monkeypatch):
    control.table()
    control.pair()
    original = control.sql
    monkeypatch.setattr(control, "sql", lambda statement, args: SimpleNamespace(
        collect=lambda: original(statement, args).collect()[:1]))
    result = control.read(TABLE)
    assert not result["complete"] and result["recovery_digest"] is None


def test_same_size_duplicate_or_inconsistent_member_count_is_not_a_review(control, monkeypatch):
    for name in (NAME, "c.s.u"):
        control.table(name)
        control.pair(name)
    rows = control.sql(rollback_impact._READ, WAVE).collect()
    assert len(rows) == 4 and all(r["member_count"] == 2 for r in rows)
    first = [r for r in rows if r["full_name"] == NAME]
    for damaged in (first + first, [*rows[:-1], dict(rows[-1], member_count=1)]):
        monkeypatch.setattr(control, "sql", lambda statement, args: SimpleNamespace(collect=lambda: damaged))
        result = control.read(WAVE)
        assert not result["complete"] and result["recovery_digest"] is None


def test_duplicate_historical_member_cannot_replace_a_sibling_at_the_same_count(control):
    for name in (NAME, "c.s.u"):
        control.table(name)
        control.pair(name)
    assert len(control.compare(WAVE)["members"]) == 2
    control.db.execute("UPDATE audit_log SET full_name='c.s.t' WHERE full_name='c.s.u' AND phase='SUCCESS'")
    assert not control.compare(WAVE)["complete"]
    receipt, = control.app("rollback_impact", **WAVE)
    assert receipt["member_count"] == 2 and receipt["recovery_digest"] is None


RECOVER = dict(TABLE, recover_operation_id="rollback:x")


def _field(detail, key):
    try:
        data = json.loads(detail or "{}")
        return data.get(key) if isinstance(data, dict) else None
    except ValueError:
        return None


def _claim_revision(detail):
    rev = _field(detail, "expected_revision")
    return rev if type(rev) is int else None


def _json_value(value, key):
    item = _field(value, key)
    return item if isinstance(item, str) or item is None else compact(item)


def _typed_field(value, key):
    item = _field(value, key)
    if key == "clustering_columns":
        return compact(item) if isinstance(item, list) and all(isinstance(k, str) for k in item) else None
    return item if type(item) is bool else None


def claim(control, state, op, rev=7):
    converting = op == "convert:a"
    start = START if converting else END
    offset = 3 if state == "BLOCKED" else 1 if state in ("CONVERTED", "VALIDATED") else 2
    control.insert("audit_log", full_name=NAME, operation_id=op, action="LIFECYCLE_CLAIM", phase="STARTED",
                   from_state="DRY_RUN_OK" if converting else "CONVERTED" if state == "CONVERTED" else "VALIDATED",
                   start_time=start, created_at=start, conversion_cycle_id=None if converting else "a",
                   operator="worker", job_id="1", job_run_id="2",
                   detail=compact(dict(kind="claim_requested", workspace_id="9", expected_revision=rev-offset)))


def _intent(**changes):
    return dict(full_name=NAME, action="ROLLBACK", phase="STARTED", operation_id="rollback:x",
                conversion_cycle_id="a", uc_table_id="uc:a", start_time=END + timedelta(minutes=1),
                operator="worker", job_id="1", job_run_id="2", created_at=END + timedelta(minutes=1),
                detail="reason='review'", runtime_version="serverless", sql_command="ALTER TABLE `c`.`s`.`t` UNSET MANAGED;",
                from_state="VALIDATED", to_state="ROLLING_BACK") | changes


def failure(control, **changes):
    at = END + timedelta(minutes=2)
    control.insert("audit_log", **(_intent(phase="FAILED", from_state="ROLLING_BACK", to_state="BLOCKED",
                                         start_time=at, end_time=at, created_at=at) | changes))


@pytest.mark.parametrize("case", WIRE["cases"], ids=lambda c: c["id"])
def test_actual_python_and_sql_share_mcp_receipt_bytes(control, case):
    scope = dict(TABLE, full_name="") | case["selector"]
    op = scope["recover_operation_id"]
    for partial in case["members"]:
        row = WIRE["base"] | (WIRE["pending"] if op else {}) | partial
        rev = int(row["state_revision"])
        control.table(row["full_name"], state=row["state"], owner=row["operation_id"], rev=rev,
                      blockers=row.get("blockers"), last=row.get("last_operation_id"))
        control.pair(row["full_name"])
        if op:
            claim(control, row["state"], op, rev)
            if op.startswith("rollback:"):
                control.insert("audit_log", **_intent())
                if row["state"] == "BLOCKED":
                    failure(control)
    result = control.compare(scope)
    assert result["recovery_digest"] == case["digest"]
    for actual, partial in zip(control.app("rollback_impact", **scope), case["members"]):
        expected = WIRE["base"] | (WIRE["pending"] if op else {}) | partial
        for key, value in expected.items():
            assert actual[key] == (micros(recovery.utc(value)) if key in (
                "evaluated_at", "rollback_deadline", "cleanup_deadline") else value), key


@pytest.mark.parametrize("state", ["CONVERTED", "VALIDATED"])
@pytest.mark.parametrize("scope", [{}, dict(plan_run_id="plan-a", wave_id="w")])
def test_interruption_after_rollback_intent_before_advance(control, state, scope):
    control.table(state=state, owner="rollback:x")
    events = control.pair()
    claim(control, state, "rollback:x")
    before = control.compare(RECOVER)
    assert before["members"][0]["disposition"] == "UNVERIFIABLE"
    intent = _intent(from_state=state, **scope)
    control.insert("audit_log", **intent)
    review = control.compare(RECOVER)
    member, = review["members"]
    assert (member["disposition"], member["reason"]) == ("RECOVERY_PENDING", "inspect_operation")
    assert member["operation_id"] == "rollback:x"
    assert member["proof"] == cycles.proven_cycle(NAME, "a", [*events, intent])
    assert member["proof"]["operation_id"] == "convert:a"
    assert member["rollback_deadline"] == START + timedelta(days=14)
    assert member["cleanup_deadline"] == END + timedelta(days=14)
    assert review["recovery_digest"] != before["recovery_digest"]
    for selector in (TABLE, WAVE, dict(RECOVER, recover_operation_id="rollback:y")):
        assert control.compare(selector)["members"][0]["disposition"] == "UNVERIFIABLE"
    control.now += timedelta(days=30)  # inspection only; 06 must separately authorize any retry
    assert control.compare(RECOVER)["recovery_digest"] == review["recovery_digest"]


@pytest.mark.parametrize("changes", [
    dict(full_name="c.s.u"), dict(phase="FAILED"), dict(phase="SUCCESS"), dict(operation_id="rollback:y"),
    dict(conversion_cycle_id="other"), dict(uc_table_id="other"), dict(uc_table_id=None),
    dict(from_state="CONVERTED"), dict(to_state="BLOCKED"), dict(start_time=None),
    dict(start_time=END - timedelta(microseconds=1)), dict(start_time=NOW + timedelta(microseconds=1)),
    dict(end_time=NOW), dict(plan_run_id="other", wave_id="w"), dict(wave_id="w"),
    dict(sql_command="other"), dict(detail=None), dict(detail="reason=' '"), dict(runtime_version=""),
])
def test_pre_advance_requires_exact_current_rollback_intent(control, changes):
    control.table(owner="rollback:x")
    control.pair()
    claim(control, "VALIDATED", "rollback:x")
    control.insert("audit_log", **_intent(**changes))
    assert control.compare(RECOVER)["members"][0]["disposition"] == "UNVERIFIABLE"


@pytest.mark.parametrize("phase", ["STARTED", "SUCCESS", "FAILED", "SKIPPED"])
def test_pre_advance_never_accepts_a_second_intent_or_outcome(control, phase):
    control.table(owner="rollback:x")
    control.pair()
    claim(control, "VALIDATED", "rollback:x")
    control.insert("audit_log", **_intent())
    control.insert("audit_log", **_intent(phase=phase))
    assert control.compare(RECOVER)["members"][0]["disposition"] == "UNVERIFIABLE"


@pytest.mark.parametrize("outcome", ["ROLLING_BACK", "BLOCKED", "ROLLED_BACK"])
def test_after_advance_recognizes_outcome_before_manifest_publication(control, outcome):
    control.table(state="ROLLING_BACK", owner="rollback:x")
    control.pair()
    claim(control, "ROLLING_BACK", "rollback:x")
    control.insert("audit_log", **_intent(detail=compact({"reason": "review"})))
    failure(control, phase="SUCCESS" if outcome == "ROLLED_BACK" else "FAILED", to_state=outcome)
    assert control.compare(RECOVER)["members"][0]["disposition"] == "RECOVERY_PENDING"
    control.db.execute("UPDATE audit_log SET detail='other' WHERE to_state=?", (outcome,))
    assert control.compare(RECOVER)["members"][0]["disposition"] == "UNVERIFIABLE"


def _interrupted_rollback(control):
    control.table(state="ROLLING_BACK", owner="rollback:x")
    control.pair()
    claim(control, "ROLLING_BACK", "rollback:x")
    control.insert("audit_log", **_intent())
    failure(control, phase="SUCCESS", to_state="ROLLED_BACK")


def _observation(**changes):
    return _intent(action="RECONCILE", phase="SUCCESS", operation_id="convert:bookkeeping", sql_command=None,
                   plan_run_id="plan-a", wave_id="w", from_state="CONVERTING", to_state="CONVERTED",
                   detail="RECONCILE_CONVERT: observed MANAGED; prior operation=convert:a; reason='repair'",
                   start_time=None, end_time=END, created_at=END) | changes


def _reversal(kind, keys=None):
    po = kind == opt.REVERSE_PO
    before = (dict(source="live", po_enabled=False, po_setting="DISABLE") if po else
              dict(source="live", partition_columns=[], clustering_columns=keys or [], cluster_by_auto=False))
    after = dict(before, po_enabled=True, po_setting="ENABLE") if po else dict(before, cluster_by_auto=True)
    at = END + timedelta(minutes=4 if po else 3)
    source = _intent(action="ENABLE_PREDICTIVE_OPTIMIZATION" if po else "ENABLE_AUTO_LIQUID",
                     operation_id="optimize:1", from_state=compact(before), to_state=None,
                     sql_command=opt.build_enable_po_sql(NAME) if po else opt.build_enable_auto_liquid_sql(NAME),
                     start_time=END, created_at=END)
    reversal = _intent(sql_command=opt.reversal_statement(NAME, kind, before), from_state=None, to_state=None,
                       detail=f"finalize-reconcile {kind} reason='review'", start_time=at, created_at=at)
    return [source, dict(source, phase="SUCCESS", to_state=compact(dict(after, verified=True)), end_time=END),
            reversal, dict(reversal, phase="SUCCESS", detail=f"finalize-reconcile {kind} verified=True :: {{}}",
                           start_time=None, end_time=at)]


@pytest.mark.parametrize("extra", [
    [_observation()], _reversal(opt.REVERSE_PO), _reversal(opt.REVERSE_AUTO_LIQUID),
    [_observation(), *_reversal(opt.REVERSE_AUTO_LIQUID, ["x`y", "region"]), *_reversal(opt.REVERSE_PO)],
])
def test_verified_bookkeeping_is_not_another_unset(control, extra):
    _interrupted_rollback(control)
    original = control.compare(RECOVER)
    for row in extra:
        control.insert("audit_log", **row)
    assert control.compare(RECOVER) == original
    receipt, = control.app("rollback_impact", **RECOVER)
    assert receipt["recovery_kind"] == "ROLLBACK_SUCCESS"


@pytest.mark.parametrize("changes", [
    dict(operation_id="convert:a"), dict(end_time=START), dict(created_at=NOW), dict(error_message="unverified"),
    dict(detail="unrelated"), dict(uc_table_id="other"), dict(sql_command="other"), dict(plan_run_id="other"),
    dict(from_state="ROLLING_BACK"), dict(to_state="ROLLED_BACK"), dict(phase="FAILED"), dict(job_id=None), {},
])
def test_only_exact_prior_conversion_observation_is_allowed(control, changes):
    _interrupted_rollback(control)
    control.insert("audit_log", **_observation(**changes))
    if not changes:
        control.insert("audit_log", **_observation())
    assert control.compare(RECOVER)["members"][0]["disposition"] == "UNVERIFIABLE"


@pytest.mark.parametrize("extra", [
    _observation(detail="unrelated"), _observation(uc_table_id="other"), _observation(error_class="bad"),
    _intent(action="CLEANUP"), _intent(action="CONVERT", conversion_cycle_id="other"),
    _intent(conversion_cycle_id=None), _intent(conversion_cycle_id="other"),
])
def test_intervening_history_also_blocks_ordinary_requests(control, extra):
    control.table()
    control.pair()
    control.insert("audit_log", **extra)
    assert control.compare()["members"][0]["disposition"] == "UNVERIFIABLE"
    assert not control.app("rollback_candidates")
    control.now += timedelta(days=30)
    assert not control.app("cleanup_candidates")


def test_one_valid_observation_preserves_ordinary_review(control):
    control.table()
    control.pair()
    original = control.compare()
    control.insert("audit_log", **_observation())
    assert control.compare() == original
    assert control.app("rollback_candidates")[0]["within_window"]
    control.insert("audit_log", **_observation())
    assert control.compare()["members"][0]["disposition"] == "UNVERIFIABLE"
    assert not control.app("rollback_candidates")


@pytest.mark.parametrize("fault", ["missing_source", "wrong_sql", "unverified", "wrong_worker", "early",
                                   "duplicate", "wrong_operation", "orphan", "failed", "no_unset", "false_flag"])
def test_ambiguous_or_unrelated_reversals_still_block_inspection(control, fault):
    _interrupted_rollback(control)
    rows = _reversal(opt.REVERSE_PO)
    if fault == "missing_source":
        rows = rows[2:]
    elif fault == "wrong_sql":
        rows[-2]["sql_command"] = rows[-1]["sql_command"] = opt.build_disable_po_sql("c.s.other")
    elif fault == "unverified":
        rows[-1]["detail"] = "finalize-reconcile REVERSE_PO verified=False"
    elif fault == "wrong_worker":
        rows[-1]["job_id"] = "99"
    elif fault == "early":
        rows[-2]["start_time"] = END
    elif fault == "duplicate":
        rows.extend(rows[-2:])
    elif fault == "wrong_operation":
        rows[-2]["operation_id"] = "rollback:other"
    elif fault == "orphan":
        rows.pop()
    elif fault == "failed":
        rows[-1]["phase"] = "FAILED"
    elif fault == "no_unset":
        control.db.execute("UPDATE audit_log SET phase='FAILED' WHERE action='ROLLBACK' AND phase='SUCCESS'")
    elif fault == "false_flag":
        rows[1]["to_state"] = opt.po_state_json("ENABLE", True, verified=False)
    for row in rows:
        control.insert("audit_log", **row)
    assert control.compare(RECOVER)["members"][0]["disposition"] == "UNVERIFIABLE"


def test_pre_advance_needs_owner_and_proven_conversion(control):
    control.table(owner="rollback:y")
    control.pair()
    claim(control, "VALIDATED", "rollback:x")
    control.insert("audit_log", **_intent())
    assert control.compare(RECOVER)["members"][0]["disposition"] == "UNVERIFIABLE"
    control.db.execute("UPDATE table_manifest SET operation_id='rollback:x'")
    control.db.execute("UPDATE audit_log SET uc_table_id='other' WHERE action='CONVERT' AND phase='SUCCESS'")
    assert control.compare(RECOVER)["members"][0]["disposition"] == "UNVERIFIABLE"


def test_valid_conversion_but_unrepresentable_deadline_is_not_recoverable(control):
    control.now = datetime.max.replace(tzinfo=timezone.utc)
    control.table(owner="rollback:x")
    control.pair(end=control.now - timedelta(days=14) + timedelta(microseconds=1))
    control.insert("audit_log", **_intent(start_time=control.now))
    member, = control.compare(RECOVER)["members"]
    assert member["proof"] and member["reason"] == "deadline_overflow"
    assert member["disposition"] == "UNVERIFIABLE"
    assert member["rollback_deadline"] is member["cleanup_deadline"] is None


@pytest.mark.parametrize("state,owner,last,requested,failed,expected", [
    ("CONVERTING", "convert:a", None, "convert:a", False, "RECOVERY_PENDING"),
    ("CONVERTING", "convert:b", None, "convert:b", False, "UNVERIFIABLE"),
    ("ROLLING_BACK", "rollback:x", None, "rollback:x", False, "RECOVERY_PENDING"),
    ("ROLLING_BACK", "rollback:x", None, "", False, "UNVERIFIABLE"),
    ("ROLLING_BACK", "rollback:x", None, "rollback:y", False, "UNVERIFIABLE"),
    ("BLOCKED", None, "rollback:x", "rollback:x", True, "RECOVERY_PENDING"),
    ("BLOCKED", None, "rollback:x", "rollback:x", False, "UNVERIFIABLE"),
    ("BLOCKED", None, "another", "rollback:x", True, "UNVERIFIABLE"),
    ("BLOCKED", "other", "rollback:x", "rollback:x", True, "UNVERIFIABLE"),
    ("VALIDATED", None, None, "rollback:x", True, "UNVERIFIABLE"),
])
def test_exact_recovery_is_bookkeeping_not_age_permission(control, state, owner, last, requested, failed, expected):
    control.now += timedelta(days=30)
    control.table(state=state, owner=owner, last=last, blockers="rollback_failed" if state == "BLOCKED" else None)
    control.pair()
    claim(control, state, requested)
    if requested.startswith("rollback:"):
        control.insert("audit_log", **_intent())
    if failed:
        failure(control)
    result = control.compare(dict(TABLE, recover_operation_id=requested))
    assert result["members"][0]["disposition"] == expected
    if requested:
        assert control.compare()["recovery_digest"] != result["recovery_digest"]
    control.db.execute("UPDATE audit_log SET uc_table_id=NULL WHERE phase='STARTED'")
    assert control.compare(dict(TABLE, recover_operation_id=requested))["members"][0]["disposition"] == "UNVERIFIABLE"


@pytest.mark.parametrize("op,marker", [("convert:a", "VERIFICATION_FAILED"), ("rollback:x", "rollback_failed")])
@pytest.mark.parametrize("active", [False, True])
def test_blocked_requires_exact_marker_owner_claim_and_cycle(control, op, marker, active):
    scope = dict(TABLE, recover_operation_id=op)
    control.table(state="BLOCKED", owner=op if active else None, last=None if active else op, blockers=marker)
    control.pair()
    if op.startswith("rollback:"):
        control.insert("audit_log", **_intent())
        failure(control)
    assert control.compare(scope)["members"][0]["disposition"] == "UNVERIFIABLE"
    claim(control, "BLOCKED", op)
    assert control.compare(scope)["members"][0]["disposition"] == "RECOVERY_PENDING"
    for damage in [
        "UPDATE table_manifest SET blockers=NULL",
        "UPDATE table_manifest SET blockers=blockers || ',other'",
        "UPDATE table_manifest SET operation_id='other'",
        "UPDATE table_manifest SET state_revision=state_revision+1",
        "UPDATE audit_log SET error_class='failure' WHERE phase='SUCCESS'",
        "UPDATE audit_log SET created_at=created_at+1 WHERE action='CONVERT' AND phase='STARTED'",
        "UPDATE audit_log SET operator='other' WHERE phase='SUCCESS'",
        "UPDATE audit_log SET job_id='01'",
        "UPDATE audit_log SET detail='{' WHERE action='LIFECYCLE_CLAIM'",
        "UPDATE audit_log SET sql_command='other' WHERE action='CONVERT'",
        "UPDATE audit_log SET audit_id='reused'",
        "INSERT INTO audit_log(full_name,action,conversion_cycle_id) VALUES ('c.s.t','CONVERT','later')",
        "INSERT INTO audit_log(full_name,action,conversion_cycle_id) VALUES ('C.s.t','ROLLBACK','a')",
        "UPDATE audit_log SET phase='FAILED' WHERE action='CONVERT' AND phase='SUCCESS'",
        "UPDATE audit_log SET uc_table_id='foreign' WHERE phase IN ('FAILED','SUCCESS')",
        "INSERT INTO audit_log SELECT * FROM audit_log WHERE action='LIFECYCLE_CLAIM'",
        "INSERT INTO audit_log SELECT * FROM audit_log WHERE phase='SUCCESS'",
        "INSERT INTO audit_log(full_name,action,conversion_cycle_id) VALUES ('c.s.t','ROLLBACK','a')",
        "INSERT INTO audit_log(full_name,action,conversion_cycle_id) VALUES ('c.s.t','CLEANUP','a')",
    ]:
        control.db.execute("SAVEPOINT valid")
        control.db.execute(damage)
        assert control.compare(scope)["members"][0]["disposition"] == "UNVERIFIABLE", damage
        control.db.execute("ROLLBACK TO valid")


@pytest.mark.parametrize("case", CASES, ids=lambda c: c["id"])
def test_candidate_queries_and_review_match_strict_utc_policy(control, case):
    control.now = recovery.utc(case["now"])
    control.table()
    control.pair(start=recovery.utc(case["start"]), end=recovery.utc(case["end"]))
    if control.now is None:  # current_timestamp() cannot be missing in the warehouse
        assert not control.read(TABLE)["complete"]
        return
    member = control.compare()["members"][0]
    assert (member["disposition"] == "ELIGIBLE") is case["rollback"]
    candidates = control.app("rollback_candidates")
    assert bool(candidates and candidates[0]["within_window"]) is case["rollback"]
    if candidates:
        assert candidates[0]["deadline_at"] == micros(member["rollback_deadline"])
        assert candidates[0]["disposition"] == member["disposition"]
        assert candidates[0]["reason"] == member["reason"]
    cleanup = control.app("cleanup_candidates")
    assert bool(cleanup) is case["cleanup"]
    if cleanup:
        assert cleanup[0]["deadline_at"] == micros(member["cleanup_deadline"])


@pytest.mark.parametrize("damage", [
    "UPDATE audit_log SET start_time=NULL WHERE phase='SUCCESS'",
    "UPDATE audit_log SET start_time=-62135596800000001 WHERE phase='STARTED'",
    "UPDATE audit_log SET end_time=253402300800000000 WHERE phase='SUCCESS'",
    "INSERT INTO audit_log(full_name,action,phase,end_time) VALUES ('c.s.t','CONVERT','SUCCESS',-62135596800000001)",
    "UPDATE audit_log SET pre_convert_version=-1",
    "UPDATE audit_log SET sql_command=' '",
    "UPDATE audit_log SET wave_id='other' WHERE phase='STARTED'",
    "UPDATE audit_log SET operation_id='operator' WHERE phase='STARTED'",
    "UPDATE audit_log SET from_state='BLOCKED' WHERE phase='SUCCESS'",
    "UPDATE audit_log SET to_state='BLOCKED' WHERE phase='STARTED'",
    "UPDATE audit_log SET conversion_cycle_id=NULL",
    "INSERT INTO audit_log SELECT * FROM audit_log WHERE phase='STARTED'",
    "INSERT INTO audit_log(full_name,action,phase) VALUES ('c.s.t','CONVERT','SUCCESS')",
    "INSERT INTO audit_log(full_name,action,phase,end_time) SELECT full_name,action,phase,end_time "
    "FROM audit_log WHERE phase='SUCCESS'",
])
def test_ambiguous_or_legacy_evidence_is_not_a_candidate(control, damage):
    control.table()
    control.pair()
    control.db.execute(damage)
    assert control.compare()["members"][0]["disposition"] == "UNVERIFIABLE"
    assert not control.app("rollback_candidates")
    control.now += timedelta(days=30)
    assert not control.app("cleanup_candidates")


@pytest.mark.parametrize("damage", [
    "UPDATE audit_log SET sql_command='ALTER TABLE `c`.`s`.`u` SET MANAGED;'",
    "UPDATE audit_log SET sql_command='ALTER TABLE c.s.t SET MANAGED;'",
    "UPDATE audit_log SET sql_command='ALTER TABLE `c`.`s`.`t` UNSET MANAGED;'",
    "UPDATE audit_log SET audit_id=NULL WHERE phase='SUCCESS'",
    "UPDATE audit_log SET audit_id='reused'",
    "UPDATE audit_log SET error_message='bad' WHERE phase='SUCCESS'",
    "UPDATE audit_log SET error_class='failed' WHERE phase='SUCCESS'",
    "INSERT INTO audit_log(full_name,action,audit_id) SELECT 'else.s.t','ROLLBACK',audit_id FROM audit_log LIMIT 1",
    "INSERT INTO audit_log(full_name,action,phase) VALUES ('C.s.t','CONVERT','SUCCESS')",
    "INSERT INTO audit_log(full_name,action,phase) VALUES ('c.s.T','ROLLBACK','STARTED')",
])
def test_no_impact_candidate_or_historical_count_without_real_command_proof(control, damage):
    control.table()
    control.pair()
    control.db.execute(damage)
    for scope in (TABLE, WAVE):
        member, = control.compare(scope)["members"]
        assert member["proof"] is None and member["disposition"] == "UNVERIFIABLE"
    assert not control.app("rollback_candidates")
    assert not control.app("burndown_from_audit_log")
    control.now += timedelta(days=30)
    assert not control.app("cleanup_candidates")


def test_uniform_proof_and_unowned_unset_intent(control):
    control.table()
    control.pair()
    control.db.execute("UPDATE audit_log SET sql_command='ALTER TABLE `c`.`s`.`t` SET MANAGED TRUNCATE UNIFORM HISTORY;'")
    assert control.compare()["members"][0]["disposition"] == "ELIGIBLE"
    control.insert("audit_log", **_intent())
    for scope in (TABLE, WAVE):
        member, = control.compare(scope)["members"]
        assert member["proof"] and member["disposition"] == "UNVERIFIABLE"
    assert not control.app("rollback_candidates")
    assert control.app("burndown_from_audit_log")[0]["converted_tables"] == 1
    control.now += timedelta(days=30)
    assert not control.app("cleanup_candidates")


@pytest.mark.parametrize("scope", [
    dict(TABLE, full_name=""), dict(TABLE, plan_run_id="plan-a"), dict(TABLE, wave_id="w"),
    dict(WAVE, full_name=NAME), dict(WAVE, plan_run_id=""), dict(WAVE, wave_id=""),
    dict(WAVE, recover_operation_id="rollback:x"), dict(WAVE, wave_id="w,w"),
    dict(TABLE, full_name="c.s.*"), dict(TABLE, recover_operation_id=" op"),
    dict(TABLE, recover_operation_id="op\n"), dict(WAVE, plan_run_id="missing"),
])
def test_invalid_or_empty_scope_never_produces_a_digest(control, scope):
    control.table()
    control.pair()
    assert not control.compare(scope)["complete"]


@pytest.mark.parametrize("damage", ["missing", "duplicate", "case_alias", "repeated_success", "negative_revision"])
def test_partial_or_ambiguous_scope_never_produces_a_digest(control, damage):
    control.table()
    control.pair()
    if damage == "missing":
        control.pair("c.s.missing")
    elif damage == "duplicate":
        control.table()
    elif damage == "case_alias":
        control.table("c.s.T")
    elif damage == "negative_revision":
        control.db.execute("UPDATE table_manifest SET state_revision=-1")
    else:
        control.pair()
    assert not control.compare(WAVE)["complete"]


def test_picker_excludes_conflicting_owner_and_rollback_and_never_promises_unknown_po(control):
    for name in ("claimed", "unknown", "on", "reversed"):
        fn = f"c.s.{name}"
        control.table(fn, owner="cleanup:busy" if name == "claimed" else None)
        control.pair(fn)
    control.db.execute("UPDATE table_manifest SET po_enabled=NULL WHERE table_name='unknown'")
    control.db.execute("UPDATE table_manifest SET po_enabled=1 WHERE table_name='on'")
    control.insert("audit_log", full_name="c.s.reversed", action="ROLLBACK", phase="SUCCESS",
                   conversion_cycle_id="a", uc_table_id="uc:a")
    assert {r["full_name"] for r in control.app("rollback_candidates")} == {"c.s.on", "c.s.unknown"}
    assert control.compare(dict(TABLE, full_name="c.s.reversed"))["members"][0]["disposition"] == "UNVERIFIABLE"
    control.now += timedelta(days=30)
    assert [(r["full_name"], r["disposition"]) for r in control.app("cleanup_candidates")] == [
        ("c.s.on", "SKIP_PO")]


def test_standalone_app_queries_embed_one_cycle_predicate():
    queries = [(QUERIES / f"{name}.sql").read_text() for name in (
        "rollback_candidates", "cleanup_candidates", "rollback_impact", "burndown_from_audit_log")]
    assert len({q.split("), pairs AS (")[1].split("\n), ")[0] for q in queries}) == 1
    assert len({q.split("), proven AS (")[1].split("\n), ")[0] for q in queries[:3]}) == 1
    assert len({q.split("WITH audited AS (")[1].split("\n)\nSELECT")[0] for q in queries[:2]}) == 1
    assert len({re.split(r"\n\), (?:events|history) AS", q.split("audited AS (")[1])[0]
                for q in [*queries, rollback_impact._READ]}) == 1
    assert len({re.split(r"\n\), (?:candidates|scope_log) AS", q.split("), rollback_history AS (")[1])[0]
                for q in queries[:3]}) == 1
    assert (queries[2].split("), rollback_history AS (")[1].split("\n), facts AS")[0]
            == rollback_impact._READ.split("), rollback_history AS (")[1].split("\n)\nSELECT")[0])


def test_bounded_membership_before_proof_and_exact_limit(control):
    control.db.executemany("INSERT INTO table_manifest(full_name,state,state_revision) VALUES (?,'VALIDATED',0)",
                           [(f"c.s.t{n}",) for n in range(10000)])
    control.db.execute("INSERT INTO audit_log(full_name,action,phase,plan_run_id,wave_id) "
                       "SELECT full_name,'CONVERT','SUCCESS','plan-a','w' FROM table_manifest")
    result = control.compare(WAVE)
    assert result["complete"] and len(result["members"]) == 10000
    control.table()
    control.pair()
    assert not control.compare(WAVE)["complete"]


def test_burndown_counts_first_proven_success_by_utc_completion_not_observation(control):
    control.pair()
    control.pair(NAME, "b", START + timedelta(days=1), END + timedelta(days=1))
    control.pair("c.s.u", runtime_version="mismatch")
    control.pair("c.s.v", start=START + timedelta(days=1), end=END + timedelta(days=1))
    control.insert("audit_log", full_name="c.s.other", action="RECONCILE", phase="SUCCESS",
                   to_state="CONVERTED", end_time=END)
    assert control.app("burndown_from_audit_log") == [
        dict(event_date="2026-01-01", converted_tables=1, cumulative_converted=1),
        dict(event_date="2026-01-02", converted_tables=1, cumulative_converted=2)]


def _reconverted(control, *, second_start=None):
    """Cycle a converts in plan-a/w, is rolled back, then cycle b converts in the same pair."""
    control.table(cycle="b")
    control.pair()
    restored = END + timedelta(hours=1)
    control.insert("audit_log", full_name=NAME, action="ROLLBACK", phase="SUCCESS", conversion_cycle_id="a",
                   uc_table_id="uc:a", operation_id="rollback:a", plan_run_id="plan-a", wave_id="w",
                   from_state="ROLLING_BACK", to_state="ROLLED_BACK", created_at=restored, end_time=restored)
    start = second_start or END + timedelta(hours=2)
    rows = control.pair(cycle="b", start=start, end=start + timedelta(seconds=30))
    control.db.execute("UPDATE audit_log SET plan_run_id='plan-a', uc_table_id='uc:a' "
                       "WHERE conversion_cycle_id='b'")
    return rows


def test_wave_review_after_reconversion_reviews_only_the_current_cycle(control):
    _reconverted(control)
    result = control.compare(WAVE)
    assert result["complete"] and [m["conversion_cycle_id"] for m in result["members"]] == ["b"]
    assert result["members"][0]["disposition"] == "ELIGIBLE"
    # The table selector reaches the same member and evidence (selector differs, so the digest does).
    single = control.compare(TABLE)
    assert [m["conversion_cycle_id"] for m in single["members"]] == ["b"]
    assert single["recovery_digest"] != result["recovery_digest"]


@pytest.mark.parametrize("damage", ["tie", "null_cycle", "null_end"])
def test_wave_review_after_reconversion_still_fails_closed_on_ambiguity(control, damage):
    rows = _reconverted(control)
    success = rows[1]["audit_id"]
    if damage == "tie":
        control.db.execute("UPDATE audit_log SET end_time=? WHERE audit_id=?", [micros(END), success])
    elif damage == "null_cycle":
        control.db.execute("UPDATE audit_log SET conversion_cycle_id=NULL WHERE audit_id=?", [success])
    else:
        control.db.execute("UPDATE audit_log SET end_time=NULL WHERE audit_id=?", [success])
    assert not control.compare(WAVE)["complete"]
