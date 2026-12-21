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


#: What a past calibration run keeps: its verdict and why, not every answer.
_RUN_KEYS = ("status", "started_at", "finished_at", "started_by", "baseline_version", "samples", "error",
             "gate", "gate_notes", "category_changes", "failed_samples")


def run_summary(cal: dict, ended_by: str) -> dict:
    """A calibration run as kept in a version's history."""
    out = {k: cal[k] for k in _RUN_KEYS if k in cal}
    for side in ("candidate", "baseline"):
        if cal.get(side):
            out[side] = {"version": cal[side].get("version"), "metrics": cal[side].get("metrics")}
    diag = cal.get("diagnostics") or {}
    if diag:
        out["diagnostics"] = {"failures": diag.get("failures") or [], "actions": diag.get("actions") or [],
                              "alerts": diag.get("alerts") or []}
    out["ended_by"] = ended_by
    return out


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
    def save_profile(self, content: dict, sha256: str, filename: str | None, actor: str,
                     label: str | None = None, copied_from: str | None = None) -> dict:
        row = {"content": content, "sha256": sha256, "filename": filename, "uploaded_by": actor}
        # Only sent when set, so uploads keep working before the label migration is applied.
        if label:
            row["label"] = label
        if copied_from:
            row["copied_from"] = copied_from
        return self._sb.table("system_profiles").insert(row).execute().data[0]

    def set_profile_label(self, profile_id: str, label: str | None) -> dict:
        return self._sb.table("system_profiles").update({"label": label}).eq("id", profile_id).execute().data[0]

    def get_profile(self, profile_id: str) -> dict | None:
        if not _is_uuid(profile_id):
            return None
        rows = self._sb.table("system_profiles").select("*").eq("id", profile_id).execute().data
        return rows[0] if rows else None

    def list_profiles(self, limit: int = 20) -> list[dict]:
        return (self._sb.table("system_profiles").select("*")
                .order("uploaded_at", desc=True).limit(limit).execute().data)

    def set_profile_archived(self, profile_id: str, actor: str | None) -> dict:
        """Archive (actor given) or bring back (actor None) a profile."""
        changes = {"archived_at": _now() if actor else None, "archived_by": actor}
        return self._sb.table("system_profiles").update(changes).eq("id", profile_id).execute().data[0]

    def delete_profile(self, profile_id: str) -> None:
        self._sb.table("system_profiles").delete().eq("id", profile_id).execute()

    def delete_versions(self, versions: list[int]) -> None:
        for v in versions:
            self._sb.table("triage_question_sets").delete().eq("version", v).execute()

    def versions_using_profile(self, profile_id: str) -> list[int]:
        rows = self._sb.table("triage_question_sets").select("version").eq("profile_id", profile_id).execute().data
        return sorted(r["version"] for r in rows or [])

    def current_profile_id(self) -> str | None:
        """The profile triage setup works with: the one the service map was
        loaded from, else (the map was never loaded) the newest one not
        archived. Older profiles are kept for review."""
        in_map = self.service_map_profile_id()
        if in_map and self.get_profile(in_map):
            return in_map
        rows = (self._sb.table("system_profiles").select("id, archived_at")
                .order("uploaded_at", desc=True).limit(50).execute().data)
        return next((r["id"] for r in rows or [] if not r.get("archived_at")), None)

    def service_map_profile_id(self) -> str | None:
        """The profile the service map was last loaded from (its latest import)."""
        rows = (self._sb.table("audit_events").select("payload").eq("event_type", "triage.profile_imported")
                .order("occurred_at", desc=True).limit(1).execute().data)
        return (rows[0].get("payload") or {}).get("profile_id") if rows else None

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

    def previous_of_profile(self, version: int, profile_id: str | None) -> QuestionSet | None:
        """The version to compare ``version`` with: the newest earlier one made
        for the same system profile (or, without a profile, the newest earlier
        one without one) that was approved at some point. None when there is
        no such version: then there is nothing to compare with."""
        rows = [r for r in self.list_sets()
                if r["version"] < version and r.get("profile_id") == profile_id
                and r["status"] in ("active", "approved", "retired")]
        if not rows:
            return None
        row = max(rows, key=lambda r: r["version"])
        return QuestionSet(row["version"], row["questions"])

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

    #: Versions a person may edit in place. An approved one goes back to draft;
    #: active, retired and rejected ones are history (edit a copy instead).
    EDITABLE = ("draft", "approved")

    def edit(self, version: int, questions: dict, actor: str, *, rationale: str | None = None,
             ai_questions: dict | None = None) -> dict:
        """Replace a draft's wording by hand. Any calibration result and approval
        belonged to the old wording, so both are cleared: calibrate again."""
        changes = {
            "questions": questions, "status": "draft", "calibration": None,
            "approved_by": None, "approved_at": None,
            "edited_by": actor, "edited_at": _now(),
        }
        if rationale is not None:
            changes["rationale"] = rationale
        if ai_questions is not None:
            changes["ai_questions"] = ai_questions
        return self._transition(version, self.EDITABLE, changes)

    #: Earlier calibration runs kept per version (newest first).
    MAX_HISTORY = 20

    def archive_calibration(self, row: dict, ended_by: str) -> list[dict]:
        """Keep the version's current calibration run in its history before it
        is replaced: by a rerun (``ended_by="rerun"``, same wording) or by a
        hand edit (``"edit"``, the wording changed after it). Returns the new
        history. Needs migration 20261209020000_calibration_history.sql."""
        cal = row.get("calibration") or {}
        if cal.get("status") not in ("completed", "failed"):
            return row.get("calibration_history") or []
        history = [run_summary(cal, ended_by)] + list(row.get("calibration_history") or [])
        history = history[: self.MAX_HISTORY]
        self._sb.table("triage_question_sets").update({"calibration_history": history})             .eq("version", row["version"]).execute()
        return history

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
