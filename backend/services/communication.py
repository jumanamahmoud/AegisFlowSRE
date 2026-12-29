"""
backend/services/communication.py
==================================
Telling people about an incident, and learning from it (module 12: FR-25,
FR-26). docs/communication.md explains it.

Rules
-----
* The AI drafts, a responder publishes. The responder working on the incident
  publishes updates and the postmortem (anyone who works on incidents, if
  nobody has it). Any responder can edit a postmortem until it is published.
* A service shows a problem on the status page only from its first published
  update until one says it is resolved, or the incident is closed.
* Every incident needs a published postmortem before it can be closed
  (services/incident_actions.py). Publishing also records its cause and fix on
  the incident, so similar incidents can show them. Reopening an incident
  turns its postmortem back into a draft.
* Reminders are for High and Critical incidents, once each: when it is picked
  up, when it moves to Review, and after 30 minutes without an update.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from supabase import Client

from database.alert_store import AlertStore
from database.communication_store import MIGRATION, SECTIONS, CommunicationStore
from database.incident_store import IncidentStore
from database.oncall_store import OncallStore
from engine.communication_drafter import NOT_RECORDED, STATES, draft_postmortem, draft_update
from models.incident import AuditEventType as E
from models.incident import IncidentStatus, incident_ref
from services.actions import services_of
from services.incident_actions import NotOwnerError, current_owner

logger = logging.getLogger("aegisflow")

TICK_SECONDS = 30.0
QUIET_AFTER = timedelta(minutes=30)
#: Older moments aren't reminded about, so switching this on, or a backend
#: that was off for a night, doesn't send reminders about old news.
REMIND_WITHIN = timedelta(hours=6)
HISTORY_DAYS = 14
#: How far back an unfinished incident's last update is looked for.
CURRENT_DAYS = 90
#: These can't be left out of a published postmortem.
NEEDED = {"summary": "what happened", "impact": "the impact", "root_cause": "the cause", "fix": "the fix"}
SERIOUS = ("High", "Critical")
FINISHED = (IncidentStatus.RESOLVED.value, IncidentStatus.CLOSED.value)

_wake = threading.Event()


def wake() -> None:
    _wake.set()


class CommunicationRefused(Exception):
    """Why it can't be done, in words for the person who asked."""


def _time(value: str) -> datetime:
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def _in_thread(work: Callable[[], None]) -> None:
    threading.Thread(target=work, name="communication", daemon=True).start()


def missing_sections(postmortem: dict) -> list[str]:
    """What still has to be written before it can be published."""
    return [words for key, words in NEEDED.items()
            if len((postmortem.get(key) or "").strip()) < 3
            or postmortem[key].strip().rstrip(".").lower() == NOT_RECORDED.lower()]


def _today(zone: str | None, now: datetime) -> date:
    try:
        return now.astimezone(ZoneInfo(zone or "UTC")).date()
    except Exception:  # an unknown zone
        return now.date()


