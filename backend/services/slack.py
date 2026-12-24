"""
backend/services/slack.py
=========================
Slack (FR-22, FR-23): pages go to the paged person as a direct message and to
one shared incidents channel, with buttons to pick the incident up, move it to
Review, or open it in AegisFlow. Every message is updated when the incident
changes, from Slack or from the dashboard. Requests to roll back or restart a service (FR-19) come
the same way, with buttons to approve or reject them.

Slack reaches AegisFlow through **Socket Mode**: the backend opens a
connection out to Slack, so it works on a PC with no public address. Configure
in backend/.env (setup and the app manifest: docs/notifications.md):

    SLACK_BOT_TOKEN   xoxb-...  the app's bot token (posts and updates messages)
    SLACK_APP_TOKEN   xapp-...  an app-level token with connections:write (Socket Mode)
    SLACK_CHANNEL     the incidents channel's id, e.g. C0123ABCD (invite the app to it)
    SLACK_LOOP=off    don't connect for buttons (e.g. a second copy of the backend)

People are matched by email: a Slack member whose email is the one they sign
in to AegisFlow with. Only active responders can use the
buttons; what they do is on the incident's timeline as theirs, "from Slack".
Without the tokens nothing is sent to Slack and the rest works as before.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from collections.abc import Callable
from datetime import datetime

import httpx
from supabase import Client

from database.incident_store import (
    ConcurrentUpdateError,
    DuplicateActiveIncidentError,
    IncidentNotFoundError,
    IncidentStore,
)
from models.incident import IncidentStatus, InvalidTransitionError, incident_ref

logger = logging.getLogger("aegisflow")

SLACK_API = "https://slack.com/api"
PICK_UP, REVIEW, OPEN = "aegis_pick_up", "aegis_review", "aegis_open"
APPROVE, REJECT = "aegis_approve", "aegis_reject"


class SlackError(RuntimeError):
    """Slack answered ``ok: false``; ``code`` is its error, e.g. ``channel_not_found``."""

    def __init__(self, method: str, code: str) -> None:
        super().__init__(f"Slack {method}: {code}")
        self.code = code


def slack_configured() -> bool:
    return bool(os.environ.get("SLACK_BOT_TOKEN", "").strip())


def socket_configured() -> bool:
    return slack_configured() and bool(os.environ.get("SLACK_APP_TOKEN", "").strip())


def slack_channel() -> str | None:
    return os.environ.get("SLACK_CHANNEL", "").strip() or None


def dashboard_url() -> str:
    return os.environ.get("DASHBOARD_URL", "http://localhost:3000").rstrip("/")


class SlackApi:
    """A thin client for Slack's Web API (form-encoded POSTs)."""

    def __init__(self, token: str, transport: httpx.BaseTransport | None = None) -> None:
        self._token = token
        self._transport = transport

    def call(self, method: str, **params) -> dict:
        data = {k: json.dumps(v) if isinstance(v, (dict, list)) else str(v) for k, v in params.items()
                if v is not None}
        with httpx.Client(timeout=15, transport=self._transport) as client:
            response = client.post(f"{SLACK_API}/{method}", data=data,
                                   headers={"Authorization": f"Bearer {self._token}"})
        body = response.json()
        if not body.get("ok"):
            raise SlackError(method, str(body.get("error") or response.status_code))
        return body

    def respond(self, response_url: str, payload: dict) -> None:
        """Reply through an interaction's response_url (only the clicker sees it)."""
        with httpx.Client(timeout=15, transport=self._transport) as client:
            client.post(response_url, json=payload)


def default_api() -> SlackApi | None:
    token = os.environ.get("SLACK_BOT_TOKEN", "").strip()
    return SlackApi(token) if token else None


# --- the message --------------------------------------------------------------

