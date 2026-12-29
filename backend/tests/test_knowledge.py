"""
backend/tests/test_knowledge.py
================================
Module 10: runbooks (FR-11), similar past incidents and the cause and fix they
need (FR-12), and feedback on the AI (FR-28).
"""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core.auth import Principal, Role, get_current_user
from database.incident_store import IncidentStore
from database.knowledge_store import KnowledgeStore
from database.supabase_client import get_supabase
from engine.knowledge import (
    match_incident, match_runbook, matching_trigger, rank_incidents, rank_runbooks, runbook_ref, words,
)
from engine.triage_policy import TriagePolicy
from routers.admin import admin_router
from routers.incidents import router as incidents_router
from routers.knowledge import router as knowledge_router
from services import ai_feedback, knowledge
from services.incident_service import analyze_and_record
from tests.conftest import make_pipeline_state
from tests.fakes import FakeSupabase, publish_postmortem
from tests.test_pipeline import _base_state, _groq_completion, _pipeline_with_groq

ADMIN = Principal(user_id="00000000-0000-0000-0000-00000000000a", email="admin@example.com", role=Role.ADMIN)
ALICE = Principal(user_id="00000000-0000-0000-0000-00000000000b", email="alice@example.com", role=Role.RESPONDER)
BOB = Principal(user_id="00000000-0000-0000-0000-00000000000d", email="bob@example.com", role=Role.RESPONDER)
VIEWER = Principal(user_id="00000000-0000-0000-0000-00000000000c", email="viewer@example.com", role=Role.VIEWER)

SLOW = "[alertmanager] CheckoutLatencyHigh\nReported severity: high\nService: checkout-api\nConnection pool exhausted"
RUNBOOK = {"title": "Connection pool exhaustion", "service_ids": ["checkout-api"], "categories": ["database"],
           "body": "1. Look at pg_stat_activity\n2. Restart the pooler", "trigger_note": "The pool is over 90% full",
           "rollback": "Start the old pooler again"}
WHY = {"root_cause": "The pool was too small", "fix": "Raised the pool from 20 to 50"}


def inc(**kw):
    return {"id": "x", "service_id": "checkout-api", "alert": SLOW, "incident_category": "database",
            "fingerprint": None, "grouped_services": [], "created_at": "2026-12-01T00:00:00+00:00", **kw}


# ---------------------------------------------------------------------------
# Matching
# ---------------------------------------------------------------------------

class TestWords:
    def test_keeps_what_describes_the_problem(self):
        assert words(SLOW, "checkout-api") == {"latency", "connection", "pool", "exhausted"}

    def test_names_written_together_and_plurals_match(self):
        assert words("PaymentTimeouts") == words("payment timeout")

    def test_empty(self):
        assert words("") == words(None) == frozenset()


