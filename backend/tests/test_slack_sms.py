"""Slack and SMS (FR-22, FR-23): pages, buttons, Socket Mode, texts and the settings behind them."""

from __future__ import annotations

import json
import threading
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core.auth import Principal, Role, get_current_user
from database.incident_store import IncidentStore
from database.supabase_client import get_supabase
from routers.admin import auth_router
from routers.incidents import router as incidents_router
from routers.oncall import router as oncall_router
from services import slack as slack_mod
from services.escalation import Escalator, _iso
from services.slack import (
    NOT_LINKED,
    OPEN,
    PICK_UP,
    REVIEW,
    SlackActions,
    SlackApi,
    SlackError,
    SlackNotifier,
    handle_envelope,
    incident_message,
    run_socket_mode,
)
from services.sms import normalise_phone, send_sms
from tests.fakes import FakeSupabase

ANA, BEN, ADA, VIC = ("00000000-0000-4000-8000-00000000000" + c for c in "1234")
EMAILS = {ANA: "ana@example.com", BEN: "ben@example.com", ADA: "ada@example.com", VIC: "vic@example.com"}
SLACK_IDS = {"ana@example.com": "UANA", "ben@example.com": "UBEN", "ada@example.com": "UADA",
             "vic@example.com": "UVIC"}
T0 = datetime(2026, 12, 18, 10, 0, tzinfo=timezone.utc)


class FakeSlack:
    """Stands in for Slack's Web API: records every call, answers like Slack."""

    def __init__(self, emails: dict[str, str] | None = None) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.replies: list[tuple[str, dict]] = []
        self.emails = emails if emails is not None else dict(SLACK_IDS)
        self.fail: dict[str, str] = {}
        self._n = 0

    def call(self, method: str, **params) -> dict:
        self.calls.append((method, params))
        if method in self.fail:
            raise SlackError(method, self.fail[method])
        if method == "users.lookupByEmail":
            if params["email"] not in self.emails:
                raise SlackError(method, "users_not_found")
            return {"ok": True, "user": {"id": self.emails[params["email"]]}}
        if method == "users.info":
            by_id = {v: k for k, v in self.emails.items()}
            return {"ok": True, "user": {"id": params["user"], "profile": {"email": by_id.get(params["user"])}}}
        if method == "conversations.open":
            return {"ok": True, "channel": {"id": "D" + params["users"]}}
        if method == "chat.postMessage":
            self._n += 1
            return {"ok": True, "channel": params["channel"], "ts": f"1700000000.{self._n:06d}"}
        return {"ok": True}

    def respond(self, url: str, payload: dict) -> None:
        self.replies.append((url, payload))

    def methods(self, name: str) -> list[dict]:
        return [p for m, p in self.calls if m == name]


@pytest.fixture
def sb():
    sb = FakeSupabase()
    sb.tables["user_roles"] = [
        {"user_id": ANA, "role": "responder", "display_name": "Ana", "time_zone": "Europe/London",
         "disabled_at": None, "phone": "+447700900123", "sms_pages": True, "slack_user_id": None},
        {"user_id": BEN, "role": "responder", "display_name": "Ben", "time_zone": None, "disabled_at": None,
         "phone": "+15005550006", "sms_pages": False, "slack_user_id": None},
        {"user_id": ADA, "role": "admin", "display_name": "Ada", "time_zone": None, "disabled_at": None,
         "phone": None, "sms_pages": False, "slack_user_id": None},
        {"user_id": VIC, "role": "viewer", "display_name": None, "time_zone": None, "disabled_at": None,
         "phone": None, "sms_pages": False, "slack_user_id": None},
    ]
    return sb


def make_incident(sb, severity="Critical", service="payment-service", status=None):
    store = IncidentStore(sb)
    row = store.create_incident(service, "Payments failing: card processor timeouts", {})
    update = {"severity": severity, "created_at": _iso(T0 - timedelta(minutes=1))}
    if status:
        update["status"] = status
    sb.table("incidents").update(update).eq("id", row["id"]).execute()
    return store.get_incident(row["id"])


# --- phone numbers and Twilio ---------------------------------------------------------