def _escape(text: str) -> str:
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _when(iso: str | None) -> str:
    """Slack shows <!date^...> in each reader's own time zone."""
    if not iso:
        return "just now"
    try:
        moment = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return str(iso)
    return f"<!date^{int(moment.timestamp())}^{{date_short_pretty}} at {{time}}|{moment:%d %b %Y %H:%M} UTC>"


def _status_line(incident: dict) -> str:
    status = incident.get("status")
    who = incident.get("assigned_to_email")
    if status == IncidentStatus.OPEN.value:
        return "*Open*: nobody has picked it up yet"
    if status == IncidentStatus.MITIGATING.value:
        return f"*Mitigating*: {_escape(who)} is on it" if who else "*Mitigating*"
    if status == IncidentStatus.RESOLVED.value:
        return "*Review*: the fix is in, waiting to be checked and closed"
    if status == IncidentStatus.CLOSED.value:
        return "*Closed*"
    return f"*{_escape(str(status))}*"


def incident_message(incident: dict, note: str | None = None) -> tuple[str, list[dict]]:
    """(fallback text, blocks) for an incident, with the buttons that fit its status."""
    severity = incident.get("severity") or "Unrated"
    service = incident.get("service_id") or "a service"
    summary = _escape(" ".join(str(incident.get("alert") or "").split())[:300])
    link = f"{dashboard_url()}/incidents/{incident['id']}"
    ref = incident_ref(incident)
    lead = f"{ref}: " if ref else ""
    text = f"{lead}{severity} incident on {service}: {_status_line(incident).replace('*', '')}"
    blocks: list[dict] = [
        {"type": "section", "text": {"type": "mrkdwn",
                                     "text": f"{('*' + ref + '* · ') if ref else ''}*{_escape(severity)}* incident on "
                                             f"`{_escape(service)}`\n{summary}"}},
        {"type": "context", "elements": [{"type": "mrkdwn", "text": f"{_status_line(incident)} · opened "
                                                                    f"{_when(incident.get('created_at'))}"}]},
    ]
    if note:
        blocks.append({"type": "context", "elements": [{"type": "mrkdwn", "text": _escape(note)}]})
    buttons: list[dict] = []
    status = incident.get("status")
    if status == IncidentStatus.OPEN.value:
        buttons.append({"type": "button", "action_id": PICK_UP, "value": incident["id"], "style": "primary",
                        "text": {"type": "plain_text", "text": "Pick up"}})
    if status == IncidentStatus.MITIGATING.value:
        buttons.append({"type": "button", "action_id": REVIEW, "value": incident["id"],
                        "text": {"type": "plain_text", "text": "Move to Review"}})
    buttons.append({"type": "button", "action_id": OPEN, "value": incident["id"], "url": link,
                    "text": {"type": "plain_text", "text": "Open in AegisFlow"}})
    blocks.append({"type": "actions", "elements": buttons})
    return text, blocks