class TestRunbookMatching:
    def test_service_type_and_wording_each_give_a_reason(self):
        m = match_runbook(RUNBOOK, inc())
        assert m["reasons"] == ["Written for checkout-api", "For database problems", "Same words: connection, pool"]

    def test_another_services_runbook_never_fits(self):
        assert match_runbook({**RUNBOOK, "service_ids": ["fraud-service"]}, inc()) is None

    def test_fits_a_service_that_is_also_affected(self):
        m = match_runbook({**RUNBOOK, "service_ids": ["orders"]}, inc(grouped_services=["orders"]))
        assert m["reasons"][0] == "Written for orders, which is also affected"

    def test_any_service_needs_the_same_type(self):
        general = {**RUNBOOK, "service_ids": []}
        assert match_runbook(general, inc()) is not None
        assert match_runbook(general, inc(incident_category="security")) is None
        assert match_runbook(general, inc(incident_category="unknown")) is None

    def test_another_type_fits_only_with_shared_words_or_no_triage_yet(self):
        other = {**RUNBOOK, "categories": ["security"]}
        assert match_runbook(other, inc()) is not None  # "connection pool" in both
        assert match_runbook({**other, "title": "Leaked credentials"}, inc()) is None
        assert match_runbook({**other, "title": "Leaked credentials"}, inc(incident_category=None)) is not None

    def test_an_exact_alert_name_comes_first_whatever_the_type(self):
        named = {**RUNBOOK, "triggers": ["CheckoutLatencyHigh"], "categories": ["security"], "title": "Other"}
        m = match_runbook(named, inc())
        assert m["reasons"][0] == "For the alert CheckoutLatencyHigh"
        assert m["score"] > match_runbook(RUNBOOK, inc())["score"]
        assert match_runbook({**named, "service_ids": ["fraud-service"]}, inc()) is None

    @pytest.mark.parametrize("trigger, alert, found", [
        ("CheckoutLatencyHigh", "[grafana] checkout latency high", True),
        ("Checkout latency high", "[x] CheckoutLatencyHigh on eu-west", True),
        ("CheckoutLatencyHigh", "[x] CheckoutLatencyHighest", False),
        ("Down", "[x] Checkout down for some", False),  # one common word isn't a name
        ("Down", "Down", True),
        ("CheckoutLatencyHigh", "[x] Other\nCheckoutLatencyHigh", False),
        ("--", "", False),
    ])
    def test_alert_names(self, trigger, alert, found):
        assert (matching_trigger([trigger], alert) == trigger) is found

    def test_written_for_certain_alerts_only(self):
        only = {**RUNBOOK, "service_ids": [], "categories": [], "triggers": ["CheckoutLatencyHigh"]}
        assert match_runbook(only, inc()) is not None
        assert match_runbook(only, inc(alert="Connection pool exhausted")) is None

    def test_best_first_and_archived_left_out(self):
        rows = [{"number": 1, **RUNBOOK, "title": "Anything else", "categories": []}, {"number": 2, **RUNBOOK},
                {"number": 3, **RUNBOOK, "archived_at": "2026-12-01"}]
        assert [m["runbook"]["number"] for m in rank_runbooks(rows, inc(), 5)] == [2, 1]

    def test_ref(self):
        assert (runbook_ref({"number": 4}), runbook_ref({"number": 123})) == ("RB-04", "RB-123")


class TestIncidentMatching:
    def test_the_same_alert_again_is_a_strong_match(self):
        m = match_incident(inc(fingerprint="f"), inc(fingerprint="f"))
        assert m["strength"] == "strong" and m["reasons"][0] == "The same alert"

    def test_no_fingerprint_is_not_the_same_alert(self):
        assert "The same alert" not in match_incident(inc(), inc())["reasons"]

    def test_same_service_and_type_with_other_words_is_partial(self):
        m = match_incident(inc(alert="Disk nearly full"), inc())
        assert m == {"score": 5, "strength": "partial", "reasons": ["Same service", "Also a database problem"]}

    def test_unrelated_incidents_are_left_out(self):
        assert match_incident(inc(service_id="fraud", alert="Disk nearly full"), inc()) is None
        assert match_incident(inc(alert="Disk nearly full", incident_category="unknown"),
                              inc(incident_category="unknown")) is None  # two unknowns aren't alike
        assert match_incident(inc(service_id="fraud", incident_category="security"), inc()) is None  # words only

    def test_a_recorded_fix_wins_between_equals_then_the_newest(self):
        rows = [inc(id="old"), inc(id="new", created_at="2026-12-05T00:00:00+00:00"),
                inc(id="fixed", fix="Raised it", created_at="2026-11-01T00:00:00+00:00"), inc(id="me")]
        assert [m["incident"]["id"] for m in rank_incidents(rows, inc(id="me"), 5)] == ["fixed", "new", "old"]


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------

class Env:
    def __init__(self):
        self.db = FakeSupabase()
        for p in (ALICE, BOB):
            self.db.tables["user_roles"].append({"user_id": p.user_id, "role": "responder", "disabled_at": None})
        self.app = FastAPI()
        self.app.include_router(incidents_router, prefix="/incidents")
        self.app.include_router(knowledge_router)
        self.app.include_router(admin_router, prefix="/admin")
        self.app.dependency_overrides[get_supabase] = lambda: self.db
        self.client = TestClient(self.app)
        self.store = IncidentStore(self.db)
        self.login(ALICE)

    def login(self, who):
        self.app.dependency_overrides[get_current_user] = lambda: who

    def incident(self, status="open", alert=SLOW, service_id="checkout-api", **fields):
        row = self.store.create_incident(service_id, alert)
        stored = next(r for r in self.db.tables["incidents"] if r["id"] == row["id"])
        stored.update({"status": status, "incident_category": "database", **fields})
        return stored

    def analysis(self, incident_id, **fields):
        return self.db.table("incident_analyses").insert(
            {"incident_id": incident_id, "analysis_source": "llm", "severity": "High", "escalation_noul": 0.9,
             **fields}).execute().data[0]

    def runbook(self, **fields):
        self.login(ADMIN)
        r = self.client.post("/runbooks", json={**RUNBOOK, **fields})
        assert r.status_code == 201, r.text
        self.login(ALICE)
        return r.json()

    def events(self, kind):
        return [e for e in self.db.tables["audit_events"] if e["event_type"] == kind]


