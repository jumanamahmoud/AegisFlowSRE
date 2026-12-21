"""
backend/services/escalation.py
==============================
Escalation (FR-21): page the on-call person for a serious incident, and
the next step of the escalation policy if nobody picks it up in time.

``Escalator.tick()`` does one pass; the app runs it every few seconds in the
background (``run_forever``), and straight after an analysis is saved
(``wake()``). Every pass is safe to repeat: each incident has one paging
record, and a step is claimed with a compare-and-set before anyone is
paged, so a restart or two passes at once never page the same step twice.

* Paged: open incidents rated **High** or **Critical**, opened after paging
  was turned on for their policy. A service listed on a policy uses it; all
  others use the default policy.
* Each step pages its target: who is on call on a schedule, every
  administrator, or one person. A step with nobody to page is skipped. After
  the step's wait, the next step is paged; the last step is repeated
  ``repeat_last`` more times, then paging stops ("exhausted").
* Picking the incident up (Open → Mitigating) acknowledges it and stops
  paging; so does closing it, rating it below High, or turning paging off.
* Paging a person = a dashboard notification plus an email, with times in
  their own time zone, a Slack direct message (and the incidents channel's
  message) when Slack is set up, and, for Critical incidents, a text to people
  who asked for one on My account. Every page, skip and stop is on the
  incident's timeline, with how many emails, Slack messages and texts went out.
"""

from __future__ import annotations

import logging
import os
import threading
from collections.abc import Callable
from datetime import datetime, timedelta, timezone

from supabase import Client

from database.incident_store import IncidentStore
from database.oncall_store import OncallStore
from engine.oncall import parse_time, who_is_on_call, zone
from models.incident import AuditEventType, IncidentStatus, incident_ref
from services.notify import send_mail
from services.slack import SlackNotifier
from services.sms import Texter

logger = logging.getLogger("aegisflow")

#: Severities that page someone (severity 1-2).
PAGEABLE_SEVERITIES = ("Critical", "High")
#: Severities that also send a text to people who asked for one.
TEXTED_SEVERITIES = ("Critical",)
TICK_SECONDS = float(os.environ.get("ESCALATION_TICK_SECONDS", "15"))

_wake = threading.Event()


def wake() -> None:
    """Ask the background loop to run a pass now (e.g. an analysis just rated an incident)."""
    _wake.set()


def dashboard_url() -> str:
    return os.environ.get("DASHBOARD_URL", "http://localhost:3000").rstrip("/")


def _iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat()