def approval_message(request: dict, incident: dict) -> tuple[str, list[dict]]:
    """(fallback text, blocks) for a request to roll back or restart a service.
    The buttons are there only while it waits for an answer."""
    from services.actions import headline

    what, ref = headline(request), incident_ref(incident) or "an incident"
    pending = request["status"] == "pending"
    who = _escape(request.get("decided_by_email") or "another responder")
    result = _escape(" ".join(str(request.get("result") or "").split())[:300])
    checked = {"cleared": "The runbook's checks no longer find the problem.",
               "still_there": "The runbook's checks still find the problem."}.get(
        (request.get("follow_up") or {}).get("outcome"), "")
    line = {
        "pending": f"*Waiting for approval*, until {_when(request.get('expires_at'))}",
        "running": f"*Running*: approved by {who}",
        "succeeded": f"*Done*: approved by {who}. {result} {checked}".rstrip(),
        "failed": f"*Failed*: approved by {who}. {result}",
        "unknown": f"*Check the service*: approved by {who}. {result}",
        "rejected": f"*Rejected* by {who}. {_escape(request.get('decision_note') or '')}".rstrip(),
        "cancelled": f"*Cancelled*. {_escape(request.get('decision_note') or '')}".rstrip(),
        "expired": "*Ran out of time*: nobody approved it",
    }[request["status"]]
    test = " ".join(str((request.get("test_run") or {}).get("message") or "").split())[:300]
    blocks: list[dict] = [
        {"type": "section", "text": {"type": "mrkdwn", "text": (
            f"*{_escape(what)}?*\n{ref} · asked by {_escape(request.get('requested_by_email') or 'a responder')}\n"
            f"Reason: {_escape(' '.join(request['reason'].split()))}")}},
        {"type": "context", "elements": [{"type": "mrkdwn", "text": line}]},
    ]
    buttons: list[dict] = []
    if pending:
        if test:
            blocks.append({"type": "context", "elements": [{"type": "mrkdwn", "text": f"Test run: {_escape(test)}"}]})
        buttons = [
            {"type": "button", "action_id": APPROVE, "value": request["id"], "style": "primary",
             "text": {"type": "plain_text", "text": "Approve"},
             "confirm": {"title": {"type": "plain_text", "text": "Approve and run it?"},
                         "text": {"type": "plain_text", "text": f"{what}. It starts straight away."[:300]},
                         "confirm": {"type": "plain_text", "text": "Approve"},
                         "deny": {"type": "plain_text", "text": "Not yet"}}},
            {"type": "button", "action_id": REJECT, "value": request["id"], "style": "danger",
             "text": {"type": "plain_text", "text": "Reject"}},
        ]
    buttons.append({"type": "button", "action_id": OPEN, "value": incident["id"],
                    "url": f"{dashboard_url()}/incidents/{incident['id']}",
                    "text": {"type": "plain_text", "text": "Open in AegisFlow"}})
    blocks.append({"type": "actions", "elements": buttons})
    return f"{ref}: {'approval needed: ' if pending else ''}{what}", blocks


# --- sending pages and keeping messages current ---------------------------------