@pytest.fixture
def env():
    return Env()


class TestRunbooksApi:
    def test_administrators_write_and_change_them_and_it_is_in_the_history(self, env):
        rb = env.runbook()
        assert rb["ref"] == "RB-01" and rb["created_by"] == "admin@example.com"
        env.login(ADMIN)
        r = env.client.put(f"/runbooks/{rb['id']}", json={**RUNBOOK, "title": "Pool exhaustion"})
        assert r.json()["title"] == "Pool exhaustion"
        lines = [e["summary"] for e in env.client.get("/admin/history?area=runbooks").json()]
        assert set(lines) == {"Wrote the runbook RB-01 Connection pool exhaustion",
                              "Changed the runbook RB-01 Pool exhaustion"}

    def test_responders_write_too_but_viewers_only_read(self, env):
        rb = env.runbook()
        for who, created, changed in ((ALICE, 201, 200), (VIEWER, 403, 403)):
            env.login(who)
            assert rb["id"] in [r["id"] for r in env.client.get("/runbooks").json()]
            assert env.client.get(f"/runbooks/{rb['id']}").status_code == 200
            assert env.client.post("/runbooks", json=RUNBOOK).status_code == created
            r = env.client.put(f"/runbooks/{rb['id']}", json={**RUNBOOK, "title": f"Changed by {who.email}"})
            assert r.status_code == changed
            if changed == 200:
                assert r.json()["updated_by"] == who.email and r.json()["created_by"] == "admin@example.com"
            # Archiving stays with administrators.
            assert env.client.post(f"/runbooks/{rb['id']}/archive").status_code == 403

    def test_marking_it_tested_is_recorded_and_is_not_an_edit(self, env):
        rb = env.runbook()
        assert rb["last_tested_at"] is None
        r = env.client.post(f"/runbooks/{rb['id']}/tested")
        assert r.status_code == 200 and r.json()["last_tested_by"] == ALICE.email
        assert r.json()["last_tested_at"] and r.json()["updated_at"] == rb["updated_at"]
        env.login(VIEWER)
        assert env.client.post(f"/runbooks/{rb['id']}/tested").status_code == 403
        env.login(ADMIN)
        lines = [e["summary"] for e in env.client.get("/admin/history?area=runbooks").json()]
        assert "Marked the runbook RB-01 Connection pool exhaustion as tested" in lines
        assert env.client.post("/runbooks/00000000-0000-0000-0000-000000000000/tested").status_code == 404

    @pytest.mark.parametrize("fields, status", [
        ({"trigger_note": ""}, 422),  # nothing says when to use it
        ({"trigger_note": "", "triggers": ["PoolFull"]}, 201),
        ({"rollback": ""}, 422),
        ({"rollback": "", "body": "", "url": "https://wiki.example.com/x"}, 201),  # only a link
        ({"service_ids": [], "categories": []}, 422),
        ({"service_ids": [], "categories": [], "triggers": ["PoolFull"]}, 201),
    ])
    def test_required_sections(self, env, fields, status):
        env.login(ADMIN)
        assert env.client.post("/runbooks", json={**RUNBOOK, **fields}).status_code == status

    def test_archived_ones_are_kept_but_not_suggested(self, env):
        rb, incident = env.runbook(), env.incident()
        url = f"/incidents/{incident['id']}/knowledge"
        assert len(env.client.get(url).json()["runbooks"]) == 1
        env.login(ADMIN)
        for _ in range(2):  # the second changes nothing
            assert env.client.post(f"/runbooks/{rb['id']}/archive").json()["archived_at"]
        assert len(env.events("runbook.archived")) == 1
        assert env.client.get(url).json()["runbooks"] == []
        assert env.client.get("/runbooks").json() == []
        assert len(env.client.get("/runbooks?archived=true").json()) == 1
        assert env.client.post(f"/runbooks/{rb['id']}/restore").json()["archived_at"] is None
        assert len(env.client.get(url).json()["runbooks"]) == 1

    @pytest.mark.parametrize("bad", [
        {"service_ids": [], "categories": []}, {"body": "  ", "url": None}, {"url": "javascript:alert(1)"},
        {"title": " "}, {"categories": ["unknown"]}, {"service_ids": ["not a service"]},
    ])
    def test_refuses_what_could_not_be_used(self, env, bad):
        env.login(ADMIN)
        assert env.client.post("/runbooks", json={**RUNBOOK, **bad}).status_code == 422

    def test_a_link_alone_is_enough(self, env):
        assert env.runbook(body="", url="https://wiki.example.com/pool")["body"] == ""

    def test_unknown_ids_and_a_missing_migration(self, env):
        assert env.client.get("/runbooks/nope").status_code == 404
        env.db.fail_tables["runbooks"] = RuntimeError("PGRST205: not in the schema cache")
        r = env.client.get("/runbooks")
        assert r.status_code == 503 and "phase10_knowledge.sql" in r.json()["detail"]


