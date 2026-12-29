"""Module 12: status updates, the status page, postmortems and action items (FR-25, FR-26)."""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core.auth import Principal, Role, get_current_user
from database.incident_store import IncidentStore
from database.neo4j_client import get_neo4j_client
from database.supabase_client import get_supabase
from engine.communication_drafter import NOT_RECORDED, draft_postmortem, draft_update, lasted, timeline
from routers.admin import auth_router
from routers.communication import get_communication, router
from routers.incidents import router as incidents_router
from services.communication import CommunicationService
from tests.fakes import FakeSupabase

ANA, BEN, ADA, VIC = ("00000000-0000-4000-8000-00000000000" + c for c in "1234")
EMAILS = {ANA: "ana@example.com", BEN: "ben@example.com", ADA: "ada@example.com", VIC: "vic@example.com"}
ROLES = {ANA: Role.RESPONDER, BEN: Role.RESPONDER, ADA: Role.ADMIN, VIC: Role.VIEWER}
SECTIONS = {"summary": "Payments failed.", "impact": "Checkout was slow.", "timeline": "- 10:00 opened",
            "root_cause": "Pool too small", "fix": "Raised the pool size", "went_well": "", "improve": ""}
SAID = "We are looking into slow payments."


class FakeLlm:
    def __init__(self):
        self.answer: object = None
        self.seen: list = []

    def __call__(self, messages):
        self.seen.append(messages)
        if isinstance(self.answer, Exception):
            raise self.answer
        text = self.answer if isinstance(self.answer, str) or self.answer is None else json.dumps(self.answer)
        return text, "test-model" if text else None


class Graph:
    services = [{"id": "payment-service", "name": "Payments"}, {"id": "auth", "name": "Accounts"}]

    def list_services(self):
        if self.services is None:
            raise ConnectionError("down")
        return self.services


class Env:
    def __init__(self):
        self.sb = FakeSupabase()
        self.sb.auth_users = [{"id": i, "email": e} for i, e in EMAILS.items()]
        self.sb.tables["user_roles"] = [
            {"user_id": i, "role": r.value, "display_name": "Ana Lopez" if i == ANA else None, "disabled_at": None,
             "status_emails": False} for i, r in ROLES.items()]
        self.now = datetime.now(timezone.utc)
        self.llm, self.mails, self.graph = FakeLlm(), [], Graph()
        app = FastAPI()
        app.include_router(router)
        app.include_router(incidents_router, prefix="/incidents")
        app.include_router(auth_router, prefix="/auth")
        app.dependency_overrides[get_supabase] = lambda: self.sb
        app.dependency_overrides[get_communication] = self.service
        app.dependency_overrides[get_neo4j_client] = lambda: self.graph
        self.app, self.client = app, TestClient(app)
        self.login(ANA)

    def service(self):
        return CommunicationService(self.sb, now=lambda: self.now, spawn=lambda work: work(), llm=self.llm,
                                    mailer=lambda to, subject, body: self.mails.append((to, subject, body)) or True)

    def login(self, who):
        self.app.dependency_overrides[get_current_user] = lambda: Principal(who, EMAILS[who], ROLES[who])

    def incident(self, status="mitigating", owner=ANA, severity="High", **fields):
        row = IncidentStore(self.sb).create_incident("payment-service", "PoolExhausted secret-alert-text", actor="test")
        stored = next(r for r in self.sb.tables["incidents"] if r["id"] == row["id"])
        stored.update({"status": status, "severity": severity, "assigned_to": owner,
                       "assigned_to_email": EMAILS.get(owner), **fields})
        return stored

    def move(self, incident, to):
        return self.client.patch(f"/incidents/{incident['id']}/status", json={"status": to})

    def say(self, incident, state="investigating", body=SAID, services=("payment-service",)):
        return self.client.post(f"/incidents/{incident['id']}/updates",
                                json={"state": state, "body": body, "service_ids": list(services)})

    def write(self, incident, version=0, **changes):
        return self.client.put(f"/incidents/{incident['id']}/postmortem", json={**SECTIONS, "version": version, **changes})

    def publish(self, incident, version=1):
        return self.client.post(f"/incidents/{incident['id']}/postmortem/publish", json={"version": version})

    def item(self, incident, owner=BEN, due="2027-01-10", title="Cap the pool"):
        return self.client.post(f"/incidents/{incident['id']}/action-items",
                                json={"title": title, "owner_id": owner, "due_on": due})

    def events(self, kind):
        return [e for e in self.sb.tables["audit_events"] if e["event_type"] == kind]

    def told(self, kind):
        return [(n["user_id"], n["title"]) for n in self.sb.tables.get("notifications", []) if n["kind"] == kind]

    def page(self):
        return self.client.get("/status-page").json()

    def status_of(self, service="payment-service"):
        return next(s["status"] for s in self.page()["services"] if s["id"] == service)


