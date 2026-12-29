"""Module 13: reports (FR-27)."""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import services.reports as reports
from core.auth import Principal, Role, get_current_user
from database.incident_store import IncidentStore
from database.supabase_client import get_supabase
from routers.incidents import router as incidents_router
from routers.reports import get_reports, router
from services.reports import ReportService
from tests.fakes import FakeSupabase

NOW = datetime(2026, 12, 29, 12, 0, tzinfo=timezone.utc)
MIN = 60


class Env:
    def __init__(self):
        self.sb = FakeSupabase()
        app = FastAPI()
        app.include_router(router)
        app.include_router(incidents_router, prefix="/incidents")
        app.dependency_overrides[get_supabase] = lambda: self.sb
        app.dependency_overrides[get_reports] = lambda: ReportService(self.sb, now=lambda: NOW)
        self.app, self.client = app, TestClient(app)
        self.login(Role.VIEWER)

    def login(self, role):
        self.app.dependency_overrides[get_current_user] = lambda: Principal("u1", "ana@example.com", role)

    def incident(self, opened=NOW - timedelta(days=2), picked=None, fixed=None, severity="High",
                 service="payment-service", pages=(), **fields):
        """``picked`` and ``fixed`` in minutes after it opened; ``pages`` as (step, round)."""
        row = IncidentStore(self.sb).create_incident(service, "Payments failing", actor="test")
        stored = next(r for r in self.sb.tables["incidents"] if r["id"] == row["id"])
        stored.update({"created_at": opened.isoformat(), "severity": severity, **fields})
        for minutes, to in ((picked, "mitigating"), (fixed, "resolved")):
            if minutes is not None:
                self.event(stored, "incident.status_changed", {"to": to}, minutes)
                stored["status"] = to
        for step, round_ in pages:
            self.event(stored, "incident.paged", {"step": step, "round": round_})
        return stored

    def event(self, incident, kind, payload=None, minutes=0.0, actor="user:u1"):
        at = datetime.fromisoformat(incident["created_at"]) + timedelta(minutes=minutes)
        self.sb.table("audit_events").insert({"incident_id": incident["id"], "event_type": kind, "actor": actor,
                                              "payload": payload or {}, "occurred_at": at.isoformat()}).execute()

    def get(self, **params):
        r = self.client.get("/reports", params=params)
        assert r.status_code == 200, r.text
        return r.json()


@pytest.fixture
def env():
    return Env()


def test_times_are_medians_and_name_the_slowest(env):
    env.incident(picked=2, fixed=20)
    env.incident(picked=4, fixed=30)
    slow = env.incident(picked=5000, fixed=9000)
    totals = env.get()["totals"]
    assert totals["opened"] == 3
    assert totals["pick_up"] == {"count": 3, "median_seconds": 4 * MIN, "slowest_seconds": 5000 * MIN,
                                 "slowest_id": slow["id"], "slowest_ref": f"INC-{slow['number']}"}
    assert totals["fix"]["median_seconds"] == 30 * MIN


def test_waiting_incidents_are_counted_and_have_no_time(env):
    env.incident()
    env.incident(picked=3)
    env.incident(picked=5, fixed=10)
    totals = env.get()["totals"]
    assert (totals["not_picked_up"], totals["not_fixed"]) == (1, 1)
    assert (totals["pick_up"]["count"], totals["fix"]["count"]) == (2, 1)


def test_no_incidents(env):
    report = env.get()
    assert report["totals"]["opened"] == 0 and report["totals"]["pick_up"]["median_seconds"] is None
    assert report["services"] == report["severities"] == report["incidents"] == []


def test_the_first_time_counts_when_an_incident_is_reopened(env):
    i = env.incident(picked=2, fixed=10)
    env.event(i, "incident.status_changed", {"to": "open"}, 50)
    env.event(i, "incident.status_changed", {"to": "mitigating"}, 60)
    env.event(i, "incident.status_changed", {"to": "resolved"}, 90)
    totals = env.get()["totals"]
    assert (totals["pick_up"]["median_seconds"], totals["fix"]["median_seconds"]) == (2 * MIN, 10 * MIN)