@pytest.mark.parametrize("raw, expected", [
    ("+44 7700 900-123", "+447700900123"),
    ("0044 7700 900123", "+447700900123"),
    ("+1 (500) 555-0006", "+15005550006"),
    ("07700 900123", None),  # no country code
    ("+0123456789", None),
    ("call me", None),
    ("", None),
])
def test_phone_numbers_must_be_international(raw, expected):
    assert normalise_phone(raw) == expected


def test_texts_go_through_twilio(monkeypatch):
    monkeypatch.setenv("TWILIO_ACCOUNT_SID", "AC123")
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", "secret")
    monkeypatch.setenv("TWILIO_FROM", "+15005550006")
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(201, json={"sid": "SM1"})

    assert send_sms("+44 7700 900123", "hello", transport=httpx.MockTransport(handler)) is True
    request = seen[0]
    assert str(request.url) == "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json"
    assert request.headers["authorization"].startswith("Basic ")
    form = dict(x.split("=", 1) for x in request.content.decode().split("&"))
    assert form["To"] == "%2B447700900123" and form["From"] == "%2B15005550006" and form["Body"] == "hello"

    refused = httpx.MockTransport(lambda r: httpx.Response(400, json={"code": 21608}))
    assert send_sms("+447700900123", "hello", transport=refused) is False


def test_no_text_without_twilio_settings():
    assert send_sms("+447700900123", "hello", transport=httpx.MockTransport(lambda r: httpx.Response(201))) is False


# --- Slack's Web API and the message --------------------------------------------------

def test_the_slack_client_posts_forms_and_raises_slack_errors():
    seen = []

    def handler(request):
        seen.append(request)
        ok = request.url.path.endswith("chat.postMessage")
        return httpx.Response(200, json={"ok": ok, "error": None if ok else "channel_not_found", "ts": "1.2"})

    api = SlackApi("xoxb-test", transport=httpx.MockTransport(handler))
    assert api.call("chat.postMessage", channel="C1", blocks=[{"type": "divider"}])["ts"] == "1.2"
    assert seen[0].headers["authorization"] == "Bearer xoxb-test"
    assert "blocks=%5B%7B%22type%22" in seen[0].content.decode()  # JSON inside the form
    with pytest.raises(SlackError) as err:
        api.call("chat.update", channel="C1", ts="1.2")
    assert err.value.code == "channel_not_found"


def test_the_message_offers_the_buttons_that_fit_the_status(sb):
    incident = make_incident(sb)

    def buttons(row):
        return [b["action_id"] for b in incident_message(row)[1][-1]["elements"]]

    assert buttons(incident) == [PICK_UP, OPEN]
    assert buttons({**incident, "status": "mitigating", "assigned_to_email": "ana@example.com"}) == [REVIEW, OPEN]
    assert buttons({**incident, "status": "closed"}) == [OPEN]
    text, blocks = incident_message({**incident, "alert": "<script>&"}, note="Paged Ana")
    assert "&lt;script&gt;&amp;" in blocks[0]["text"]["text"]
    assert text.startswith(f"INC-{incident['number']}: Critical incident on payment-service: Open")
    assert blocks[0]["text"]["text"].startswith(f"*INC-{incident['number']}* · *Critical*")
    assert blocks[2]["elements"][0]["text"] == "Paged Ana"
    assert blocks[-1]["elements"][-1]["url"].endswith(f"/incidents/{incident['id']}")


# --- paging through Slack and SMS -------------------------------------------------------

@pytest.fixture
def paging(sb):
    primary = sb.table("oncall_schedules").insert({"name": "Primary", "time_zone": "UTC", "starts_on": "2026-12-14",
                                                   "handover_time": "09:00", "members": [ANA]}).execute().data[0]
    sb.table("escalation_policies").insert({
        "name": "Default", "is_default": True, "enabled": True, "enabled_at": _iso(T0 - timedelta(hours=1)),
        "repeat_last": 0,
        "steps": [{"target": {"kind": "schedule", "schedule_id": primary["id"]}, "wait_minutes": 5},
                  {"target": {"kind": "admins"}, "wait_minutes": 10}],
    }).execute()
    fake = FakeSlack()
    notifier = SlackNotifier(sb, fake, channel="CINC")
    texts: list[tuple[str, str]] = []
    clock = {"now": T0}

    def escalator():
        return Escalator(sb, mailer=lambda to, s, b: True, now=lambda: clock["now"], emails=lambda _sb: EMAILS,
                         slack=notifier, texter=lambda to, body: texts.append((to, body)) or True)

    return {"sb": sb, "slack": fake, "notifier": notifier, "texts": texts, "esc": escalator, "clock": clock}


