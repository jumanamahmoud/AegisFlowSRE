"""
backend/database/knowledge_store.py
====================================
Runbooks, what an AI analysis was given from them and from past incidents, and
responders' feedback on it (module 10: FR-11, FR-12, FR-28).
Tables from supabase/migrations/20261223000000_phase10_knowledge.sql,
20261223100000_runbook_sections.sql and 20261223200000_runbook_checks.sql.
"""

from __future__ import annotations

from datetime import datetime, timezone

from supabase import Client

from database.incident_store import INCIDENTS, _is_uuid, is_unique_violation

MIGRATION = "20261223000000_phase10_knowledge.sql"
SECTIONS_MIGRATION = "20261223100000_runbook_sections.sql"
CHECKS_MIGRATION = "20261223200000_runbook_checks.sql"
SECTION_COLUMNS = ("triggers", "trigger_note", "prerequisites", "rollback", "escalation", "last_tested_at",
                   "last_tested_by")
ACTIONS_MIGRATION = "20261224100000_phase11_actions.sql"
CHECKS_NAMES = ("runbook_versions", "runbook_check_runs", "'checks'", "'failures'", "'version'", "runbooks.checks",
                "runbooks.failures", "runbooks.version")
RUNBOOKS = "runbooks"
RUNBOOK_VERSIONS = "runbook_versions"
CHECK_RUNS = "runbook_check_runs"
#: What a person writes in a runbook: what an old version keeps.
RUNBOOK_CONTENT = ("title", "service_ids", "categories", "failures", "triggers", "trigger_note", "prerequisites",
                   "checks", "actions", "body", "rollback", "escalation", "url")
ANALYSIS_KNOWLEDGE = "analysis_knowledge"
ANALYSIS_FEEDBACK = "analysis_feedback"

#: Most finished incidents compared with a new one, newest first.
MAX_PAST = 500


def not_migrated(exc: Exception) -> bool:
    """The phase 10 tables or columns aren't in the database yet (Postgres
    42P01/42703, or PostgREST's PGRST204/PGRST205 'not in the schema cache')."""
    text = f"{getattr(exc, 'code', '')} {exc}"
    return any(s in text for s in ("42P01", "42703", "PGRST204", "PGRST205", "schema cache"))


def missing_migration(exc: Exception) -> str:
    """Which file to apply, for an error that ``not_migrated`` recognised."""
    text = str(exc)
    if "'actions'" in text or "runbooks.actions" in text:
        return ACTIONS_MIGRATION
    if any(n in text for n in CHECKS_NAMES):
        return CHECKS_MIGRATION
    return SECTIONS_MIGRATION if any(c in text for c in SECTION_COLUMNS) else MIGRATION


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class RunbookNotFoundError(LookupError):
    pass


class RunbookChangedError(RuntimeError):
    """Someone else saved it since it was opened for editing."""