@pytest.fixture
def env():
    return Env()


class TestUpdates:
    def test_a_service_shows_a_problem_only_between_the_first_and_the_last_update(self, env):
        incident = env.incident()
        assert env.status_of() == "working"  # an incident alone says nothing
        assert env.say(incident).status_code == 201
        page = env.page()
        assert [(s["name"], s["status"]) for s in page["services"]] == [("Payments", "problem"), ("Accounts", "working")]
        assert page["current"][0]["updates"][0]["body"] == SAID and page["recent"] == []
        env.move(incident, "resolved")
        assert env.status_of() == "problem"  # the fix is in, but nobody has been told
        env.now += timedelta(minutes=1)
        env.say(incident, "resolved", "Payments work again.")
        page = env.page()
        assert env.status_of() == "working" and page["current"] == []
        assert [u["state"] for u in page["recent"][0]["updates"]] == ["resolved", "investigating"]
        env.now += timedelta(days=15)
        assert env.page()["recent"] == []

    def test_closing_ends_it_and_nothing_internal_is_shown(self, env):
        incident = env.incident("resolved")
        env.say(incident, "watching", "A fix is in place, we are checking it.")
        env.login(VIC)
        shown = json.dumps(env.page())
        assert "secret-alert-text" not in shown and "ana@example.com" not in shown
        incident["status"] = "closed"
        assert env.status_of() == "working" and env.page()["recent"][0]["state"] == "resolved"

    def test_maintenance_and_a_map_that_cannot_be_read(self, env):
        start, end = ((env.now + timedelta(hours=h)).isoformat() for h in (-1, 1))
        env.sb.table("maintenance_windows").insert([
            {"service_id": "auth", "starts_at": start, "ends_at": end, "created_by": "x"},
            {"service_id": "payment-service", "starts_at": end, "ends_at": (env.now + timedelta(hours=3)).isoformat(),
             "created_by": "x"}]).execute()
        assert (env.status_of("auth"), env.status_of()) == ("maintenance", "working")
        env.graph.services = None
        page = env.page()
        assert page["services_known"] is False and [s["id"] for s in page["services"]] == ["auth"]

    @pytest.mark.parametrize("status, state, code", [
        ("open", "investigating", 409), ("mitigating", "resolved", 409), ("mitigating", "watching", 201),
        ("resolved", "resolved", 201), ("closed", "resolved", 201), ("closed", "fixing", 409),
    ])
    def test_when_each_can_be_said(self, env, status, state, code):
        assert env.say(env.incident(status), state).status_code == code

    def test_who_and_what(self, env):
        incident = env.incident()
        assert env.say(incident, services=["auth"]).status_code == 409  # not one of its services
        assert env.say(incident, body="  short ").status_code == 422
        env.login(BEN)
        r = env.say(incident)
        assert r.status_code == 403 and "ana@example.com" in r.json()["detail"]
        for who in (VIC, ADA):
            env.login(who)
            assert env.say(incident).status_code == 403
        env.login(BEN)
        assert env.say(env.incident(owner=None)).status_code == 201
        assert env.client.post("/incidents/nope/updates", json={"state": "fixing", "body": SAID, "service_ids": ["x"]}
                               ).status_code == 404

    def test_a_second_click_posts_and_emails_once(self, env):
        env.client.put("/auth/me", json={"status_emails": True})
        assert env.client.get("/auth/me").json()["status_emails"] is True
        env.sb.tables["user_roles"][3].update(status_emails=True, disabled_at="2026-12-01T00:00:00Z")  # switched off
        incident = env.incident()
        assert [env.say(incident).status_code for _ in range(2)] == [201, 409]
        [(to, subject, body)] = env.mails
        assert to == ["ana@example.com"] and "Looking into it" in subject and SAID in body
        assert len(env.events("update.published")) == 1

    def test_emails_cannot_be_turned_on_before_the_migration(self, env, monkeypatch):
        real = env.sb.table

        def table(name):
            q = real(name)
            if name == "user_roles":
                def update(changes):
                    raise RuntimeError("PGRST204: Could not find the 'status_emails' column in the schema cache")
                q.update = update
            return q

        monkeypatch.setattr(env.sb, "table", table)
        r = env.client.put("/auth/me", json={"status_emails": True})
        assert r.status_code == 503 and "phase12_communication.sql" in r.json()["detail"]


