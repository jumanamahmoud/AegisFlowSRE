"""
backend/routers/oncall.py
=========================
On-call schedules (FR-20), escalation policies (FR-21), paging and the
dashboard's notifications.

GET    /oncall/people                     viewer   people who can be on call (active responders)
GET    /oncall/schedules?days=28          viewer   schedules, who is on call now and next, their shifts
POST   /oncall/schedules                  admin    add a schedule
PUT    /oncall/schedules/{id}             admin    change one (name, zone, handover, people in order)
DELETE /oncall/schedules/{id}             admin    remove one no policy pages
POST   /oncall/schedules/{id}/overrides   admin    one-off cover: someone else is on call for a while
DELETE /oncall/overrides/{id}             admin    remove cover
GET    /oncall/policies                   viewer   escalation policies, with what each step pages
POST   /oncall/policies                   admin    add a policy for some services
PUT    /oncall/policies/{id}              admin    change one; turning paging on only pages incidents opened after
DELETE /oncall/policies/{id}              admin    remove one (not the default)
GET    /oncall/incidents/{id}             viewer   an incident's paging: who was paged, what happens next
GET    /oncall/me                         viewer   your shifts and the incidents paged to you
GET    /oncall/channels                   viewer   which of email and Slack are set up
POST   /oncall/channels/slack-test        admin    post a test message to the Slack incidents channel
GET    /notifications                     viewer   your notifications, newest first, with how many are unread
POST   /notifications/read                viewer   mark some (ids) or all as read

Every change is on the audit trail. The escalation itself runs in the
background: services/escalation.py.
"""

from __future__ import annotations

import logging
from datetime import date, datetime, time, timedelta, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field
from supabase import Client

from core.auth import Principal, Role, require_role
from database.incident_store import IncidentNotFoundError, IncidentStore, _is_uuid
from database.oncall_store import OncallStore
from database.supabase_client import get_supabase
from engine.oncall import parse_time, shifts, valid_zone, who_is_on_call
from models.incident import AuditEventType
from routers.admin import _emails_by_id, reach_channels
from services.escalation import PAGEABLE_SEVERITIES, _missing_tables
from services.notify import mail_configured
from services.slack import SlackError, active as active_slack, socket_configured

router = APIRouter(tags=["on-call"])
notifications_router = APIRouter(tags=["notifications"])
logger = logging.getLogger(__name__)

viewer = require_role(Role.VIEWER)
admin = require_role(Role.ADMIN)

MAX_STEPS = 6


def _problem(code: int, detail: str) -> HTTPException:
    return HTTPException(status_code=code, detail=detail)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _audit(sb: Client, kind: AuditEventType, payload: dict, actor: str, incident_id: str | None = None) -> None:
    IncidentStore(sb).append_event(incident_id, kind, payload, actor=actor)


# --- people ------------------------------------------------------------------


def _people(sb: Client) -> dict[str, dict]:
    """Everyone with a role, by user id: name, email, role, zone, and whether they can be on call."""
    rows = sb.table("user_roles").select("*").execute().data or []
    emails = _emails_by_id(sb)
    return {
        r["user_id"]: {
            "user_id": r["user_id"], "email": emails.get(r["user_id"]), "role": r.get("role"),
            "display_name": r.get("display_name"), "time_zone": r.get("time_zone"),
            "active": not r.get("disabled_at"),
            "can_be_on_call": r.get("role") == "responder" and not r.get("disabled_at"),
            "slack_user_id": r.get("slack_user_id"),
        }
        for r in rows
    }


def _name(person: dict | None) -> str | None:
    if not person:
        return None
    return person.get("display_name") or person.get("email") or "Someone"


def _brief(people: dict[str, dict], user_id: str | None) -> dict | None:
    if not user_id:
        return None
    p = people.get(user_id)
    return {"user_id": user_id, "name": _name(p) or "Someone no longer here", "email": (p or {}).get("email"),
            "active": bool(p and p["active"]),
            # Only active responders are paged; an administrator left on a rota is skipped.
            "pageable": bool(p and p["can_be_on_call"])}