class KnowledgeStore:
    def __init__(self, sb: Client) -> None:
        self._sb = sb

    # --- runbooks (FR-11) ---------------------------------------------------------
    def list_runbooks(self, include_archived: bool = False) -> list[dict]:
        q = self._sb.table(RUNBOOKS).select("*")
        if not include_archived:
            q = q.is_("archived_at", "null")
        return q.order("number").execute().data

    def get_runbook(self, runbook_id: str) -> dict:
        rows = (self._sb.table(RUNBOOKS).select("*").eq("id", runbook_id).execute().data
                if _is_uuid(runbook_id) else [])
        if not rows:
            raise RunbookNotFoundError(runbook_id)
        return rows[0]

    def get_runbooks(self, ids: list[str]) -> list[dict]:
        ids = [i for i in dict.fromkeys(ids) if _is_uuid(i)]
        return self._sb.table(RUNBOOKS).select("*").in_("id", ids).execute().data if ids else []

    def create_runbook(self, fields: dict, actor: str) -> dict:
        return self._sb.table(RUNBOOKS).insert({**fields, "created_by": actor, "updated_by": actor}).execute().data[0]

    def update_runbook(self, runbook_id: str, fields: dict, actor: str,
                       expected_version: int | None = None) -> tuple[dict, bool]:
        """``(runbook, changed)``. What it said before is kept as an old version."""
        current = self.get_runbook(runbook_id)
        version = current.get("version") or 1
        if expected_version is not None and expected_version != version:
            raise RunbookChangedError(runbook_id)
        if all(current.get(k) == v for k, v in fields.items()):
            return current, False
        try:
            self._sb.table(RUNBOOK_VERSIONS).insert({
                "runbook_id": runbook_id, "version": version,
                "content": {k: current.get(k) for k in RUNBOOK_CONTENT},
                "saved_at": current["updated_at"], "saved_by": current["updated_by"]}).execute()
        except Exception as exc:
            if not is_unique_violation(exc):  # kept already, by a save that failed after this step
                raise
        rows = (self._sb.table(RUNBOOKS)
                .update({**fields, "version": version + 1, "updated_by": actor, "updated_at": _now()})
                .eq("id", runbook_id).eq("version", version).execute().data)
        if not rows:  # two people saved at the same moment
            raise RunbookChangedError(runbook_id)
        return rows[0], True

    def old_versions(self, runbook_id: str) -> list[dict]:
        """What it said before each edit, newest first."""
        self.get_runbook(runbook_id)
        return (self._sb.table(RUNBOOK_VERSIONS).select("*").eq("runbook_id", runbook_id)
                .order("version", desc=True).execute().data)

    def mark_tested(self, runbook_id: str, actor: str) -> dict:
        """Someone followed it and it worked. Not an edit: updated_at stays."""
        self.get_runbook(runbook_id)
        return (self._sb.table(RUNBOOKS).update({"last_tested_at": _now(), "last_tested_by": actor})
                .eq("id", runbook_id).execute().data[0])

    def set_archived(self, runbook_id: str, archived: bool, actor: str) -> tuple[dict, bool]:
        """``(runbook, changed)``."""
        current = self.get_runbook(runbook_id)
        if bool(current.get("archived_at")) == archived:
            return current, False
        rows = (self._sb.table(RUNBOOKS)
                .update({"archived_at": _now() if archived else None, "archived_by": actor if archived else None})
                .eq("id", runbook_id).execute().data)
        return rows[0], True

    # --- past incidents (FR-12) -----------------------------------------------------
    def finished_incidents(self) -> list[dict]:
        """Incidents in Review or closed, newest first."""
        return (self._sb.table(INCIDENTS).select("*").in_("status", ["resolved", "closed"])
                .order("created_at", desc=True).limit(MAX_PAST).execute().data)

    # --- what an analysis was given -----------------------------------------------------
    def save_used(self, incident_id: str, analysis_id: str, items: list[dict]) -> dict:
        return (self._sb.table(ANALYSIS_KNOWLEDGE)
                .insert({"analysis_id": analysis_id, "incident_id": incident_id, "items": items}).execute().data[0])

    def used_by(self, analysis_id: str) -> list[dict]:
        rows = self._sb.table(ANALYSIS_KNOWLEDGE).select("*").eq("analysis_id", analysis_id).execute().data
        return (rows[0].get("items") or []) if rows else []

    # --- answers to runbook checks --------------------------------------------------------
    def save_checks(self, incident_id: str, run: dict, analysis_id: str | None = None,
                    checked_by: str | None = None) -> dict:
        return (self._sb.table(CHECK_RUNS)
                .insert({"incident_id": incident_id, "analysis_id": analysis_id, "runbooks": run["runbooks"],
                         "checked_at": run["checked_at"], "checked_by": checked_by}).execute().data[0])

    def latest_checks(self, incident_id: str) -> dict | None:
        rows = (self._sb.table(CHECK_RUNS).select("*").eq("incident_id", incident_id)
                .order("checked_at", desc=True).limit(1).execute().data)
        return rows[0] if rows else None

    # --- links in the incident's alerts -----------------------------------------------------
    def alert_links(self, incident_id: str) -> list[str]:
        """The links its alerts carry: the main one, and a runbook link that a
        monitoring tool sent beside it."""
        rows = self._sb.table("alerts").select("url,raw").eq("incident_id", incident_id).limit(50).execute().data
        links = []
        for row in rows:
            raw = row.get("raw") if isinstance(row.get("raw"), dict) else {}
            notes = raw.get("annotations") if isinstance(raw.get("annotations"), dict) else {}
            links += [row.get("url"), notes.get("runbook_url"), notes.get("runbook")]
        return list(dict.fromkeys(x for x in links if isinstance(x, str) and x.startswith(("http://", "https://"))))

    # --- feedback (FR-28) ------------------------------------------------------------------
    def set_feedback(self, *, incident_id: str, analysis_id: str, user_id: str, user_email: str | None,
                     verdict: str, comment: str | None) -> dict:
        """This person's verdict on the analysis; giving another replaces it."""
        change = {"verdict": verdict, "comment": comment, "user_email": user_email, "updated_at": _now()}

        def update() -> list[dict]:
            return (self._sb.table(ANALYSIS_FEEDBACK).update(change).eq("analysis_id", analysis_id)
                    .eq("user_id", user_id).execute().data)

        rows = update()
        if rows:
            return rows[0]
        try:
            return self._sb.table(ANALYSIS_FEEDBACK).insert(
                {"incident_id": incident_id, "analysis_id": analysis_id, "user_id": user_id, **change}).execute().data[0]
        except Exception as exc:
            if not is_unique_violation(exc):
                raise
            return update()[0]  # two clicks at the same moment

    def feedback_for_incident(self, incident_id: str) -> list[dict]:
        return (self._sb.table(ANALYSIS_FEEDBACK).select("*").eq("incident_id", incident_id)
                .order("updated_at", desc=True).execute().data)

    def feedback_since(self, since: str) -> list[dict]:
        return (self._sb.table(ANALYSIS_FEEDBACK).select("*").gte("updated_at", since)
                .order("updated_at", desc=True).limit(1000).execute().data)
