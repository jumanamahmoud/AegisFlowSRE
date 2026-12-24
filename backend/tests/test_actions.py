"""Module 11: rolling back or restarting a service with approval (FR-19, FR-24), also from Slack (FR-23)."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core.api_keys import MachinePrincipal, get_machine_principal
from core.auth import Principal, Role, get_current_user
from database.incident_store import IncidentStore
from database.supabase_client import get_supabase
from routers.actions import get_action_service, router
from services.action_channels import Channels, RunResult, TestResult, sign, target_problem
from services.actions import ActionService, headline, services_of
from services.history import AREAS, summary
from services.slack import APPROVE, OPEN, REJECT, SlackActions, SlackNotifier, approval_message
from tests.fakes import FakeSupabase
from tests.test_slack import FakeSlack

ANA, BEN, ADA, VIC = ("00000000-0000-4000-8000-00000000000" + c for c in "1234")
EMAILS = {ANA: "ana@example.com", BEN: "ben@example.com", ADA: "ada@example.com", VIC: "vic@example.com"}
ROLES = {ANA: Role.RESPONDER, BEN: Role.RESPONDER, ADA: Role.ADMIN, VIC: Role.VIEWER}
T0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)
SECRET = "a-long-enough-secret"
WEBHOOK = {"channel": "webhook", "target": {"url": "http://127.0.0.1:9101/actions"}}
GITHUB = {"channel": "github", "target": {"repo": "acme/pay", "workflow": "rollback.yml", "ref": "main"}}


# ---------------------------------------------------------------------------
# Sending
# ---------------------------------------------------------------------------

PAYLOAD = {"request_id": "r1", "action": "rollback", "service_id": "payment-service", "from_version": "v2",
           "to_version": "v1", "incident": "INC-1"}


def channels(handler, secret=SECRET, token="ghp_test"):
    return Channels(lambda: httpx.Client(transport=httpx.MockTransport(handler)), secret, token, clock=lambda: 1700000000)


def answers(code=200, /, **body):
    return lambda request: httpx.Response(code, json=body)


def raises(exc):
    def handler(request):
        raise exc("no", request=request)
    return handler


class TestTargets:
    @pytest.mark.parametrize("url, ok", [
        ("https://ops.example.com/actions", True), ("http://127.0.0.1:9101/x", True), ("http://10.0.0.4/x", True),
        ("http://localhost:9101", True), ("http://deployer:8080/x", True), ("http://[::1]:9101/x", True),
        ("http://ops.example.com/actions", False), ("http://8.8.8.8/x", False), ("ftp://x.example.com", False),
        ("https://me:pw@ops.example.com", False), ("not an address", False), ("", False),
        ("https://x.example.com:port/", False),
    ])
    def test_addresses(self, url, ok):
        assert (target_problem("webhook", {"url": url}) is None) is ok

    @pytest.mark.parametrize("change, ok", [
        ({}, True), ({"repo": "acme"}, False), ({"repo": "acme/pay/../x"}, False), ({"workflow": "../x.yml"}, False),
        ({"workflow": "rollback"}, False), ({"ref": ""}, False), ({"ref": "release/1.2"}, True),
    ])
    def test_workflows(self, change, ok):
        assert (target_problem("github", {**GITHUB["target"], **change}) is None) is ok


class TestWebhook:
    def test_it_is_signed_and_a_test_says_so(self):
        seen = []

        def handler(request):
            seen.append(request)
            return httpx.Response(200, json={"ok": True, "from_version": "v2", "to_version": "v1", "message": "Ready"})

        result = channels(handler).test(WEBHOOK, PAYLOAD)
        assert (result.ok, result.message, result.from_version, result.to_version) == (True, "Ready", "v2", "v1")
        assert json.loads(seen[0].content) == {**PAYLOAD, "dry_run": True}
        assert seen[0].headers["x-aegisflow-signature"] == sign(SECRET, "1700000000", seen[0].content)
        assert seen[0].headers["x-aegisflow-request"] == "r1"

    @pytest.mark.parametrize("handler, status, words", [
        (answers(status="done", message="Back on v1"), "succeeded", "Back on v1"),
        (answers(status="accepted", url="https://ci.example.com/7"), "running", "started"),
        (answers(status="failed", message="No such version"), "failed", "No such version"),
        (answers(400, message="Unknown service"), "failed", "Unknown service"),
        (answers(401), "failed", "same ACTION_SIGNING_SECRET"),
        (answers(500, message="Pod didn't start"), "failed", "Pod didn't start"),
        (lambda r: httpx.Response(504, text="Gateway timeout"), "unknown", "may or may not"),
        (lambda r: httpx.Response(302, headers={"location": "https://evil.example.com"}), "failed", "302"),
        (lambda r: httpx.Response(200, text="OK"), "unknown", "didn't say"),
        (raises(httpx.ConnectError), "failed", "Nothing was sent"),
        (raises(httpx.ReadTimeout), "unknown", "may or may not"),
        (raises(httpx.RemoteProtocolError), "unknown", "may or may not"),
    ])
    def test_every_answer_means_something(self, handler, status, words):
        calls = []

        def counted(request):
            calls.append(json.loads(request.content)["dry_run"])
            return handler(request)

        result = channels(counted).run(WEBHOOK, PAYLOAD)
        assert result.status == status and words in result.message
        assert calls == [False]  # once, whatever happened

    @pytest.mark.parametrize("handler", [answers(ok=False, message="Unknown service"), answers(404), answers(status="done"),
                                         raises(httpx.ConnectError), raises(httpx.ReadTimeout),
                                         lambda r: httpx.Response(200, text="[1]")])
    def test_a_test_that_does_not_pass(self, handler):
        assert channels(handler).test(WEBHOOK, PAYLOAD).ok is False

    @pytest.mark.parametrize("secret, words", [("", "isn't set"), ("short", "at least 16")])
    def test_nothing_is_sent_without_a_secret(self, secret, words):
        ch = channels(raises(AssertionError), secret=secret)
        assert words in ch.test(WEBHOOK, PAYLOAD).message
        assert ch.run(WEBHOOK, PAYLOAD).status == "failed"

    def test_secrets_in_an_answer_are_not_shown(self):
        said = channels(answers(status="done", message="used password=hunter2hunter2")).run(WEBHOOK, PAYLOAD).message
        assert "hunter2" not in said


class TestGitHub:
    def test_a_test_only_looks_the_workflow_up(self):
        seen = []

        def handler(request):
            seen.append((request.method, request.url.path))
            return httpx.Response(200, json={"state": "active"})

        assert channels(handler).test(GITHUB, PAYLOAD).ok
        assert seen == [("GET", "/repos/acme/pay/actions/workflows/rollback.yml")]

    @pytest.mark.parametrize("handler, words", [
        (answers(200, state="disabled_manually"), "switched off"), (answers(404), "can't find rollback.yml"),
        (answers(401), "refused GITHUB_ACTIONS_TOKEN"), (answers(403), "isn't allowed"),
    ])
    def test_what_is_wrong_is_said(self, handler, words):
        result = channels(handler).test(GITHUB, PAYLOAD)
        assert not result.ok and words in result.message

    def test_starting_a_run(self):
        seen = []

        def handler(request):
            seen.append(request)
            return httpx.Response(200, json={"workflow_run_id": 77, "html_url": "https://github.com/acme/pay/actions/runs/77"})

        result = channels(handler).run(GITHUB, PAYLOAD)
        assert (result.status, result.run_id) == ("running", "77")
        assert seen[0].url.path == "/repos/acme/pay/actions/workflows/rollback.yml/dispatches"
        assert json.loads(seen[0].content) == {"ref": "main", "return_run_details": True, "inputs": {
            "action": "rollback", "service": "payment-service", "version": "v1", "request_id": "r1"}}
        assert seen[0].headers["authorization"] == "Bearer ghp_test"

    @pytest.mark.parametrize("handler, status", [
        (lambda r: httpx.Response(204), "running"), (answers(422, message="Unexpected inputs provided"), "failed"),
        (answers(502), "unknown"),
    ])
    def test_other_answers(self, handler, status):
        assert channels(handler).run(GITHUB, PAYLOAD).status == status

    @pytest.mark.parametrize("handler, status", [
        (answers(status="in_progress"), None), (answers(status="completed", conclusion="success"), "succeeded"),
        (answers(status="completed", conclusion="failure"), "failed"), (answers(500), None),
        (raises(httpx.ConnectError), None),
    ])
    def test_following_a_run(self, handler, status):
        result = channels(handler).follow({**GITHUB, "run_id": "77"})
        assert (result.status if result else None) == status


# ---------------------------------------------------------------------------
# The whole flow, through the API
# ---------------------------------------------------------------------------

class FakeChannels:
    """A tool that runs payment-service."""

    def __init__(self):
        self.running, self.sent, self.tests = "v2.5.0", [], 0
        self.result = RunResult("succeeded", "Now running v2.4.1")
        self.refuse = self.followed = None

    def not_ready(self, channel):
        return None if channel == "webhook" else "GITHUB_ACTIONS_TOKEN isn't set in backend/.env"

    def test(self, action, payload):
        self.tests += 1
        if self.refuse:
            return TestResult(False, self.refuse)
        return TestResult(True, "Ready", self.running, payload["to_version"])

    def run(self, action, payload):
        self.sent.append(payload)
        return self.result

    def follow(self, request):
        return self.followed


class Env:
    def __init__(self, slack=None):
        self.sb = FakeSupabase()
        self.sb.auth_users = [{"id": i, "email": e} for i, e in EMAILS.items()]
        self.sb.tables["user_roles"] = [
            {"user_id": i, "role": r.value, "display_name": None, "disabled_at": None, "slack_user_id": None}
            for i, r in ROLES.items()]
        self.now, self.tool, self.mail, self.checked = T0, FakeChannels(), [], []
        self.answer = "no"
        self.slack = slack
        self.notifier = SlackNotifier(self.sb, slack, "C1") if slack else None
        self.service = ActionService(
            self.sb, self.tool, now=lambda: self.now, spawn=lambda work: work(), slack=lambda: self.notifier,
            mailer=lambda to, subject, body: self.mail.append((to, subject, body)) or True,
            emails=lambda sb: EMAILS, checker=self.check)
        app = FastAPI()
        app.include_router(router)
        app.dependency_overrides[get_supabase] = lambda: self.sb
        app.dependency_overrides[get_action_service] = lambda: self.service
        self.who = ANA
        app.dependency_overrides[get_current_user] = lambda: Principal(
            user_id=self.who, email=EMAILS[self.who], role=ROLES[self.who])
        self.source = None
        app.dependency_overrides[get_machine_principal] = lambda: MachinePrincipal(
            key_id="k", name="deployer", source=self.source)
        self.http = TestClient(app)
        for hours, version in ((48, "v2.4.0"), (24, "v2.4.1"), (1, "v2.5.0")):
            self.sb.table("deployments").insert({
                "service_id": "payment-service", "version": version,
                "deployed_at": (T0 - timedelta(hours=hours)).isoformat()}).execute()
        store = IncidentStore(self.sb)
        self.incident = store.create_incident("payment-service", "Payments failing", {})["id"]
        self.set_incident(status="mitigating", assigned_to=ANA, assigned_to_email=EMAILS[ANA])
        self.rollback = self.allow("rollback", "second")
        self.restart = self.allow("restart", "confirm")

    def check(self, runbooks, incident, logs_since=None):
        self.checked.append((runbooks, logs_since))
        return {"runbooks": {rb["id"]: {"results": [
            {"label": c["label"], "answer": self.answer, "detail": ""} for c in rb["checks"]]} for rb in runbooks}}

    def set_incident(self, **changes):
        self.sb.table("incidents").update(changes).eq("id", self.incident).execute()

    def allow(self, kind, approval):
        return self.service.store.create_action({"service_id": "payment-service", "kind": kind, **WEBHOOK,
                                                 "approval": approval, "enabled": True}, "ada@example.com")["id"]

    def post(self, path, body=None, who=None):
        self.who = who or self.who
        return self.http.post(path, json=body or {})

    def ask(self, action=None, who=ANA, **body):
        action = action or self.rollback
        versions = {"from_version": "v2.5.0", "to_version": "v2.4.1"} if action == self.rollback else {}
        return self.post(f"/incidents/{self.incident}/action-requests",
                         {"action_id": action, "reason": "Errors since the deploy", **versions, **body}, who)

    def decide(self, request, what="approve", who=BEN, **body):
        return self.post(f"/action-requests/{request}/{what}", body, who)

    def events(self):
        return [e["event_type"] for e in self.sb.tables["audit_events"] if e["event_type"].startswith("action.")]

    def row(self, request):
        return self.service.store.get_request(request)

    def runbook(self, **fields):
        return self.sb.table("runbooks").insert({
            "title": "Pool exhausted", "service_ids": ["payment-service"], "actions": ["rollback"], "number": 7,
            "body": "Roll back", "checks": [
                {"kind": "metric", "label": "Pool full", "confirms": True},
                {"kind": "deploy", "label": "Recent deploy", "confirms": True}], **fields}).execute().data[0]


@pytest.fixture
def env():
    return Env()


class TestAsking:
    def test_a_test_run_changes_nothing_and_says_what_would_happen(self, env):
        r = env.post(f"/incidents/{env.incident}/actions/{env.rollback}/test", who=ANA)
        assert r.status_code == 200, r.text
        assert (r.json()["ok"], r.json()["from_version"], r.json()["to_version"]) == (True, "v2.5.0", "v2.4.1")
        assert env.tool.sent == [] and env.events() == ["action.tested"]

    def test_a_rollback_waits_for_another_responder_and_runs_once(self, env):
        asked = env.ask()
        assert asked.status_code == 201, asked.text
        request = asked.json()
        assert request["status"] == "pending" and env.tool.sent == []
        assert [n["user_id"] for n in env.sb.tables["notifications"]] == [BEN]
        assert [m[0] for m in env.mail] == [["ben@example.com"]]

        assert env.decide(request["id"]).status_code == 200
        done = env.row(request["id"])
        assert (done["status"], done["result"], done["decided_by_email"]) == ("succeeded", "Now running v2.4.1", "ben@example.com")
        assert env.tool.sent == [{"request_id": request["id"], "action": "rollback", "service_id": "payment-service",
                                  "from_version": "v2.5.0", "to_version": "v2.4.1", "incident": "INC-1"}]
        assert env.events() == ["action.requested", "action.approved", "action.finished"]
        assert IncidentStore(env.sb).get_incident(env.incident)["status"] == "mitigating"

        again = env.decide(request["id"])
        assert again.status_code == 409 and "already approved by ben@example.com" in again.json()["detail"]
        assert len(env.tool.sent) == 1

    def test_a_restart_only_needs_the_responders_own_confirmation(self, env):
        assert env.ask(env.restart).json()["status"] in ("running", "succeeded")
        assert len(env.tool.sent) == 1 and env.events() == ["action.requested", "action.confirmed", "action.finished"]

    def test_nobody_approves_their_own(self, env):
        request = env.ask().json()["id"]
        assert env.decide(request, who=ANA).status_code == 409
        assert env.decide(request, "reject", who=ANA).status_code == 409
        assert env.row(request)["status"] == "pending" and env.tool.sent == []

    @pytest.mark.parametrize("who", [ADA, VIC])
    def test_only_responders_ask_and_approve(self, env, who):
        assert env.ask(who=who).status_code == 403
        request = env.ask(who=ANA).json()["id"]
        assert env.decide(request, who=who).status_code == 403
        assert env.tool.sent == []

    def test_only_whoever_works_on_the_incident_asks(self, env):
        assert env.ask(who=BEN).status_code == 409

    @pytest.mark.parametrize("change", [{"status": "open"}, {"status": "resolved"}, {"status": "closed"}])
    def test_only_while_mitigating(self, env, change):
        env.set_incident(**change)
        assert env.ask().status_code == 409
        assert env.post(f"/incidents/{env.incident}/actions/{env.rollback}/test").status_code == 409

    def test_an_action_of_another_service_is_refused_unless_it_is_part_of_the_incident(self, env):
        env.set_incident(service_id="orders")
        assert "isn't part of this incident" in env.ask().json()["detail"]
        env.set_incident(probable_cause={"id": "payment-service", "name": "Payments"})
        assert env.ask().status_code == 201

    def test_without_another_responder_it_says_so(self, env):
        env.sb.table("user_roles").update({"disabled_at": "2026-12-01T00:00:00+00:00"}).eq("user_id", BEN).execute()
        assert "no other active responder" in env.ask().json()["detail"]

    def test_the_test_run_is_repeated_when_asking(self, env):
        env.tool.refuse = "v2.4.1 is no longer kept"
        assert "no longer kept" in env.ask().json()["detail"]
        env.tool.refuse, env.tool.running = None, "v2.6.0"
        assert "changed since your test run" in env.ask().json()["detail"]
        assert env.service.store.for_incident(env.incident) == []

    def test_one_at_a_time_on_a_service(self, env):
        env.ask()
        assert "already waiting or running" in env.ask(env.restart).json()["detail"]
        assert env.tool.sent == []

    def test_a_version_that_was_rolled_back_from_is_not_suggested(self, env):
        env.decide(env.ask().json()["id"])
        env.tool.running = "v2.6.0"
        env.sb.table("deployments").insert({"service_id": "payment-service", "version": "v2.6.0",
                                            "deployed_at": T0.isoformat()}).execute()
        r = env.post(f"/incidents/{env.incident}/actions/{env.rollback}/test", who=ANA).json()
        assert r["to_version"] == "v2.4.1"

    def test_no_earlier_version_known(self, env):
        env.sb.tables["deployments"] = env.sb.tables["deployments"][-1:]
        r = env.post(f"/incidents/{env.incident}/actions/{env.rollback}/test").json()
        assert not r["ok"] and "No earlier version is known" in r["message"]

    def test_already_on_that_version_is_not_a_failure(self, env):
        env.tool.running = "v2.4.1"
        r = env.post(f"/incidents/{env.incident}/actions/{env.rollback}/test").json()
        words = "payment-service is already running v2.4.1, so there is nothing to roll back"
        assert (r["ok"], r["nothing_to_do"], r["message"]) == (False, True, words)
        assert env.ask().json()["detail"] == words

    def test_rolled_back_by_someone_else_while_waiting(self, env):
        request = env.ask().json()["id"]
        env.tool.running = "v2.4.1"
        assert "already running v2.4.1" in env.decide(request).json()["detail"]
        assert env.row(request)["status"] == "cancelled" and env.tool.sent == []

    def test_unknown_ids(self, env):
        assert env.ask("nope").status_code == 404
        assert env.decide("nope").status_code == 404


class TestWaiting:
    def test_it_lapses_after_15_minutes(self, env):
        request = env.ask().json()["id"]
        env.now = T0 + timedelta(minutes=14)
        env.service.tick()
        assert env.row(request)["status"] == "pending"
        env.now = T0 + timedelta(minutes=15)
        late = env.decide(request)  # even before the loop has noticed
        assert late.status_code == 409 and "within 15 minutes" in late.json()["detail"]
        env.service.tick()
        assert env.row(request)["status"] == "expired" and env.tool.sent == []
        assert env.events() == ["action.requested", "action.expired"]

    def test_reject_and_cancel(self, env):
        first = env.ask().json()["id"]
        assert env.decide(first, "reject", note="Fix forward instead").json()["decision_note"] == "Fix forward instead"
        second = env.ask().json()["id"]
        assert env.decide(second, "cancel", who=BEN).status_code == 409
        assert env.decide(second, "cancel", who=ANA).json()["status"] == "cancelled"
        assert env.decide(second).status_code == 409 and env.tool.sent == []

    def test_what_was_tested_is_what_runs(self, env):
        request = env.ask().json()["id"]
        env.tool.running = "v2.6.0"
        assert "running version changed" in env.decide(request).json()["detail"]
        assert env.row(request)["status"] == "cancelled" and env.tool.sent == []

    @pytest.mark.parametrize("change", [{"enabled": False}, {"target": {"url": "http://127.0.0.1:1/other"}}])
    def test_settings_changed_while_waiting(self, env, change):
        request = env.ask().json()["id"]
        env.service.store.update_action(env.rollback, change, "ada@example.com")
        assert "administrator changed" in env.decide(request).json()["detail"]
        assert env.tool.sent == []

    def test_the_incident_moved_on(self, env):
        request = env.ask().json()["id"]
        env.set_incident(status="resolved")
        assert env.decide(request).status_code == 409
        assert env.row(request)["status"] == "cancelled" and env.tool.sent == []

    def test_a_tool_that_is_away_can_be_tried_again(self, env):
        request = env.ask().json()["id"]
        env.tool.refuse = "can't be reached"
        assert env.decide(request).status_code == 409 and env.row(request)["status"] == "pending"
        env.tool.refuse = None
        assert env.decide(request).status_code == 200 and len(env.tool.sent) == 1


class TestResults:
    def start(self, env, **result):
        env.tool.result = RunResult(**{"status": "running", "message": "Started", **result})
        request = env.ask().json()["id"]
        env.decide(request)
        return request

    def test_a_tool_reports_later_with_an_api_key(self, env):
        request = self.start(env)
        assert env.row(request)["status"] == "running"
        path = f"/action-requests/{request}/result"
        assert env.post(path, {"status": "succeeded", "message": "3 pods on v2.4.1"}).json() == {"result": "stored"}
        assert env.row(request)["result"] == "3 pods on v2.4.1"
        assert env.post(path, {"status": "succeeded"}).json() == {"result": "already known"}
        assert env.post(path, {"status": "failed"}).status_code == 409

    def test_a_result_before_it_was_approved_is_refused(self, env):
        request = env.ask().json()["id"]
        assert env.post(f"/action-requests/{request}/result", {"status": "succeeded"}).status_code == 409
        assert env.row(request)["status"] == "pending"

    def test_a_key_for_alerts_only_cannot_report(self, env):
        request = self.start(env)
        env.source = "grafana"
        assert env.post(f"/action-requests/{request}/result", {"status": "succeeded"}).status_code == 403

    def test_github_is_followed(self, env):
        request = self.start(env, run_id="77", run_url="https://github.com/acme/pay/actions/runs/77")
        env.service.tick()
        assert env.row(request)["status"] == "running"
        env.tool.followed = RunResult("failed", "The GitHub workflow ended with: failure")
        env.service.tick()
        assert env.row(request)["status"] == "failed" and env.row(request)["check_at"] is None

    def test_no_result_becomes_unknown_and_a_late_one_still_counts(self, env):
        request = self.start(env)
        env.now = T0 + timedelta(minutes=21)
        env.service.tick()
        assert env.row(request)["status"] == "unknown"
        env.post(f"/action-requests/{request}/result", {"status": "succeeded"})
        assert env.row(request)["status"] == "succeeded"

    def test_a_crash_while_sending_is_never_sent_again(self, env):
        def crash(action, payload):
            env.tool.sent.append(payload)
            raise RuntimeError
        env.tool.run = crash
        request = env.ask().json()["id"]
        env.decide(request)
        env.service.tick()
        assert env.row(request)["status"] == "unknown" and len(env.tool.sent) == 1


class TestDidItWork:
    def finished(self, env):
        env.runbook()
        request = env.ask().json()["id"]
        env.decide(request)
        return request

    def test_the_checks_run_again_two_minutes_later(self, env):
        request = self.finished(env)
        env.service.tick()
        assert env.checked == []
        env.now = T0 + timedelta(minutes=2)
        env.service.tick()
        runbooks, since = env.checked[0]
        assert [c["label"] for c in runbooks[0]["checks"]] == ["Pool full"]  # deploys don't change
        assert since == T0
        row = env.row(request)
        assert row["follow_up"]["outcome"] == "cleared" and row["check_at"] is None
        assert env.events()[-1] == "action.checked"

    def test_once_more_if_the_problem_still_shows(self, env):
        env.answer = "yes"
        request = self.finished(env)
        env.now = T0 + timedelta(minutes=2)
        env.service.tick()
        assert env.row(request)["follow_up"]["outcome"] == "still_there" and env.row(request)["check_at"]
        env.now, env.answer = T0 + timedelta(minutes=10), "no"
        env.service.tick()
        env.now += timedelta(hours=1)
        env.service.tick()
        assert env.row(request)["follow_up"]["outcome"] == "cleared" and len(env.checked) == 2

    def test_without_a_runbook_with_checks_it_says_it_cannot_tell(self, env):
        request = env.ask().json()["id"]
        env.decide(request)
        env.now = T0 + timedelta(minutes=2)
        env.service.tick()
        assert env.row(request)["follow_up"]["outcome"] == "unknown" and env.checked == []
        assert "action.checked" not in env.events()


class TestIncidentPage:
    def test_what_is_offered(self, env):
        env.runbook()
        env.who = VIC
        r = env.http.get(f"/incidents/{env.incident}/actions").json()
        first, second = r["actions"]
        assert first["kind"] == "rollback" and first["recommended_by"][0]["ref"] == "RB-07"
        assert [v["version"] for v in first["versions"]] == ["v2.4.1", "v2.4.0"]
        assert second["recommended_by"] == [] and r["requests"] == []

    def test_switched_off_ones_are_not_offered(self, env):
        env.service.store.update_action(env.restart, {"enabled": False}, "ada")
        assert len(env.http.get(f"/incidents/{env.incident}/actions").json()["actions"]) == 1

    def test_before_the_migration(self, env):
        env.sb.fail_tables["service_actions"] = RuntimeError("PGRST205 not in the schema cache")
        r = env.http.get(f"/incidents/{env.incident}/actions")
        assert r.status_code == 503 and "phase11_actions.sql" in r.json()["detail"]

    def test_services_of_an_incident(self):
        assert services_of({"service_id": "a", "grouped_services": ["b", "a"], "probable_cause": {"id": "c"}}) == ["a", "b", "c"]
        assert services_of({"service_id": "a"}) == ["a"]


class TestSettings:
    NEW = {"service_id": "orders", "kind": "restart", "channel": "webhook", "url": "https://ops.example.com/a",
           "approval": "confirm"}

    def test_administrators_set_them_up(self, env):
        made = env.post("/service-actions", self.NEW, ADA)
        assert made.status_code == 201, made.text
        assert env.post("/service-actions", self.NEW, ADA).status_code == 409
        body = {"channel": "github", "repo": "acme/orders", "workflow": "restart.yml", "enabled": False}
        r = env.http.put(f"/service-actions/{made.json()['id']}", json=body).json()
        assert r["target"] == {"repo": "acme/orders", "workflow": "restart.yml", "ref": "main"}
        assert r["approval"] == "second"
        listed = env.http.get("/service-actions").json()
        assert len(listed["actions"]) == 3 and listed["webhook_problem"] is None and "TOKEN" in listed["github_problem"]
        events = [e for e in env.sb.tables["audit_events"] if e["event_type"].startswith("service_action.")]
        assert [e["incident_id"] for e in events] == [None, None]
        assert summary(events[0]["event_type"], events[0]["payload"]) == (
            "Allowed the restart of orders (the responder confirms)")
        assert "switched off" in summary(events[1]["event_type"], events[1]["payload"])
        assert "actions" in AREAS

    def test_the_connection_test_changes_nothing(self, env):
        assert env.post(f"/service-actions/{env.restart}/test", who=ADA).json()["ok"] is True
        assert env.tool.sent == []

    def test_others_cannot(self, env):
        for who in (ANA, VIC):
            assert env.post("/service-actions", self.NEW, who).status_code == 403
            assert env.http.get("/service-actions").status_code == 403

    @pytest.mark.parametrize("change", [{"url": "http://ops.example.com/a"}, {"url": None}, {"kind": "delete"},
                                        {"service_id": "a b"}, {"channel": "github", "repo": "x"}])
    def test_bad_settings(self, env, change):
        assert env.post("/service-actions", {**self.NEW, **change}, ADA).status_code == 422


class TestSlack:
    def click(self, env, button, request, slack_user):
        actions = SlackActions(env.sb, env.notifier, emails=lambda sb: EMAILS, approvals=env.service)
        return actions.handle({"type": "block_actions", "user": {"id": slack_user},
                               "actions": [{"action_id": button, "value": request}]})

    def test_asked_and_approved_from_slack(self):
        env = Env(FakeSlack())
        request = env.ask().json()["id"]
        posts = env.slack.methods("chat.postMessage")
        assert [p["channel"] for p in posts] == ["C1", "DUBEN"] and env.mail == []
        assert [b["action_id"] for b in posts[0]["blocks"][-1]["elements"]] == [APPROVE, REJECT, OPEN]

        assert "You asked for this" in self.click(env, APPROVE, request, "UANA")
        assert "Only responders" in self.click(env, APPROVE, request, "UVIC")
        assert env.tool.sent == []
        assert self.click(env, APPROVE, request, "UBEN") == (
            "Approved: Roll back payment-service from v2.5.0 to v2.4.1. It has started.")
        assert len(env.tool.sent) == 1
        assert "already approved" in self.click(env, APPROVE, request, "UBEN")
        last = env.slack.methods("chat.update")[-1]
        assert "*Done*" in last["blocks"][1]["elements"][0]["text"] and len(last["blocks"][-1]["elements"]) == 1
        approved = next(e for e in env.sb.tables["audit_events"] if e["event_type"] == "action.approved")
        assert (approved["actor"], approved["payload"]["via"]) == ("ben@example.com", "Slack")

    def test_rejected_from_slack(self):
        env = Env(FakeSlack())
        request = env.ask().json()["id"]
        assert self.click(env, REJECT, request, "UBEN").startswith("Rejected")
        assert env.row(request)["status"] == "rejected" and env.tool.sent == []

    def test_whoever_slack_does_not_reach_gets_an_email(self):
        env = Env(FakeSlack(emails={}))
        env.ask()
        assert len(env.slack.methods("chat.postMessage")) == 1 and [m[0] for m in env.mail] == [["ben@example.com"]]

    @pytest.mark.parametrize("status", ["pending", "running", "succeeded", "failed", "unknown", "rejected", "cancelled",
                                        "expired"])
    def test_every_status_has_a_message(self, status):
        request = {"id": "r", "kind": "restart", "service_id": "a<b", "status": status, "reason": "<x>",
                   "expires_at": T0.isoformat()}
        text, blocks = approval_message(request, {"id": "i", "number": 4})
        assert "&lt;x&gt;" in json.dumps(blocks) and "INC-4" in text


def test_headline():
    base = {"kind": "rollback", "service_id": "s"}
    assert headline({**base, "from_version": None, "to_version": None}) == "Roll back s to the version before"
    assert headline({"kind": "restart", "service_id": "s"}) == "Restart s"
