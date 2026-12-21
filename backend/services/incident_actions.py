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

from database.incident_store import IncidentStore
from models.incident import IncidentStatus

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


def _owner(store: IncidentStore, incident: dict) -> str | None:
    """Who the incident belongs to now: its assignee, if they can still work on it."""
    owner = incident.get("assigned_to")
    return owner if owner and store.is_active_responder(owner) else None


def change_status(store: IncidentStore, incident_id: str, target: IncidentStatus | str, *, user_id: str,
                  email: str | None, actor: str, note: str | None = None) -> dict:
    """Move the incident to ``target`` and return it. Raises ``NotOwnerError``
    when another responder has it, and what ``IncidentStore.change_status``
    raises (not found, not allowed, changed meanwhile)."""
    target = IncidentStatus(target)
    incident = store.get_incident(incident_id)
    owner = _owner(store, incident)
    if owner and owner != user_id:
        raise NotOwnerError(incident.get("assigned_to_email"))
    updated = store.change_status(incident_id, target, actor, note)
    if target != IncidentStatus.CLOSED and updated.get("assigned_to") != user_id:
        try:  # picked up
            updated = store.assign(incident_id, user_id, email, actor)
        except Exception:
            # The status change is saved; failing to record the owner must not undo it.
            logger.exception("could not record who picked the incident up", extra={"incident_id": incident_id})
    return updated


def hand_over(store: IncidentStore, incident_id: str, *, to_user_id: str, to_email: str | None,
              user_id: str, actor: str) -> dict:
    """Give the incident to another responder. Only its owner can (or anyone,
    if the owner can no longer work on incidents). The caller checks that
    ``to_user_id`` is an active responder."""
    incident = store.get_incident(incident_id)
    if not incident.get("assigned_to"):
        raise NotPickedUpError()
    owner = _owner(store, incident)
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
