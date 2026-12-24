"""
backend/services/actions.py
============================
Rolling back or restarting a service from an incident, with a person's
approval (module 11: FR-19, FR-24, and approving from Slack for FR-23).
docs/actions.md explains it.

    test run → request → approval → run once → result → the runbook's checks again

Rules
-----
* Only the responder working on the incident can ask, and only for an action an
  administrator allowed for that service. The AI can point to an action; nothing
  it writes can start one.
* "confirm": that responder confirms it. "second": another responder approves it
  within 15 minutes, or it lapses.
* What was tested is what runs. If the running version or the action's settings
  changed while waiting, the request is cancelled and someone has to ask again.
* One action at a time on a service, and each request is sent at most once.
* It never changes the incident's status: a person moves it to Review.
* Every step is on the incident's timeline.
"""

from __future__ import annotations

import logging
import os
import threading
from collections.abc import Callable
from datetime import datetime, timedelta, timezone

from supabase import Client

from database.action_store import ActionStore, RequestNotFoundError
from database.evidence_store import EvidenceStore
from database.incident_store import IncidentStore, is_unique_violation
from database.knowledge_store import KnowledgeStore
from database.oncall_store import OncallStore
from models.incident import AuditEventType as E
from models.incident import IncidentStatus, incident_ref
from services.action_channels import Channels, RunResult

logger = logging.getLogger("aegisflow")

LABELS = {"rollback": "Roll back", "restart": "Restart"}
NOUNS = {"rollback": "rollback", "restart": "restart"}
APPROVAL_MINUTES = 15
#: How long a started action has to report how it went.
RESULT_MINUTES = 20
#: How long to wait before running the runbook's checks again, and before trying
#: once more if the problem still showed: metrics need a few minutes to settle.
CHECK_AFTER = (timedelta(minutes=2), timedelta(minutes=8))
TICK_SECONDS = 10.0
#: Deploys looked at to find what to go back to.
VERSIONS = 50

_wake = threading.Event()


def wake() -> None:
    _wake.set()


class ActionRefused(Exception):
    """Why it can't be done, in words for the person who asked."""


def _iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat()


def _time(value: str) -> datetime:
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def _in_thread(work: Callable[[], None]) -> None:
    threading.Thread(target=work, name="action", daemon=True).start()


def services_of(incident: dict) -> list[str]:
    """The services whose actions an incident offers: its own, those grouped
    into it, and the shared one they point to."""
    cause = incident.get("probable_cause") or {}
    ids = [incident["service_id"], *(incident.get("grouped_services") or []), cause.get("id")]
    return [i for i in dict.fromkeys(ids) if i]


def headline(request: dict) -> str:
    """"Roll back payment-service from v2.5.0 to v2.4.1"."""
    text = f"{LABELS[request['kind']]} {request['service_id']}"
    if request["kind"] == "rollback":
        if request.get("from_version"):
            text += f" from {request['from_version']}"
        text += f" to {request.get('to_version') or 'the version before'}"
    return text