def paged_events(sb, iid):
    return [e["payload"] for e in sb.tables["audit_events"] if e["incident_id"] == iid
            and e["event_type"] == "incident.paged"]


def test_a_critical_page_goes_to_slack_and_texts_people_who_asked(paging):
    sb, fake = paging["sb"], paging["slack"]
    iid = make_incident(sb)["id"]
    paging["esc"]().tick()
    assert [m["channel"] for m in fake.methods("chat.postMessage")] == ["DUANA", "CINC"]
    event = paged_events(sb, iid)[0]
    assert (event["emailed"], event["slacked"], event["texted"]) == (1, 1, 1)
    assert paging["texts"][0][0] == "+447700900123" and f"/incidents/{iid}" in paging["texts"][0][1]
    assert next(r for r in sb.tables["user_roles"] if r["user_id"] == ANA)["slack_user_id"] == "UANA"
    kinds = sorted(m["kind"] for m in sb.tables["slack_messages"])
    assert kinds == ["channel", "dm"]

    # 5 minutes on: every responder gets a DM (never Ada, an administrator); the channel
    # message is updated, not posted again.
    paging["clock"]["now"] = T0 + timedelta(minutes=5)
    paging["esc"]().tick()
    assert [m["channel"] for m in fake.methods("chat.postMessage")] == ["DUANA", "CINC", "DUANA", "DUBEN"]
    assert fake.methods("chat.update")[-1]["channel"] == "CINC"
    assert "as all responders" in json.dumps(fake.methods("chat.update")[-1]["blocks"])
    assert paged_events(sb, iid)[1]["texted"] == 1  # Ana asked for texts; Ben didn't


def test_high_incidents_dont_text(paging):
    make_incident(paging["sb"], severity="High")
    paging["esc"]().tick()
    assert paging["texts"] == []
    assert paging["slack"].methods("chat.postMessage")


def test_people_not_on_slack_still_get_the_rest(paging):
    paging["slack"].emails.pop("ana@example.com")
    iid = make_incident(paging["sb"])["id"]
    paging["esc"]().tick()
    assert [m["channel"] for m in paging["slack"].methods("chat.postMessage")] == ["CINC"]
    assert paged_events(paging["sb"], iid)[0]["slacked"] == 0
    assert paged_events(paging["sb"], iid)[0]["texted"] == 1


def test_a_slack_outage_doesnt_stop_paging(paging):
    paging["slack"].fail["chat.postMessage"] = "ratelimited"
    iid = make_incident(paging["sb"])["id"]
    paging["esc"]().tick()
    assert paged_events(paging["sb"], iid)[0]["emailed"] == 1


# --- buttons ----------------------------------------------------------------------------

def click(action_id, incident_id, slack_user="UANA"):
    return {"type": "block_actions", "user": {"id": slack_user}, "response_url": "https://hooks.slack.test/r",
            "actions": [{"action_id": action_id, "value": incident_id}]}


@pytest.fixture
def buttons(paging):
    woke = []
    actions = SlackActions(paging["sb"], paging["notifier"], wake=lambda: woke.append(1), emails=lambda _sb: EMAILS)
    return {**paging, "actions": actions, "woke": woke}


