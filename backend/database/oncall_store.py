"""
backend/database/oncall_store.py
================================
On-call schedules and cover (FR-20), escalation policies and each
incident's paging state (FR-21), and the notifications people were sent.
Tables: supabase/migrations/20261216000000_phase7_oncall.sql.
"""

from __future__ import annotations

from datetime import datetime, timezone

from supabase import Client

from database.incident_store import is_unique_violation

SCHEDULES = "oncall_schedules"
OVERRIDES = "oncall_overrides"
POLICIES = "escalation_policies"
PAGES = "incident_pages"
NOTIFICATIONS = "notifications"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class OncallStore:
    def __init__(self, client: Client) -> None:
        self._sb = client

    # --- schedules ---------------------------------------------------------

    def schedules(self) -> list[dict]:
        return self._sb.table(SCHEDULES).select("*").order("name").execute().data or []

    def get_schedule(self, schedule_id: str) -> dict | None:
        rows = self._sb.table(SCHEDULES).select("*").eq("id", schedule_id).execute().data
        return rows[0] if rows else None

    def create_schedule(self, row: dict, actor: str) -> dict:
        return self._sb.table(SCHEDULES).insert({**row, "updated_by": actor}).execute().data[0]

    def update_schedule(self, schedule_id: str, changes: dict, actor: str) -> dict:
        changes = {**changes, "updated_by": actor, "updated_at": _now()}
        return self._sb.table(SCHEDULES).update(changes).eq("id", schedule_id).execute().data[0]

    def delete_schedule(self, schedule_id: str) -> None:
        self._sb.table(OVERRIDES).delete().eq("schedule_id", schedule_id).execute()
        self._sb.table(SCHEDULES).delete().eq("id", schedule_id).execute()

    # --- cover -------------------------------------------------------------

    def overrides(self, schedule_id: str | None = None, ending_after: str | None = None) -> list[dict]:
        q = self._sb.table(OVERRIDES).select("*")
        if schedule_id:
            q = q.eq("schedule_id", schedule_id)
        if ending_after:
            q = q.gt("ends_at", ending_after)
        return q.order("starts_at").execute().data or []

    def get_override(self, override_id: str) -> dict | None:
        rows = self._sb.table(OVERRIDES).select("*").eq("id", override_id).execute().data
        return rows[0] if rows else None

    def add_override(self, row: dict, actor: str) -> dict:
        return self._sb.table(OVERRIDES).insert({**row, "created_by": actor}).execute().data[0]

    def delete_override(self, override_id: str) -> None:
        self._sb.table(OVERRIDES).delete().eq("id", override_id).execute()

    # --- escalation policies -----------------------------------------------

    def policies(self) -> list[dict]:
        rows = self._sb.table(POLICIES).select("*").order("name").execute().data or []
        return sorted(rows, key=lambda p: (not p.get("is_default"), p["name"].lower()))

    def get_policy(self, policy_id: str) -> dict | None:
        rows = self._sb.table(POLICIES).select("*").eq("id", policy_id).execute().data
        return rows[0] if rows else None

    def create_policy(self, row: dict, actor: str) -> dict:
        return self._sb.table(POLICIES).insert({**row, "updated_by": actor}).execute().data[0]

    def update_policy(self, policy_id: str, changes: dict, actor: str) -> dict:
        changes = {**changes, "updated_by": actor, "updated_at": _now()}
        return self._sb.table(POLICIES).update(changes).eq("id", policy_id).execute().data[0]

    def delete_policy(self, policy_id: str) -> None:
        self._sb.table(POLICIES).delete().eq("id", policy_id).execute()

    # --- paging state ------------------------------------------------------

    def page(self, incident_id: str) -> dict | None:
        rows = self._sb.table(PAGES).select("*").eq("incident_id", incident_id).execute().data
        return rows[0] if rows else None

    def pages_for(self, incident_ids: list[str]) -> dict[str, dict]:
        if not incident_ids:
            return {}
        rows = self._sb.table(PAGES).select("*").in_("incident_id", incident_ids).execute().data or []
        return {r["incident_id"]: r for r in rows}

    def active_pages(self) -> list[dict]:
        return self._sb.table(PAGES).select("*").eq("status", "active").execute().data or []

    def start_page(self, row: dict) -> dict | None:
        """Claim an incident for paging; None if it already has a paging record."""
        try:
            return self._sb.table(PAGES).insert(row).execute().data[0]
        except Exception as exc:
            if is_unique_violation(exc):
                return None
            raise

    def update_page(self, incident_id: str, changes: dict, *, step: int | None = None,
                    round_: int | None = None) -> bool:
        """Update an active paging record. With ``step``/``round_``, only if it is
        still there (compare-and-set), so two workers never page the same step twice."""
        q = self._sb.table(PAGES).update(changes).eq("incident_id", incident_id).eq("status", "active")
        if step is not None:
            q = q.eq("step", step)
        if round_ is not None:
            q = q.eq("round", round_)
        return bool(q.execute().data)

    # --- notifications -----------------------------------------------------

    def add_notifications(self, rows: list[dict]) -> list[dict]:
        return self._sb.table(NOTIFICATIONS).insert(rows).execute().data if rows else []

    def notifications_for(self, user_id: str, limit: int = 30) -> list[dict]:
        return (self._sb.table(NOTIFICATIONS).select("*").eq("user_id", user_id)
                .order("created_at", desc=True).limit(limit).execute().data or [])

    def mark_read(self, user_id: str, ids: list[str] | None = None) -> int:
        q = self._sb.table(NOTIFICATIONS).update({"read_at": _now()}).eq("user_id", user_id).is_("read_at", "null")
        if ids is not None:
            if not ids:
                return 0
            q = q.in_("id", ids)
        return len(q.execute().data or [])


def leave_oncall(store: OncallStore, user_id: str, actor: str, now_iso: str) -> dict:
    """Take someone off on-call when they stop being a responder (on-call is for
    responders only): out of every rotation, their cover shifts that haven't
    ended cancelled, and policy steps that page them removed. A policy left with
    no steps pages all responders instead. Returns what changed, by name."""
    out = {"schedules": [], "empty_schedules": [], "overrides": 0, "policies": []}
    for s in store.schedules():
        members = list(s.get("members") or [])
        if user_id in members:
            left = [m for m in members if m != user_id]
            store.update_schedule(s["id"], {"members": left}, actor)
            out["schedules"].append(s["name"])
            if not left:
                out["empty_schedules"].append(s["name"])
    for o in store.overrides(ending_after=now_iso):
        if o.get("user_id") == user_id:
            store.delete_override(o["id"])
            out["overrides"] += 1
    for p in store.policies():
        steps = p.get("steps") or []
        kept = [st for st in steps if not ((st.get("target") or {}).get("kind") == "user"
                                           and (st["target"].get("user_id") == user_id))]
        if len(kept) != len(steps):
            if not kept:
                kept = [{"target": {"kind": "responders"}, "wait_minutes": 5}]
            store.update_policy(p["id"], {"steps": kept}, actor)
            out["policies"].append(p["name"])
    return out