class TestDrafts:
    def draft(self, env, incident, state="investigating"):
        return env.client.post(f"/incidents/{incident['id']}/updates/draft",
                               json={"state": state, "service_ids": ["payment-service"]})

    def test_an_update_is_drafted_and_nothing_published(self, env):
        env.llm.answer = {"text": "Some payments\n may be slow. We are looking into it."}
        r = self.draft(env, env.incident())
        assert r.json() == {"text": "Some payments may be slow. We are looking into it.", "ai": True}
        assert not env.sb.tables.get("incident_updates") and env.status_of() == "working"
        prompt = env.llm.seen[0][1]["content"]
        assert "<untrusted_records>" in prompt and "Looking into it" in prompt

    @pytest.mark.parametrize("answer, calls", [(None, 1), ("not json", 2), ({"text": 7}, 2), ({"text": "x" * 1001}, 2),
                                               (RuntimeError("no"), 1)])
    def test_without_a_usable_answer_there_is_a_standard_one(self, env, answer, calls):
        env.llm.answer = answer
        body = self.draft(env, env.incident()).json()
        assert body["ai"] is False and "payment-service" in body["text"] and len(env.llm.seen) == calls

    def test_the_cause_and_the_timeline_are_never_the_ais_words(self, env):
        env.llm.answer = {"summary": "Payments failed.", "impact": "", "fix": "Rolled back.", "went_well": "Fast paging.",
                          "improve": None, "root_cause": "It was DNS", "timeline": "invented", "action_items": ["Cap the pool", 3, " "]}
        incident = env.incident("resolved")
        body = env.client.post(f"/incidents/{incident['id']}/postmortem/draft", json={"version": 0}).json()
        assert body["root_cause"] == NOT_RECORDED and body["impact"] == NOT_RECORDED and body["improve"] == NOT_RECORDED
        assert "Incident opened" in body["timeline"] and "invented" not in body["timeline"]
        assert body["suggested_actions"] == ["Cap the pool"] and body["drafted_by_model"] == "test-model"
        assert body["missing"] == ["the impact", "the cause"] and body["status"] == "draft"
        assert not env.sb.tables.get("action_items")

    def test_what_was_recorded_is_kept_word_for_word(self, env):
        env.llm.answer = {"summary": "S.", "fix": "Something else"}
        incident = env.incident("resolved", root_cause="Pool too small", fix="Raised it")
        body = draft_postmortem(incident, ["payment-service"], [], str, env.llm)
        assert (body["root_cause"], body["fix"]) == ("Pool too small", "Raised it")

    def test_without_the_ai_it_is_filled_from_the_record(self, env):
        incident = env.incident("resolved")
        events = [{"event_type": "action.finished", "occurred_at": "2026-12-24T10:05:00Z", "payload": {
            "action": "rollback", "service_id": "payment-service", "to_version": "v1", "outcome": "succeeded"}}]
        body = draft_postmortem(incident, ["payment-service"], events, str, env.llm)
        assert body["drafted_by_model"] is None and body["fix"] == "Rollback of payment-service to v1: done"

    def test_names_not_addresses_and_secrets_removed(self, env):
        incident = env.incident(alert="login failed password=hunter2hunter2 for bob@corp.com")
        env.move(incident, "resolved")
        env.llm.answer = {"text": SAID}
        self.draft(env, incident, "watching")
        prompt = env.llm.seen[0][1]["content"]
        assert "Ana Lopez moved it to Review" in prompt
        assert not re.search(r"hunter2|ana@|bob@", prompt)

    def test_a_long_timeline_keeps_its_start_and_end(self):
        events = [{"event_type": "alert.grouped", "occurred_at": "2026-12-24T10:00:00Z", "payload": {"service_id": f"s{i}"}}
                  for i in range(100)]
        text = timeline(events, str)
        assert "s0 " in text and "s99 " in text and "60 more" in text
        assert timeline([], str) == NOT_RECORDED

    @pytest.mark.parametrize("end, words", [("2026-12-24T10:00:30Z", "under 1 min"), ("2026-12-24T11:05:00Z", "1 h 5 min"),
                                            ("2026-12-26T12:30:00Z", "2 d 2 h"), (None, "")])
    def test_how_long(self, end, words):
        assert lasted("2026-12-24T10:00:00Z", end) == words

    def test_two_services_read_well(self, env):
        assert "a and b" in draft_update(env.incident(), ["a", "b"], "fixing", [], [], str, env.llm)["text"]