def test_pick_up_from_slack_assigns_it_stops_paging_and_updates_every_message(buttons):
    sb = buttons["sb"]
    iid = make_incident(sb)["id"]
    buttons["esc"]().tick()
    reply = buttons["actions"].handle(click(PICK_UP, iid))
    assert reply.startswith("You picked it up")
    incident = IncidentStore(sb).get_incident(iid)
    assert incident["status"] == "mitigating" and incident["assigned_to"] == ANA
    changed = next(e for e in sb.tables["audit_events"] if e["event_type"] == "incident.status_changed"
                   and e["incident_id"] == iid)
    assert changed["actor"] == "ana@example.com"
    assert buttons["woke"] == [1]
    updates = buttons["slack"].methods("chat.update")
    assert {u["channel"] for u in updates} == {"DUANA", "CINC"}
    assert REVIEW in json.dumps(updates[-1]["blocks"]) and PICK_UP not in json.dumps(updates[-1]["blocks"])

    # The next pass stops paging, and says so in Slack.
    buttons["clock"]["now"] = T0 + timedelta(seconds=15)
    buttons["esc"]().tick()
    assert "Paging stopped: Picked up by ana@example.com" in json.dumps(buttons["slack"].methods("chat.update")[-1])

    assert buttons["actions"].handle(click(REVIEW, iid)).startswith("Moved to Review")
    assert IncidentStore(sb).get_incident(iid)["status"] == "resolved"


def test_who_may_use_the_buttons(buttons):
    sb = buttons["sb"]
    iid = make_incident(sb)["id"]
    assert buttons["actions"].handle(click(PICK_UP, iid, "UVIC")).startswith("Only responders work on incidents")
    assert buttons["actions"].handle(click(PICK_UP, iid, "UADA")).startswith("Only responders work on incidents")
    assert buttons["actions"].handle(click(PICK_UP, iid, "USTRANGER")) == NOT_LINKED
    sb.table("user_roles").update({"disabled_at": _iso(T0)}).eq("user_id", ANA).execute()
    assert buttons["actions"].handle(click(PICK_UP, iid)) == "Your AegisFlow account is switched off."
    assert IncidentStore(sb).get_incident(iid)["status"] == "open"


def test_a_second_click_says_who_already_has_it(buttons):
    iid = make_incident(buttons["sb"])["id"]
    buttons["actions"].handle(click(PICK_UP, iid))
    reply = buttons["actions"].handle(click(PICK_UP, iid, "UBEN"))
    assert reply == "Nothing changed: ana@example.com is working on it. Only they can change it."


def test_the_link_button_and_other_events_do_nothing(buttons):
    iid = make_incident(buttons["sb"])["id"]
    assert buttons["actions"].handle(click(OPEN, iid)) is None
    assert buttons["actions"].handle({"type": "view_submission"}) is None


# --- Socket Mode ------------------------------------------------------------------------

def test_every_envelope_is_acknowledged_before_it_is_handled():
    order = []
    send = lambda raw: order.append(("ack", json.loads(raw)["envelope_id"]))  # noqa: E731
    assert handle_envelope(send, {"envelope_id": "e1", "type": "interactive", "payload": {"type": "block_actions"}},
                           lambda p: order.append(("handled", p["type"]))) is True
    assert order == [("ack", "e1"), ("handled", "block_actions")]
    assert handle_envelope(send, {"type": "hello"}, lambda p: None) is True
    assert handle_envelope(send, {"type": "disconnect", "reason": "refresh_requested"}, lambda p: None) is False


def test_socket_mode_connects_dispatches_and_stops():
    stop = threading.Event()
    handled, acked = [], []
    frames = [json.dumps({"type": "hello"}),
              json.dumps({"envelope_id": "e1", "type": "interactive", "payload": {"type": "block_actions"}})]

    class FakeSocket:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def recv(self, timeout=None):
            if frames:
                return frames.pop(0)
            stop.set()
            raise TimeoutError

        def send(self, raw):
            acked.append(json.loads(raw)["envelope_id"])

    class Opener:
        def call(self, method):
            assert method == "apps.connections.open"
            return {"ok": True, "url": "wss://wss.slack.test/link"}

    run_socket_mode("xapp-test", handled.append, stop, connect=lambda url: FakeSocket(), api=Opener())
    assert acked == ["e1"] and handled == [{"type": "block_actions"}]


# --- settings and status endpoints -----------------------------------------------------------

@pytest.fixture
def api(sb):
    app = FastAPI()
    app.include_router(auth_router, prefix="/auth")
    app.include_router(oncall_router)
    app.include_router(incidents_router, prefix="/incidents")
    state = {"user": Principal(user_id=ANA, email="ana@example.com", role=Role.RESPONDER)}
    app.dependency_overrides[get_supabase] = lambda: sb
    app.dependency_overrides[get_current_user] = lambda: state["user"]

    def as_admin():
        state["user"] = Principal(user_id=ADA, email="ada@example.com", role=Role.ADMIN)

    return {"client": TestClient(app), "sb": sb, "as_admin": as_admin}


