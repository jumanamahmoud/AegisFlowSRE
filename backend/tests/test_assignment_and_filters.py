"""
backend/tests/test_assignment_and_filters.py
=============================================
Phase 5 dashboard support: who is working on an incident (FR-16), the
incident list filters (FR-31) and the status summary.
"""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core.auth import Principal, Role, get_current_user
from database.incident_store import IncidentStore
from database.supabase_client import get_supabase
from routers.admin import people_router
from routers.incidents import router as incidents_router
from tests.fakes import FakeSupabase

ALICE_ID = "00000000-0000-0000-0000-00000000000a"
BOB_ID = "00000000-0000-0000-0000-00000000000b"
VIC_ID = "00000000-0000-0000-0000-00000000000c"
ALICE = Principal(user_id=ALICE_ID, email="alice@example.com", role=Role.RESPONDER)
BOB = Principal(user_id=BOB_ID, email="bob@example.com", role=Role.ADMIN)
VIEWER = Principal(user_id=VIC_ID, email="vic@example.com", role=Role.VIEWER)


class Env:
    def __init__(self):
        self.db = FakeSupabase()
        self.db.auth_users[:] = [
            {"id": ALICE_ID, "email": "alice@example.com"},
            {"id": BOB_ID, "email": "bob@example.com"},
            {"id": VIC_ID, "email": "vic@example.com"},
        ]
        self.db.tables["user_roles"] = [
            {"user_id": ALICE_ID, "role": "responder"},
            {"user_id": BOB_ID, "role": "admin"},
            {"user_id": VIC_ID, "role": "viewer"},
        ]
        self.store = IncidentStore(self.db)
        app = FastAPI()
        app.include_router(incidents_router, prefix="/incidents")
        app.include_router(people_router, prefix="/people")
        app.dependency_overrides[get_supabase] = lambda: self.db
        self.app = app
        self.client = TestClient(app)
        self.login(ALICE)

    def login(self, who):
        self.app.dependency_overrides[get_current_user] = lambda: who

    def incident(self, service="checkout-service", alert="CheckoutErrors", **fields):
        row = self.store.create_incident(service, alert, actor="test")
        stored = next(r for r in self.db.tables["incidents"] if r["id"] == row["id"])
        stored.update(fields)
        return stored

    def events(self, incident_id, event_type):
        return [e for e in self.db.tables["audit_events"]
                if e["incident_id"] == incident_id and e["event_type"] == event_type]


@pytest.fixture
def env():
    return Env()


class TestPeople:
    def test_lists_responders_and_admins_only(self, env):
        resp = env.client.get("/people")
        assert resp.status_code == 200
        assert resp.json() == [
            {"user_id": ALICE_ID, "email": "alice@example.com", "role": "responder", "display_name": None},
            {"user_id": BOB_ID, "email": "bob@example.com", "role": "admin", "display_name": None},
        ]

    def test_names_are_shown_and_switched_off_people_left_out(self, env):
        rows = env.db.tables["user_roles"]
        next(r for r in rows if r["user_id"] == ALICE_ID)["disabled_at"] = "2026-12-14T00:00:00+00:00"
        next(r for r in rows if r["user_id"] == BOB_ID)["display_name"] = "Bob Builder"
        assert env.client.get("/people").json() == [
            {"user_id": BOB_ID, "email": "bob@example.com", "role": "admin", "display_name": "Bob Builder"},
        ]

    def test_viewers_cannot_list_people(self, env):
        env.login(VIEWER)
        assert env.client.get("/people").status_code == 403