class TestPostmortem:
    def test_an_incident_cannot_be_closed_without_one(self, env):
        incident = env.incident("resolved", severity="Low")
        r = env.move(incident, "closed")
        assert r.status_code == 422 and "Publish the postmortem" in r.json()["detail"]
        env.write(incident)
        assert env.move(incident, "closed").status_code == 422  # a draft isn't enough
        assert env.publish(incident).json()["status"] == "published"
        assert (incident["root_cause"], incident["fix"]) == ("Pool too small", "Raised the pool size")
        assert env.move(incident, "closed").json()["status"] == "closed"

    def test_not_before_review(self, env):
        incident = env.incident()
        assert env.write(incident).status_code == 409
        assert env.client.post(f"/incidents/{incident['id']}/postmortem/draft", json={"version": 0}).status_code == 409

    def test_an_already_closed_incident_can_still_get_one(self, env):
        incident = env.incident("closed")
        env.write(incident)
        assert env.publish(incident).status_code == 200

    @pytest.mark.parametrize("changes, words", [({"root_cause": "Not recorded."}, "Write the cause first"),
                                                ({"impact": " ", "fix": ""}, "Write the impact and the fix first")])
    def test_the_parts_that_cannot_be_missing(self, env, changes, words):
        incident = env.incident("resolved")
        env.write(incident, **changes)
        r = env.publish(incident)
        assert r.status_code == 409 and r.json()["detail"] == words
        assert not incident.get("root_cause")

    def test_any_responder_writes_the_owner_publishes(self, env):
        incident = env.incident("resolved")
        env.login(BEN)
        assert env.write(incident).json()["version"] == 1
        assert env.publish(incident).status_code == 403
        env.login(ANA)
        assert env.publish(incident).status_code == 200
        env.login(BEN)
        assert env.write(incident, 2, summary="Changed").status_code == 403  # published: only its owner corrects it
        env.login(VIC)
        assert env.write(incident, 2).status_code == 403
        assert env.client.get(f"/incidents/{incident['id']}/communication").json()["postmortem"]["status"] == "published"

    def test_nobody_overwrites_someone_elses_text(self, env):
        incident = env.incident("resolved")
        env.write(incident)
        assert env.write(incident, 0, summary="Mine").status_code == 409
        assert env.write(incident, 1, summary="Mine").json()["version"] == 2
        assert env.write(incident, 1, summary="Old tab").status_code == 409
        assert env.publish(incident, 1).status_code == 409  # what was read isn't what would be published
        assert env.write(incident, 2, summary="Mine").json()["version"] == 2  # nothing changed
        assert len(env.events("postmortem.saved")) == 2

    def test_correcting_a_published_one(self, env):
        incident = env.incident("resolved")
        env.write(incident)
        env.publish(incident)
        assert env.write(incident, 2, root_cause="").status_code == 409
        body = env.write(incident, 2, root_cause="A leak").json()
        assert body["status"] == "published" and incident["root_cause"] == "A leak"
        assert env.events("postmortem.corrected")[0]["payload"]["before"] == {"root_cause": "Pool too small"}
        assert env.client.post(f"/incidents/{incident['id']}/postmortem/draft", json={"version": 3}).status_code == 409

    def test_reopening_makes_it_a_draft_again(self, env):
        incident = env.incident("resolved")
        env.write(incident)
        env.publish(incident)
        assert env.move(incident, "open").status_code == 200
        [row] = env.sb.tables["postmortems"]
        assert row["status"] == "draft" and row["published_at"] is None and row["summary"] == SECTIONS["summary"]

    def test_before_the_migration(self, env):
        incident = env.incident("resolved")
        env.sb.fail_tables["postmortems"] = RuntimeError("PGRST205: Could not find 'public.postmortems' in the schema cache")
        for r in (env.move(incident, "closed"), env.client.get(f"/incidents/{incident['id']}/communication")):
            assert r.status_code == 503 and "phase12_communication.sql" in r.json()["detail"]