def test_my_mobile_number_and_texts(api):
    c, sb = api["client"], api["sb"]
    me = c.put("/auth/me", json={"phone": "+44 7700 900999", "sms_pages": True}).json()
    assert me["phone"] == "+447700900999" and me["sms_pages"] is True
    assert c.get("/auth/me").json()["phone"] == "+447700900999"
    assert c.put("/auth/me", json={"phone": "07700 900999"}).status_code == 422
    cleared = c.put("/auth/me", json={"phone": ""}).json()
    assert cleared["phone"] is None and cleared["sms_pages"] is False
    r = c.put("/auth/me", json={"sms_pages": True})
    assert r.status_code == 422 and "mobile number" in r.json()["detail"]
    assert not [e for e in sb.tables.get("audit_events", []) if "900999" in json.dumps(e)]


def test_finding_myself_in_slack(api):
    c = api["client"]
    assert c.post("/auth/me/slack").status_code == 409  # Slack isn't set up
    fake = FakeSlack()
    slack_mod.activate(SlackNotifier(api["sb"], fake, channel="CINC"))
    me = c.post("/auth/me/slack").json()
    assert me["slack_linked"] is True and me["messaged"] is True
    assert fake.methods("chat.postMessage")[0]["channel"] == "DUANA"
    assert "linked to AegisFlow" in fake.methods("chat.postMessage")[0]["text"]
    fake.fail["chat.postMessage"] = "missing_scope"
    assert c.post("/auth/me/slack").json() == {**me, "messaged": False}
    del fake.fail["chat.postMessage"]
    fake.emails.clear()
    api["sb"].table("user_roles").update({"slack_user_id": None}).eq("user_id", ANA).execute()
    r = c.post("/auth/me/slack")
    assert r.status_code == 409 and "No Slack member has your email" in r.json()["detail"]


def test_channel_status_and_the_slack_test(api, monkeypatch):
    c = api["client"]
    assert c.get("/oncall/channels").json() == {"email": False, "sms": False, "sms_account": None,
                                                "slack": {"configured": False, "buttons": False, "channel": False}}
    assert c.post("/oncall/channels/slack-test").status_code == 403  # responders can't
    api["as_admin"]()
    assert c.post("/oncall/channels/slack-test").status_code == 409
    fake = FakeSlack()
    slack_mod.activate(SlackNotifier(api["sb"], fake, channel="CINC"))
    monkeypatch.setenv("SLACK_BOT_TOKEN", "xoxb-test")
    monkeypatch.setenv("SLACK_APP_TOKEN", "xapp-test")
    assert c.get("/oncall/channels").json()["slack"] == {"configured": True, "buttons": True, "channel": True}
    assert c.post("/oncall/channels/slack-test").status_code == 200
    assert fake.methods("chat.postMessage")[0]["channel"] == "CINC"
    fake.fail["chat.postMessage"] = "not_in_channel"
    r = c.post("/oncall/channels/slack-test")
    assert r.status_code == 409 and "/invite" in r.json()["detail"]


# --- the dashboard's summary, list and on-call banner -------------------------------------

def test_summary_counts_the_review_queue_and_critical_pages(api, paging):
    sb, c = api["sb"], api["client"]
    critical = make_incident(sb)
    make_incident(sb, severity="High", service="checkout-api")
    sb.table("incidents").update({"needs_review": True}).eq("id", critical["id"]).execute()
    paging["esc"]().tick()
    summary = c.get("/incidents/summary").json()
    assert (summary["needs_review"], summary["paging"], summary["paging_critical"]) == (1, 2, 1)


def test_the_list_says_who_is_being_paged_and_numbers_incidents(api, paging):
    sb, c = api["sb"], api["client"]
    first, second = make_incident(sb), make_incident(sb, service="checkout-api")
    assert second["number"] == first["number"] + 1
    paging["esc"]().tick()
    rows = {r["id"]: r for r in c.get("/incidents/").json()}
    assert rows[first["id"]]["paging"] == ["Ana"] and rows[first["id"]]["number"] == first["number"]


