"""
backend/database/question_set_store.py
=======================================
Storage for system profiles and triage question-set versions
(docs/tailored-triage-design.md, section 8; migration
20261129000000_tailored_triage.sql).

Lifecycle of a version::

    draft ──► approved ──► active ──► retired ──► active (rollback)
      │                                  ▲
      └──► rejected            (a newer version became active)

Nothing is deleted. Version 0 is the built-in set in
engine/question_sets.py and is never stored: "activating version 0" means
retiring the active version, so triage falls back to the built-in wording.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from supabase import Client

from engine.question_sets import BUILTIN, QuestionSet

STATUSES = ("draft", "approved", "active", "retired", "rejected")


class QuestionSetNotFoundError(LookupError):
    pass


class QuestionSetStateError(RuntimeError):
    """The version isn't in a state that allows this step."""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _is_uuid(value: str) -> bool:
    try:
        uuid.UUID(str(value))
        return True
    except ValueError:
        return False


class QuestionSetStore:
    def __init__(self, sb: Client) -> None:
        self._sb = sb

    # --- profiles -----------------------------------------------------------
    def save_profile(self, content: dict, sha256: str, filename: str | None, actor: str) -> dict:
        row = {"content": content, "sha256": sha256, "filename": filename, "uploaded_by": actor}
        return self._sb.table("system_profiles").insert(row).execute().data[0]

    def get_profile(self, profile_id: str) -> dict | None:
        if not _is_uuid(profile_id):
            return None
        rows = self._sb.table("system_profiles").select("*").eq("id", profile_id).execute().data
        return rows[0] if rows else None

    def list_profiles(self, limit: int = 20) -> list[dict]:
        return (self._sb.table("system_profiles").select("*")
                .order("uploaded_at", desc=True).limit(limit).execute().data)

    # --- versions -------------------------------------------------------------
    def list_sets(self) -> list[dict]:
        return self._sb.table("triage_question_sets").select("*").order("version", desc=True).execute().data

    def get_set(self, version: int) -> dict | None:
        rows = self._sb.table("triage_question_sets").select("*").eq("version", version).execute().data
        return rows[0] if rows else None

    def require_set(self, version: int) -> dict:
        row = self.get_set(version)
        if row is None:
            raise QuestionSetNotFoundError(f"question set version {version} not found")
        return row

    def get_active(self) -> dict | None:
        rows = self._sb.table("triage_question_sets").select("*").eq("status", "active").execute().data
        return rows[0] if rows else None

    def active_question_set(self) -> QuestionSet:
        """The active version as a QuestionSet (version 0 when none is active)."""
        row = self.get_active()
        return QuestionSet(row["version"], row["questions"]) if row else BUILTIN

    def create_draft(self, questions: dict, actor: str, *, rationale: str | None = None,
                     profile_id: str | None = None, based_on: int | None = None,
                     drafted_by_model: str | None = None, warnings: list[str] | None = None) -> dict:
        row = {
            "status": "draft",
            "questions": questions,
            "rationale": rationale,
            "profile_id": profile_id,
            "based_on_version": based_on,
            "drafted_by_model": drafted_by_model,
            "warnings": warnings or [],
            "created_by": actor,
        }
        # The version number is unique in the database; retry if two drafts race.
        for _ in range(3):
            existing = self._sb.table("triage_question_sets").select("version").order("version", desc=True) \
                .limit(1).execute().data
            row["version"] = (existing[0]["version"] if existing else 0) + 1
            try:
                return self._sb.table("triage_question_sets").insert(row).execute().data[0]
            except Exception as exc:  # unique violation: another draft took the number
                if getattr(exc, "code", None) != "23505":
                    raise
        raise QuestionSetStateError("could not allocate a version number; try again")

    def _transition(self, version: int, allowed_from: tuple[str, ...], changes: dict) -> dict:
        rows = (self._sb.table("triage_question_sets").update(changes)
                .eq("version", version).in_("status", list(allowed_from)).execute().data)
        if rows:
            return rows[0]
        current = self.require_set(version)
        raise QuestionSetStateError(
            f"version {version} is '{current['status']}'; this needs it to be {' or '.join(allowed_from)}"
        )

    def set_calibration(self, version: int, calibration: dict) -> dict:
        rows = (self._sb.table("triage_question_sets").update({"calibration": calibration})
                .eq("version", version).execute().data)
        if not rows:
            raise QuestionSetNotFoundError(f"question set version {version} not found")
        return rows[0]

    def approve(self, version: int, actor: str) -> dict:
        return self._transition(version, ("draft",), {"status": "approved", "approved_by": actor,
                                                      "approved_at": _now()})

    def reject(self, version: int, actor: str, note: str | None = None) -> dict:
        return self._transition(version, ("draft", "approved"), {"status": "rejected", "rejected_by": actor,
                                                                 "rejected_at": _now(), "review_note": note})

    def activate(self, version: int, actor: str) -> dict | None:
        """Make ``version`` the active one (the previous active is retired).

        ``version == 0`` retires the active version, so triage goes back to
        the built-in questions; returns None then. A database index allows
        only one active version, so two simultaneous activations can't both win.
        """
        current = self.get_active()
        if version != 0:
            target = self.require_set(version)
            if target["status"] not in ("approved", "retired"):
                raise QuestionSetStateError(
                    f"version {version} is '{target['status']}'; only approved or retired versions can be activated"
                )
        if current and current["version"] == version:
            return current
        if current:
            # Retire first: the one-active index would reject two actives.
            self._transition(current["version"], ("active",), {"status": "retired", "retired_at": _now()})
        if version == 0:
            return None
        return self._transition(version, ("approved", "retired"),
                                {"status": "active", "activated_by": actor, "activated_at": _now()})