class TestActionItems:
    def test_added_changed_done_and_listed(self, env):
        incident = env.incident()
        item = env.item(incident).json()
        assert item["status"] == "open" and item["owner_email"] == "ben@example.com"
        assert env.told("action_item") == [(BEN, "Action item for you: Cap the pool")] and env.mails[0][0] == ["ben@example.com"]
        url = f"/action-items/{item['id']}"
        assert env.client.patch(url, json={"status": "done"}).json()["done_at"]
        assert env.client.patch(url, json={"status": "in_progress"}).json()["done_at"] is None
        env.client.patch(url, json={"status": "in_progress"})  # nothing changed
        assert len(env.events("action_item.updated")) == 2
        env.item(incident, ANA, "2027-01-01", "Mine")  # nobody is told what they did themselves
        assert len(env.told("action_item")) == 1
        env.login(VIC)
        listed = env.client.get("/action-items").json()
        assert [(i["title"], i["incident_ref"], i["service_id"]) for i in listed] == [
            ("Mine", "INC-1", "payment-service"), ("Cap the pool", "INC-1", "payment-service")]
        assert env.item(incident).status_code == 403 and env.client.delete(url).status_code == 403
        env.login(BEN)
        assert env.client.delete(url).status_code == 204 and env.client.delete(url).status_code == 404
        assert env.events("action_item.removed")[0]["payload"]["title"] == "Cap the pool"

    @pytest.mark.parametrize("bad, code", [({"owner": VIC}, 409), ({"due": "soon"}, 422), ({"title": " "}, 422)])
    def test_refused(self, env, bad, code):
        assert env.item(env.incident(), **bad).status_code == code

    def test_the_owner_hears_once_when_it_is_late(self, env):
        env.now = datetime(2027, 1, 10, 23, 30, tzinfo=timezone.utc)
        item = env.item(env.incident(), BEN, "2027-01-10").json()
        env.service().tick()
        assert len(env.told("action_item")) == 1  # still that day
        env.sb.tables["user_roles"][1]["time_zone"] = "Asia/Tokyo"  # already the 11th for Ben
        for _ in range(2):
            env.service().tick()
        assert env.told("action_item")[1:] == [(BEN, "Overdue action item: Cap the pool")]
        env.client.patch(f"/action-items/{item['id']}", json={"due_on": "2027-01-09"})
        env.service().tick()
        assert len(env.told("action_item")) == 3
        env.client.patch(f"/action-items/{item['id']}", json={"due_on": "2027-01-08", "status": "done"})
        env.service().tick()
        assert len(env.told("action_item")) == 3


class TestReminders:
    def titles(self, env):
        env.service().tick()
        return [title for _, title in env.told("update_reminder")]

    def test_picked_up_quiet_and_review(self, env):
        incident = env.incident("open", None)
        assert self.titles(env) == []
        env.move(incident, "mitigating")
        assert self.titles(env) == self.titles(env) == ["Tell people about INC-1"]
        env.now += timedelta(minutes=31)
        assert self.titles(env)[1:] == ["INC-1 has had no update for 30 minutes"]
        env.say(incident)
        env.now += timedelta(minutes=29)
        assert len(self.titles(env)) == 2
        env.now += timedelta(minutes=2)
        assert len(self.titles(env)) == len(self.titles(env)) == 3  # once for each update
        env.move(incident, "resolved")
        assert self.titles(env)[3:] == ["INC-1 is in Review: tell people it's fixed"]
        assert {u for u, _ in env.told("update_reminder")} == {ANA}

    def test_not_when_already_told_not_serious_or_long_ago(self, env):
        told, low, old = env.incident("open", None), env.incident("open", None, "Moderate"), env.incident("open", None)
        for i in (told, low):
            env.move(i, "mitigating")
        env.now = datetime.now(timezone.utc)
        env.say(told)
        assert self.titles(env) == []
        env.move(old, "mitigating")
        env.now += timedelta(hours=7)
        assert self.titles(env) == []

    def test_one_failing_check_does_not_stop_the_other(self, env, monkeypatch):
        env.now = datetime(2027, 1, 12, tzinfo=timezone.utc)
        env.item(env.incident(), BEN, "2027-01-10")
        service = env.service()
        monkeypatch.setattr(service, "_remind", lambda: 1 / 0)
        service.tick()
        assert len(env.told("action_item")) == 2
