"""On-call API: schedules, cover, escalation policies, paging and notifications (FR-20, FR-21)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core.auth import Principal, Role, get_current_user
from database.incident_store import IncidentStore
from database.supabase_client import get_supabase
from routers.oncall import notifications_router, router
from services.escalation import Escalator
from tests.fakes import FakeSupabase

ANA, BEN, ADA, VIC = ("00000000-0000-4000-8000-00000000000" + c for c in "1234")
PEOPLE = {ANA: ("ana@example.com", "responder", "Ana"), BEN: ("ben@example.com", "responder", None),
          ADA: ("ada@example.com", "admin", "Ada"), VIC: ("vic@example.com", "viewer", "Vic")}


def principal(uid: str) -> Principal:
    email, role, _ = PEOPLE[uid]
    return Principal(user_id=uid, email=email, role=Role(role))


@pytest.fixture
def env():
    sb = FakeSupabase()
    sb.tables["user_roles"] = [{"user_id": u, "role": r, "display_name": n, "disabled_at": None, "time_zone": None}
                               for u, (_, r, n) in PEOPLE.items()]
    sb.auth_users.extend({"id": u, "email": e} for u, (e, _, _) in PEOPLE.items())
    app = FastAPI()
    app.include_router(router)
    app.include_router(notifications_router, prefix="/notifications")
    state = {"user": principal(ADA)}
    app.dependency_overrides[get_supabase] = lambda: sb
    app.dependency_overrides[get_current_user] = lambda: state["user"]

    class Env:
        client = TestClient(app)

        def as_(self, uid):
            state["user"] = principal(uid)
            return self

    e = Env()
    e.sb = sb
    return e


def schedule_body(**kw):
    return {"name": "Primary", "time_zone": "Europe/London", "starts_on": "2026-12-07", "handover_time": "09:00",
            "members": [ANA, BEN], **kw}


def audit(env, kind):
    return [e for e in env.sb.tables.get("audit_events", []) if e["event_type"] == kind]


def test_schedules_say_who_is_on_call_now_and_next(env):
    r = env.client.post("/oncall/schedules", json=schedule_body())
    assert r.status_code == 201, r.text
    s = r.json()
    assert [m["name"] for m in s["members"]] == ["Ana", "ben@example.com"]
    listed = env.client.get("/oncall/schedules?days=21").json()[0]
    assert listed["on_call_now"]["person"]["user_id"] in (ANA, BEN)
    assert listed["next"]["person"]["user_id"] != listed["on_call_now"]["person"]["user_id"]
    assert listed["shifts"] and listed["shifts"][0]["person"]
    assert audit(env, "oncall.schedule_created")[0]["payload"]["name"] == "Primary"


@pytest.mark.parametrize("body, status, message", [
    (schedule_body(time_zone="Mars/Base"), 422, "time zone"),
    (schedule_body(members=[VIC]), 422, "Only active responders can be on call"),
    (schedule_body(members=[ANA, ANA]), 422, "once"),
    (schedule_body(handover_time="25:00"), 422, None),
])
def test_bad_schedules_are_refused(env, body, status, message):
    r = env.client.post("/oncall/schedules", json=body)
    assert r.status_code == status
    if message:
        assert message in r.json()["detail"]


def test_names_are_unique(env):
    env.client.post("/oncall/schedules", json=schedule_body())
    assert env.client.post("/oncall/schedules", json=schedule_body(name="primary")).status_code == 409


def test_only_admins_change_on_call(env):
    env.as_(ANA)
    assert env.client.post("/oncall/schedules", json=schedule_body()).status_code == 403
    env.as_(VIC)
    assert env.client.get("/oncall/schedules").status_code == 200
    assert env.client.get("/oncall/policies").status_code == 200


def test_cover_is_added_and_removed(env):
    sid = env.client.post("/oncall/schedules", json=schedule_body(members=[ANA])).json()["id"]
    now = datetime.now(timezone.utc)
    r = env.client.post(f"/oncall/schedules/{sid}/overrides", json={
        "user_id": BEN, "starts_at": (now - timedelta(hours=1)).isoformat(),
        "ends_at": (now + timedelta(hours=5)).isoformat(), "note": "Ana's off"})
    assert r.status_code == 201, r.text
    oid = r.json()["id"]
    now_on = env.client.get("/oncall/schedules").json()[0]["on_call_now"]
    assert now_on["person"]["user_id"] == BEN and now_on["cover"] is True
    assert env.client.delete(f"/oncall/overrides/{oid}").status_code == 204
    assert env.client.get("/oncall/schedules").json()[0]["on_call_now"]["person"]["user_id"] == ANA
    assert [e["event_type"] for e in env.sb.tables["audit_events"]][-2:] == [
        "oncall.override_added", "oncall.override_removed"]
    past = {"user_id": BEN, "starts_at": (now - timedelta(days=2)).isoformat(),
            "ends_at": (now - timedelta(days=1)).isoformat()}
    assert env.client.post(f"/oncall/schedules/{sid}/overrides", json=past).status_code == 422


def make_default(env, sid, enabled=False):
    return env.sb.table("escalation_policies").insert({
        "name": "Default", "is_default": True, "enabled": enabled, "repeat_last": 2,
        "steps": [{"target": {"kind": "schedule", "schedule_id": sid}, "wait_minutes": 5},
                  {"target": {"kind": "admins"}, "wait_minutes": 10}]}).execute().data[0]


def test_policies_describe_their_steps_and_turning_on_records_when(env):
    sid = env.client.post("/oncall/schedules", json=schedule_body()).json()["id"]
    default = make_default(env, sid)
    listed = env.client.get("/oncall/policies").json()[0]
    assert [(s["label"], s["pages_after_minutes"]) for s in listed["steps"]] == [
        ("Primary on-call", 0), ("all responders", 5)]
    body = {"name": "Default", "enabled": True, "repeat_last": 1,
            "steps": [{"target": {"kind": "schedule", "schedule_id": sid}, "wait_minutes": 3},
                      {"target": {"kind": "user", "user_id": BEN}, "wait_minutes": 5}]}
    r = env.client.put(f"/oncall/policies/{default['id']}", json=body)
    assert r.status_code == 200, r.text
    assert r.json()["enabled"] is True and r.json()["enabled_at"]
    assert r.json()["steps"][1]["label"] == "ben@example.com"
    first_on = r.json()["enabled_at"]
    again = env.client.put(f"/oncall/policies/{default['id']}", json=body).json()
    assert again["enabled_at"] == first_on  # staying on doesn't move it
    assert audit(env, "escalation.policy_updated")[0]["payload"]["to"]["enabled"] is True
    assert env.client.delete(f"/oncall/policies/{default['id']}").status_code == 409
    assert env.client.delete(f"/oncall/schedules/{sid}").status_code == 409  # the policy pages it


def test_service_policies_need_their_own_services(env):
    sid = env.client.post("/oncall/schedules", json=schedule_body()).json()["id"]
    make_default(env, sid)
    step = [{"target": {"kind": "admins"}, "wait_minutes": 5}]
    assert env.client.post("/oncall/policies", json={"name": "Pay", "steps": step}).status_code == 422
    r = env.client.post("/oncall/policies", json={"name": "Pay", "steps": step, "service_ids": ["payment-service"]})
    assert r.status_code == 201
    clash = env.client.post("/oncall/policies", json={"name": "Pay 2", "steps": step,
                                                      "service_ids": ["payment-service"]})
    assert clash.status_code == 409 and "Pay policy" in clash.json()["detail"]
    assert env.client.delete(f"/oncall/policies/{r.json()['id']}").status_code == 204


def test_an_incident_shows_its_paging_and_the_paged_person_is_notified(env):
    sid = env.client.post("/oncall/schedules", json=schedule_body(members=[ANA])).json()["id"]
    default = make_default(env, sid)
    env.sb.table("escalation_policies").update({
        "enabled": True, "enabled_at": (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()}).eq(
        "id", default["id"]).execute()
    store = IncidentStore(env.sb)
    iid = store.create_incident("payment-service", "Payments failing", {})["id"]
    env.sb.table("incidents").update({"severity": "Critical"}).eq("id", iid).execute()
    sent = []
    Escalator(env.sb, mailer=lambda to, s, b: sent.append(to) or True).tick()
    assert sent == [["ana@example.com"]]

    paging = env.client.get(f"/oncall/incidents/{iid}").json()
    assert paging["pageable"] is True
    p = paging["paging"]
    assert (p["status"], p["step"], p["steps"], p["target"]) == ("active", 1, 2, "Primary on-call")
    assert [x["name"] for x in p["paged"]] == ["Ana"] and p["next_target"] == "all responders"

    env.as_(ANA)
    mine = env.client.get("/oncall/me").json()
    assert mine["on_call_now"] == ["Primary"] and mine["paged"][0]["incident_id"] == iid
    notes = env.client.get("/notifications").json()
    [note] = notes["items"]
    assert notes["unread"] == 1 and note["incident_id"] == iid
    assert (note["incident"]["alert"], note["incident"]["severity"], note["incident"]["status"]) == (
        "Payments failing", "Critical", "open")
    assert note["paging"]["target"] == "Primary on-call" and note["paging"]["next_target"] == "all responders"
    assert note["paging"]["next_at"] == p["next_at"]

    # An older page of the same incident, and an approval, have no countdown of their own.
    env.sb.table("notifications").insert([
        {"user_id": ANA, "incident_id": iid, "kind": kind, "title": kind, "created_at": "2026-01-01T00:00:00+00:00",
         "read_at": "2026-01-01T00:00:00+00:00"} for kind in ("page", "action")]).execute()
    assert [bool(n["paging"]) for n in env.client.get("/notifications").json()["items"]] == [True, False, False]
    # Once it's picked up nobody is being paged, and the notification says so.
    env.sb.table("incident_pages").update({"status": "acknowledged"}).eq("incident_id", iid).execute()
    env.sb.table("incidents").update({"status": "mitigating"}).eq("id", iid).execute()
    after = env.client.get("/notifications").json()["items"][0]
    assert after["paging"] is None and after["incident"]["status"] == "mitigating"
    # The notifications still come when the incidents can't be read.
    env.sb.fail_tables["incidents"] = RuntimeError("down")
    assert [n["title"] for n in env.client.get("/notifications").json()["items"]] == [note["title"], "page", "action"]
    del env.sb.fail_tables["incidents"]
    assert env.client.post("/notifications/read", json={}).json() == {"marked": 1}
    assert env.client.get("/notifications").json()["unread"] == 0
    env.as_(BEN)
    assert env.client.get("/notifications").json() == {"unread": 0, "items": []}
    assert env.client.get("/oncall/me").json()["paged"] == []


def test_unknown_things_are_404(env):
    assert env.client.get("/oncall/incidents/00000000-0000-4000-8000-000000000999").status_code == 404
    assert env.client.delete("/oncall/overrides/nope").status_code == 404
    assert env.client.put("/oncall/schedules/nope", json=schedule_body()).status_code == 404


def test_polled_endpoints_stay_quiet_before_the_migration(env):
    missing = RuntimeError("{'code': 'PGRST205', 'message': \"Could not find the table 'public.notifications'\"}")
    for table in ("notifications", "incident_pages", "oncall_schedules"):
        env.sb.fail_tables[table] = missing
    iid = IncidentStore(env.sb).create_incident("svc", "x", {})["id"]
    assert env.client.get("/notifications").json() == {"unread": 0, "items": []}
    assert env.client.get("/oncall/me").json() == {"on_call_now": [], "shifts": [], "paged": []}
    assert env.client.get(f"/oncall/incidents/{iid}").json() == {"paging": None, "pageable": False}


def test_a_responder_made_admin_leaves_on_call(env):
    from database.oncall_store import OncallStore, leave_oncall
    sid = env.client.post("/oncall/schedules", json=schedule_body(members=[ANA, BEN])).json()["id"]
    solo = env.client.post("/oncall/schedules", json={**schedule_body(members=[ANA]), "name": "Solo"}).json()["id"]
    now = datetime.now(timezone.utc)
    env.sb.table("oncall_overrides").insert({"schedule_id": sid, "user_id": ANA,
                                            "starts_at": (now + timedelta(days=1)).isoformat(),
                                            "ends_at": (now + timedelta(days=2)).isoformat()}).execute()
    env.sb.table("escalation_policies").insert({
        "name": "Default", "is_default": True, "enabled": False, "repeat_last": 2,
        "steps": [{"target": {"kind": "user", "user_id": ANA}, "wait_minutes": 5}]}).execute()
    left = leave_oncall(OncallStore(env.sb), ANA, "boss@example.com", now.isoformat())
    assert left == {"schedules": ["Primary", "Solo"], "empty_schedules": ["Solo"], "overrides": 1,
                    "policies": ["Default"]}
    store = OncallStore(env.sb)
    assert store.get_schedule(sid)["members"] == [BEN] and store.get_schedule(solo)["members"] == []
    assert store.overrides(sid) == []
    assert store.policies()[0]["steps"] == [{"target": {"kind": "responders"}, "wait_minutes": 5}]
