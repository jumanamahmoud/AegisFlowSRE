"""
backend/services/incident_actions.py
====================================
Changing an incident's status the same way from every place a person can do
it: the dashboard (routers/incidents.py) and Slack's buttons (services/slack.py).

The first responder to change an incident's status picks it up: it becomes
theirs (FR-16), and picking it up is what stops on-call paging
(services/escalation.py). After that only they can change its status, until
they hand it over to another responder. An owner who is switched off or no
longer a responder leaves it free for anyone to pick up.
"""

from __future__ import annotations

import logging

from database.communication_store import CommunicationStore
from database.incident_store import IncidentStore
from models.incident import IncidentStatus, validate_transition

logger = logging.getLogger(__name__)


class NotOwnerError(Exception):
    """Someone else has picked the incident up."""

    def __init__(self, owner: str | None) -> None:
        self.owner = owner
        super().__init__(f"{owner or 'Another responder'} is working on this incident: only they can change it")


class NotPickedUpError(Exception):
    """Handing over an incident nobody has picked up."""

    def __init__(self) -> None:
        super().__init__("Nobody has picked this incident up yet")


class ResolutionNeededError(Exception):
    """Closing an incident without saying what caused it and what fixed it."""

    def __init__(self) -> None:
        super().__init__("Write what caused this incident and what fixed it before closing it")


class PostmortemNeededError(Exception):
    """Closing an incident before its postmortem is published (FR-26)."""

    def __init__(self) -> None:
        super().__init__("Publish the postmortem before closing this incident")


class NotStartedError(Exception):
    """Recording a cause and fix for an incident nobody has worked on."""

    def __init__(self) -> None:
        super().__init__("Pick the incident up before recording what fixed it")


def current_owner(store: IncidentStore, incident: dict) -> str | None:
    """Who the incident belongs to now: its assignee, if they can still work on it."""
    owner = incident.get("assigned_to")
    return owner if owner and store.is_active_responder(owner) else None


def change_status(store: IncidentStore, incident_id: str, target: IncidentStatus | str, *, user_id: str,
                  email: str | None, actor: str, note: str | None = None,
                  root_cause: str | None = None, fix: str | None = None) -> dict:
    """Move the incident to ``target`` and return it. Closing needs a published
    postmortem (FR-26, ``PostmortemNeededError``) and the real cause and fix
    (FR-12, ``ResolutionNeededError``), which publishing it records. Reopening
    turns the postmortem back into a draft. Raises ``NotOwnerError``
    when another responder has it, and what ``IncidentStore.change_status``
    raises (not found, not allowed, changed meanwhile)."""
    target = IncidentStatus(target)
    incident = store.get_incident(incident_id)
    owner = current_owner(store, incident)
    if owner and owner != user_id:
        raise NotOwnerError(incident.get("assigned_to_email"))
    root_cause, fix = root_cause or incident.get("root_cause"), fix or incident.get("fix")
    if target == IncidentStatus.CLOSED:
        validate_transition(incident["status"], target)
        postmortem = CommunicationStore(store._sb).postmortem(incident_id)
        if not postmortem or postmortem["status"] != "published":
            raise PostmortemNeededError()
        if not (root_cause and fix):
            raise ResolutionNeededError()
        # Saved first: if closing then fails, the incident is still in Review with nothing lost.
        store.record_resolution(incident_id, root_cause, fix, actor)
    updated = store.change_status(incident_id, target, actor, note)
    if target == IncidentStatus.OPEN:
        _postmortem_back_to_draft(store, incident_id, actor)
    if target != IncidentStatus.CLOSED and updated.get("assigned_to") != user_id:
        try:  # picked up
            updated = store.assign(incident_id, user_id, email, actor)
        except Exception:
            # The status change is saved; failing to record the owner must not undo it.
            logger.exception("could not record who picked the incident up", extra={"incident_id": incident_id})
    return updated


def _postmortem_back_to_draft(store: IncidentStore, incident_id: str, actor: str) -> None:
    """A reopened incident isn't over, so what was published isn't the whole story."""
    try:
        communication = CommunicationStore(store._sb)
        postmortem = communication.postmortem(incident_id)
        if postmortem and postmortem["status"] == "published":
            communication.save_postmortem(incident_id, {"status": "draft", "published_at": None, "published_by": None},
                                          actor, postmortem["version"])
    except Exception:
        # The status change is saved; this must not undo it.
        logger.exception("could not turn the postmortem back into a draft", extra={"incident_id": incident_id})


def record_resolution(store: IncidentStore, incident_id: str, *, root_cause: str, fix: str,
                      user_id: str, actor: str) -> dict:
    """Write or correct the cause and fix without changing the status, also on
    an incident that is already closed. Only its owner can, or any responder
    if it has none."""
    incident = store.get_incident(incident_id)
    owner = current_owner(store, incident)
    if owner and owner != user_id:
        raise NotOwnerError(incident.get("assigned_to_email"))
    if incident["status"] == IncidentStatus.OPEN.value:
        raise NotStartedError()
    return store.record_resolution(incident_id, root_cause, fix, actor)


def hand_over(store: IncidentStore, incident_id: str, *, to_user_id: str, to_email: str | None,
              user_id: str, actor: str) -> dict:
    """Give the incident to another responder. Only its owner can (or anyone,
    if the owner can no longer work on incidents). The caller checks that
    ``to_user_id`` is an active responder."""
    incident = store.get_incident(incident_id)
    if not incident.get("assigned_to"):
        raise NotPickedUpError()
    owner = current_owner(store, incident)
    if owner and owner != user_id:
        raise NotOwnerError(incident.get("assigned_to_email"))
    if to_user_id == user_id:
        raise ValueError("Choose someone else to hand it over to.")
    return store.assign(incident_id, to_user_id, to_email, actor)


def release_incidents(store: IncidentStore, user_id: str, actor: str) -> int:
    """Free the incidents someone was working on, when they are switched off
    or stop being a responder. Returns how many."""
    rows = store._sb.table("incidents").select("id, status").eq("assigned_to", user_id).execute().data or []
    freed = 0
    for r in rows:
        if r["status"] == IncidentStatus.CLOSED.value:
            continue
        try:
            store.assign(r["id"], None, None, actor)
            freed += 1
        except Exception:
            logger.exception("could not free incident", extra={"incident_id": r["id"]})
    return freed