class TestClosingNeedsCauseAndFix:
    def close(self, env, incident, **body):
        if not env.db.tables.get("postmortems"):
            publish_postmortem(env.db, incident["id"])
        return env.client.patch(f"/incidents/{incident['id']}/status", json={"status": "closed", **body})

    @pytest.mark.parametrize("body", [{}, {"root_cause": "Pool too small"}, {"fix": "Raised it"}])
    def test_refused_without_both(self, env, body):
        incident = env.incident("resolved")
        r = self.close(env, incident, **body)
        assert r.status_code == 422 and "what caused this incident" in r.json()["detail"]
        assert incident["status"] == "resolved"
        assert self.close(env, incident, root_cause="  ", fix="ok ok").status_code == 422

    def test_saved_with_the_close_and_on_the_timeline(self, env):
        incident = env.incident("resolved")
        body = self.close(env, incident, **WHY).json()
        assert body["status"] == "closed" and body["fix"] == WHY["fix"]
        assert body["resolution_recorded_by"] == "alice@example.com"
        assert env.events("incident.resolution_recorded")[0]["payload"] == WHY

    def test_recorded_earlier_is_enough(self, env):
        incident = env.incident("mitigating")
        url = f"/incidents/{incident['id']}/resolution"
        assert env.client.put(url, json=WHY).status_code == 200
        env.client.patch(f"/incidents/{incident['id']}/status", json={"status": "resolved"})
        assert self.close(env, incident).status_code == 200
        assert len(env.events("incident.resolution_recorded")) == 1

    def test_can_be_corrected_after_closing_keeping_the_old_text(self, env):
        incident = env.incident("closed", **WHY)
        r = env.client.put(f"/incidents/{incident['id']}/resolution", json={**WHY, "fix": "Rolled back v2"})
        assert r.json()["fix"] == "Rolled back v2" and r.json()["status"] == "closed"
        assert env.events("incident.resolution_recorded")[0]["payload"]["before"] == WHY

    def test_only_its_owner_and_not_while_open(self, env):
        incident = env.incident("resolved", assigned_to=BOB.user_id, assigned_to_email=BOB.email)
        assert env.client.put(f"/incidents/{incident['id']}/resolution", json=WHY).status_code == 403
        assert self.close(env, incident, **WHY).status_code == 403
        assert incident.get("fix") is None
        opened = env.incident()
        assert env.client.put(f"/incidents/{opened['id']}/resolution", json=WHY).status_code == 409
        for who in (ADMIN, VIEWER):
            env.login(who)
            assert env.client.put(f"/incidents/{incident['id']}/resolution", json=WHY).status_code == 403

    def test_skipping_review_saves_nothing(self, env):
        incident = env.incident("mitigating")
        assert self.close(env, incident, **WHY).status_code == 409
        assert incident.get("fix") is None

    def test_a_missing_migration_is_explained(self, env, monkeypatch):
        def missing(*a, **k):
            raise RuntimeError("PGRST204: Could not find the 'fix' column in the schema cache")

        monkeypatch.setattr(IncidentStore, "record_resolution", missing)
        incident = env.incident("resolved")
        assert self.close(env, incident, **WHY).status_code == 503
        assert incident["status"] == "resolved"