class TestAssignment:
    def test_picking_up_an_incident_assigns_it(self, env):
        inc = env.incident()
        resp = env.client.patch(f"/incidents/{inc['id']}/status", json={"status": "mitigating"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "mitigating"
        assert body["assigned_to"] == ALICE_ID
        assert body["assigned_to_email"] == "alice@example.com"
        assert body["assigned_at"]
        [event] = env.events(inc["id"], "incident.assigned")
        assert event["payload"] == {"from": None, "to": "alice@example.com"}
        assert event["actor"] == "alice@example.com"

    def test_picking_up_keeps_an_existing_assignee(self, env):
        inc = env.incident()
        env.client.post(f"/incidents/{inc['id']}/assign", json={"user_id": BOB_ID})
        resp = env.client.patch(f"/incidents/{inc['id']}/status", json={"status": "mitigating"})
        assert resp.json()["assigned_to"] == BOB_ID
        assert len(env.events(inc["id"], "incident.assigned")) == 1

    def test_other_status_changes_do_not_assign(self, env):
        inc = env.incident(status="mitigating")
        resp = env.client.patch(f"/incidents/{inc['id']}/status", json={"status": "resolved"})
        assert resp.json()["assigned_to"] is None

    def test_reassign_and_unassign_are_recorded(self, env):
        inc = env.incident()
        assert env.client.post(f"/incidents/{inc['id']}/assign", json={"user_id": ALICE_ID}).status_code == 200
        resp = env.client.post(f"/incidents/{inc['id']}/assign", json={"user_id": BOB_ID})
        assert resp.json()["assigned_to_email"] == "bob@example.com"
        resp = env.client.post(f"/incidents/{inc['id']}/assign", json={"user_id": None})
        assert resp.json()["assigned_to"] is None and resp.json()["assigned_at"] is None
        assert [e["payload"] for e in env.events(inc["id"], "incident.assigned")] == [
            {"from": None, "to": "alice@example.com"},
            {"from": "alice@example.com", "to": "bob@example.com"},
            {"from": "bob@example.com", "to": None},
        ]

    def test_assigning_the_same_person_again_writes_nothing(self, env):
        inc = env.incident()
        env.client.post(f"/incidents/{inc['id']}/assign", json={"user_id": ALICE_ID})
        env.client.post(f"/incidents/{inc['id']}/assign", json={"user_id": ALICE_ID})
        assert len(env.events(inc["id"], "incident.assigned")) == 1

    @pytest.mark.parametrize("user_id", [VIC_ID, "00000000-0000-0000-0000-0000000000ff", "not-a-user"])
    def test_only_responders_and_admins_can_be_assigned(self, env, user_id):
        inc = env.incident()
        resp = env.client.post(f"/incidents/{inc['id']}/assign", json={"user_id": user_id})
        assert resp.status_code == 422
        assert "responder or admin" in resp.json()["detail"]
        assert env.store.get_incident(inc["id"])["assigned_to"] is None

    def test_closed_incidents_cannot_be_reassigned(self, env):
        inc = env.incident(status="closed")
        resp = env.client.post(f"/incidents/{inc['id']}/assign", json={"user_id": ALICE_ID})
        assert resp.status_code == 409
        assert "closed" in resp.json()["detail"]

    def test_viewers_cannot_assign(self, env):
        inc = env.incident()
        env.login(VIEWER)
        assert env.client.post(f"/incidents/{inc['id']}/assign", json={"user_id": ALICE_ID}).status_code == 403

    def test_unknown_incident(self, env):
        resp = env.client.post("/incidents/00000000-0000-0000-0000-000000000999/assign", json={"user_id": None})
        assert resp.status_code == 404

    def test_concurrent_assignment_is_detected(self, env):
        inc = env.incident()
        real_get = env.store.get_incident

        def stale_get(incident_id):
            row = dict(real_get(incident_id))
            env.db.tables["incidents"][0]["assigned_to"] = BOB_ID  # someone else got there first
            return row

        env.store.get_incident = stale_get
        from database.incident_store import ConcurrentUpdateError
        with pytest.raises(ConcurrentUpdateError):
            env.store.assign(inc["id"], ALICE_ID, "alice@example.com", "alice@example.com")
        assert env.db.tables["incidents"][0]["assigned_to"] == BOB_ID


class TestListFilters:
    def _seed(self, env):
        a = env.incident("checkout-service", "A", severity="High", created_at="2026-11-24T09:00:00+00:00")
        b = env.incident("payment-service", "B", severity="Critical", created_at="2026-11-25T14:30:00+00:00")
        c = env.incident("checkout-service", "C", severity=None, created_at="2026-11-26T08:00:00+00:00",
                         assigned_to=ALICE_ID)
        return a, b, c

    def _ids(self, resp):
        assert resp.status_code == 200, resp.text
        return [r["alert"] for r in resp.json()]

    def test_by_service_and_severity(self, env):
        self._seed(env)
        assert self._ids(env.client.get("/incidents/?service_id=checkout-service")) == ["C", "A"]
        assert self._ids(env.client.get("/incidents/?severity=Critical")) == ["B"]
        assert self._ids(env.client.get("/incidents/?severity=pending")) == ["C"]

    def test_by_opened_date_and_time(self, env):
        self._seed(env)
        resp = env.client.get("/incidents/", params={"opened_from": "2026-11-25T00:00:00+00:00",
                                                     "opened_to": "2026-11-25T23:59:59+00:00"})
        assert self._ids(resp) == ["B"]
        resp = env.client.get("/incidents/", params={"opened_from": "2026-11-25T14:30:00+00:00"})
        assert self._ids(resp) == ["C", "B"]

    def test_times_need_a_timezone(self, env):
        resp = env.client.get("/incidents/", params={"opened_from": "2026-11-25T00:00:00"})
        assert resp.status_code == 422

    def test_by_assignee(self, env):
        self._seed(env)
        assert self._ids(env.client.get(f"/incidents/?assigned_to={ALICE_ID}")) == ["C"]
        assert self._ids(env.client.get("/incidents/?assigned_to=none")) == ["B", "A"]
        assert self._ids(env.client.get("/incidents/?assigned_to=bogus")) == []

    def test_filters_combine(self, env):
        self._seed(env)
        resp = env.client.get("/incidents/", params={"service_id": "checkout-service", "severity": "High"})
        assert self._ids(resp) == ["A"]


class TestSummary:
    def test_counts_by_status(self, env):
        env.incident()
        env.incident(alert="2", status="mitigating")
        env.incident(alert="3", status="acknowledged")  # legacy rows count as mitigating
        env.incident(alert="4", status="resolved")
        env.incident(alert="5", status="closed")
        env.login(VIEWER)
        resp = env.client.get("/incidents/summary")
        assert resp.status_code == 200
        assert resp.json() == {"open": 1, "mitigating": 2, "resolved": 1, "closed": 1, "active": 3,
                               "needs_review": 0, "paging": 0, "paging_critical": 0}
