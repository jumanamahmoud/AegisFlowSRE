"""
backend/services/incident_actions.py
====================================
Changing an incident's status the same way from every place a person can do
it: the dashboard (routers/incidents.py) and Slack's buttons (services/slack.py).

Moving an unassigned incident to Mitigating also assigns it to the person who
did it: they picked it up, so they are the one working on it (FR-16). That
picking up is also what stops on-call paging (services/escalation.py).
"""

from __future__ import annotations

import logging

from database.incident_store import IncidentStore
from models.incident import IncidentStatus

logger = logging.getLogger(__name__)


def change_status(store: IncidentStore, incident_id: str, target: IncidentStatus | str, *, user_id: str,
                  email: str | None, actor: str, note: str | None = None) -> dict:
    """Move the incident to ``target`` and return it. Raises what
    ``IncidentStore.change_status`` raises (not found, not allowed, changed
    meanwhile)."""
    target = IncidentStatus(target)
    updated = store.change_status(incident_id, target, actor, note)
    if target == IncidentStatus.MITIGATING and not updated.get("assigned_to"):
        try:
            updated = store.assign(incident_id, user_id, email, actor, only_if_unassigned=True)
        except Exception:
            # The status change is saved; failing to record the owner must not undo it.
            logger.exception("could not auto-assign incident", extra={"incident_id": incident_id})
    return updated
