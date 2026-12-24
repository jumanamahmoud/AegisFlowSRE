"""
backend/tests/test_runbook_checks.py
=====================================
A runbook's checks, known failures, links in alerts, old versions and what the
AI gets of it (module 10, FR-11).
"""

from __future__ import annotations

import json
import time
from datetime import datetime, timedelta, timezone

import httpx
import pytest
import yaml

from database.knowledge_store import KnowledgeStore
from engine.knowledge import match_runbook, rank_runbooks
from routers.knowledge import get_check_runner, get_evidence_config
from services import knowledge
from services.evidence import EvidenceSettings
from services.incident_service import analyze_and_record
from services.runbook_checks import RunbookChecker, label, verdict
from tests.conftest import make_pipeline_state
from tests.test_knowledge import ADMIN, ALICE, RUNBOOK, SLOW, VIEWER, Env, inc

NOW = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)
OPENED = NOW - timedelta(minutes=10)
CONFIG = {"checkout-api": {
    "logs": '{service="checkout-api"} |~ "ERROR"',
    "metrics": [{"name": "Pool in use", "unit": "ratio", "query": "pool"}, {"name": "p95", "unit": "ms", "query": "p95"}]}}
POOL = {"kind": "metric", "service_id": "checkout-api", "metric": "Pool in use", "unit": "ratio", "op": "above", "value": 90,
        "confirms": True, "if_yes": "Kill idle connections", "if_no": "Look at the bank"}
LOGS = {"kind": "logs", "service_id": "checkout-api", "contains": "too many (clients)", "confirms": True}
DEPLOY = {"kind": "deploy", "service_id": None, "hours": 1, "confirms": False, "if_yes": "Roll it back"}


@pytest.fixture
def env():
    return Env()