class SlackNotifier:
    def __init__(self, sb: Client, api: SlackApi, channel: str | None = None) -> None:
        self._sb = sb
        self.api = api
        self.channel = channel
        self.incidents = IncidentStore(sb)

    def slack_id(self, person: dict) -> str | None:
        """The person's Slack member id: remembered, or found by their email."""
        if person.get("slack_user_id"):
            return person["slack_user_id"]
        if not person.get("email"):
            return None
        try:
            found = self.api.call("users.lookupByEmail", email=person["email"])["user"]["id"]
        except SlackError as exc:
            if exc.code != "users_not_found":
                logger.warning("slack: couldn't look a person up", extra={"reason": exc.code})
            return None
        self._sb.table("user_roles").update({"slack_user_id": found}).eq("user_id", person["user_id"]).execute()
        person["slack_user_id"] = found
        return found

    def page(self, incident: dict, people: list[dict], note: str) -> int:
        """A direct message to each paged person who is on Slack, and the
        incidents channel's message posted or updated. Returns how many people
        got a direct message."""
        text, blocks = incident_message(incident, note)
        sent = 0
        for person in people:
            slack_id = self.slack_id(person)
            if not slack_id:
                continue
            try:
                dm = self.api.call("conversations.open", users=slack_id)["channel"]["id"]
                posted = self.api.call("chat.postMessage", channel=dm, text=text, blocks=blocks)
                self._remember(incident["id"], "dm", posted["channel"], posted["ts"], person["user_id"])
                sent += 1
            except SlackError as exc:
                logger.warning("slack: direct message not sent", extra={"reason": exc.code})
        if self.channel:
            try:
                existing = self._messages(incident["id"], kind="channel")
                if existing:
                    self.api.call("chat.update", channel=existing[0]["channel"], ts=existing[0]["ts"], text=text,
                                  blocks=blocks)
                else:
                    posted = self.api.call("chat.postMessage", channel=self.channel, text=text, blocks=blocks)
                    self._remember(incident["id"], "channel", posted["channel"], posted["ts"], None)
            except SlackError as exc:
                logger.warning("slack: channel message not sent", extra={"reason": exc.code})
        return sent

    def refresh(self, incident_id: str, note: str | None = None) -> int:
        """Bring every message about the incident up to date. Returns how many were updated."""
        messages = self._messages(incident_id)
        if not messages:
            return 0
        try:
            incident = self.incidents.get_incident(incident_id)
        except IncidentNotFoundError:
            return 0
        text, blocks = incident_message(incident, note)
        updated = 0
        for m in messages:
            try:
                self.api.call("chat.update", channel=m["channel"], ts=m["ts"], text=text, blocks=blocks)
                updated += 1
            except SlackError as exc:
                logger.warning("slack: message not updated", extra={"reason": exc.code})
        return updated

    def ask_approval(self, request: dict, incident: dict, people: list[dict]) -> list[dict]:
        """Ask in the incidents channel, and each of ``people`` directly.
        Returns the messages (``channel``, ``ts``, and ``user_id`` for a direct one)."""
        text, blocks = approval_message(request, incident)
        sent = []
        for person in [None, *people]:
            try:
                if person is None:
                    channel = self.channel
                else:
                    slack_id = self.slack_id(person)
                    channel = self.api.call("conversations.open", users=slack_id)["channel"]["id"] if slack_id else None
                if channel:
                    posted = self.api.call("chat.postMessage", channel=channel, text=text, blocks=blocks)
                    sent.append({"channel": posted["channel"], "ts": posted["ts"],
                                 "user_id": person["user_id"] if person else None})
            except (SlackError, httpx.HTTPError) as exc:
                logger.warning("slack: approval not asked for", extra={"reason": getattr(exc, "code", type(exc).__name__)})
        return sent

    def update_approval(self, request: dict, incident: dict) -> None:
        text, blocks = approval_message(request, incident)
        for m in request.get("slack_messages") or []:
            try:
                self.api.call("chat.update", channel=m["channel"], ts=m["ts"], text=text, blocks=blocks)
            except (SlackError, httpx.HTTPError) as exc:
                logger.warning("slack: message not updated", extra={"reason": getattr(exc, "code", type(exc).__name__)})

    def confirm_link(self, slack_id: str) -> bool:
        """A direct message saying the link worked (and proving DMs reach them)."""
        try:
            dm = self.api.call("conversations.open", users=slack_id)["channel"]["id"]
            self.api.call("chat.postMessage", channel=dm,
                          text="You're linked to AegisFlow. When you're paged, the incident will appear here with "
                               "Pick up and Move to Review buttons.")
            return True
        except SlackError as exc:
            logger.warning("slack: link confirmation not sent", extra={"reason": exc.code})
            return False

    def post_test(self) -> str:
        """A test message to the incidents channel; returns the channel id."""
        if not self.channel:
            raise SlackError("chat.postMessage", "no_channel_set")
        posted = self.api.call("chat.postMessage", channel=self.channel,
                               text="AegisFlow is connected. Paged incidents will appear in this channel.")
        return posted["channel"]

    def _messages(self, incident_id: str, kind: str | None = None) -> list[dict]:
        q = self._sb.table("slack_messages").select("*").eq("incident_id", incident_id)
        if kind:
            q = q.eq("kind", kind)
        return q.execute().data or []

    def _remember(self, incident_id: str, kind: str, channel: str, ts: str, user_id: str | None) -> None:
        self._sb.table("slack_messages").insert({"incident_id": incident_id, "kind": kind, "user_id": user_id,
                                                 "channel": channel, "ts": ts}).execute()


# The running backend's notifier, set at startup when Slack is configured.
_active: SlackNotifier | None = None


def activate(notifier: SlackNotifier | None) -> None:
    global _active
    _active = notifier


def active() -> SlackNotifier | None:
    return _active