@router.get("/oncall/people")
def oncall_people(sb: Client = Depends(get_supabase), user: Principal = Depends(viewer)) -> list[dict]:
    people = [p for p in _people(sb).values() if p["can_be_on_call"]]
    return sorted(people, key=lambda p: ((_name(p) or "").lower(), p["user_id"]))


# --- schedules ---------------------------------------------------------------


class ScheduleInput(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    time_zone: str = Field(min_length=1, max_length=64, description="IANA zone the handover time is in")
    starts_on: date = Field(description="The first handover's date; it repeats every 7 days")
    handover_time: str = Field(pattern=r"^([01]\d|2[0-3]):[0-5]\d$", description="HH:MM, local to time_zone")
    members: list[str] = Field(default_factory=list, max_length=20, description="User ids, one per week, in turn")


class OverrideInput(BaseModel):
    user_id: str
    starts_at: datetime
    ends_at: datetime
    note: Optional[str] = Field(default=None, max_length=200)


def _check_schedule(sb: Client, store: OncallStore, payload: ScheduleInput, schedule_id: str | None) -> dict:
    name = " ".join(payload.name.split())
    if not name:
        raise _problem(422, "Give the schedule a name")
    if not valid_zone(payload.time_zone):
        raise _problem(422, "That isn't a time zone AegisFlow knows")
    if any(s["name"].lower() == name.lower() and s["id"] != schedule_id for s in store.schedules()):
        raise _problem(409, f"There is already a schedule called {name}")
    if len(set(payload.members)) != len(payload.members):
        raise _problem(422, "Each person can be in the rotation once")
    people = _people(sb)
    for uid in payload.members:
        if not (people.get(uid) or {}).get("can_be_on_call"):
            raise _problem(422, "Only active responders can be on call")
    return {"name": name, "time_zone": payload.time_zone, "starts_on": payload.starts_on.isoformat(),
            "handover_time": payload.handover_time, "members": payload.members}


def _reach(people: dict[str, dict], user_id: str | None) -> list[str]:
    """How a page would reach this person: "slack", "email" (only the ones set up)."""
    p = people.get(user_id or "")
    if not p or not p["can_be_on_call"]:
        return []
    return reach_channels(email=p.get("email"), slack_user_id=p.get("slack_user_id"))


def _on_call(people: dict[str, dict], user_id: str | None) -> dict | None:
    brief = _brief(people, user_id)
    return {**brief, "channels": _reach(people, user_id)} if brief else None


def _schedule_view(row: dict, overrides: list[dict], people: dict[str, dict], now: datetime, days: int) -> dict:
    current = who_is_on_call(row, overrides, now)
    upcoming = shifts(row, overrides, now, now + timedelta(days=days))
    nxt = next((s for s in upcoming[1:] if s["user_id"] != current["user_id"]), None)
    return {
        "id": row["id"], "name": row["name"], "time_zone": row["time_zone"],
        "starts_on": str(row["starts_on"])[:10], "handover_time": str(row["handover_time"])[:5],
        "members": [_brief(people, u) for u in row.get("members") or []],
        "on_call_now": {"person": _on_call(people, current["user_id"]), "until": current["until"],
                        "cover": bool(current["override_id"]),
                        # Whose shift the cover is standing in for.
                        "covering_for": (_brief(people, who_is_on_call(row, [], now)["user_id"])
                                         if current["override_id"] else None)},
        "next": {"person": _on_call(people, nxt["user_id"]), "starts_at": nxt["starts_at"]} if nxt else None,
        "shifts": [{**s, "person": _brief(people, s["user_id"]), "cover": bool(s["override_id"])} for s in upcoming],
        "overrides": [{**o, "person": _brief(people, o["user_id"])} for o in overrides
                      if parse_time(o["ends_at"]) > now],
        "updated_at": row.get("updated_at"), "updated_by": row.get("updated_by"),
    }


@router.get("/oncall/schedules")
def list_schedules(days: int = Query(default=28, ge=1, le=90), sb: Client = Depends(get_supabase),
                   user: Principal = Depends(viewer)) -> list[dict]:
    store, people, now = OncallStore(sb), _people(sb), _now()
    since = (now - timedelta(days=1)).isoformat()
    return [_schedule_view(s, store.overrides(s["id"], ending_after=since), people, now, days)
            for s in store.schedules()]


def _schedule_or_404(store: OncallStore, schedule_id: str) -> dict:
    row = store.get_schedule(schedule_id) if _is_uuid(schedule_id) else None
    if not row:
        raise _problem(404, "Schedule not found")
    return row


@router.post("/oncall/schedules", status_code=status.HTTP_201_CREATED)
def create_schedule(payload: ScheduleInput, sb: Client = Depends(get_supabase),
                    user: Principal = Depends(admin)) -> dict:
    store = OncallStore(sb)
    row = store.create_schedule(_check_schedule(sb, store, payload, None), user.actor)
    _audit(sb, AuditEventType.ONCALL_SCHEDULE_CREATED, {"schedule_id": row["id"], "name": row["name"],
                                                        "members": row["members"]}, user.actor)
    return _schedule_view(row, [], _people(sb), _now(), 28)


@router.put("/oncall/schedules/{schedule_id}")
def update_schedule(schedule_id: str, payload: ScheduleInput, sb: Client = Depends(get_supabase),
                    user: Principal = Depends(admin)) -> dict:
    store = OncallStore(sb)
    before = _schedule_or_404(store, schedule_id)
    changes = _check_schedule(sb, store, payload, schedule_id)
    row = store.update_schedule(schedule_id, changes, user.actor)
    _audit(sb, AuditEventType.ONCALL_SCHEDULE_UPDATED, {
        "schedule_id": schedule_id, "name": row["name"],
        "from": {k: before.get(k) if k != "starts_on" else str(before.get(k))[:10] for k in changes},
        "to": changes,
    }, user.actor)
    return _schedule_view(row, store.overrides(schedule_id), _people(sb), _now(), 28)


def _policies_using(store: OncallStore, schedule_id: str) -> list[str]:
    return [p["name"] for p in store.policies()
            if any((s.get("target") or {}).get("schedule_id") == schedule_id for s in p.get("steps") or [])]


@router.delete("/oncall/schedules/{schedule_id}", status_code=status.HTTP_204_NO_CONTENT, response_class=Response)
def delete_schedule(schedule_id: str, sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> Response:
    store = OncallStore(sb)
    row = _schedule_or_404(store, schedule_id)
    using = _policies_using(store, schedule_id)
    if using:
        raise _problem(409, f"The {', '.join(using)} escalation policy pages this schedule. Change it first.")
    store.delete_schedule(schedule_id)
    _audit(sb, AuditEventType.ONCALL_SCHEDULE_DELETED, {"schedule_id": schedule_id, "name": row["name"]}, user.actor)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/oncall/schedules/{schedule_id}/overrides", status_code=status.HTTP_201_CREATED)
def add_override(schedule_id: str, payload: OverrideInput, sb: Client = Depends(get_supabase),
                 user: Principal = Depends(admin)) -> dict:
    store = OncallStore(sb)
    schedule = _schedule_or_404(store, schedule_id)
    starts, ends = parse_time(payload.starts_at), parse_time(payload.ends_at)
    if ends <= starts:
        raise _problem(422, "The cover has to end after it starts")
    if ends <= _now():
        raise _problem(422, "That cover is already over")
    if ends - starts > timedelta(days=60):
        raise _problem(422, "Cover can last up to 60 days; change the rotation for longer")
    people = _people(sb)
    if not (people.get(payload.user_id) or {}).get("can_be_on_call"):
        raise _problem(422, "Only active responders can be on call")
    row = store.add_override({"schedule_id": schedule_id, "user_id": payload.user_id,
                              "starts_at": starts.isoformat(), "ends_at": ends.isoformat(),
                              "note": (payload.note or "").strip() or None}, user.actor)
    _audit(sb, AuditEventType.ONCALL_OVERRIDE_ADDED, {
        "schedule_id": schedule_id, "schedule": schedule["name"], "override_id": row["id"],
        "user_id": payload.user_id, "starts_at": row["starts_at"], "ends_at": row["ends_at"]}, user.actor)
    return {**row, "person": _brief(people, payload.user_id)}


@router.delete("/oncall/overrides/{override_id}", status_code=status.HTTP_204_NO_CONTENT, response_class=Response)
def remove_override(override_id: str, sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> Response:
    store = OncallStore(sb)
    row = store.get_override(override_id) if _is_uuid(override_id) else None
    if not row:
        raise _problem(404, "Cover not found")
    store.delete_override(override_id)
    _audit(sb, AuditEventType.ONCALL_OVERRIDE_REMOVED, {
        "schedule_id": row["schedule_id"], "override_id": override_id, "user_id": row["user_id"],
        "starts_at": row["starts_at"], "ends_at": row["ends_at"]}, user.actor)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- escalation policies -----------------------------------------------------


class StepTarget(BaseModel):
    kind: Literal["schedule", "responders", "admins", "user"]  # "admins": old name for "responders"
    schedule_id: Optional[str] = None
    user_id: Optional[str] = None


class StepInput(BaseModel):
    target: StepTarget
    wait_minutes: int = Field(ge=1, le=120, description="How long to wait for someone to pick it up")


class PolicyInput(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    enabled: bool = False
    steps: list[StepInput] = Field(min_length=1, max_length=MAX_STEPS)
    repeat_last: int = Field(default=2, ge=0, le=10, description="Times the last step is repeated")
    service_ids: list[str] = Field(default_factory=list, max_length=50,
                                   description="Services it's for; ignored for the default policy")


def _step_label(target: dict, schedules: dict[str, dict], people: dict[str, dict]) -> str:
    kind = target.get("kind")
    if kind == "schedule":
        s = schedules.get(target.get("schedule_id") or "")
        return f"{s['name']} on-call" if s else "a deleted schedule"
    if kind in ("responders", "admins"):
        return "all responders"
    return _name(people.get(target.get("user_id") or "")) or "someone no longer here"


def _policy_view(row: dict, schedules: dict[str, dict], people: dict[str, dict]) -> dict:
    steps = row.get("steps") or []
    out_steps, at = [], 0
    for s in steps:
        out_steps.append({**s, "label": _step_label(s["target"], schedules, people), "pages_after_minutes": at})
        at += int(s.get("wait_minutes") or 0)
    return {**row, "steps": out_steps}


def _check_policy(sb: Client, store: OncallStore, payload: PolicyInput, policy: dict | None) -> dict:
    name = " ".join(payload.name.split())
    if not name:
        raise _problem(422, "Give the policy a name")
    others = [p for p in store.policies() if not policy or p["id"] != policy["id"]]
    if any(p["name"].lower() == name.lower() for p in others):
        raise _problem(409, f"There is already a policy called {name}")
    schedules = {s["id"]: s for s in store.schedules()}
    people = _people(sb)
    steps = []
    for s in payload.steps:
        t = s.target
        if t.kind == "schedule":
            if t.schedule_id not in schedules:
                raise _problem(422, "A step pages a schedule that doesn't exist")
            target = {"kind": "schedule", "schedule_id": t.schedule_id}
        elif t.kind == "user":
            if not (people.get(t.user_id or "") or {}).get("can_be_on_call"):
                raise _problem(422, "A step pages someone who isn't an active responder")
            target = {"kind": "user", "user_id": t.user_id}
        else:
            target = {"kind": "responders"}
        steps.append({"target": target, "wait_minutes": s.wait_minutes})
    is_default = bool(policy and policy.get("is_default"))
    services = [] if is_default else sorted({sid.strip() for sid in payload.service_ids if sid.strip()})
    if not is_default:
        if not services:
            raise _problem(422, "Choose the services this policy is for; every other service uses the default")
        for p in others:
            taken = set(services) & set(p.get("service_ids") or [])
            if taken:
                raise _problem(409, f"{', '.join(sorted(taken))} already uses the {p['name']} policy")
    row = {"name": name, "steps": steps, "repeat_last": payload.repeat_last, "service_ids": services,
           "enabled": payload.enabled}
    was_on = bool(policy and policy.get("enabled"))
    if payload.enabled and not was_on:
        row["enabled_at"] = _now().isoformat()  # only incidents opened from now on are paged
    return row


@router.get("/oncall/policies")
def list_policies(sb: Client = Depends(get_supabase), user: Principal = Depends(viewer)) -> list[dict]:
    store = OncallStore(sb)
    schedules = {s["id"]: s for s in store.schedules()}
    people = _people(sb)
    return [_policy_view(p, schedules, people) for p in store.policies()]


def _policy_or_404(store: OncallStore, policy_id: str) -> dict:
    row = store.get_policy(policy_id) if _is_uuid(policy_id) else None
    if not row:
        raise _problem(404, "Escalation policy not found")
    return row


@router.post("/oncall/policies", status_code=status.HTTP_201_CREATED)
def create_policy(payload: PolicyInput, sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> dict:
    store = OncallStore(sb)
    row = store.create_policy(_check_policy(sb, store, payload, None), user.actor)
    _audit(sb, AuditEventType.ESCALATION_POLICY_CREATED, {"policy_id": row["id"], "name": row["name"],
                                                          "enabled": row["enabled"],
                                                          "service_ids": row["service_ids"]}, user.actor)
    return _policy_view(row, {s["id"]: s for s in store.schedules()}, _people(sb))


@router.put("/oncall/policies/{policy_id}")
def update_policy(policy_id: str, payload: PolicyInput, sb: Client = Depends(get_supabase),
                  user: Principal = Depends(admin)) -> dict:
    store = OncallStore(sb)
    before = _policy_or_404(store, policy_id)
    changes = _check_policy(sb, store, payload, before)
    row = store.update_policy(policy_id, changes, user.actor)
    _audit(sb, AuditEventType.ESCALATION_POLICY_UPDATED, {
        "policy_id": policy_id, "name": row["name"],
        "from": {k: before.get(k) for k in ("enabled", "steps", "repeat_last", "service_ids")},
        "to": {k: row.get(k) for k in ("enabled", "steps", "repeat_last", "service_ids")},
    }, user.actor)
    return _policy_view(row, {s["id"]: s for s in store.schedules()}, _people(sb))


@router.delete("/oncall/policies/{policy_id}", status_code=status.HTTP_204_NO_CONTENT, response_class=Response)
def delete_policy(policy_id: str, sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> Response:
    store = OncallStore(sb)
    row = _policy_or_404(store, policy_id)
    if row.get("is_default"):
        raise _problem(409, "The default policy covers every other service, so it stays. Turn paging off instead.")
    store.delete_policy(policy_id)
    _audit(sb, AuditEventType.ESCALATION_POLICY_DELETED, {"policy_id": policy_id, "name": row["name"]}, user.actor)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- an incident's paging ----------------------------------------------------


def _paging_view(page: dict | None, sb: Client, store: OncallStore, people: dict[str, dict]) -> dict | None:
    if not page:
        return None
    policy = store.get_policy(page["policy_id"]) if page.get("policy_id") else None
    steps = (policy or {}).get("steps") or []
    schedules = {s["id"]: s for s in store.schedules()}
    step = page.get("step") or 0
    current = _step_label(steps[step]["target"], schedules, people) if step < len(steps) else None
    nxt = None
    if page["status"] == "active" and policy:
        if step + 1 < len(steps):
            nxt = _step_label(steps[step + 1]["target"], schedules, people)
        elif (page.get("round") or 0) < int(policy.get("repeat_last") or 0):
            nxt = f"{current} again"
    return {
        "status": page["status"], "policy": (policy or {}).get("name"), "step": step + 1, "steps": len(steps),
        "round": page.get("round") or 0, "target": current,
        "paged": [_brief(people, u) for u in page.get("paged_user_ids") or []],
        "started_at": page.get("started_at"), "last_paged_at": page.get("last_paged_at"),
        "next_at": page.get("next_due_at") if page["status"] == "active" else None, "next_target": nxt,
        "stopped_at": page.get("stopped_at"), "stopped_reason": page.get("stopped_reason"),
        **_sent_totals(sb, page["incident_id"]),
    }


def _sent_totals(sb: Client, incident_id: str) -> dict[str, int]:
    """How many emails and Slack messages the pages for an incident sent, all steps together."""
    events = (sb.table("audit_events").select("payload").eq("incident_id", incident_id)
              .eq("event_type", AuditEventType.INCIDENT_PAGED.value).execute().data or [])
    totals = {"emailed": 0, "slacked": 0}
    for e in events:
        for key in totals:
            totals[key] += int((e.get("payload") or {}).get(key) or 0)
    return totals


@router.get("/oncall/incidents/{incident_id}")
def incident_paging(incident_id: str, sb: Client = Depends(get_supabase), user: Principal = Depends(viewer)) -> dict:
    """``{"paging": ... | null, "pageable": bool}``: pageable says whether an
    incident like this one pages someone (High or Critical, still open)."""
    try:
        incident = IncidentStore(sb).get_incident(incident_id)
    except IncidentNotFoundError:
        raise _problem(404, "Incident not found")
    store = OncallStore(sb)
    pageable = incident.get("severity") in PAGEABLE_SEVERITIES and incident["status"] == "open"
    try:
        return {"paging": _paging_view(store.page(incident_id), sb, store, _people(sb)), "pageable": pageable}
    except Exception as exc:
        if _missing_tables(exc):  # the Phase 7 migration isn't applied yet
            return {"paging": None, "pageable": False}
        raise


@router.get("/oncall/me")
def my_oncall(days: int = Query(default=28, ge=1, le=90), sb: Client = Depends(get_supabase),
              user: Principal = Depends(viewer)) -> dict:
    """Your shifts over the next ``days`` and the incidents paging you now."""
    try:
        return _my_oncall(sb, user, days)
    except Exception as exc:
        if _missing_tables(exc):  # the Phase 7 migration isn't applied yet
            return {"on_call_now": [], "shifts": [], "paged": []}
        raise


def _latest_paged(sb: Client, incident_ids: list[str]) -> dict[str, dict]:
    """The latest "paged" event of each: who it was paged as and how it reached people."""
    latest: dict[str, dict] = {}
    if incident_ids:
        events = (sb.table("audit_events").select("incident_id,payload,occurred_at")
                  .eq("event_type", AuditEventType.INCIDENT_PAGED.value).in_("incident_id", incident_ids)
                  .order("occurred_at", desc=True).execute().data or [])
        for e in events:
            latest.setdefault(e["incident_id"], e.get("payload") or {})
    return latest


def _my_oncall(sb: Client, user: Principal, days: int) -> dict:
    store, people, now = OncallStore(sb), _people(sb), _now()
    mine = []
    on_call_now = []
    for s in store.schedules():
        overrides = store.overrides(s["id"], ending_after=now.isoformat())
        for shift in shifts(s, overrides, now, now + timedelta(days=days)):
            if shift["user_id"] == user.user_id:
                mine.append({"schedule_id": s["id"], "schedule": s["name"], "starts_at": shift["starts_at"],
                             "ends_at": shift["ends_at"], "cover": bool(shift["override_id"])})
                if parse_time(shift["starts_at"]) <= now:
                    on_call_now.append(s["name"])
    paging = [p for p in store.active_pages() if user.user_id in (p.get("paged_user_ids") or [])]
    incidents = IncidentStore(sb).get_many([p["incident_id"] for p in paging]) if paging else []
    by_id = {i["id"]: i for i in incidents}
    latest = _latest_paged(sb, [p["incident_id"] for p in paging])
    paged = []
    for p in paging:
        inc = by_id.get(p["incident_id"])
        if not inc:
            continue
        ev = latest.get(p["incident_id"], {})
        paged.append({"incident_id": p["incident_id"], "number": inc.get("number"), "severity": inc.get("severity"),
                      "service_id": inc.get("service_id"), "alert": inc.get("alert"),
                      "paged_at": p.get("last_paged_at"), "next_at": p.get("next_due_at"),
                      "target": ev.get("target"), "step": ev.get("step"), "steps": ev.get("steps"),
                      "next_target": ev.get("next_target"),
                      "emailed": ev.get("emailed", 0), "slacked": ev.get("slacked", 0)})
    return {"on_call_now": on_call_now, "shifts": sorted(mine, key=lambda s: s["starts_at"]),
            "paged": sorted(paged, key=lambda p: p["paged_at"] or "", reverse=True)}


# --- channels ------------------------------------------------------------------


@router.get("/oncall/channels")
def channels(user: Principal = Depends(viewer)) -> dict:
    """Which ways of paging are set up (never the settings themselves)."""
    notifier = active_slack()
    return {
        "email": mail_configured(),
        "slack": {"configured": notifier is not None, "buttons": notifier is not None and socket_configured(),
                  "channel": bool(notifier and notifier.channel)},
    }


@router.post("/oncall/channels/slack-test")
def slack_test(user: Principal = Depends(admin)) -> dict:
    """Post a test message to the incidents channel. 409 with Slack's reason when it can't."""
    notifier = active_slack()
    if notifier is None:
        raise _problem(409, "Slack isn't set up: add SLACK_BOT_TOKEN to backend/.env and restart the backend")
    try:
        notifier.post_test()
    except SlackError as exc:
        hints = {"no_channel_set": "Set SLACK_CHANNEL in backend/.env to the incidents channel's id",
                 "channel_not_found": "Slack can't find SLACK_CHANNEL: use the channel's id (e.g. C0123ABCD)",
                 "not_in_channel": "Invite the AegisFlow app to the channel (/invite @AegisFlow)",
                 "invalid_auth": "Slack rejected SLACK_BOT_TOKEN"}
        raise _problem(409, hints.get(exc.code, f"Slack said: {exc.code}"))
    return {"detail": "Sent. Check the incidents channel in Slack."}


# --- notifications -----------------------------------------------------------


class ReadRequest(BaseModel):
    ids: Optional[list[str]] = Field(default=None, max_length=200, description="Leave out to mark all as read")


@notifications_router.get("")
def my_notifications(sb: Client = Depends(get_supabase), user: Principal = Depends(viewer)) -> dict:
    try:
        items = OncallStore(sb).notifications_for(user.user_id, limit=30)
    except Exception as exc:
        if _missing_tables(exc):  # the Phase 7 migration isn't applied yet
            return {"unread": 0, "items": []}
        raise
    try:
        items = _with_incidents(sb, items, user.user_id)
    except Exception:  # what someone was told matters more than its details
        logger.exception("notifications: couldn't look up the incidents")
    return {"unread": sum(1 for n in items if not n.get("read_at")), "items": items}


def _with_incidents(sb: Client, items: list[dict], user_id: str) -> list[dict]:
    """Each notification with its incident as it is now, and, on the newest page
    of an incident that is still paging this person, when it escalates."""
    ids = list(dict.fromkeys(n["incident_id"] for n in items if n.get("incident_id")))
    if not ids:
        return items
    incidents = {i["id"]: i for i in IncidentStore(sb).get_many(ids)}
    paging = {i: p for i, p in OncallStore(sb).pages_for(ids).items()
              if p.get("status") == "active" and user_id in (p.get("paged_user_ids") or [])}
    latest = _latest_paged(sb, list(paging))
    out = []
    for n in items:  # newest first
        incident = incidents.get(n.get("incident_id"))
        page = paging.pop(n["incident_id"], None) if incident and n.get("kind") == "page" else None
        event = latest.get(n.get("incident_id"), {})
        out.append({
            **n,
            "incident": {k: incident.get(k) for k in (
                "number", "service_id", "alert", "severity", "status", "assigned_to", "assigned_to_email",
            )} if incident else None,
            "paging": {"target": event.get("target"), "next_at": page.get("next_due_at"),
                       "next_target": event.get("next_target")} if page else None,
        })
    return out


@notifications_router.post("/read")
def read_notifications(payload: ReadRequest, sb: Client = Depends(get_supabase),
                       user: Principal = Depends(viewer)) -> dict:
    ids = [i for i in payload.ids if _is_uuid(i)] if payload.ids is not None else None
    return {"marked": OncallStore(sb).mark_read(user.user_id, ids)}