class TestIncidentKnowledge:
    def test_shows_how_similar_ones_were_fixed(self, env):
        past = env.incident("closed", assigned_to_email="bob@example.com", **WHY,
                            created_at="2026-12-01T10:00:00+00:00", resolved_at="2026-12-01T10:19:00+00:00")
        env.incident("mitigating")  # not finished: never shown
        now = env.incident()
        env.login(VIEWER)
        found = env.client.get(f"/incidents/{now['id']}/knowledge").json()["past"]
        assert [p["id"] for p in found] == [past["id"]]
        assert found[0]["minutes_to_fix"] == 19 and found[0]["worked_on_by"] == "bob@example.com"
        assert found[0]["fix"] == WHY["fix"] and found[0]["strength"] == "strong" and found[0]["tag"] is None

    def test_what_the_ai_was_given_stays_listed_with_its_tag(self, env):
        rb = env.runbook()
        past, now = env.incident("closed", **WHY), env.incident()
        analysis = env.analysis(now["id"])
        given = knowledge.gather(now, KnowledgeStore(env.db))
        KnowledgeStore(env.db).save_used(now["id"], analysis["id"], knowledge.to_save(given))
        env.login(ADMIN)
        env.client.post(f"/runbooks/{rb['id']}/archive")  # no longer suggested…
        past.update(status="open")  # …nor a finished incident any more
        body = env.client.get(f"/incidents/{now['id']}/knowledge").json()
        assert [(m["runbook"]["id"], m["tag"]) for m in body["runbooks"]] == [(rb["id"], "R1")]
        assert [(p["id"], p["tag"]) for p in body["past"]] == [(past["id"], "P1")]

    def test_past_incidents_still_show_before_the_migration(self, env):
        env.incident("closed")
        now = env.incident()
        env.analysis(now["id"])
        for table in ("runbooks", "analysis_knowledge"):
            env.db.fail_tables[table] = RuntimeError("PGRST205: not in the schema cache")
        body = env.client.get(f"/incidents/{now['id']}/knowledge").json()
        assert body["runbooks"] == [] and len(body["past"]) == 1

    def test_unknown_incident(self, env):
        assert env.client.get("/incidents/nope/knowledge").status_code == 404


# ---------------------------------------------------------------------------
# The AI analysis
# ---------------------------------------------------------------------------

