"""Escalation: paging, escalating on time and stopping when someone picks it up (FR-21)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from database.incident_store import IncidentStore
from services.escalation import Escalator, _iso
from tests.fakes import FakeSupabase

ANA, BEN, ADA, VIC = ("00000000-0000-4000-8000-00000000000" + c for c in "1234")
EMAILS = {ANA: "ana@example.com", BEN: "ben@example.com", ADA: "ada@example.com", VIC: "vic@example.com"}
T0 = datetime(2026, 12, 16, 10, 0, tzinfo=timezone.utc)


class Clock:
    def __init__(self) -> None:
        self.now = T0

    def __call__(self) -> datetime:
        return self.now

    def advance(self, minutes: float) -> None:
        self.now += timedelta(minutes=minutes)


@pytest.fixture
def env():
    sb = FakeSupabase()
    sb.tables["user_roles"] = [
        {"user_id": ANA, "role": "responder", "display_name": "Ana", "time_zone": "Europe/London", "disabled_at": None},
        {"user_id": BEN, "role": "responder", "display_name": "Ben", "time_zone": "Asia/Kolkata", "disabled_at": None},
        {"user_id": ADA, "role": "admin", "display_name": "Ada", "time_zone": None, "disabled_at": None},
        {"user_id": VIC, "role": "viewer", "display_name": None, "time_zone": None, "disabled_at": None},
    ]
    primary = sb.table("oncall_schedules").insert({"name": "Primary", "time_zone": "UTC", "starts_on": "2026-12-14",
                                                   "handover_time": "09:00", "members": [ANA]}).execute().data[0]
    secondary = sb.table("oncall_schedules").insert({"name": "Secondary", "time_zone": "UTC",
                                                     "starts_on": "2026-12-14", "handover_time": "09:00",
                                                     "members": [BEN]}).execute().data[0]
    policy = sb.table("escalation_policies").insert({
        "name": "Default", "is_default": True, "enabled": True, "enabled_at": _iso(T0 - timedelta(hours=1)),
        "repeat_last": 2,
        "steps": [
            {"target": {"kind": "schedule", "schedule_id": primary["id"]}, "wait_minutes": 5},
            {"target": {"kind": "schedule", "schedule_id": secondary["id"]}, "wait_minutes": 10},
            {"target": {"kind": "admins"}, "wait_minutes": 10},
        ],
    }).execute().data[0]
    clock = Clock()
    mail: list[tuple[list[str], str, str]] = []

    class Env:
        pass

    e = Env()
    e.sb, e.clock, e.mail, e.policy, e.primary, e.secondary = sb, clock, mail, policy, primary, secondary
    e.store = IncidentStore(sb)
    e.esc = lambda: Escalator(sb, mailer=lambda to, s, b: mail.append((to, s, b)) or True, now=clock,
                              emails=lambda _sb: EMAILS)

    def incident(severity="Critical", service="payment-service", created=T0 - timedelta(minutes=1), **kw):
        row = e.store.create_incident(service, "Payments failing: card processor timeouts", {})
        sb.table("incidents").update({"severity": severity, "created_at": _iso(created), **kw}).eq(
            "id", row["id"]).execute()
        return row["id"]

    e.incident = incident
    e.events = lambda iid, kind: [ev["payload"] for ev in sb.tables["audit_events"]
                                  if ev["incident_id"] == iid and ev["event_type"] == kind]
    e.page = lambda iid: next(p for p in sb.tables["incident_pages"] if p["incident_id"] == iid)
    return e


def test_pages_primary_then_secondary_then_all_responders_until_someone_picks_it_up(env):
    iid = env.incident()
    assert env.esc().tick()["started"] == 1
    paged = env.events(iid, "incident.paged")
    assert [(p["step"], p["target"], p["people"]) for p in paged] == [(1, "Primary on-call", ["Ana"])]
    assert paged[0]["next_target"] == "Secondary on-call"
    assert [m[0] for m in env.mail] == [["ana@example.com"]]
    assert "Pick it up" in env.mail[0][2] and f"/incidents/{iid}" in env.mail[0][2]
    assert "(Europe/London)" in env.mail[0][2]
    note = env.sb.tables["notifications"][0]
    assert note["user_id"] == ANA and note["title"] == "Critical incident on payment-service"

    env.clock.advance(4.9)
    env.esc().tick()
    assert len(env.events(iid, "incident.paged")) == 1  # not due yet

    env.clock.advance(0.1)  # 5 minutes: Secondary
    env.esc().tick()
    env.clock.advance(10)  # 15 minutes: all responders (a step saved as "admins" before admins stopped being paged)
    env.esc().tick()
    assert [p["target"] for p in env.events(iid, "incident.paged")] == [
        "Primary on-call", "Secondary on-call", "all responders"]
    assert "(Asia/Kolkata)" in env.mail[1][2]
    assert env.page(iid)["paged_user_ids"] == [ANA, BEN]  # never Ada: administrators aren't paged

    # Ana picks it up: paging stops.
    env.sb.table("incidents").update({"status": "mitigating", "acknowledged_at": _iso(env.clock.now),
                                      "assigned_to_email": "ana@example.com"}).eq("id", iid).execute()
    env.clock.advance(10)
    env.esc().tick()
    assert env.events(iid, "incident.paging_stopped") == [
        {"reason": "Picked up by ana@example.com", "acknowledged_by": "ana@example.com", "status": "acknowledged"}]
    assert env.page(iid)["status"] == "acknowledged"
    assert len(env.events(iid, "incident.paged")) == 3


def test_the_last_step_repeats_then_paging_stops(env):
    iid = env.incident()
    env.esc().tick()
    for minutes in (5, 10, 10, 10):
        env.clock.advance(minutes)
        env.esc().tick()
    assert [(p["target"], p["round"]) for p in env.events(iid, "incident.paged")] == [
        ("Primary on-call", 0), ("Secondary on-call", 0), ("all responders", 0),
        ("all responders", 1), ("all responders", 2)]
    assert "(reminder 2)" in env.sb.tables["notifications"][-1]["title"]
    env.clock.advance(10)
    env.esc().tick()
    assert env.page(iid)["status"] == "exhausted"
    assert len(env.events(iid, "incident.paging_exhausted")) == 1
    env.clock.advance(60)
    env.esc().tick()
    assert len(env.events(iid, "incident.paged")) == 5


def test_only_serious_new_open_incidents_are_paged(env):
    low = env.incident(severity="Moderate")
    unrated = env.incident(severity=None)
    old = env.incident(created=T0 - timedelta(hours=2))  # before paging was turned on
    picked = env.incident(status="mitigating")
    high = env.incident(severity="High")
    assert env.esc().tick()["started"] == 1
    assert [p["incident_id"] for p in env.sb.tables["incident_pages"]] == [high]
    for iid in (low, unrated, old, picked):
        assert env.events(iid, "incident.paged") == []


def test_a_pass_never_pages_the_same_step_twice(env):
    iid = env.incident()
    env.esc().tick()
    env.esc().tick()
    env.clock.advance(5)
    first, second = env.esc(), env.esc()
    first.tick()
    second.tick()
    assert len(env.events(iid, "incident.paged")) == 2
    assert len(env.mail) == 2


def test_an_empty_step_is_skipped_but_the_next_one_waits_for_its_time(env):
    env.sb.table("oncall_schedules").update({"members": []}).eq("id", env.secondary["id"]).execute()
    iid = env.incident()
    env.esc().tick()  # 0 min: Ana
    env.clock.advance(5)  # 5 min: Secondary is empty
    env.esc().tick()
    skipped = env.events(iid, "incident.page_skipped")
    assert skipped[0]["reason"] == "Nobody to page for Secondary on-call"
    assert skipped[0]["next_target"] == "all responders"
    assert env.page(iid)["paged_user_ids"] == []
    assert [p["target"] for p in env.events(iid, "incident.paged")] == ["Primary on-call"]

    env.clock.advance(9.9)
    env.esc().tick()
    assert len(env.events(iid, "incident.paged")) == 1  # the administrators' time hasn't come
    env.clock.advance(0.1)  # 15 min, as the policy says
    env.esc().tick()
    assert [p["target"] for p in env.events(iid, "incident.paged")] == ["Primary on-call", "all responders"]


def test_when_nobody_at_all_can_be_paged_paging_ends_saying_so(env):
    for schedule in (env.primary, env.secondary):
        env.sb.table("oncall_schedules").update({"members": []}).eq("id", schedule["id"]).execute()
    for who in (ANA, BEN):
        env.sb.table("user_roles").update({"disabled_at": _iso(T0)}).eq("user_id", who).execute()
    iid = env.incident()
    env.esc().tick()
    for minutes in (5, 10, 10, 10, 10):
        env.clock.advance(minutes)
        env.esc().tick()
    assert env.events(iid, "incident.paged") == []
    assert len(env.events(iid, "incident.page_skipped")) == 5
    assert env.page(iid)["status"] == "exhausted"
    assert env.page(iid)["stopped_reason"] == "Nobody could be paged"


def test_administrators_are_never_paged(env):
    """An administrator left on a rota, or named in a step, is skipped."""
    env.sb.table("oncall_schedules").update({"members": [ADA]}).eq("id", env.primary["id"]).execute()
    env.sb.table("escalation_policies").update({"steps": [
        {"target": {"kind": "schedule", "schedule_id": env.primary["id"]}, "wait_minutes": 5},
        {"target": {"kind": "user", "user_id": ADA}, "wait_minutes": 5},
    ]}).eq("id", env.policy["id"]).execute()
    iid = env.incident()
    env.esc().tick()
    env.clock.advance(5)
    env.esc().tick()
    assert env.events(iid, "incident.paged") == []
    assert [s["target"] for s in env.events(iid, "incident.page_skipped")][:2] == ["Primary on-call", "Ada"]
    assert env.mail == []


def test_cover_and_switched_off_people(env):
    env.sb.table("oncall_overrides").insert({"schedule_id": env.primary["id"], "user_id": BEN,
                                             "starts_at": _iso(T0 - timedelta(hours=1)),
                                             "ends_at": _iso(T0 + timedelta(hours=1))}).execute()
    iid = env.incident()
    env.esc().tick()
    assert env.events(iid, "incident.paged")[0]["people"] == ["Ben"]

    env.sb.table("user_roles").update({"disabled_at": _iso(T0)}).eq("user_id", ANA).execute()
    env.sb.tables["oncall_overrides"].clear()
    other = env.incident(service="cart-service")
    env.esc().tick()
    assert env.events(other, "incident.page_skipped")[0]["target"] == "Primary on-call"


def test_stops_when_the_severity_drops_closes_or_paging_is_turned_off(env):
    lowered, closed, off = env.incident(), env.incident(service="cart"), env.incident(service="api")
    env.esc().tick()
    env.sb.table("incidents").update({"severity": "Low"}).eq("id", lowered).execute()
    env.sb.table("incidents").update({"status": "closed"}).eq("id", closed).execute()
    env.esc().tick()
    assert env.events(lowered, "incident.paging_stopped")[0]["reason"] == "Severity is now Low"
    assert env.events(closed, "incident.paging_stopped")[0]["reason"] == "The incident moved to Closed"
    env.sb.table("escalation_policies").update({"enabled": False}).eq("id", env.policy["id"]).execute()
    env.esc().tick()
    assert env.events(off, "incident.paging_stopped")[0]["reason"] == "Paging was turned off"


def test_paging_off_pages_nobody(env):
    env.sb.table("escalation_policies").update({"enabled": False}).eq("id", env.policy["id"]).execute()
    env.incident()
    assert env.esc().tick() == {"started": 0, "paged": 0, "stopped": 0}
    assert env.mail == []


def test_a_service_can_have_its_own_policy(env):
    env.sb.table("escalation_policies").insert({
        "name": "Payments", "enabled": True, "enabled_at": _iso(T0 - timedelta(hours=1)),
        "service_ids": ["payment-service"], "repeat_last": 0,
        "steps": [{"target": {"kind": "user", "user_id": BEN}, "wait_minutes": 3}],
    }).execute()
    pay, cart = env.incident(), env.incident(service="cart-service")
    env.esc().tick()
    assert env.events(pay, "incident.paged")[0]["target"] == "Ben"
    assert env.events(pay, "incident.paged")[0]["next_target"] is None
    assert env.events(cart, "incident.paged")[0]["target"] == "Primary on-call"


def test_the_loop_waits_quietly_for_the_migration(monkeypatch, caplog):
    import threading

    from services import escalation

    stop = threading.Event()
    calls = []

    class Missing:
        def tick(self):
            calls.append(1)
            if len(calls) >= 2:
                stop.set()
            raise RuntimeError("{'code': 'PGRST205', 'message': 'Could not find the table public.incident_pages'}")

    waits = []
    monkeypatch.setattr(escalation._wake, "wait", lambda t: waits.append(t))
    escalation.run_forever(lambda: Missing(), stop)
    assert waits == [escalation.TICK_SECONDS, 300.0]
    assert sum("waiting for" in r.message for r in caplog.records) == 1
