"""
backend/database/communication_store.py
========================================
Status updates, postmortems and action items (module 12: FR-25, FR-26).
Tables from supabase/migrations/20261228100000_phase12_communication.sql.
"""

from __future__ import annotations

from datetime import datetime, timezone

from supabase import Client

from database.incident_store import _is_uuid, is_unique_violation

MIGRATION = "20261228100000_phase12_communication.sql"
UPDATES, POSTMORTEMS, ITEMS, REMINDERS = (
    "incident_updates", "postmortems", "action_items", "communication_reminders")
#: The parts of a postmortem people write.
SECTIONS = ("summary", "impact", "timeline", "root_cause", "fix", "went_well", "improve")


class ItemNotFoundError(LookupError):
    pass


class PostmortemChangedError(Exception):
    """Someone else saved it since it was opened."""

    def __init__(self) -> None:
        super().__init__("Someone else changed this postmortem while you were writing. Copy your text, reload the page "
                         "and add it to theirs")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class CommunicationStore:
    def __init__(self, sb: Client) -> None:
        self._sb = sb

    # --- status updates -------------------------------------------------------------
    def add_update(self, row: dict) -> dict:
        return self._sb.table(UPDATES).insert(row).execute().data[0]

    def updates(self, incident_id: str) -> list[dict]:
        """Newest first."""
        return (self._sb.table(UPDATES).select("*").eq("incident_id", incident_id)
                .order("published_at", desc=True).execute().data)

    def updates_since(self, since: str) -> list[dict]:
        """Newest first, of every incident."""
        return (self._sb.table(UPDATES).select("*").gte("published_at", since)
                .order("published_at", desc=True).limit(1000).execute().data)

    # --- postmortems ----------------------------------------------------------------
    def postmortem(self, incident_id: str) -> dict | None:
        rows = self._sb.table(POSTMORTEMS).select("*").eq("incident_id", incident_id).execute().data
        return rows[0] if rows else None

    def save_postmortem(self, incident_id: str, fields: dict, actor: str, version: int) -> dict:
        """Write it if it is still at ``version`` (0: there is none yet)."""
        changes = {**fields, "version": version + 1, "updated_by": actor, "updated_at": _now()}
        if version == 0:
            try:
                return self._sb.table(POSTMORTEMS).insert(
                    {**changes, "incident_id": incident_id, "created_by": actor}).execute().data[0]
            except Exception as exc:
                if is_unique_violation(exc):
                    raise PostmortemChangedError() from exc
                raise
        rows = (self._sb.table(POSTMORTEMS).update(changes).eq("incident_id", incident_id)
                .eq("version", version).execute().data)
        if not rows:
            raise PostmortemChangedError()
        return rows[0]

    # --- action items ---------------------------------------------------------------
    def items(self, incident_id: str) -> list[dict]:
        return (self._sb.table(ITEMS).select("*").eq("incident_id", incident_id)
                .order("created_at").execute().data)

    def all_items(self) -> list[dict]:
        """What is due first comes first."""
        return self._sb.table(ITEMS).select("*").order("due_on").limit(1000).execute().data

    def item(self, item_id: str) -> dict:
        rows = self._sb.table(ITEMS).select("*").eq("id", item_id).execute().data if _is_uuid(item_id) else []
        if not rows:
            raise ItemNotFoundError(item_id)
        return rows[0]

    def add_item(self, row: dict, actor: str) -> dict:
        return self._sb.table(ITEMS).insert({**row, "created_by": actor, "updated_by": actor}).execute().data[0]

    def update_item(self, item_id: str, changes: dict, actor: str) -> dict:
        rows = (self._sb.table(ITEMS).update({**changes, "updated_by": actor, "updated_at": _now()})
                .eq("id", item_id).execute().data)
        if not rows:
            raise ItemNotFoundError(item_id)
        return rows[0]

    def remove_item(self, item_id: str) -> None:
        self._sb.table(ITEMS).delete().eq("id", item_id).execute()

    def maybe_overdue(self, before: str) -> list[dict]:
        """Unfinished items due before this date whose owner hasn't been told."""
        return (self._sb.table(ITEMS).select("*").in_("status", ["open", "in_progress"])
                .is_("overdue_notified_at", "null").lt("due_on", before).limit(200).execute().data)

    def claim_overdue(self, item_id: str) -> bool:
        """Only one copy of the backend tells the owner."""
        return bool(self._sb.table(ITEMS).update({"overdue_notified_at": _now()}).eq("id", item_id)
                    .is_("overdue_notified_at", "null").execute().data)

    # --- reminders ------------------------------------------------------------------
    def claim_reminder(self, incident_id: str, kind: str, anchor: str) -> bool:
        """False when this reminder was already given."""
        try:
            self._sb.table(REMINDERS).insert({"incident_id": incident_id, "kind": kind, "anchor": anchor}).execute()
            return True
        except Exception as exc:
            if is_unique_violation(exc):
                return False
            raise