class Escalator:
    def __init__(self, sb: Client, mailer: Callable[[list[str], str, str], bool] = send_mail,
                 now: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
                 emails: Callable[[Client], dict[str, str | None]] | None = None,
                 slack: SlackNotifier | None = None, texter: Texter | None = None) -> None:
        self._sb = sb
        self.store = OncallStore(sb)
        self.incidents = IncidentStore(sb)
        self._mail = mailer
        self.slack = slack
        self._text = texter
        self._now = now
        if emails is None:
            from routers.admin import _emails_by_id  # the auth users' addresses
            emails = _emails_by_id
        self._emails_fn = emails

    # --- one pass ----------------------------------------------------------

    def tick(self) -> dict:
        now = self._now()
        counts = {"started": 0, "paged": 0, "stopped": 0}
        policies = self.store.policies()
        for page in self.store.active_pages():
            try:
                counts.update({k: counts[k] + v for k, v in self._advance(page, policies, now).items()})
            except Exception:
                logger.exception("escalation: couldn't advance paging for %s", page["incident_id"])
        try:
            counts["started"] += self._start_new(policies, now)
        except Exception:
            logger.exception("escalation: couldn't start paging")
        return counts

    def _policy_for(self, service_id: str, policies: list[dict]) -> dict | None:
        for p in policies:
            if not p.get("is_default") and service_id in (p.get("service_ids") or []):
                return p
        return next((p for p in policies if p.get("is_default")), None)

    def _start_new(self, policies: list[dict], now: datetime) -> int:
        on = [p for p in policies if p.get("enabled") and p.get("enabled_at")]
        if not on:
            return 0
        since = min(parse_time(p["enabled_at"]) for p in on)
        candidates = (self._sb.table("incidents").select("*").eq("status", IncidentStatus.OPEN.value)
                      .in_("severity", list(PAGEABLE_SEVERITIES)).gte("created_at", _iso(since))
                      .order("created_at").limit(100).execute().data or [])
        known = self.store.pages_for([c["id"] for c in candidates])
        started = 0
        for incident in candidates:
            if incident["id"] in known or incident.get("acknowledged_at"):
                continue
            policy = self._policy_for(incident["service_id"], policies)
            if not policy or not policy.get("enabled") or not policy.get("enabled_at"):
                continue
            if parse_time(incident["created_at"]) < parse_time(policy["enabled_at"]):
                continue
            claimed = self.store.start_page({"incident_id": incident["id"], "policy_id": policy["id"],
                                             "step": 0, "round": 0, "started_at": _iso(now)})
            if claimed:
                started += 1
                self._page_from(incident, policy, 0, 0, now)
        return started

    def _advance(self, page: dict, policies: list[dict], now: datetime) -> dict:
        incident_id = page["incident_id"]
        try:
            incident = self.incidents.get_incident(incident_id)
        except Exception:
            self._stop(page, "stopped", "The incident no longer exists", None, now, timeline=False)
            return {"stopped": 1}
        policy = next((p for p in policies if p["id"] == page.get("policy_id")), None)
        status = incident["status"]
        if status != IncidentStatus.OPEN.value or incident.get("acknowledged_at"):
            if status in (IncidentStatus.MITIGATING.value, IncidentStatus.ACKNOWLEDGED.value):
                who = incident.get("assigned_to_email") or "someone"
                self._stop(page, "acknowledged", f"Picked up by {who}", who, now)
            else:
                self._stop(page, "stopped", f"The incident moved to {status.title()}", None, now)
            return {"stopped": 1}
        if incident.get("severity") not in PAGEABLE_SEVERITIES:
            self._stop(page, "stopped", f"Severity is now {incident.get('severity') or 'unrated'}", None, now)
            return {"stopped": 1}
        if not policy or not policy.get("enabled"):
            self._stop(page, "stopped", "Paging was turned off", None, now)
            return {"stopped": 1}
        due = page.get("next_due_at")
        if due is None or parse_time(due) > now:
            return {}
        step, round_ = self._next(policy, page["step"], page["round"])
        if step is None:
            reason = "Nobody picked it up" if page.get("last_paged_at") else "Nobody could be paged"
            if self.store.update_page(incident_id, {"status": "exhausted", "stopped_at": _iso(now),
                                                    "stopped_reason": reason, "next_due_at": None},
                                      step=page["step"], round_=page["round"]):
                event = {"steps": len(policy.get("steps") or [])}
                if not page.get("last_paged_at"):
                    event["reason"] = reason
                self.incidents.append_event(incident_id, AuditEventType.INCIDENT_PAGING_EXHAUSTED, event)
            return {"stopped": 1}
        # Claim the step before paging anyone.
        if not self.store.update_page(incident_id, {"step": step, "round": round_},
                                      step=page["step"], round_=page["round"]):
            return {}
        return {"paged": self._page_from(incident, policy, step, round_, now)}

    @staticmethod
    def _next(policy: dict, step: int, round_: int) -> tuple[int | None, int]:
        steps = policy.get("steps") or []
        if step + 1 < len(steps):
            return step + 1, 0
        if round_ < int(policy.get("repeat_last") or 0):
            return step, round_ + 1
        return None, 0

    def _stop(self, page: dict, status: str, reason: str, by: str | None, now: datetime,
              timeline: bool = True) -> None:
        if not self.store.update_page(page["incident_id"], {"status": status, "stopped_at": _iso(now),
                                                            "stopped_reason": reason, "next_due_at": None}):
            return
        if timeline:
            self.incidents.append_event(page["incident_id"], AuditEventType.INCIDENT_PAGING_STOPPED,
                                        {"reason": reason, "acknowledged_by": by, "status": status})
        if self.slack is not None and timeline:
            try:
                self.slack.refresh(page["incident_id"], note=f"Paging stopped: {reason}.")
            except Exception:
                logger.exception("escalation: couldn't update Slack")

    # --- paging ------------------------------------------------------------

    def _page_from(self, incident: dict, policy: dict, step: int, round_: int, now: datetime) -> int:
        """Page ``step``. When nobody can be paged there the step is skipped,
        but the next one still waits for its own time, so the policy's timings
        ("after 15 min: all administrators") hold. Returns how many were paged."""
        steps = policy.get("steps") or []
        if step >= len(steps):
            self.store.update_page(incident["id"], {"status": "exhausted", "stopped_at": _iso(now),
                                                    "stopped_reason": "Nobody could be paged", "next_due_at": None})
            self.incidents.append_event(incident["id"], AuditEventType.INCIDENT_PAGING_EXHAUSTED,
                                        {"steps": len(steps), "reason": "Nobody could be paged"})
            return 0
        label, users = self._targets(steps[step]["target"], now)
        due = now + timedelta(minutes=int(steps[step].get("wait_minutes") or 5))
        nxt, _ = self._next(policy, step, round_)
        next_label = self._label(steps[nxt]["target"]) if nxt is not None else None
        if not users:
            self.store.update_page(incident["id"], {"step": step, "round": round_, "next_due_at": _iso(due),
                                                    "paged_user_ids": []})
            self.incidents.append_event(incident["id"], AuditEventType.INCIDENT_PAGE_SKIPPED, {
                "step": step + 1, "steps": len(steps), "target": label, "reason": f"Nobody to page for {label}",
                "next_at": _iso(due), "next_target": next_label,
            })
            return 0
        sent = self._notify(incident, users, label, step, len(steps), round_, due, next_label)
        self.store.update_page(incident["id"], {"step": step, "round": round_, "last_paged_at": _iso(now),
                                                "next_due_at": _iso(due), "paged_user_ids": users})
        self.incidents.append_event(incident["id"], AuditEventType.INCIDENT_PAGED, {
            "step": step + 1, "steps": len(steps), "round": round_, "target": label,
            "user_ids": users, "people": [self._person(u)["name"] for u in users],
            **sent, "next_at": _iso(due), "next_target": next_label,
        })
        return len(users)

    def _people(self) -> dict[str, dict]:
        if not hasattr(self, "_people_cache"):
            rows = self._sb.table("user_roles").select("*").execute().data or []
            emails = self._emails_fn(self._sb)
            self._people_cache = {
                r["user_id"]: {"user_id": r["user_id"], "role": r.get("role"), "active": not r.get("disabled_at"),
                               "email": emails.get(r["user_id"]), "time_zone": r.get("time_zone"),
                               "name": r.get("display_name") or emails.get(r["user_id"]) or "Someone",
                               "phone": r.get("phone"), "sms_pages": bool(r.get("sms_pages")),
                               "slack_user_id": r.get("slack_user_id")}
                for r in rows
            }
        return self._people_cache

    def _person(self, user_id: str) -> dict:
        return self._people().get(user_id) or {"user_id": user_id, "active": False, "email": None,
                                               "time_zone": None, "name": "Someone", "role": None}

    def _label(self, target: dict) -> str:
        kind = target.get("kind")
        if kind == "schedule":
            schedule = self.store.get_schedule(target.get("schedule_id", ""))
            return f"{schedule['name']} on-call" if schedule else "a deleted schedule"
        if kind in ("responders", "admins"):  # "admins": steps saved before administrators stopped being paged
            return "all responders"
        return self._person(target.get("user_id", ""))["name"]

    def _pageable(self, user_id: str | None) -> bool:
        """Only active responders are paged: administrators don't work on incidents."""
        p = self._person(user_id or "")
        return bool(user_id) and p["active"] and p["role"] == "responder"

    def _targets(self, target: dict, now: datetime) -> tuple[str, list[str]]:
        """Who a step pages right now: (label, active user ids)."""
        kind = target.get("kind")
        if kind == "schedule":
            schedule = self.store.get_schedule(target.get("schedule_id", ""))
            if not schedule:
                return "a deleted schedule", []
            who = who_is_on_call(schedule, self.store.overrides(schedule["id"]), now)["user_id"]
            users = [who] if self._pageable(who) else []
            return f"{schedule['name']} on-call", users
        if kind in ("responders", "admins"):
            return "all responders", sorted(u for u in self._people() if self._pageable(u))
        user = target.get("user_id", "")
        return self._person(user)["name"], [user] if self._pageable(user) else []

    def _notify(self, incident: dict, users: list[str], label: str, step: int, steps: int, round_: int,
                due: datetime, next_label: str | None) -> dict:
        """A dashboard notification, an email, a Slack message and (Critical
        only, if they asked) a text for each person. Returns how many emails,
        Slack direct messages and texts went out."""
        severity = incident.get("severity") or "Serious"
        service = incident.get("service_id") or "a service"
        ref = f"{incident_ref(incident)} " if incident_ref(incident) else ""
        summary = " ".join(str(incident.get("alert") or "").split())[:300]
        link = f"{dashboard_url()}/incidents/{incident['id']}"
        again = f" (reminder {round_})" if round_ else ""
        self.store.add_notifications([{
            "user_id": u, "incident_id": incident["id"], "kind": "page",
            "title": f"{severity} incident on {service}{again}",
            "body": f"Paged as {label}. {summary[:200]}",
        } for u in users])
        emailed = 0
        opened = parse_time(incident.get("created_at") or _iso(self._now()))
        for u in users:
            person = self._person(u)
            if not person["email"]:
                continue
            tz = zone(person["time_zone"])
            fmt = lambda d: d.astimezone(tz).strftime("%d %b %Y, %H:%M")  # noqa: E731
            then = (f"If nobody picks it up by {due.astimezone(tz).strftime('%H:%M')}, it goes to {next_label}."
                    if next_label else "This is the last step of the escalation policy.")
            body = (f"{ref.strip() + ': ' if ref else ''}A {severity} incident on {service} needs someone to pick it up{again}.\n\n"
                    f"{summary}\n\n"
                    f"Opened: {fmt(opened)} ({tz.key})\n"
                    f"You were paged as: {label} (step {step + 1} of {steps})\n"
                    f"{then}\n\n"
                    f"Pick it up (moves it to Mitigating and stops the escalation):\n{link}\n\n— AegisFlow")
            if self._mail([person["email"]], f"[AegisFlow] {ref}{severity}: {service} needs someone", body):
                emailed += 1
        slacked = 0
        if self.slack is not None:
            names = ", ".join(self._person(u)["name"] for u in users)
            try:
                slacked = self.slack.page(incident, [self._person(u) for u in users],
                                          f"Paged {names} as {label} (step {step + 1} of {steps}){again}.")
            except Exception:
                logger.exception("escalation: couldn't send to Slack")
        texted = 0
        if self._text is not None and severity in TEXTED_SEVERITIES:
            sms = (f"AegisFlow: {ref}{severity} incident on {service} needs someone{again}. "
                   f"You were paged as {label}. Pick it up: {link}")
            for u in users:
                person = self._person(u)
                if person.get("sms_pages") and person.get("phone") and self._text(person["phone"], sms):
                    texted += 1
        return {"emailed": emailed, "slacked": slacked, "texted": texted}


def _missing_tables(exc: Exception) -> bool:
    text = str(exc)
    return "PGRST205" in text or "42P01" in text or "Could not find the table" in text


def run_forever(make: Callable[[], Escalator], stop: threading.Event) -> None:
    """The background loop: a pass every ``TICK_SECONDS``, or sooner after ``wake()``.
    Until the Phase 7 migration is applied it says so once and checks every 5 minutes."""
    wait, warned = TICK_SECONDS, False
    while not stop.is_set():
        _wake.wait(wait)
        _wake.clear()
        if stop.is_set():
            break
        try:
            make().tick()
            wait, warned = TICK_SECONDS, False
        except Exception as exc:
            if _missing_tables(exc):
                if not warned:
                    logger.warning("escalation is waiting for supabase/migrations/20261216000000_phase7_oncall.sql")
                wait, warned = 300.0, True
            else:
                logger.exception("escalation pass failed")