def test_times_come_from_the_timeline_and_not_from_a_migration(env):
    old = env.incident(acknowledged_at=NOW.isoformat(), status="mitigating")
    env.event(old, "incident.status_changed", {"to": "acknowledged"}, 3)
    env.event(old, "incident.status_changed", {"from": "acknowledged", "to": "mitigating"}, 900, "system:migration")
    moved = env.incident(acknowledged_at=NOW.isoformat(), status="mitigating")
    env.event(moved, "incident.status_changed", {"to": "mitigating"}, 900, "system:migration")
    totals = env.get()["totals"]
    assert (totals["pick_up"]["count"], totals["pick_up"]["median_seconds"]) == (1, 3 * MIN)


def test_clocks_that_disagree_never_give_a_negative_time(env):
    env.incident(picked=-0.02)
    assert env.get()["totals"]["pick_up"]["median_seconds"] == 0


def test_escalated_means_past_the_first_step(env):
    env.incident(pages=[(1, 0)])
    env.incident(pages=[(1, 0), (2, 0)])
    env.incident(pages=[(1, 0), (1, 1)])  # a policy with one step, paged again
    env.incident()
    totals = env.get()["totals"]
    assert (totals["paged"], totals["escalated"]) == (3, 2)


def test_triage_and_ai(env):
    ran, skipped, raised, lowered = (env.incident() for _ in range(4))
    for i in (ran, skipped, raised, lowered):
        env.event(i, "triage.completed")
    env.event(ran, "ai.invoked")
    env.event(raised, "triage.corrected", {"from": {"severity": "Low"}, "to": {"severity": "Critical"}})
    env.event(lowered, "triage.corrected", {"from": {"severity": "High"}, "to": {"severity": "Low"}})
    t = env.get()["totals"]
    assert (t["triaged"], t["ai_ran"], t["corrected"], t["rated_low"], t["rated_low_without_ai"]) == (4, 1, 2, 1, 1)


def test_compares_with_the_same_number_of_days_before(env):
    env.incident(opened=NOW - timedelta(days=1), picked=2)
    env.incident(opened=NOW - timedelta(days=8), picked=10)
    env.incident(opened=NOW - timedelta(days=20), picked=99)
    report = env.get(days=7)
    assert (report["from"], report["to"], report["days"]) == ("2026-12-23", "2026-12-29", 7)
    assert report["totals"]["pick_up"]["median_seconds"] == 2 * MIN
    assert report["before"]["opened"] == 1 and report["before"]["pick_up"]["median_seconds"] == 10 * MIN


def test_days_are_the_readers_own(env):
    env.incident(opened=datetime(2026, 12, 9, 22, 30, tzinfo=timezone.utc))
    chosen = {"from": "2026-12-10", "to": "2026-12-10"}
    assert env.get(**chosen)["totals"]["opened"] == 0
    there = env.get(**chosen, time_zone="Asia/Riyadh")  # already the 10th
    assert there["totals"]["opened"] == 1 and there["buckets"][0]["opened"] == 1


def test_days_then_weeks_from_monday(env):
    env.incident(opened=NOW - timedelta(days=1), picked=2)
    days = env.get(days=7)
    assert days["by"] == "day" and len(days["buckets"]) == 7
    assert [b["opened"] for b in days["buckets"]] == [0, 0, 0, 0, 0, 1, 0]
    weeks = env.get(**{"from": "2026-12-02", "to": "2026-12-29"})
    assert weeks["by"] == "week"
    assert [(b["from"], b["to"]) for b in weeks["buckets"]] == [
        ("2026-12-02", "2026-12-06"), ("2026-12-07", "2026-12-13"), ("2026-12-14", "2026-12-20"),
        ("2026-12-21", "2026-12-27"), ("2026-12-28", "2026-12-29")]
    assert weeks["buckets"][-1]["pick_up"]["median_seconds"] == 2 * MIN


def test_a_clock_change_keeps_whole_days(env):
    # Paris went back an hour on 25 October 2026.
    env.incident(opened=datetime(2026, 10, 25, 22, 30, tzinfo=timezone.utc))
    report = env.get(**{"from": "2026-10-24", "to": "2026-10-25"}, time_zone="Europe/Paris")
    assert [b["opened"] for b in report["buckets"]] == [0, 1]


def test_by_service_and_severity(env):
    env.incident(service="auth", severity="Low")
    env.incident(severity="Critical", picked=1)
    env.incident(severity=None)
    report = env.get()
    assert [(s["name"], s["opened"]) for s in report["services"]] == [("payment-service", 2), ("auth", 1)]
    assert [s["name"] for s in report["severities"]] == ["Critical", "Low", "Not rated"]
    assert report["severities"][0]["pick_up"]["median_seconds"] == MIN