class ActionService:
    """Every outside call is injected, so tests never reach a real tool."""

    def __init__(self, sb: Client, channels: Channels | None = None,
                 now: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
                 spawn: Callable[[Callable[[], None]], None] = _in_thread,
                 slack: Callable[[], object | None] | None = None,
                 mailer: Callable[[list[str], str, str], bool] | None = None,
                 emails: Callable[[Client], dict[str, str | None]] | None = None,
                 checker: Callable[..., dict | None] | None = None) -> None:
        self._sb = sb
        self.store = ActionStore(sb)
        self.incidents = IncidentStore(sb)
        self.channels = channels or Channels()
        self._now = now
        self._spawn = spawn
        if slack is None:
            from services.slack import active as slack
        if mailer is None:
            from services.notify import send_mail as mailer
        if emails is None:
            from routers.admin import _emails_by_id as emails  # the auth users' addresses
        self._slack, self._mail, self._emails = slack, mailer, emails
        self._checker = checker

    # --- people ----------------------------------------------------------------------
    def approvers(self, requester: str) -> list[dict]:
        """Active responders other than whoever asked."""
        rows = self._sb.table("user_roles").select("*").eq("role", "responder").execute().data or []
        rows = [r for r in rows if not r.get("disabled_at") and r["user_id"] != requester]
        if not rows:
            return []
        emails = self._emails(self._sb)
        return [{**r, "email": emails.get(r["user_id"]),
                 "name": r.get("display_name") or emails.get(r["user_id"]) or "Someone"} for r in rows]

    # --- the test run -------------------------------------------------------------------
    def versions(self, service_id: str) -> list[dict]:
        """Versions reported as deployed, newest first, each once: the first is
        running now. ``rolled_back`` marks one that was already rolled back from."""
        bad = self.store.rolled_back_from(service_id)
        out: dict[str, dict] = {}
        for d in EvidenceStore(self._sb).list_deployments(service_id, VERSIONS):
            if d.get("version") and d["version"] not in out:
                out[d["version"]] = {"version": d["version"], "deployed_at": d["deployed_at"],
                                     "rolled_back": d["version"] in bad}
        return list(out.values())

    def _payload(self, action: dict, incident: dict | None, request_id: str, from_version: str | None,
                 to_version: str | None) -> dict:
        return {"request_id": request_id, "action": action["kind"], "service_id": action["service_id"],
                "from_version": from_version, "to_version": to_version,
                "incident": incident_ref(incident) if incident else None}

    def test(self, action: dict, incident: dict | None, to_version: str | None = None,
             request_id: str = "test") -> dict:
        """What would happen, without changing anything:
        ``{"ok", "nothing_to_do", "message", "from_version", "to_version", "tested_at"}``.
        ``nothing_to_do``: the service already runs the version it would go to."""
        already, running, target = False, None, None
        if action["kind"] == "rollback":
            known = self.versions(action["service_id"])
            running = known[0]["version"] if known else None
            target = to_version or next((v["version"] for v in known[1:] if not v["rolled_back"]), None)
        said = self.channels.test(action, self._payload(action, incident, request_id, running, target))
        ok, message = said.ok, said.message
        if action["kind"] == "rollback":
            # The tool knows best what is running; the version to go to stays the one that was asked for.
            running, target = said.from_version or running, target or said.to_version
            if ok and incident is not None:
                if not target:
                    ok, message = False, ("No earlier version is known. Report deploys to AegisFlow (docs/evidence.md), "
                                          "so it knows what to go back to")
                elif said.to_version and said.to_version != target:
                    ok, message = False, f"The tool would go to {said.to_version}, not {target}"
                elif target == running:
                    ok, already = False, True
                    message = f"{action['service_id']} is already running {target}, so there is nothing to roll back"
        else:
            running = said.from_version
        return {"ok": ok, "nothing_to_do": already, "message": message, "from_version": running, "to_version": target,
                "tested_at": _iso(self._now())}

    # --- asking ---------------------------------------------------------------------------
    def _workable(self, incident: dict, action: dict) -> None:
        if incident["status"] != IncidentStatus.MITIGATING.value:
            raise ActionRefused("Actions can only be used while the incident is Mitigating")
        if action["service_id"] not in services_of(incident):
            raise ActionRefused(f"{action['service_id']} isn't part of this incident")
        if not action["enabled"]:
            raise ActionRefused("An administrator has switched this action off")

    def test_on_incident(self, incident_id: str, action_id: str, *, actor: str, to_version: str | None = None) -> dict:
        incident, action = self.incidents.get_incident(incident_id), self.store.get_action(action_id)
        self._workable(incident, action)
        result = self.test(action, incident, to_version)
        self.incidents.append_event(incident_id, E.ACTION_TESTED, {
            "action": action["kind"], "service_id": action["service_id"], "ok": result["ok"],
            "from_version": result["from_version"], "to_version": result["to_version"],
            "nothing_to_do": result["nothing_to_do"], "message": result["message"]}, actor=actor)
        return result

    def request(self, incident_id: str, action_id: str, *, user_id: str, email: str | None, actor: str, reason: str,
                from_version: str | None = None, to_version: str | None = None) -> dict:
        """Ask for an action. ``from_version`` and ``to_version`` are what the
        person saw in the test run: it is tested again here, and refused if
        that has changed. One that only needs confirming starts now."""
        incident, action = self.incidents.get_incident(incident_id), self.store.get_action(action_id)
        self._workable(incident, action)
        if incident.get("assigned_to") != user_id:
            raise ActionRefused("Only the responder working on the incident can ask for an action")
        second = action["approval"] == "second"
        people = self.approvers(user_id) if second else []
        if second and not people:
            raise ActionRefused("This action needs a second responder's approval, and there is no other active responder")
        found = self.test(action, incident, to_version)
        if not found["ok"]:
            raise ActionRefused(found["message"] if found["nothing_to_do"] else
                                f"The test run didn't pass: {found['message']}")
        if action["kind"] == "rollback" and (found["from_version"], found["to_version"]) != (from_version, to_version):
            raise ActionRefused("The running version has changed since your test run. Run the test again")
        now = self._now()
        recommended = self.recommended(incident).get((action["service_id"], action["kind"])) or [None]
        row = {
            "incident_id": incident_id, "action_id": action["id"],
            **{k: action[k] for k in ("service_id", "kind", "channel", "target", "approval")},
            "from_version": found["from_version"], "to_version": found["to_version"], "test_run": found,
            "reason": reason, "runbook_id": (recommended[0] or {}).get("id"), "status": "pending",
            "requested_by": user_id, "requested_by_email": email, "requested_at": _iso(now),
            "expires_at": _iso(now + timedelta(minutes=APPROVAL_MINUTES)),
        }
        try:
            saved = self.store.create_request(row)
        except Exception as exc:
            if is_unique_violation(exc):
                raise ActionRefused(f"Another action on {action['service_id']} is already waiting or running")
            raise
        self._event(saved, E.ACTION_REQUESTED, actor, reason=reason, approval=action["approval"])
        if not second:
            return self._start(saved, user_id, email, actor)
        self._spawn(lambda: self._ask(saved, incident, people))
        return saved

    # --- deciding ---------------------------------------------------------------------------
    def _pending(self, request_id: str) -> dict:
        request = self.store.get_request(request_id)
        if request["status"] == "pending" and _time(request["expires_at"]) <= self._now():
            self._expire(request)
            request = self.store.get_request(request_id)
        if request["status"] != "pending":
            who = f" by {request['decided_by_email']}" if request.get("decided_by_email") else ""
            said = {"rejected": f"was already rejected{who}", "cancelled": "was cancelled",
                    "expired": f"wasn't approved within {APPROVAL_MINUTES} minutes. It has to be asked for again",
                    }.get(request["status"], f"was already approved{who}")
            raise ActionRefused(f"This request {said}")
        return request

    def approve(self, request_id: str, *, user_id: str, email: str | None, actor: str, via: str | None = None) -> dict:
        """Approve and run. The caller checks that this is an active responder."""
        request = self._pending(request_id)
        if request["requested_by"] == user_id:
            raise ActionRefused("You asked for this, so another responder has to approve it")
        incident = self.incidents.get_incident(request["incident_id"])
        if incident["status"] != IncidentStatus.MITIGATING.value:
            self._withdraw(request, "The incident is no longer being worked on")
            raise ActionRefused("Nothing was run: the incident is no longer Mitigating")
        action = self.store.get_action(request["action_id"]) if request.get("action_id") else None
        if not action or not action["enabled"] or any(action[k] != request[k] for k in ("channel", "target", "approval")):
            self._withdraw(request, "An administrator changed the action while it was waiting")
            raise ActionRefused("Nothing was run: an administrator changed this action. It has to be asked for again")
        found = self.test(action, incident, request["to_version"], request["id"])
        if found["nothing_to_do"]:
            self._withdraw(request, found["message"])
            raise ActionRefused(f"Nothing was run: {found['message']}")
        if found["ok"] and found["from_version"] != request["from_version"] and request["kind"] == "rollback":
            self._withdraw(request, f"The running version changed to {found['from_version']} while it was waiting")
            raise ActionRefused("Nothing was run: the running version changed. It has to be asked for again")
        if not found["ok"]:
            raise ActionRefused(f"Nothing was run, because the test run didn't pass this time: {found['message']}. "
                                "You can try again until the request runs out")
        return self._start(request, user_id, email, actor, via)

    def reject(self, request_id: str, *, user_id: str, email: str | None, actor: str, note: str | None = None,
               via: str | None = None) -> dict:
        request = self._pending(request_id)
        if request["requested_by"] == user_id:
            raise ActionRefused("You asked for this: cancel it instead")
        done = self.store.move(request_id, ("pending",), {
            "status": "rejected", "decided_by": user_id, "decided_by_email": email,
            "decided_at": _iso(self._now()), "decision_note": note})
        if not done:
            self._pending(request_id)  # says who was quicker
        self._event(done, E.ACTION_REJECTED, actor, reason=note, via=via)
        self._tell(done, "was rejected", f"By {email or 'another responder'}." + (f" {note}" if note else ""))
        return done

    def cancel(self, request_id: str, *, user_id: str, actor: str) -> dict:
        request = self._pending(request_id)
        if request["requested_by"] != user_id:
            raise ActionRefused("Only the person who asked can cancel it. You can reject it")
        done = self.store.move(request_id, ("pending",), {"status": "cancelled", "decided_at": _iso(self._now())})
        if not done:
            self._pending(request_id)
        self._event(done, E.ACTION_CANCELLED, actor)
        self._spawn(lambda: self._refresh_slack(done["id"]))
        return done

    def _withdraw(self, request: dict, why: str) -> None:
        done = self.store.move(request["id"], ("pending",), {
            "status": "cancelled", "decided_at": _iso(self._now()), "decision_note": why})
        if done:
            self._event(done, E.ACTION_CANCELLED, "system", reason=why)
            self._tell(done, "was cancelled", f"{why}.")

    def _expire(self, request: dict) -> None:
        done = self.store.move(request["id"], ("pending",), {"status": "expired"})
        if done:
            self._event(done, E.ACTION_EXPIRED, "system", minutes=APPROVAL_MINUTES)
            self._tell(done, "ran out of time", f"Nobody approved it within {APPROVAL_MINUTES} minutes.")

    # --- running ------------------------------------------------------------------------------
    def _start(self, request: dict, user_id: str, email: str | None, actor: str, via: str | None = None) -> dict:
        now = self._now()
        started = self.store.move(request["id"], ("pending",), {
            "status": "running", "decided_by": user_id, "decided_by_email": email, "decided_at": _iso(now),
            "started_at": _iso(now), "deadline_at": _iso(now + timedelta(minutes=RESULT_MINUTES))})
        if not started:
            self._pending(request["id"])  # says who was quicker
            raise ActionRefused("This request has already been decided")
        self._event(started, E.ACTION_APPROVED if request["approval"] == "second" else E.ACTION_CONFIRMED, actor, via=via)
        self._spawn(lambda: self._send(started))
        return started

    def _send(self, request: dict) -> None:
        """Ask the tool, once. Whatever goes wrong here, the request ends with an answer."""
        try:
            incident = self.incidents.get_incident(request["incident_id"])
            payload = self._payload(request, incident, request["id"], request.get("from_version"),
                                    request.get("to_version"))
        except Exception:
            logger.exception("action: couldn't be prepared", extra={"request_id": request["id"]})
            self.finish(request["id"], RunResult("failed", "Nothing was sent: AegisFlow couldn't prepare it"))
            return
        try:
            result = self.channels.run(request, payload)
        except Exception:
            logger.exception("action: sending failed", extra={"request_id": request["id"]})
            result = RunResult("unknown", "AegisFlow failed while sending it. It may or may not have happened: "
                                          "check the service")
        if result.status == "running":
            self.store.move(request["id"], ("running",), {
                "result": result.message, "run_id": result.run_id, "run_url": result.run_url})
            self._refresh_slack(request["id"])
        else:
            self.finish(request["id"], result)

    def finish(self, request_id: str, result: RunResult, actor: str = "system") -> dict | None:
        """Record how it went. A result that comes in late still replaces
        "unknown". None when it already had one."""
        now = self._now()
        changes = {"status": result.status, "finished_at": _iso(now), "result": result.message}
        if result.status == "succeeded":
            changes["check_at"] = _iso(now + CHECK_AFTER[0])
        done = self.store.move(request_id, ("running",) if result.status == "unknown" else ("running", "unknown"), changes)
        if not done:
            return None
        self._event(done, E.ACTION_FINISHED, actor, outcome=result.status, message=result.message)
        said = {"succeeded": "is done", "failed": "failed"}.get(result.status, "has no clear result")
        self._tell(done, said, result.message)
        return done

    # --- did it work? ----------------------------------------------------------------------------
    def recommended(self, incident: dict) -> dict[tuple[str, str], list[dict]]:
        """(service, action) → the fitting runbooks that recommend it, best first."""
        from services import knowledge

        out: dict[tuple[str, str], list[dict]] = {}
        try:
            fitting = knowledge.fitting_runbooks(KnowledgeStore(self._sb), incident)
        except Exception:
            logger.warning("actions: couldn't read the runbooks", exc_info=True)
            return out
        for rb in fitting:
            for service_id in services_of(incident):
                if service_id in (rb.get("service_ids") or [incident["service_id"]]):
                    for kind in rb.get("actions") or []:
                        out.setdefault((service_id, kind), []).append(rb)
        return out

    def check_after(self, request: dict) -> dict:
        """Run the runbooks' checks again, leaving out deploys (they don't change)
        and log lines from before the action. ``outcome`` is cleared,
        still_there or unknown."""
        from services import knowledge, runbook_checks

        store = KnowledgeStore(self._sb)
        incident = self.incidents.get_incident(request["incident_id"])
        fitting = knowledge.fitting_runbooks(store, incident)
        chosen = [rb for rb in fitting if rb["id"] == request.get("runbook_id")] or fitting
        asked = [{**rb, "checks": [c for c in rb.get("checks") or [] if c["kind"] != "deploy" and c.get("confirms")]}
                 for rb in chosen]
        asked = [rb for rb in asked if rb["checks"]]
        run = (self._checker or runbook_checks.run_checks)(asked, incident, logs_since=_time(request["finished_at"])) \
            if asked else None
        results = [{"label": r["label"], "answer": r["answer"], "detail": r["detail"]}
                   for rb in asked for r in ((run or {}).get("runbooks") or {}).get(rb["id"], {}).get("results", [])]
        results = list({r["label"]: r for r in results}.values())
        said = {r["answer"] for r in results}
        outcome = "still_there" if "yes" in said else "cleared" if said == {"no"} else "unknown"
        return {"outcome": outcome, "results": results, "checked_at": _iso(self._now())}

    def _follow_up(self, request: dict) -> None:
        if not self.store.claim_check(request):
            return
        before = request.get("follow_up") or {}
        attempt = int(before.get("attempt") or 0) + 1
        found = {**self.check_after(request), "attempt": attempt}
        again = found["results"] and found["outcome"] != "cleared" and attempt < len(CHECK_AFTER)
        found["again_at"] = _iso(self._now() + CHECK_AFTER[attempt]) if again else None
        done = self.store.note(request["id"], {"follow_up": found, "check_at": found["again_at"]})
        if found["results"]:
            self._event(done, E.ACTION_CHECKED, "system", outcome=found["outcome"],
                        checks=[f"{r['label']}: {r['answer']}" for r in found["results"]], again=bool(again))
        self._refresh_slack(done["id"])

    # --- one pass of the background loop -------------------------------------------------------------
    def tick(self) -> None:
        now = self._now()
        for request in self.store.active():
            try:
                if request["status"] == "pending":
                    if _time(request["expires_at"]) <= now:
                        self._expire(request)
                    continue
                result = self.channels.follow(request)
                if result:
                    self.finish(request["id"], result)
                elif _time(request["deadline_at"]) <= now:
                    self.finish(request["id"], RunResult("unknown", (
                        f"No result came back within {RESULT_MINUTES} minutes. "
                        "It may or may not have happened: check the service")))
            except Exception:
                logger.exception("actions: couldn't follow a request", extra={"request_id": request["id"]})
        for request in self.store.checks_due(_iso(now)):
            try:
                self._follow_up(request)
            except Exception:
                logger.exception("actions: couldn't check a result", extra={"request_id": request["id"]})

    # --- telling people --------------------------------------------------------------------------------
    def _event(self, request: dict, event: E, actor: str, **more) -> None:
        payload = {"request_id": request["id"], "action": request["kind"], "service_id": request["service_id"],
                   "from_version": request.get("from_version"), "to_version": request.get("to_version"),
                   **{k: v for k, v in more.items() if v is not None}}
        self.incidents.append_event(request["incident_id"], event, payload, actor=actor)

    def _notify(self, users: list[str], incident_id: str, title: str, body: str) -> None:
        OncallStore(self._sb).add_notifications([
            {"user_id": u, "incident_id": incident_id, "kind": "action", "title": title, "body": body[:300]}
            for u in dict.fromkeys(users)])

    def _ask(self, request: dict, incident: dict, people: list[dict]) -> None:
        """Ask the other responders to approve: the bell, Slack, and email for whoever Slack didn't reach."""
        ref = incident_ref(incident) or "an incident"
        who = request.get("requested_by_email") or "A responder"
        try:
            self._notify([p["user_id"] for p in people], incident["id"], f"Approval needed: {headline(request)}",
                         f"{who} asks for {ref}: {request['reason']}")
        except Exception:
            logger.exception("actions: couldn't add notifications")
        slack, sent = self._slack(), []
        if slack is not None:
            try:
                sent = slack.ask_approval(request, incident, people)
            except Exception:
                logger.exception("actions: couldn't ask in Slack")
        if sent:
            self.store.note(request["id"], {"slack_messages": sent})
            self._refresh_slack(request["id"], only_if_decided=True)  # someone was quicker than Slack
        reached = {m.get("user_id") for m in sent}
        from services.escalation import dashboard_url

        for p in people:
            if p["email"] and p["user_id"] not in reached:
                self._mail([p["email"]], f"[AegisFlow] {ref}: approval needed to {headline(request)}", (
                    f"{who} asks to {headline(request)[0].lower()}{headline(request)[1:]}.\n\nReason: {request['reason']}\n\n"
                    f"Approve or reject it within {APPROVAL_MINUTES} minutes:\n{dashboard_url()}/incidents/{incident['id']}"
                    "\n\n— AegisFlow"))

    def _tell(self, request: dict, what: str, detail: str) -> None:
        """How it ended, for whoever asked, and in Slack."""
        try:
            self._notify([request["requested_by"]], request["incident_id"],
                         f"The {NOUNS[request['kind']]} of {request['service_id']} {what}", detail)
        except Exception:
            logger.exception("actions: couldn't add a notification")
        self._spawn(lambda: self._refresh_slack(request["id"]))

    def _refresh_slack(self, request_id: str, only_if_decided: bool = False) -> None:
        slack = self._slack()
        if slack is None:
            return
        try:
            request = self.store.get_request(request_id)
            if request.get("slack_messages") and not (only_if_decided and request["status"] == "pending"):
                slack.update_approval(request, self.incidents.get_incident(request["incident_id"]))
        except RequestNotFoundError:
            pass
        except Exception:
            logger.exception("actions: couldn't update Slack")


def run_forever(make: Callable[[], ActionService], stop: threading.Event) -> None:
    """The background loop: lapsed approvals, results and checks afterwards.
    Until the phase 11 migration is applied it says so once and looks every 5 minutes."""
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
                    logger.warning("actions are waiting for supabase/migrations/20261224100000_phase11_actions.sql")
                wait, warned = 300.0, True
            else:
                logger.exception("actions: a pass failed")