def refresh_later(incident_id: str) -> None:
    """Update the incident's Slack messages in the background (a dashboard
    change shouldn't wait for Slack). Does nothing when Slack isn't running."""
    notifier = _active
    if notifier is None:
        return

    def work() -> None:
        try:
            notifier.refresh(incident_id)
        except Exception:
            logger.exception("slack: refresh failed")

    threading.Thread(target=work, name="slack-refresh", daemon=True).start()


# --- buttons ------------------------------------------------------------------------

_TARGETS = {PICK_UP: IncidentStatus.MITIGATING, REVIEW: IncidentStatus.RESOLVED}
NOT_LINKED = ("I couldn't match your Slack account to an AegisFlow account. Your Slack email must be the one you "
              "sign in to AegisFlow with.")


class SlackActions:
    """What Slack's buttons do. ``handle`` returns the reply only the clicker sees."""

    def __init__(self, sb: Client, notifier: SlackNotifier, wake: Callable[[], None] = lambda: None,
                 emails: Callable[[Client], dict[str, str | None]] | None = None, approvals=None) -> None:
        self._sb = sb
        self.notifier = notifier
        self._approvals = approvals  # an ActionService, made when first needed
        self.store = IncidentStore(sb)
        self._wake = wake
        if emails is None:
            from routers.admin import _emails_by_id  # the auth users' addresses
            emails = _emails_by_id
        self._emails = emails

    def person_for(self, slack_user_id: str) -> dict | None:
        rows = self._sb.table("user_roles").select("*").eq("slack_user_id", slack_user_id).execute().data
        if not rows:
            try:
                email = (self.notifier.api.call("users.info", user=slack_user_id)["user"].get("profile") or {}).get(
                    "email")
            except SlackError as exc:
                logger.warning("slack: couldn't read the clicker's profile", extra={"reason": exc.code})
                return None
            if not email:
                return None
            matches = [uid for uid, addr in self._emails(self._sb).items() if (addr or "").lower() == email.lower()]
            if not matches:
                return None
            rows = self._sb.table("user_roles").select("*").eq("user_id", matches[0]).execute().data
            if not rows:
                return None
            self._sb.table("user_roles").update({"slack_user_id": slack_user_id}).eq(
                "user_id", matches[0]).execute()
            rows[0]["email"] = email
        row = rows[0]
        email = row.get("email") or self._emails(self._sb).get(row["user_id"])
        return {"user_id": row["user_id"], "email": email, "role": row.get("role"),
                "active": not row.get("disabled_at")}

    def handle(self, payload: dict) -> str | None:
        if payload.get("type") != "block_actions" or not payload.get("actions"):
            return None
        action = payload["actions"][0]
        button = action.get("action_id")
        target = _TARGETS.get(button)
        if target is None and button not in (APPROVE, REJECT):  # "Open in AegisFlow" is a link; nothing to do here
            return None
        incident_id = str(action.get("value") or "")
        person = self.person_for(str((payload.get("user") or {}).get("id") or ""))
        if person is None:
            return NOT_LINKED
        if not person["active"]:
            return "Your AegisFlow account is switched off."
        if person["role"] != "responder":
            return "Only responders work on incidents. You can still open it in AegisFlow."
        if button in (APPROVE, REJECT):
            return self._decide(button == APPROVE, incident_id, person)
        from services.incident_actions import NotOwnerError, change_status

        actor = person["email"] or f"user:{person['user_id']}"
        try:
            change_status(self.store, incident_id, target, user_id=person["user_id"], email=person["email"],
                          actor=actor, note="From Slack")
        except IncidentNotFoundError:
            return "That incident no longer exists."
        except NotOwnerError as exc:
            return f"Nothing changed: {exc.owner or 'another responder'} is working on it. Only they can change it."
        except (InvalidTransitionError, ConcurrentUpdateError, DuplicateActiveIncidentError):
            try:
                now = self.store.get_incident(incident_id)
            except IncidentNotFoundError:
                return "That incident no longer exists."
            self.notifier.refresh(incident_id)
            label = {"open": "Open", "mitigating": "Mitigating", "resolved": "Review", "closed": "Closed"}
            who = f" ({now['assigned_to_email']})" if now.get("assigned_to_email") else ""
            return f"Nothing changed: the incident is already {label.get(now['status'], now['status'])}{who}."
        if target == IncidentStatus.MITIGATING:
            self._wake()  # stop paging now
        self.notifier.refresh(incident_id)
        if target == IncidentStatus.MITIGATING:
            return "You picked it up: it's assigned to you and nobody else will be paged."
        return "Moved to Review. Close it on the dashboard once the fix is checked."

    def _decide(self, approve: bool, request_id: str, person: dict) -> str:
        """Approve or reject a request, under the same rules as on the dashboard."""
        from database.action_store import RequestNotFoundError
        from services.actions import ActionRefused, ActionService, headline

        service = self._approvals or ActionService(self._sb)
        decide = service.approve if approve else service.reject
        try:
            request = decide(request_id, user_id=person["user_id"], email=person["email"],
                             actor=person["email"] or f"user:{person['user_id']}", via="Slack")
        except ActionRefused as exc:
            return str(exc)
        except RequestNotFoundError:
            return "That request no longer exists."
        return f"Approved: {headline(request)}. It has started." if approve else f"Rejected: {headline(request)}."