def checker(values=None, lines=(), deploys=(), known=True, config=CONFIG, seen=None, **settings):
    """A checker on made-up Prometheus and Loki answers."""
    def handle(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        if "query_range" in request.url.path:
            stream = [{"values": [[str(int(NOW.timestamp() * 1e9)), line] for line in lines]}] if lines else []
            return httpx.Response(200, json={"status": "success", "data": {"result": stream}})
        value = (values or {}).get(request.url.params["query"])
        if isinstance(value, int) and value >= 500:
            return httpx.Response(value)
        result = [] if value is None else [{"value": [0, str(value)]}]
        return httpx.Response(200, json={"status": "success", "data": {"resultType": "vector", "result": result}})

    return RunbookChecker(
        settings=EvidenceSettings(**{"prometheus_url": "http://prom", "loki_url": "http://loki", **settings}),
        config_lookup=lambda: config, deploy_lookup=lambda ids, since, until: list(deploys),
        deploys_known=lambda sid: known, http_client=lambda: httpx.Client(transport=httpx.MockTransport(handle)),
        clock=lambda: NOW)


def answer(check, **kw):
    run = checker(**kw).run([{"id": "r", "checks": [check]}], inc(created_at=OPENED.isoformat()))
    return run["runbooks"]["r"]["results"][0]


class TestAnswers:
    @pytest.mark.parametrize("value, op, limit, said, then", [
        (1.0, "above", 90, "yes", "Kill idle connections"), (0.4, "above", 90, "no", "Look at the bank"),
        (0.9, "above", 90, "no", "Look at the bank"),  # above means above
        (0.4, "below", 50, "yes", "Kill idle connections"),
    ])
    def test_a_ratio_is_compared_as_a_percentage(self, value, op, limit, said, then):
        r = answer({**POOL, "op": op, "value": limit}, values={"pool": value})
        assert (r["answer"], r["then"]) == (said, then)
        assert r["detail"] == f"{value * 100:.1f}% now" and r["label"] == f"Pool in use on checkout-api is {op} {limit}%"

    @pytest.mark.parametrize("kw, why", [
        ({"values": {}}, "no value"), ({"values": {"pool": "NaN"}}, "no value"), ({"values": {"pool": 503}}, "HTTP 503"),
        ({"prometheus_url": None}, "isn't connected"), ({"config": {}}, "any more"),
        ({"config": {"checkout-api": {"metrics": [{"name": "Pool in use", "unit": "ms", "query": "pool"}]}}}, "unit has changed"),
    ])
    def test_what_cannot_be_read_is_unknown_with_the_reason(self, kw, why):
        r = answer(POOL, **kw)
        assert r["answer"] == "unknown" and why in r["detail"] and r["then"] is None

    def test_logs_look_for_the_text_as_it_is(self):
        seen = []
        r = answer(LOGS, lines=["ERROR too many (clients) password=hunter2"], seen=seen)
        assert r["answer"] == "yes" and r["detail"].startswith("1 line in the last 30 min") and "hunter2" not in r["detail"]
        query = seen[0].url.params["query"]
        assert query.startswith(CONFIG["checkout-api"]["logs"] + " |~ ")
        assert json.loads(query.split(" |~ ")[-1]) == r"(?i)too\ many\ \(clients\)"
        assert answer(LOGS)["answer"] == "no"
        assert answer(LOGS, config={"checkout-api": {}})["answer"] == "unknown"

    def test_text_cannot_break_out_of_the_log_query(self):
        seen = []
        answer({**LOGS, "contains": 'x" or {a="b'}, seen=seen)
        added = seen[0].url.params["query"][len(CONFIG["checkout-api"]["logs"] + " |~ "):]
        assert json.loads(added).startswith("(?i)x")  # still one quoted text

    def test_deploys(self):
        r = answer(DEPLOY, deploys=[{"version": "v2.5.0", "deployed_at": (OPENED - timedelta(minutes=12)).isoformat()}])
        assert (r["answer"], r["then"], r["detail"]) == ("yes", "Roll it back", "v2.5.0, 12 min before it opened")
        assert r["label"] == "checkout-api was deployed in the hour before the incident"
        assert answer(DEPLOY)["answer"] == "no"
        assert answer(DEPLOY, known=False)["answer"] == "unknown"  # "no deploy" would claim too much

    def test_the_same_question_is_asked_once_and_a_slow_answer_is_unknown(self):
        seen = []
        c = checker(values={"pool": 1.0}, seen=seen)
        run = c.run([{"id": "a", "checks": [POOL]}, {"id": "b", "checks": [{**POOL, "if_yes": "Other"}]}, {"id": "c"}], inc())
        assert len(seen) == 1 and run["runbooks"]["b"]["results"][0]["then"] == "Other" and "c" not in run["runbooks"]
        slow = checker(timeout_s=0.05)
        slow._deploy_lookup = lambda *a: time.sleep(0.5)
        run = slow.run([{"id": "a", "checks": [DEPLOY]}], inc())
        assert run["runbooks"]["a"]["results"][0]["answer"] == "unknown"
        assert c.run([{"id": "a", "checks": []}], inc()) is None

    def test_an_unreadable_profile_only_stops_what_needs_it(self):
        c = checker()
        c._config_lookup = lambda: 1 / 0
        results = c.run([{"id": "a", "checks": [POOL, DEPLOY]}], inc())["runbooks"]["a"]["results"]
        assert [r["answer"] for r in results] == ["unknown", "no"]

    @pytest.mark.parametrize("answers, expected", [
        ("yy", "confirmed"), ("nn", "against"), ("yn", None), ("uu", None), ("yu", "confirmed"), ("", None)])
    def test_verdict(self, answers, expected):
        names = {"y": "yes", "n": "no", "u": "unknown"}
        results = [{"answer": names[a], "confirms": True} for a in answers] + [{"answer": "no", "confirms": False}]
        assert verdict(results) == expected


class TestMatching:
    def rb(self, **kw):
        return {"id": "r1", "number": 1, "title": "Pool", "service_ids": ["checkout-api"], "categories": ["database"], **kw}

    def test_confirmed_goes_first_and_contradicted_last(self):
        books = [self.rb(id="named", triggers=["CheckoutLatencyHigh"]), self.rb(id="plain", number=2), self.rb(id="sure", number=3)]
        found = rank_runbooks(books, inc(), 3, {"sure": "confirmed", "named": "against", "plain": None})
        assert [m["runbook"]["id"] for m in found] == ["sure", "plain", "named"]
        assert found[0]["reasons"][0] == "Its checks point to this problem"
        assert found[2]["reasons"][0] == "Its checks don't point to this problem"

    @pytest.mark.parametrize("link, fits", [
        ("https://WIKI.example.com/pool/", True), ("https://wiki.example.com/other", False),
        ("http://localhost:3000/runbooks/r1", True), ("http://localhost:3000/runbooks/r2", False), ("http://[bad", False)])
    def test_a_link_in_the_alert_is_an_exact_match(self, link, fits):
        other = self.rb(url="https://wiki.example.com/pool", service_ids=["auth-service"], categories=["security"])
        m = match_runbook(other, inc(links=[link]))
        assert bool(m) == fits
        if m:
            assert m["reasons"][0] == "The alert links to it"

    def test_a_broken_link_in_a_runbook_does_no_harm(self):
        assert match_runbook(self.rb(url="http://[bad"), inc(links=["https://wiki.example.com/pool"]))

    def test_a_covered_failure_counts_like_the_title(self):
        rb = self.rb(categories=["dependency"], title="Bank")
        assert match_runbook(rb, inc()) is None  # another type, and no shared words
        rb["failures"] = [{"service_id": "checkout-api", "failure": "connection pool exhaustion"}]
        assert "Same words: connection, pool" in match_runbook(rb, inc())["reasons"]


def _runner(env, **kw):
    env.app.dependency_overrides[get_check_runner] = lambda: checker(**kw).run


class TestApi:
    def test_checking_again_shows_the_answers_and_is_on_the_timeline(self, env):
        env.runbook(title="Other")
        rb, incident = env.runbook(checks=[POOL, DEPLOY]), env.incident()
        url = f"/incidents/{incident['id']}"
        assert env.client.get(f"{url}/knowledge").json()["runbooks"][0]["checks"] is None
        _runner(env, values={"pool": 1.0})
        assert env.client.post(f"{url}/runbook-checks").json() == {"yes": 1, "no": 1, "unknown": 0}
        first = env.client.get(f"{url}/knowledge").json()["runbooks"][0]
        assert first["runbook"]["id"] == rb["id"] and first["checks"]["verdict"] == "confirmed"
        assert first["checks"]["checked_by"] == ALICE.email and first["checks"]["outdated"] is False
        assert env.events("runbook.checked")[0]["payload"] == {"yes": 1, "no": 1, "unknown": 0}
        # Answers to an older version stay visible, but no longer decide the order.
        env.client.put(f"/runbooks/{rb['id']}", json={**RUNBOOK, "checks": [{**POOL, "value": 99}]})
        found = env.client.get(f"{url}/knowledge").json()["runbooks"]
        edited = next(m for m in found if m["runbook"]["id"] == rb["id"])
        assert edited["checks"]["outdated"] is True and "checks point" not in " ".join(edited["reasons"])

    def test_only_responders_and_only_when_there_is_something_to_check(self, env):
        env.runbook()
        url = f"/incidents/{env.incident()['id']}/runbook-checks"
        _runner(env)
        assert env.client.post(url).status_code == 409
        for who in (VIEWER, ADMIN):
            env.login(who)
            assert env.client.post(url).status_code == 403

    @pytest.mark.parametrize("fields, status", [
        ({"checks": [{**POOL, "value": None}]}, 422), ({"checks": [{**POOL, "service_id": None}]}, 422),
        ({"checks": [{"kind": "logs", "service_id": "checkout-api"}]}, 422), ({"checks": [{**DEPLOY, "hours": 0}]}, 422),
        ({"checks": [DEPLOY] * 6}, 422), ({"checks": [POOL, LOGS, DEPLOY]}, 201),
        ({"failures": [{"service_id": "auth-service", "failure": "x"}]}, 422),
        ({"failures": [{"service_id": "checkout-api", "failure": "x"}]}, 201),
    ])
    def test_what_can_be_saved(self, env, fields, status):
        assert env.client.post("/runbooks", json={**RUNBOOK, **fields}).status_code == status

    def test_options_never_show_the_queries(self, env, monkeypatch):
        monkeypatch.setenv("PROMETHEUS_URL", "http://prom")
        monkeypatch.delenv("LOKI_URL", raising=False)
        env.app.dependency_overrides[get_evidence_config] = lambda: lambda: CONFIG
        body = env.client.get("/runbooks/check-options").json()
        assert body == {"metrics_connected": True, "logs_connected": False, "services": [{
            "service_id": "checkout-api", "logs": True,
            "metrics": [{"name": "Pool in use", "unit": "ratio"}, {"name": "p95", "unit": "ms"}]}]}
        env.login(VIEWER)
        assert env.client.get("/runbooks/check-options").status_code == 403

    def test_old_versions_are_kept(self, env):
        rb = env.runbook()
        url = f"/runbooks/{rb['id']}"
        assert rb["version"] == 1 and env.client.get(f"{url}/versions").json() == []
        assert env.client.put(url, json=RUNBOOK).json()["version"] == 1  # nothing changed
        assert env.events("runbook.updated") == []
        new = env.client.put(url, json={**RUNBOOK, "rollback": "New plan", "version": 1}).json()
        assert new["version"] == 2 and new["rollback"] == "New plan"
        old = env.client.get(f"{url}/versions").json()
        assert [(v["version"], v["content"]["rollback"], v["saved_by"]) for v in old] == [
            (1, RUNBOOK["rollback"], ADMIN.email)]
        # Bob still had version 1 open.
        r = env.client.put(url, json={**RUNBOOK, "title": "Other", "version": 1})
        assert r.status_code == 409 and "Someone else changed" in r.json()["detail"]
        assert env.client.get(url).json()["rollback"] == "New plan"

    def test_a_missing_migration_is_named(self, env):
        rb, incident = env.runbook(checks=[POOL]), env.incident()
        gone = RuntimeError("PGRST205: Could not find the table 'public.runbook_check_runs' in the schema cache")
        env.db.fail_tables["runbook_check_runs"] = gone
        assert len(env.client.get(f"/incidents/{incident['id']}/knowledge").json()["runbooks"]) == 1
        _runner(env)
        r = env.client.post(f"/incidents/{incident['id']}/runbook-checks")
        assert r.status_code == 503 and "runbook_checks.sql" in r.json()["detail"]
        env.db.fail_tables["runbooks"] = RuntimeError("PGRST204: Could not find the 'checks' column of 'runbooks'")
        assert "runbook_checks.sql" in env.client.put(f"/runbooks/{rb['id']}", json=RUNBOOK).json()["detail"]

    def test_links_beside_the_main_one_are_found(self, env):
        incident = env.incident(alert="Something odd", incident_category="security")
        env.db.tables["alerts"].append({"incident_id": incident["id"], "url": "http://prom/graph", "raw": {
            "annotations": {"runbook_url": "https://wiki.example.com/pool"}}})
        env.runbook(url="https://wiki.example.com/pool", service_ids=[])
        found = env.client.get(f"/incidents/{incident['id']}/knowledge").json()["runbooks"]
        assert found[0]["reasons"] == ["The alert links to it"]


class TestForTheAi:
    def test_the_ai_gets_yaml_with_the_answers(self, env):
        env.runbook(title="Other")
        env.runbook(checks=[POOL, {**LOGS, "if_no": "x"}, DEPLOY])
        store = KnowledgeStore(env.db)
        found = knowledge.gather(env.incident(), store, checker(values={"pool": 1.0}, loki_url=None).run)
        assert [i["ref"] for i in found["items"]] == ["RB-02", "RB-01"]  # confirmed first
        text = knowledge.for_prompt({"items": found["items"][:1]})
        head, body = text.split("\n", 2)[1], text.split("\n", 2)[2].rsplit("\n", 1)[0]
        assert head == "[R1] Runbook RB-02: Connection pool exhaustion"
        data = yaml.safe_load(body)
        assert [c["answer"] for c in data["checks"]] == ["yes", "unknown", "no"]
        assert data["checks"][0] == {"check": "Pool in use on checkout-api is above 90%", "answer": "yes",
                                     "seen": "100.0% now", "do": "Kill idle connections", "yes_means": "this is the problem"}
        assert "do" not in data["checks"][1] and data["steps"] == RUNBOOK["body"]
        assert knowledge.summary(found)["checks"] == {"yes": 1, "no": 1, "unknown": 1}

    def test_the_view_shows_the_same_text_with_open_questions(self, env):
        rb = env.runbook(checks=[POOL], failures=[{"service_id": "checkout-api", "failure": "pool exhaustion"}])
        env.login(VIEWER)
        text = env.client.get(f"/runbooks/{rb['id']}/ai-view").json()["text"]
        data = yaml.safe_load(text.split("\n", 1)[1])
        assert data["applies_to"]["known_failures"] == ["pool exhaustion"]
        assert data["checks"][0]["answer"] == "not checked" and data["checks"][0]["if_no"] == "Look at the bank"

    def test_failing_checks_never_lose_the_runbook(self, env):
        env.runbook(checks=[POOL])
        found = knowledge.gather(env.incident(), KnowledgeStore(env.db), lambda *a: 1 / 0)
        assert found["run"] is None and "not checked" in knowledge.for_prompt(found)

    @pytest.mark.parametrize("broken", [False, True])
    def test_the_answers_are_kept_with_the_analysis(self, env, broken):
        env.runbook(checks=[POOL])
        found = knowledge.gather(env.incident(), KnowledgeStore(env.db), checker(values={"pool": 1.0}).run)
        if broken:
            env.db.fail_tables["runbook_check_runs"] = RuntimeError("down")
        out = analyze_and_record(env.store, SLOW, "checkout-api",
                                 pipeline=lambda a, s: {**make_pipeline_state(), "knowledge": found})
        used = KnowledgeStore(env.db).used_by(out["analysis"]["id"])
        assert used and "checks" not in used[0]
        if not broken:
            row = env.db.tables["runbook_check_runs"][0]
            assert row["analysis_id"] == out["analysis"]["id"] and row["checked_by"] is None


def test_labels():
    assert label({"kind": "logs", "service_id": "a", "contains": "x"}) == "The logs of a contain “x”"
    assert label({"kind": "deploy", "hours": 6}) == "the affected service was deployed in the 6 hours before the incident"
    assert label({"kind": "metric", "service_id": "a", "metric": "m", "unit": "count", "op": "below", "value": 2.5}) == \
        "m on a is below 2.5"
