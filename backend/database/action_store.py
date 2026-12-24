"""
backend/database/action_store.py
=================================
Actions on services and the requests to run them (module 11: FR-19, FR-24).
Tables from supabase/migrations/20261224100000_phase11_actions.sql.

Every change of a request's status says which status it expects
(``move``), so two clicks, or two copies of the backend, never act twice.
"""

from __future__ import annotations

from datetime import datetime, timezone

from supabase import Client

from database.incident_store import _is_uuid

MIGRATION = "20261224100000_phase11_actions.sql"
SERVICE_ACTIONS = "service_actions"
ACTION_REQUESTS = "action_requests"
ACTIVE = ("pending", "running")


class ActionNotFoundError(LookupError):
    pass


class RequestNotFoundError(LookupError):
    pass


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class ActionStore:
    def __init__(self, sb: Client) -> None:
        self._sb = sb

    # --- what may be done to each service -------------------------------------------
    def list_actions(self, service_ids: list[str] | None = None, enabled_only: bool = False) -> list[dict]:
        q = self._sb.table(SERVICE_ACTIONS).select("*")
        if service_ids is not None:
            if not service_ids:
                return []
            q = q.in_("service_id", service_ids)
        if enabled_only:
            q = q.eq("enabled", True)
        return q.order("service_id").order("kind").execute().data

    def get_action(self, action_id: str) -> dict:
        rows = (self._sb.table(SERVICE_ACTIONS).select("*").eq("id", action_id).execute().data
                if _is_uuid(action_id) else [])
        if not rows:
            raise ActionNotFoundError(action_id)
        return rows[0]

    def create_action(self, fields: dict, actor: str) -> dict:
        return self._sb.table(SERVICE_ACTIONS).insert(
            {**fields, "created_by": actor, "updated_by": actor}).execute().data[0]

    def update_action(self, action_id: str, fields: dict, actor: str) -> tuple[dict, bool]:
        """``(action, changed)``."""
        current = self.get_action(action_id)
        if all(current.get(k) == v for k, v in fields.items()):
            return current, False
        return (self._sb.table(SERVICE_ACTIONS).update({**fields, "updated_by": actor, "updated_at": _now()})
                .eq("id", action_id).execute().data[0]), True

    # --- requests -------------------------------------------------------------------
    def create_request(self, row: dict) -> dict:
        """Refused by the database (unique violation) while the service has another one active."""
        return self._sb.table(ACTION_REQUESTS).insert(row).execute().data[0]

    def get_request(self, request_id: str) -> dict:
        rows = (self._sb.table(ACTION_REQUESTS).select("*").eq("id", request_id).execute().data
                if _is_uuid(request_id) else [])
        if not rows:
            raise RequestNotFoundError(request_id)
        return rows[0]

    def for_incident(self, incident_id: str) -> list[dict]:
        """Newest first."""
        return (self._sb.table(ACTION_REQUESTS).select("*").eq("incident_id", incident_id)
                .order("requested_at", desc=True).limit(50).execute().data)

    def move(self, request_id: str, expected: tuple[str, ...], changes: dict) -> dict | None:
        """Change the request if its status is still one of ``expected``.
        None when it isn't: someone or something else got there first."""
        rows = (self._sb.table(ACTION_REQUESTS).update(changes).eq("id", request_id)
                .in_("status", list(expected)).execute().data)
        return rows[0] if rows else None

    def note(self, request_id: str, changes: dict) -> dict:
        """Record something that isn't its status."""
        return self._sb.table(ACTION_REQUESTS).update(changes).eq("id", request_id).execute().data[0]

    def active(self) -> list[dict]:
        return self._sb.table(ACTION_REQUESTS).select("*").in_("status", list(ACTIVE)).execute().data

    def active_for(self, service_id: str) -> dict | None:
        rows = (self._sb.table(ACTION_REQUESTS).select("*").eq("service_id", service_id)
                .in_("status", list(ACTIVE)).limit(1).execute().data)
        return rows[0] if rows else None

    def checks_due(self, now: str) -> list[dict]:
        return self._sb.table(ACTION_REQUESTS).select("*").lte("check_at", now).limit(20).execute().data

    def claim_check(self, request: dict) -> bool:
        """Take one due check, so only one copy of the backend runs it."""
        return bool(self._sb.table(ACTION_REQUESTS).update({"check_at": None}).eq("id", request["id"])
                    .eq("check_at", request["check_at"]).execute().data)

    def rolled_back_from(self, service_id: str) -> set[str]:
        """Versions someone already rolled this service back from."""
        rows = (self._sb.table(ACTION_REQUESTS).select("from_version").eq("service_id", service_id)
                .eq("kind", "rollback").eq("status", "succeeded").execute().data)
        return {r["from_version"] for r in rows if r.get("from_version")}