# --- Socket Mode ---------------------------------------------------------------------

def handle_envelope(send: Callable[[str], None], message: dict, on_interaction: Callable[[dict], None]) -> bool:
    """Acknowledge one Socket Mode message and dispatch it. Returns False when
    Slack asks us to reconnect."""
    if message.get("envelope_id"):
        send(json.dumps({"envelope_id": message["envelope_id"]}))  # within 3 seconds, before any work
    kind = message.get("type")
    if kind == "disconnect":
        return False
    if kind == "interactive" and isinstance(message.get("payload"), dict):
        on_interaction(message["payload"])
    return True


def interaction_handler(actions: SlackActions) -> Callable[[dict], None]:
    """Run each click in its own thread and reply to the clicker."""

    def on_interaction(payload: dict) -> None:
        def work() -> None:
            try:
                reply = actions.handle(payload)
            except Exception:
                logger.exception("slack: button failed")
                reply = "Something went wrong. Try again, or use the dashboard."
            if reply and payload.get("response_url"):
                try:
                    actions.notifier.api.respond(payload["response_url"], {
                        "response_type": "ephemeral", "replace_original": False, "text": reply})
                except Exception:
                    logger.exception("slack: reply failed")

        threading.Thread(target=work, name="slack-action", daemon=True).start()

    return on_interaction


def run_socket_mode(app_token: str, on_interaction: Callable[[dict], None], stop: threading.Event,
                    connect: Callable | None = None, api: SlackApi | None = None) -> None:
    """Stay connected to Slack until ``stop`` is set, reconnecting when Slack
    asks or the connection drops (waiting longer after each failure, up to a minute)."""
    if connect is None:
        from websockets.sync.client import connect
    opener = api or SlackApi(app_token)
    backoff = 0.0
    while not stop.is_set():
        try:
            url = opener.call("apps.connections.open")["url"]
            with connect(url) as ws:
                logger.info("Slack connected (Socket Mode).")
                backoff = 0.0
                while not stop.is_set():
                    try:
                        raw = ws.recv(timeout=1)
                    except TimeoutError:
                        continue
                    if not handle_envelope(ws.send, json.loads(raw), on_interaction):
                        break
        except Exception as exc:  # noqa: BLE001 - keep trying; Slack or the network may be down
            backoff = min(60.0, backoff * 2 or 5.0)
            reason = exc.code if isinstance(exc, SlackError) else type(exc).__name__
            logger.warning("slack: connection lost, retrying", extra={"reason": reason, "retry_in_s": backoff})
            stop.wait(backoff)