class CommunicationService:
    """The AI, email and clock are injected, so tests never reach a real one."""

    def __init__(self, sb: Client, now: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
                 spawn: Callable[[Callable[[], None]], None] = _in_thread, llm: Callable | None = None,
                 mailer: Callable[[list[str], str, str], bool] | None = None,
                 emails: Callable[[Client], dict[str, str | None]] | None = None) -> None:
        self._sb = sb
        self.store = CommunicationStore(sb)
        self.incidents = IncidentStore(sb)
        self._now, self._spawn, self._llm = now, spawn, llm
        if mailer is None:
            from services.notify import send_mail as mailer
        if emails is None:
            from routers.admin import _emails_by_id as emails
        self._mail, self._emails = mailer, emails

    # --- people ----------------------------------------------------------------------
    def _people(self) -> list[dict]:
        """Everyone who can sign in."""
        rows = [r for r in self._sb.table("user_roles").select("*").execute().data or [] if not r.get("disabled_at")]
        emails = self._emails(self._sb) if rows else {}
        return [{**r, "email": emails.get(r["user_id"])} for r in rows]

    def _namer(self) -> Callable[[str | None], str]:
        """Emails as the names people chose. Addresses don't belong in a record others read."""
        names = {p["email"]: p.get("display_name") for p in self._people() if p["email"]}

        def name(value: str | None) -> str:
            if not value or value == "system" or value.startswith("user:"):
                return "AegisFlow" if value == "system" else "Someone"
            return names.get(value) or value.split("@")[0]

        return name

    def email_readers(self) -> list[str]:
        rows = self._sb.table("user_roles").select("*").eq("status_emails", True).execute().data or []
        ids = [r["user_id"] for r in rows if not r.get("disabled_at")]
        emails = self._emails(self._sb) if ids else {}
        return [emails[i] for i in ids if emails.get(i)]

    def _only_owner(self, incident: dict, user_id: str) -> None:
        owner = current_owner(self.incidents, incident)
        if owner and owner != user_id:
            raise NotOwnerError(incident.get("assigned_to_email"))

    # --- what the incident page shows ----------------------------------------------------
    def for_incident(self, incident_id: str) -> dict:
        from services.notify import mail_configured

        incident = self.incidents.get_incident(incident_id)
        postmortem = self.store.postmortem(incident_id)
        return {
            "postmortem": {**postmortem, "missing": missing_sections(postmortem)} if postmortem else None,
            "updates": self.store.updates(incident_id), "items": self.store.items(incident_id),
            "services": services_of(incident),
            "email_readers": len(self.email_readers()) if mail_configured() else 0,
        }

    # --- status updates ------------------------------------------------------------------
    def _can_update(self, incident: dict, state: str, service_ids: list[str]) -> None:
        status = incident["status"]
        if status == IncidentStatus.OPEN.value:
            raise CommunicationRefused("Pick the incident up before telling people about it")
        if state == "resolved" and status not in FINISHED:
            raise CommunicationRefused("Move the incident to Review before saying it is resolved")
        if state != "resolved" and status == IncidentStatus.CLOSED.value:
            raise CommunicationRefused("This incident is closed, so an update can only say it is resolved")
        if not service_ids or not set(service_ids) <= set(services_of(incident)):
            raise CommunicationRefused("Choose at least one of the incident's services")

    def draft_update(self, incident_id: str, state: str, service_ids: list[str], *, user_id: str) -> dict:
        incident = self.incidents.get_incident(incident_id)
        self._only_owner(incident, user_id)
        self._can_update(incident, state, service_ids)
        return draft_update(incident, service_ids, state, self.incidents.get_timeline(incident_id),
                            self.store.updates(incident_id), self._namer(), self._llm)

    def publish_update(self, incident_id: str, *, state: str, body: str, service_ids: list[str], ai_drafted: bool,
                       user_id: str, email: str | None, actor: str) -> dict:
        incident = self.incidents.get_incident(incident_id)
        self._only_owner(incident, user_id)
        self._can_update(incident, state, service_ids)
        latest = next(iter(self.store.updates(incident_id)), None)
        if latest and (latest["state"], latest["body"], sorted(latest["service_ids"])) == (state, body, sorted(service_ids)):
            raise CommunicationRefused("This update is already on the status page")  # a second click
        update = self.store.add_update({
            "incident_id": incident_id, "state": state, "body": body, "service_ids": service_ids,
            "ai_drafted": ai_drafted, "published_at": self._now().isoformat(), "published_by": user_id,
            "published_by_email": email})
        self.incidents.append_event(incident_id, E.UPDATE_PUBLISHED, {
            "update_id": update["id"], "state": state, "body": body, "service_ids": service_ids,
            "ai_drafted": ai_drafted}, actor=actor)
        self._spawn(lambda: self._email_update(update))
        return update

    def _email_update(self, update: dict) -> None:
        from services.escalation import dashboard_url

        try:
            readers = self.email_readers()
            if readers:
                names = ", ".join(update["service_ids"])
                self._mail(readers, f"[AegisFlow] {names}: {STATES[update['state']]}", (
                    f"{STATES[update['state']]}: {names}\n\n{update['body']}\n\nStatus page: {dashboard_url()}/status\n\n"
                    f"You get this because you asked for status updates. Turn them off in Settings:\n"
                    f"{dashboard_url()}/settings/notifications\n\n— AegisFlow"))
        except Exception:
            logger.exception("communication: couldn't email an update")

    # --- the status page ------------------------------------------------------------------
    def status_page(self, services: list[dict] | None) -> dict:
        """What everyone who can sign in may see: never alert text, logs or the
        AI's analysis. ``services``: the service map, None when it can't be read."""
        now = self._now()
        updates: dict[str, list[dict]] = {}
        for u in self.store.updates_since((now - timedelta(days=CURRENT_DAYS)).isoformat()):
            updates.setdefault(u["incident_id"], []).append(u)
        current, recent, trouble = [], [], {}
        for incident in self.incidents.get_many(list(updates)):
            mine = updates[incident["id"]]  # newest first
            over = mine[0]["state"] == "resolved" or incident["status"] == IncidentStatus.CLOSED.value
            entry = {"incident_id": incident["id"], "ref": incident_ref(incident), "service_ids": mine[0]["service_ids"],
                     "state": "resolved" if over else mine[0]["state"], "started_at": incident["created_at"],
                     "updates": [{k: u[k] for k in ("id", "state", "body", "published_at")} for u in mine]}
            if not over:
                current.append(entry)
                for s in entry["service_ids"]:
                    trouble.setdefault(s, incident["id"])
            elif _time(mine[0]["published_at"]) >= now - timedelta(days=HISTORY_DAYS):
                recent.append(entry)
        until = {}
        for w in AlertStore(self._sb).list_windows():
            if _time(w["starts_at"]) <= now < _time(w["ends_at"]):
                until[w["service_id"]] = max(until.get(w["service_id"], ""), w["ends_at"])
        known = {s["id"]: s.get("name") or s["id"] for s in services or []}
        rows = [{"id": s, "name": known.get(s, s),
                 "status": "problem" if s in trouble else "maintenance" if s in until else "working",
                 "incident_id": trouble.get(s), "until": until.get(s) if s not in trouble else None}
                for s in dict.fromkeys([*known, *trouble, *until])]
        order = {"problem": 0, "maintenance": 1, "working": 2}
        rows.sort(key=lambda r: (order[r["status"]], r["name"].lower()))

        def newest(e: dict) -> str:
            return e["updates"][0]["published_at"]

        return {"services": rows, "services_known": services is not None,
                "current": sorted(current, key=newest, reverse=True), "recent": sorted(recent, key=newest, reverse=True)}

    # --- the postmortem -------------------------------------------------------------------
    def _editable(self, incident: dict) -> dict | None:
        if incident["status"] not in FINISHED:
            raise CommunicationRefused("The postmortem is written once the incident is in Review")
        return self.store.postmortem(incident["id"])

    def draft_postmortem(self, incident_id: str, version: int, *, actor: str) -> dict:
        """Write, or write again, the draft. ``version``: the one it replaces (0: none)."""
        incident = self.incidents.get_incident(incident_id)
        current = self._editable(incident)
        if current and current["status"] == "published":
            raise CommunicationRefused("This postmortem is already published")
        draft = draft_postmortem(incident, services_of(incident), self.incidents.get_timeline(incident_id),
                                 self._namer(), self._llm)
        saved = self.store.save_postmortem(incident_id, draft, actor, version)
        self.incidents.append_event(incident_id, E.POSTMORTEM_DRAFTED, {"model": draft["drafted_by_model"]}, actor=actor)
        return saved

    def save_postmortem(self, incident_id: str, sections: dict, version: int, *, user_id: str, actor: str) -> dict:
        """Save a draft, or correct a published one (only its incident's owner)."""
        incident = self.incidents.get_incident(incident_id)
        current = self._editable(incident)
        published = bool(current and current["status"] == "published")
        if published:
            self._only_owner(incident, user_id)
            self._complete(sections)
        if current and version == current["version"] and all(current.get(k) == sections[k] for k in SECTIONS):
            return current
        saved = self.store.save_postmortem(incident_id, sections, actor, version)
        changed = [k for k in SECTIONS if not current or current.get(k) != sections[k]]
        self.incidents.append_event(incident_id, E.POSTMORTEM_CORRECTED if published else E.POSTMORTEM_SAVED,
                                    {"changed": changed, **({"before": {k: current[k] for k in changed}} if published else {})},
                                    actor=actor)
        if published:
            self.incidents.record_resolution(incident_id, sections["root_cause"], sections["fix"], actor)
        return saved

    def _complete(self, sections: dict) -> None:
        missing = missing_sections(sections)
        if missing:
            raise CommunicationRefused(f"Write {', '.join(missing[:-1]) + ' and ' if missing[1:] else ''}{missing[-1]} first")

    def publish_postmortem(self, incident_id: str, version: int, *, user_id: str, actor: str) -> dict:
        incident = self.incidents.get_incident(incident_id)
        self._only_owner(incident, user_id)
        current = self._editable(incident)
        if current is None:
            raise CommunicationRefused("Write the postmortem first")
        if current["status"] == "published":
            return current  # a second click
        self._complete(current)
        # The cause and fix first: if publishing then fails, it can simply be tried again.
        self.incidents.record_resolution(incident_id, current["root_cause"], current["fix"], actor)
        saved = self.store.save_postmortem(incident_id, {
            "status": "published", "published_at": self._now().isoformat(), "published_by": actor}, actor, version)
        self.incidents.append_event(incident_id, E.POSTMORTEM_PUBLISHED, {}, actor=actor)
        return saved

    # --- action items ----------------------------------------------------------------------
    def _new_owner(self, owner_id: str) -> str | None:
        if not self.incidents.is_active_responder(owner_id):
            raise CommunicationRefused("Choose an active responder to own it")
        return self._emails(self._sb).get(owner_id)

    def add_item(self, incident_id: str, *, title: str, owner_id: str, due_on: str, user_id: str, actor: str) -> dict:
        incident = self.incidents.get_incident(incident_id)
        email = self._new_owner(owner_id)
        item = self.store.add_item({"incident_id": incident_id, "title": title, "owner_id": owner_id,
                                    "owner_email": email, "due_on": due_on}, actor)
        self.incidents.append_event(incident_id, E.ACTION_ITEM_ADDED,
                                    {"item_id": item["id"], "title": title, "owner": email, "due_on": due_on}, actor=actor)
        if owner_id != user_id:
            self._tell_owner(item, incident, "Action item for you")
        return item

    def update_item(self, item_id: str, changes: dict, *, user_id: str, actor: str) -> dict:
        current = self.store.item(item_id)
        changes = {k: v for k, v in changes.items() if v is not None and current.get(k) != v}
        if not changes:
            return current
        incident = self.incidents.get_incident(current["incident_id"])
        extra: dict = {}
        if "owner_id" in changes:
            extra["owner_email"] = self._new_owner(changes["owner_id"])
        if changes.keys() & {"owner_id", "due_on"}:
            extra["overdue_notified_at"] = None  # tell them again if it runs late
        if "status" in changes:
            extra["done_at"] = self._now().isoformat() if changes["status"] == "done" else None
        item = self.store.update_item(item_id, {**changes, **extra}, actor)
        said = {k: v for k, v in changes.items() if k != "owner_id"}
        if "owner_id" in changes:
            said["owner"] = item["owner_email"]
        self.incidents.append_event(incident["id"], E.ACTION_ITEM_UPDATED,
                                    {"item_id": item_id, "title": item["title"], "changes": said}, actor=actor)
        if "owner_id" in changes and changes["owner_id"] != user_id:
            self._tell_owner(item, incident, "Action item for you")
        return item

    def remove_item(self, item_id: str, *, actor: str) -> None:
        item = self.store.item(item_id)
        self.store.remove_item(item_id)
        self.incidents.append_event(item["incident_id"], E.ACTION_ITEM_REMOVED, {
            "item_id": item_id, "title": item["title"], "owner": item.get("owner_email"), "due_on": item["due_on"]}, actor=actor)

    def all_items(self) -> list[dict]:
        items = self.store.all_items()
        incidents = {i["id"]: i for i in self.incidents.get_many([i["incident_id"] for i in items])}
        return [{**i, "incident_ref": incident_ref(incidents[i["incident_id"]]),
                 "service_id": incidents[i["incident_id"]]["service_id"]} for i in items if i["incident_id"] in incidents]

    # --- telling people -----------------------------------------------------------------------
    def _notify(self, user_id: str, incident_id: str, kind: str, title: str, body: str) -> None:
        OncallStore(self._sb).add_notifications([
            {"user_id": user_id, "incident_id": incident_id, "kind": kind, "title": title, "body": body[:300]}])

    def _tell_owner(self, item: dict, incident: dict, what: str) -> None:
        """The bell and an email. Failing to tell them must not undo the change."""
        from services.escalation import dashboard_url

        ref, due = incident_ref(incident) or "an incident", date.fromisoformat(item["due_on"])
        when = f"{due.day} {due:%b %Y}"
        try:
            self._notify(item["owner_id"], incident["id"], "action_item", f"{what}: {item['title']}",
                         f"From {ref}. Due {when}.")
        except Exception:
            logger.exception("communication: couldn't add a notification")
        if item.get("owner_email"):
            self._spawn(lambda: self._mail([item["owner_email"]], f"[AegisFlow] {what} ({ref})", (
                f"{what}: {item['title']}\n\nFrom {ref}. Due {when}.\n\n"
                f"{dashboard_url()}/incidents/{incident['id']}#postmortem-actions\n\n— AegisFlow")))

    # --- one pass of the background loop --------------------------------------------------------
    def tick(self) -> None:
        for step in (self._remind, self._overdue):
            try:
                step()
            except Exception as exc:
                from database.knowledge_store import not_migrated

                if not_migrated(exc):
                    raise
                logger.exception("communication: a check failed")

    def _remind(self) -> None:
        now = self._now()
        since = (now - REMIND_WITHIN).isoformat()
        moves: dict[str, dict] = {}  # each incident's latest status change
        for e in (self._sb.table("audit_events").select("incident_id,payload,occurred_at")
                  .eq("event_type", E.STATUS_CHANGED.value).gte("occurred_at", since)
                  .order("occurred_at", desc=True).execute().data or []):
            moves.setdefault(e["incident_id"], e)
        last: dict[str, dict] = {}
        for u in self.store.updates_since(since):
            last.setdefault(u["incident_id"], u)
        for incident in self.incidents.get_many([*moves, *last]):
            owner = current_owner(self.incidents, incident) if incident.get("severity") in SERIOUS else None
            if not owner:
                continue
            move, update = moves.get(incident["id"]), last.get(incident["id"])
            moved = move["occurred_at"] if move and (move["payload"] or {}).get("to") == incident["status"] else None
            said = update["published_at"] if update else None
            told_since = bool(said and moved and _time(said) >= _time(moved))
            ref = incident_ref(incident) or "your incident"
            if incident["status"] == IncidentStatus.MITIGATING.value:
                if moved and not told_since:
                    self._remind_once(incident, owner, "picked_up", moved, f"Tell people about {ref}",
                                      "Publish a first update, so people know someone is working on it.")
                newest = max((x for x in (moved, said) if x), key=_time, default=None)
                if newest and now - _time(newest) >= QUIET_AFTER:
                    self._remind_once(incident, owner, "quiet", newest, f"{ref} has had no update for 30 minutes",
                                      "Say what is happening now, even if little has changed.")
            elif incident["status"] == IncidentStatus.RESOLVED.value and moved and not (update and update["state"] == "resolved"):
                self._remind_once(incident, owner, "review", moved, f"{ref} is in Review: tell people it's fixed",
                                  "Then write the postmortem: the incident can't be closed without it.")

    def _remind_once(self, incident: dict, owner: str, kind: str, anchor: str, title: str, body: str) -> None:
        if self.store.claim_reminder(incident["id"], kind, anchor):
            self._notify(owner, incident["id"], "update_reminder", title, body)

    def _overdue(self) -> None:
        now = self._now()
        # A day ahead of UTC is enough for every time zone; the owner's own decides.
        due = self.store.maybe_overdue((now.date() + timedelta(days=1)).isoformat())
        if not due:
            return
        zones = {p["user_id"]: p.get("time_zone") for p in self._people()}
        incidents = {i["id"]: i for i in self.incidents.get_many([i["incident_id"] for i in due])}
        for item in due:
            late = date.fromisoformat(item["due_on"]) < _today(zones.get(item["owner_id"]), now)
            if (late and item["owner_id"] in zones and item["incident_id"] in incidents
                    and self.store.claim_overdue(item["id"])):
                self._tell_owner(item, incidents[item["incident_id"]], "Overdue action item")


def run_forever(make: Callable[[], CommunicationService], stop: threading.Event) -> None:
    """The background loop: reminders and overdue action items. Until the
    phase 12 migration is applied it says so once and looks every 5 minutes."""
    from database.knowledge_store import not_migrated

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
            if not_migrated(exc):
                if not warned:
                    logger.warning("status updates are waiting for supabase/migrations/%s", MIGRATION)
                wait, warned = 300.0, True
            else:
                logger.exception("communication: a pass failed")