def test_your_on_call_says_how_the_page_reached_you(api, paging):
    sb, c = api["sb"], api["client"]
    iid = make_incident(sb)["id"]
    paging["esc"]().tick()
    page = c.get("/oncall/me").json()["paged"][0]
    assert page["incident_id"] == iid and page["number"]
    assert (page["target"], page["step"], page["steps"], page["next_target"]) == ("Primary on-call", 1, 2, "all responders")
    assert (page["emailed"], page["slacked"], page["texted"]) == (1, 1, 1)


def test_pages_name_the_incident_number(paging):
    sb = paging["sb"]
    incident = make_incident(sb)
    mails = []
    esc = Escalator(sb, mailer=lambda to, s, b: mails.append((s, b)) or True, now=lambda: T0,
                    emails=lambda _sb: EMAILS, slack=paging["notifier"],
                    texter=lambda to, body: paging["texts"].append((to, body)) or True)
    esc.tick()
    ref = f"INC-{incident['number']}"
    assert mails[0][0].startswith(f"[AegisFlow] {ref} Critical") and mails[0][1].startswith(f"{ref}: ")
    assert paging["texts"][0][1].startswith(f"AegisFlow: {ref} Critical")


def test_an_incident_s_paging_counts_what_was_sent(api, paging):
    sb, c = api["sb"], api["client"]
    iid = make_incident(sb)["id"]
    paging["esc"]().tick()
    p = c.get(f"/oncall/incidents/{iid}").json()["paging"]
    assert (p["emailed"], p["slacked"], p["texted"]) == (1, 1, 1)


def test_twilio_says_whether_the_account_is_a_trial(monkeypatch):
    from services import sms
    monkeypatch.setattr(sms, "_ACCOUNT_TYPE", {})
    monkeypatch.setenv("TWILIO_ACCOUNT_SID", "AC123")
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", "secret")
    monkeypatch.setenv("TWILIO_FROM", "+15005550006")
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return httpx.Response(200, json={"sid": "AC123", "type": "Trial"})

    clock = {"t": 0.0}
    transport = httpx.MockTransport(handler)
    assert sms.sms_account_type(transport=transport, now=lambda: clock["t"]) == "trial"
    assert sms.sms_account_type(transport=transport, now=lambda: clock["t"]) == "trial"
    assert calls == ["https://api.twilio.com/2010-04-01/Accounts/AC123.json"]  # asked once an hour
    clock["t"] = 3601
    failing = httpx.MockTransport(lambda r: httpx.Response(500))
    assert sms.sms_account_type(transport=failing, now=lambda: clock["t"]) is None


def test_schedules_say_how_the_person_on_call_gets_pages(api, paging, monkeypatch):
    import routers.admin as admin
    import routers.oncall as oncall
    sb, c = api["sb"], api["client"]
    monkeypatch.setattr(admin, "active_slack", lambda: paging["notifier"])
    monkeypatch.setattr(admin, "mail_configured", lambda: True)
    monkeypatch.setattr(admin, "sms_configured", lambda: True)
    monkeypatch.setattr(oncall, "sms_configured", lambda: True)
    monkeypatch.setattr(oncall, "sms_account_type", lambda: "trial")
    monkeypatch.setattr(oncall, "_emails_by_id", lambda _sb: EMAILS)
    sb.table("user_roles").update({"phone": "+447700900123", "sms_pages": True}).eq("user_id", ANA).execute()
    primary = next(s for s in c.get("/oncall/schedules").json() if s["name"] == "Primary")
    assert primary["on_call_now"]["person"]["channels"] == ["slack", "email", "sms"]
    assert primary["on_call_now"]["covering_for"] is None
    assert c.get("/oncall/channels").json()["sms_account"] == "trial"
    sb.table("user_roles").update({"sms_pages": False}).eq("user_id", ANA).execute()
    primary = next(s for s in c.get("/oncall/schedules").json() if s["name"] == "Primary")
    assert primary["on_call_now"]["person"]["channels"] == ["slack", "email"]