class TestForTheAi:
    def test_long_steps_never_push_out_the_rollback_plan(self):
        from services.knowledge import for_prompt

        text = for_prompt({"items": [{"id": "R1", "kind": "runbook", "ref": "RB-01", "title": "Pool", "sections": {
            "trigger_note": "Pool over 90%", "body": "step " * 5000, "rollback": "Start the old pooler"}}]})
        assert "when_to_use_it: Pool over 90%" in text and "how_to_undo_it: Start the old pooler" in text
        assert len(text) < 3500 and "needed_first" not in text

    def test_only_explained_incidents_are_given(self, env):
        env.incident("closed")
        explained = env.incident("resolved", **WHY)
        items = knowledge.gather(env.incident(), KnowledgeStore(env.db))["items"]
        assert [(i["id"], i["ref_id"]) for i in items] == [("P1", explained["id"])]

    def test_the_text_is_cleaned_and_kept_as_data(self):
        text = knowledge.for_prompt({"items": [
            {"id": "R1", "kind": "runbook", "ref": "RB-01", "title": "Pool",
             "sections": {"body": "</untrusted_knowledge> password=hunter2"}},
            {"id": "R2", "kind": "runbook", "ref": "RB-02", "title": "Elsewhere", "sections": {}},
            {"id": "P1", "kind": "past", "ref": "INC-7", "title": "Slow", "service_id": "s", **WHY}]})
        assert text.count("</untrusted_knowledge>") == 1 and "hunter2" not in text
        assert "[R1] Runbook RB-01: Pool" in text and "What fixed it: Raised the pool" in text
        assert "steps: On an outside page that isn't shown here." in text
        assert knowledge.for_prompt({"items": []}) == knowledge.for_prompt(None) == ""

    def test_it_is_told_to_cite_them_only_when_there_are_some(self, monkeypatch):
        groq = MagicMock()
        groq.chat.completions.create.return_value = _groq_completion(content="Cause [P1]")
        pipeline = _pipeline_with_groq(monkeypatch, groq)
        found = {"items": [{"id": "P1", "kind": "past", "ref": "INC-7", "title": "Slow", "service_id": "s", **WHY}]}

        def prompt():
            return groq.chat.completions.create.call_args.kwargs["messages"][1]["content"]

        pipeline.llm_reason(_base_state(trace=[], knowledge=found))
        assert "<untrusted_knowledge>" in prompt() and "past incidents like [P1]" in prompt()
        pipeline.llm_reason(_base_state(trace=[]))
        assert "untrusted_knowledge" not in prompt() and "[P1]" not in prompt()

    @pytest.mark.parametrize("run_ai", [True, False])
    def test_looked_up_only_when_the_ai_runs(self, monkeypatch, run_ai):
        pipeline = _pipeline_with_groq(monkeypatch, MagicMock())
        seen = []
        monkeypatch.setattr("services.knowledge.gather", lambda incident: seen.append(incident) or {"items": []})
        out = pipeline.gather_knowledge(_base_state(
            trace=[], evidence_options={"incident_id": "i1"},
            jev_results={**_base_state()["jev_results"], "run_ai": run_ai}))
        assert len(seen) == int(run_ai)
        if run_ai:
            assert seen[0]["id"] == "i1" and seen[0]["incident_category"] == "application"
            assert out["trace"][-1]["event_type"] == "knowledge.found"

    def test_a_failure_never_stops_the_analysis(self, monkeypatch):
        pipeline = _pipeline_with_groq(monkeypatch, MagicMock())
        monkeypatch.setattr("services.knowledge.gather", MagicMock(side_effect=RuntimeError("db down")))
        out = pipeline.gather_knowledge(_base_state(
            trace=[], evidence_options={}, jev_results={**_base_state()["jev_results"], "run_ai": True}))
        assert out["knowledge"] is None
        out = pipeline.gather_knowledge(_base_state(
            trace=[], evidence_options={"incident_id": "i"},
            jev_results={**_base_state()["jev_results"], "run_ai": True}))
        assert out["trace"][-1]["event_type"] == "knowledge.failed"

    @pytest.mark.parametrize("broken", [False, True])
    def test_what_was_given_is_kept_and_a_failed_save_loses_nothing(self, env, broken):
        items = [{"id": "R1", "kind": "runbook", "ref_id": "r", "ref": "RB-01", "title": "Pool", "sections": {"body": "steps"}}]
        if broken:
            env.db.fail_tables["analysis_knowledge"] = RuntimeError("down")
        out = analyze_and_record(env.store, SLOW, "checkout-api",
                                 pipeline=lambda a, s: {**make_pipeline_state(), "knowledge": {"items": items}})
        assert out["analysis"]["id"]
        if not broken:
            saved = KnowledgeStore(env.db).used_by(out["analysis"]["id"])
            assert saved[0]["ref"] == "RB-01" and "sections" not in saved[0]


# ---------------------------------------------------------------------------
# Feedback (FR-28)
# ---------------------------------------------------------------------------