@pytest.mark.parametrize("params,why", [
    ({"from": "2026-12-10"}, "both"),
    ({"from": "2026-12-10", "to": "2026-12-01"}, "before the last day"),
    ({"from": "2027-02-01", "to": "2027-02-03"}, "future"),
    ({"from": "2025-01-01", "to": "2026-12-01"}, "a year"),
    ({"time_zone": "Mars/Base"}, "time zone"), ({"time_zone": "../etc/passwd"}, "time zone"),
])
def test_periods_that_cant_be_reported(env, params, why):
    r = env.client.get("/reports", params=params)
    assert r.status_code == 422 and why in r.json()["detail"]


def test_days_to_come_are_cut_off(env):
    assert env.get(**{"from": "2026-12-28", "to": "2027-03-01"})["to"] == "2026-12-29"


def test_reads_more_than_one_page(env, monkeypatch):
    monkeypatch.setattr(reports, "_PAGE", 3)
    monkeypatch.setattr(reports, "_IDS", 4)
    for n in range(10):
        env.incident(opened=NOW - timedelta(hours=n + 1), picked=2, fixed=9)
    totals = env.get()["totals"]
    assert (totals["opened"], totals["pick_up"]["count"], totals["fix"]["count"]) == (10, 10, 10)


def test_too_many_incidents_is_said_and_not_cut_off(env, monkeypatch):
    monkeypatch.setattr(reports, "MAX_INCIDENTS", 2)
    for _ in range(3):
        env.incident()
    r = env.client.get("/reports")
    assert r.status_code == 422 and "Choose fewer days" in r.json()["detail"]


def test_left_out_incidents_are_listed_but_not_counted(env):
    test, _ = env.incident(picked=900), env.incident(picked=2)
    path = f"/incidents/{test['id']}/left-out-of-reports"
    assert env.client.put(path, json={"left_out": True}).status_code == 403  # a viewer
    env.login(Role.ADMIN)
    assert env.client.put(path, json={"left_out": True}).status_code == 403
    env.login(Role.RESPONDER)
    for _ in range(2):  # twice is recorded once
        assert env.client.put(path, json={"left_out": True}).json() == {"left_out": True}
    report = env.get()
    assert (report["left_out"], report["totals"]["opened"]) == (1, 1)
    assert report["totals"]["pick_up"]["median_seconds"] == 2 * MIN
    assert {r["id"]: r["left_out"] for r in report["incidents"]}[test["id"]] is True
    assert env.client.get(f"/incidents/{test['id']}").json()["left_out_of_reports"] is True
    env.client.put(path, json={"left_out": False})
    assert env.get()["totals"]["opened"] == 2
    kinds = [e["event_type"] for e in env.sb.tables["audit_events"] if "reports" in e["event_type"]]
    assert kinds == ["incident.left_out_of_reports", "incident.counted_in_reports"]


def test_before_the_migration(env):
    i = env.incident(picked=2)
    del i["left_out_of_reports"]
    assert env.get()["totals"]["opened"] == 1  # the report itself works
    env.login(Role.RESPONDER)

    def missing(*_a, **_k):
        raise RuntimeError("PGRST204: Could not find the 'left_out_of_reports' column in the schema cache")
    IncidentStore_leave, IncidentStore.leave_out_of_reports = IncidentStore.leave_out_of_reports, missing
    try:
        r = env.client.put(f"/incidents/{i['id']}/left-out-of-reports", json={"left_out": True})
    finally:
        IncidentStore.leave_out_of_reports = IncidentStore_leave
    assert r.status_code == 503 and reports.MIGRATION in r.json()["detail"]


def test_unknown_incident(env):
    env.login(Role.RESPONDER)
    r = env.client.put("/incidents/00000000-0000-4000-8000-000000000009/left-out-of-reports", json={"left_out": True})
    assert r.status_code == 404


def test_says_nothing_about_people(env):
    env.incident(picked=2, assigned_to="u1", assigned_to_email="ana@example.com")
    assert "ana@example.com" not in env.client.get("/reports").text


def test_report_of_one_day():
    env = Env()
    report = ReportService(env.sb, now=lambda: NOW).report(ZoneInfo("UTC"), start=date(2026, 12, 29), end=date(2026, 12, 29))
    assert (report["days"], len(report["buckets"])) == (1, 1)