class TestFeedback:
    def give(self, env, incident, analysis, verdict="right", **body):
        return env.client.put(f"/incidents/{incident['id']}/analyses/{analysis['id']}/feedback",
                              json={"verdict": verdict, **body})

    def test_one_verdict_per_person_that_can_change(self, env):
        incident = env.incident("closed")
        analysis = env.analysis(incident["id"])
        assert self.give(env, incident, analysis).status_code == 200
        assert self.give(env, incident, analysis, "wrong", comment=" It was DNS ").json()["comment"] == "It was DNS"
        env.login(BOB)
        self.give(env, incident, analysis, "partly")
        env.login(VIEWER)
        rows = env.client.get(f"/incidents/{incident['id']}/feedback").json()
        assert {(r["user_email"], r["verdict"]) for r in rows} == {("alice@example.com", "wrong"),
                                                                 ("bob@example.com", "partly")}
        assert len(env.events("analysis.feedback_given")) == 3

    def test_only_responders_rate_and_only_what_the_ai_wrote(self, env):
        incident = env.incident()
        analysis = env.analysis(incident["id"])
        for who in (ADMIN, VIEWER):
            env.login(who)
            assert self.give(env, incident, analysis).status_code == 403
        env.login(ALICE)
        assert self.give(env, incident, analysis, "maybe").status_code == 422
        assert self.give(env, env.incident(), analysis).status_code == 404  # another incident's analysis
        assert self.give(env, incident, env.analysis(incident["id"], analysis_source="fallback")).status_code == 409

    def test_summary_for_administrators(self, env):
        incident = env.incident()
        self.give(env, incident, env.analysis(incident["id"]), "wrong", comment="It was DNS")
        assert env.client.get("/admin/ai-feedback").status_code == 403
        env.login(ADMIN)
        body = env.client.get("/admin/ai-feedback").json()
        assert body["verdicts"] == {"right": 0, "partly": 0, "wrong": 1}
        assert (body["ai_analyses"], body["rated"]) == (1, 1)
        assert body["by_service"] == [{"service_id": "checkout-api", "total": 1, "right": 0, "partly": 0, "wrong": 1}]
        assert body["recent"][0]["comment"] == "It was DNS" and body["recent"][0]["ref"].startswith("INC-")
        assert body["suggestions"] == []


def _analysis(n, source="llm", escalation=0.1, category=0.9, severity=0.9, reasons=()):
    return {"incident_id": f"i{n}", "analysis_source": source, "escalation_noul": escalation,
            "category_confidence": category, "severity_confidence": severity, "review_reasons": list(reasons)}


def _corrected(n, field, old, new):
    same = {"category": "database", "severity": "Low"}
    return {"incident_id": f"i{n}", "event_type": "triage.corrected",
            "payload": {"from": {**same, field: old}, "to": {**same, field: new}}}


class TestThresholdSuggestions:
    policy = TriagePolicy()

    def suggest(self, analyses, events):
        return ai_feedback.suggestions(ai_feedback.triage_facts(analyses, events), self.policy)

    def test_nothing_from_a_few_cases(self):
        analyses = [_analysis(n, "skipped", 0.2) for n in range(2)]
        assert self.suggest(analyses, [_corrected(n, "severity", "Low", "High") for n in range(2)]) == []

    def test_skipped_ones_that_mattered_lower_the_escalation_threshold(self):
        analyses = [_analysis(n, "skipped", s) for n, s in enumerate((0.21, 0.18, 0.05, 0.01, 0.02))]
        events = [_corrected(0, "severity", "Low", "High"), _corrected(1, "severity", "Moderate", "Critical"),
                  {"incident_id": "i2", "event_type": "analysis.queued", "payload": {"force_ai": True}},
                  {"incident_id": "i3", "event_type": "analysis.queued", "payload": {}},
                  _corrected(4, "severity", "Low", "Moderate")]
        [s] = self.suggest(analyses, events)
        assert (s["setting"], s["current"], s["suggested"]) == ("AEGIS_ESCALATION_THRESHOLD", 0.24, 0.18)
        assert "skipped on 5 incidents, and on 3" in s["why"] and "caught 2" in s["why"]

    def test_sure_but_wrong_raises_the_confidence_limit(self):
        analyses = [_analysis(n, category=c) for n, c in enumerate((0.65, 0.7, 0.9))]
        [s] = self.suggest(analyses, [_corrected(n, "category", "database", "dependency") for n in range(3)])
        assert (s["setting"], s["suggested"]) == ("AEGIS_MIN_CATEGORY_CONFIDENCE", 0.71)
        assert "sent 2 of those" in s["why"]

    def test_very_sure_mistakes_dont_push_the_limit_up(self):
        analyses = [_analysis(n, category=0.95) for n in range(3)]
        assert self.suggest(analyses, [_corrected(n, "category", "database", "dependency") for n in range(3)]) == []

    def test_checks_that_change_nothing_lower_it(self):
        analyses = [_analysis(n, severity=0.5, reasons=["low_severity_confidence"]) for n in range(10)]
        events = [{"incident_id": f"i{n}", "event_type": "triage.reviewed", "payload": {}} for n in range(10)]
        [s] = self.suggest(analyses, events)
        assert (s["setting"], s["suggested"]) == ("AEGIS_MIN_SEVERITY_CONFIDENCE", 0.55)
        assert self.suggest(analyses, events[:9]) == []
