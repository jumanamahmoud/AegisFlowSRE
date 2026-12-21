"""
backend/routers/triage_setup.py
================================
Tailored triage questions (docs/tailored-triage-design.md). Mounted at ``/triage``.

Endpoints                                         who
---------                                         ---
POST /triage/profiles                             admin    upload a system profile (YAML/JSON text);
                                                           optionally import its services (FR-30)
POST /triage/profiles/validate                    admin    check a profile and show what's in it, and what it
                                                           would change in the service map; saves nothing
GET  /triage/profiles                             admin    uploaded profiles, newest first; one is "current"
PUT  /triage/profiles/{id}/label                  admin    set or clear a profile's short label
GET  /triage/profiles/{id}/map-changes            admin    what loading it into the service map would change
POST /triage/profiles/{id}/upload-again           admin    an older profile uploaded again: saved as the newest
                                                           and loaded into the service map (it becomes current)
GET  /triage/profiles/{id}                        admin    one profile, also as YAML to edit and upload again
POST /triage/profiles/{id}/archive                admin    hide it from the list and from new drafts
POST /triage/profiles/{id}/restore                admin    bring an archived profile back
DELETE /triage/profiles/{id}                      admin    delete it and its question versions, unless one is live
                                                           (and the service map wasn't loaded from it)
GET  /triage/profiles/{id}/test-alerts            admin    the labelled alerts calibration would use for it
GET  /triage/question-sets/active                 viewer   the active version and escalation policy
GET  /triage/question-sets                        admin    every version and which one is active
GET  /triage/question-sets/{version}              admin    one version, with what it changes vs the active one
POST /triage/question-sets                        admin    save a hand-written draft
POST /triage/question-sets/draft                  admin    draft a version from a profile with the AI
POST /triage/question-sets/{version}/calibrate    admin    run the calibration gate (in the background);
                                                           a version tied to a profile is tested on
                                                           alerts that match that profile
POST /triage/question-sets/{version}/approve      admin    approve a draft that passed the gate
POST /triage/question-sets/{version}/reject       admin    reject a draft
POST /triage/question-sets/{version}/activate     admin    make it the wording triage uses
                                                           (version 0 = back to the built-in wording)

Nothing goes live without a person: a draft must pass calibration, be
approved and then be activated. Every step is on the audit timeline.

One profile is **current**: the one the service map was loaded from (or the
newest, if the map was never loaded). Only it can be used for new questions;
older profiles are kept for review. To go back to one, upload it again.
"""

from __future__ import annotations

import json
import logging
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Literal, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field, ValidationError
from supabase import Client

from core.auth import Principal, Role, require_role
from database.incident_store import IncidentStore
from database.question_set_store import (
    QuestionSetNotFoundError,
    QuestionSetStateError,
    QuestionSetStore,
)
from database.supabase_client import get_supabase
from engine.calibration import compare_question_sets
from engine.gate_explain import explain_gate
from engine.profile_alerts import build_alert_set, profile_facts, samples_for_calibration
from engine.question_drafter import Draft, DraftError, draft_question_set
from engine.service_facts import facts_for_jev, service_facts
from engine.severity_rubric import rubric_levels
from engine.question_sets import (
    BUILTIN,
    BUILTIN_VERSION,
    QuestionSet,
    QuestionSetValidationError,
    clear_active_cache,
    diff_specs,
    validate_spec,
)
from engine.system_profile import (
    MAX_NOTES_BYTES,
    MAX_PROFILE_BYTES,
    ProfileError,
    SystemProfile,
    attach_notes,
    injection_warnings,
    parse_notes,
    parse_profile,
    profile_yaml,
)
from engine.triage_policy import TriagePolicy
from models.incident import AuditEventType
from services.profile_import import import_profile, preview_import

logger = logging.getLogger(__name__)

router = APIRouter(tags=["triage setup"])

viewer = require_role(Role.VIEWER)
admin = require_role(Role.ADMIN)

SAMPLES = Path(__file__).resolve().parent.parent / "samples" / "calibration" / "alerts.json"
CALIBRATION_STALE_AFTER = timedelta(minutes=15)


# ---------------------------------------------------------------------------
# Dependencies (overridable in tests)
# ---------------------------------------------------------------------------


def get_service_graph():
    """The service map, or None when it can't be reached (import and service
    facts are then skipped, nothing else fails)."""
    try:
        from database.neo4j_client import get_neo4j_client

        return get_neo4j_client()
    except Exception:
        logger.warning("service map unavailable for triage setup", exc_info=True)
        return None


# drafter(profile, base, known service ids, scope) -> Draft
Drafter = Callable[[SystemProfile, QuestionSet, set[str], str], Draft]


def get_drafter() -> Drafter:
    return lambda profile, base, known, scope="full": draft_question_set(profile, base, known, scope=scope)


def get_classifier() -> Callable[..., dict]:
    from engine.jev_check import classify  # deferred: needs the Jev SDK

    return classify


def get_calibration_samples() -> list[dict]:
    return json.loads(SAMPLES.read_text(encoding="utf-8"))["alerts"]


# ---------------------------------------------------------------------------
# Request bodies
# ---------------------------------------------------------------------------


#: Longest profile label, in characters.
MAX_LABEL = 80


class ProfileUploadRequest(BaseModel):
    content: str = Field(min_length=1, max_length=MAX_PROFILE_BYTES,
                         description="The profile file's text (YAML or JSON)")
    filename: Optional[str] = Field(default=None, max_length=200)
    notes: Optional[str] = Field(default=None, max_length=MAX_NOTES_BYTES,
                                 description="Optional: a Markdown notes file's text (architecture, runbooks, "
                                             "past incidents), given to the AI with the profile")
    notes_filename: Optional[str] = Field(default=None, max_length=200)
    import_services: bool = Field(default=False, description="Also add/update its services in the service map")
    label: Optional[str] = Field(default=None, max_length=MAX_LABEL,
                                 description="Optional short label to tell uploads apart, e.g. 'Added fraud checks'")


class LabelRequest(BaseModel):
    label: Optional[str] = Field(default=None, max_length=MAX_LABEL, description="Empty or null clears it")


def _clean_label(label: str | None) -> str | None:
    return " ".join(label.split()) or None if label else None


class DraftRequest(BaseModel):
    profile_id: str
    scope: Literal["full", "category", "severity", "tailored", "rubric"] = Field(
        default="rubric", description="rubric (default): reword the category question; the severity levels "
                                      "are the fixed severity rubric (engine.severity_rubric) in its generic "
                                      "words, with no AI; escalation stays as it is. full: reword all three "
                                      "questions. category: reword only the category question; severity and escalation stay as in the active version. "
                                    "severity: add this system's examples to the active version's severity "
                                    "levels, which stay word for word; nothing else changes. tailored: reword "
                                    "the category question and name this system's kinds of work in the fixed "
                                    "severity rubric (engine.severity_rubric); escalation stays as it is")


class ManualDraftRequest(BaseModel):
    questions: dict[str, Any]
    rationale: Optional[str] = Field(default=None, max_length=1000)
    profile_id: Optional[str] = None


class EditRequest(BaseModel):
    """New wording for a draft (the whole spec, as in a new version)."""
    questions: dict[str, Any]
    rationale: Optional[str] = Field(default=None, max_length=1000)


class AlertOverride(BaseModel):
    """A person's correction to the test alerts: leave one out, relabel it, or add one."""
    id: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9._-]+$")
    exclude: bool = False
    service_id: Optional[str] = Field(default=None, max_length=100)
    alert: Optional[str] = Field(default=None, min_length=1, max_length=2000)
    expected_category: Optional[str] = Field(default=None, max_length=30)
    expected_severity: Optional[int] = Field(default=None, ge=0, le=3)


class CalibrateRequest(BaseModel):
    alert_overrides: list[AlertOverride] = Field(default_factory=list, max_length=200)
    include_standard: bool = Field(default=True, description="With a profile: also use the standard alerts "
                                                             "that fit it")


class NoteRequest(BaseModel):
    note: Optional[str] = Field(default=None, max_length=2000)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _audit(sb: Client, event: AuditEventType, payload: dict, actor: str) -> None:
    IncidentStore(sb).append_event(None, event, payload, actor=actor)


def _problem(code: int, message: str, errors: list[str] | None = None) -> HTTPException:
    detail: Any = {"message": message, "errors": errors} if errors else message
    return HTTPException(status_code=code, detail=detail)


def _graph_service_ids(graph) -> set[str]:
    """Every service id in the map plus what they depend on (external systems
    such as payment-db aren't services but may be named in the wording)."""
    if graph is None:
        return set()
    try:
        ids = {s["id"] for s in graph.list_services(include_retired=True)}
        for sid in list(ids):
            for d in graph.get_service_context(sid) or []:
                ident = d.get("id") or d.get("name")
                if isinstance(ident, str):
                    ids.add(ident)
        return ids
    except Exception:
        logger.warning("could not list services for validation", exc_info=True)
        return set()


def _load_profile(store: QuestionSetStore, profile_id: str) -> tuple[dict, SystemProfile]:
    row = store.get_profile(profile_id)
    if row is None:
        raise _problem(status.HTTP_404_NOT_FOUND, "Profile not found")
    return row, SystemProfile.model_validate(row["content"])


def _profile_summary(row: dict) -> dict:
    try:
        summary = SystemProfile.model_validate(row["content"]).summary()
    except Exception:
        summary = None
    return {k: row.get(k) for k in ("id", "sha256", "filename", "uploaded_by", "uploaded_at",
                                    "archived_at", "archived_by", "label", "copied_from")} | {"summary": summary}


def _usable_profile(store: QuestionSetStore, profile_id: str) -> tuple[dict, SystemProfile]:
    """A profile new questions may be made from: the current one."""
    row, profile = _load_profile(store, profile_id)
    if row.get("archived_at"):
        raise _problem(status.HTTP_409_CONFLICT, "This profile is archived. Restore it first to make questions from it.")
    if store.current_profile_id() != profile_id:
        raise _problem(status.HTTP_409_CONFLICT,
                       "Only the current profile (the one in the service map) can be used for new questions. "
                       "Older profiles are kept for review; upload this one again to make it current.")
    return row, profile


def _map_changes(graph, profile: SystemProfile) -> dict | None:
    """What loading ``profile`` would change in the service map (None if the map can't be read)."""
    if graph is None:
        return None
    try:
        return preview_import(graph, profile)
    except Exception:  # noqa: BLE001 - the preview is a help, not a requirement
        logger.warning("service map preview failed", exc_info=True)
        return None


def _import_into_map(sb: Client, graph, profile: SystemProfile, profile_id: str, actor: str) -> dict:
    if graph is None:
        raise _problem(status.HTTP_503_SERVICE_UNAVAILABLE,
                       "The profile was saved, but the service map can't be reached, so nothing was imported.")
    report = import_profile(graph, profile)
    _audit(sb, AuditEventType.TRIAGE_PROFILE_IMPORTED, {
        "profile_id": profile_id,
        "services_created": len(report["services_created"]),
        "services_restored": len(report["services_restored"]),
        "services_updated": len(report["services_updated"]),
        "services_retired": report["services_retired"],
        "dependencies": report["dependencies"],
        "errors": len(report["errors"]),
    }, actor)
    return report


def _gate(row: dict) -> dict | None:
    cal = row.get("calibration") or None
    if not cal:
        return None
    return {k: cal.get(k) for k in ("status", "baseline_version", "gate", "error", "started_at", "finished_at")
            if k in cal}


def _version_summary(row: dict, active_version: int) -> dict:
    return {
        "version": row["version"],
        "status": row["status"],
        "active": row["version"] == active_version,
        "rationale": row.get("rationale"),
        "profile_id": row.get("profile_id"),
        "based_on_version": row.get("based_on_version"),
        "drafted_by_model": row.get("drafted_by_model"),
        "created_by": row.get("created_by"),
        "created_at": row.get("created_at"),
        "approved_by": row.get("approved_by"),
        "activated_at": row.get("activated_at"),
        "edited_by": row.get("edited_by"),
        "edited_at": row.get("edited_at"),
        # A person can change the wording in place (an approved one goes back to draft).
        "editable": row["status"] in QuestionSetStore.EDITABLE and not _calibration_running(row.get("calibration")),
        "calibration": _gate(row),
    }


QUESTIONS = ("incident_category", "severity", "needs_escalation")


def wording_origin(spec: dict, base_spec: dict, drafted_by_model: str | None,
                   ai_spec: dict | None = None) -> dict:
    """Where each question's wording came from, compared with the version it
    was based on: "unchanged", "ai" (an AI draft reworded it), "hand" (a
    person did), "ai_edited" (the AI reworded it, then a person changed the
    AI's wording) or "rubric" (the fixed severity rubric,
    engine.severity_rubric, written by code). ``ai_spec`` is the AI draft's
    wording before any hand edit."""
    by = "ai" if drafted_by_model else "hand"
    generic_levels = rubric_levels()
    out: dict[str, str] = {}
    for q in QUESTIONS:
        if spec.get(q) == base_spec.get(q):
            out[q] = "unchanged"
        elif drafted_by_model and ai_spec is not None and spec.get(q) != ai_spec.get(q):
            out[q] = "ai_edited"
        elif q == "severity" and spec[q].get("levels") == generic_levels:
            out[q] = "rubric"
        else:
            out[q] = by
    return {"by": by, "questions": out}


def _base_spec(store: QuestionSetStore, row: dict) -> dict:
    based_on = row.get("based_on_version")
    base = store.get_set(based_on) if based_on else None
    return base["questions"] if base else BUILTIN.spec


def _profile_refs(store: QuestionSetStore, ids: set[str]) -> dict[str, dict]:
    """System name and label of each profile id (None when it can't be read)."""
    rows = {r["id"]: r for r in store.list_profiles(limit=100)} if ids else {}
    out: dict[str, dict] = {}
    for pid in ids:
        row = rows.get(pid) or store.get_profile(pid)
        summary = _profile_summary(row)["summary"] if row else None
        out[pid] = {"profile_name": summary["system"] if summary else None,
                    "profile_label": (row or {}).get("label")}
    return out


def _profile_names(store: QuestionSetStore, ids: set[str]) -> dict[str, str | None]:
    """System name of each profile id (None when it can't be read)."""
    return {pid: ref["profile_name"] for pid, ref in _profile_refs(store, ids).items()}


_BUILTIN_SUMMARY = {
    "version": BUILTIN_VERSION, "status": "built-in", "rationale": "The generic wording shipped with AegisFlow.",
    "profile_id": None, "profile_name": None, "profile_label": None, "based_on_version": None, "drafted_by_model": None,
    "created_by": "system",
    "created_at": None, "approved_by": None, "activated_at": None, "calibration": None,
}


def _known_ids(profile: SystemProfile | None, graph) -> set[str]:
    return (profile.known_ids() if profile else set()) | _graph_service_ids(graph)


# ---------------------------------------------------------------------------
# Profiles
# ---------------------------------------------------------------------------


def _parse_upload(payload: ProfileUploadRequest) -> tuple[SystemProfile, str, str | None]:
    """(profile with its notes attached, profile sha256, notes sha256), or a 422 listing every problem."""
    errors: list[str] = []
    profile = notes = notes_sha256 = None
    try:
        profile, sha256 = parse_profile(payload.content, payload.filename)
    except ProfileError as exc:
        errors += exc.errors
    if payload.notes is not None:
        try:
            notes, notes_sha256 = parse_notes(payload.notes, payload.notes_filename)
        except ProfileError as exc:
            errors += [e if e.startswith("notes") else f"notes: {e}" for e in exc.errors]
    if errors:
        raise _problem(status.HTTP_422_UNPROCESSABLE_ENTITY, "The profile isn't valid", errors)
    return attach_notes(profile, notes), sha256, notes_sha256


@router.post("/profiles/validate")
def validate_profile(payload: ProfileUploadRequest, graph=Depends(get_service_graph),
                     user: Principal = Depends(admin)) -> dict:
    """A dry run: the same checks as an upload, with nothing saved or imported,
    plus what loading it would change in the service map."""
    profile, sha256, _ = _parse_upload(payload)
    return {"sha256": sha256, "summary": profile.summary(), "warnings": injection_warnings(profile),
            "content": profile.model_dump(mode="json", exclude_none=True),
            "map_changes": _map_changes(graph, profile)}


@router.post("/profiles", status_code=status.HTTP_201_CREATED)
def upload_profile(
    payload: ProfileUploadRequest,
    sb: Client = Depends(get_supabase),
    graph=Depends(get_service_graph),
    user: Principal = Depends(admin),
) -> dict:
    profile, sha256, notes_sha256 = _parse_upload(payload)
    store = QuestionSetStore(sb)
    label = _clean_label(payload.label)
    row = store.save_profile(profile.model_dump(mode="json", exclude_none=True), sha256, payload.filename, user.actor,
                             label=label)
    warnings = injection_warnings(profile)
    _audit(sb, AuditEventType.TRIAGE_PROFILE_UPLOADED,
           {"profile_id": row["id"], "sha256": sha256, "filename": payload.filename, **profile.summary(),
            "notes_sha256": notes_sha256, "notes_filename": payload.notes_filename if profile.notes else None,
            "label": label, "warnings": len(warnings)}, user.actor)

    report = _import_into_map(sb, graph, profile, row["id"], user.actor) if payload.import_services else None
    return {**_profile_summary(row), "warnings": warnings, "import": report}


@router.get("/profiles/{profile_id}/map-changes")
def profile_map_changes(profile_id: str, sb: Client = Depends(get_supabase), graph=Depends(get_service_graph),
                        user: Principal = Depends(admin)) -> dict:
    """What loading this profile into the service map would change."""
    _, profile = _load_profile(QuestionSetStore(sb), profile_id)
    changes = _map_changes(graph, profile)
    if changes is None:
        raise _problem(status.HTTP_503_SERVICE_UNAVAILABLE, "The service map can't be reached right now.")
    return changes


@router.post("/profiles/{profile_id}/upload-again", status_code=status.HTTP_201_CREATED)
def upload_profile_again(profile_id: str, sb: Client = Depends(get_supabase), graph=Depends(get_service_graph),
                         user: Principal = Depends(admin)) -> dict:
    """Go back to an older profile: it's saved again as the newest upload
    (same content and hash) and loaded into the service map, so it becomes
    the current profile. The old upload stays as it was, for review."""
    store = QuestionSetStore(sb)
    old, profile = _load_profile(store, profile_id)
    if graph is None:
        raise _problem(status.HTTP_503_SERVICE_UNAVAILABLE,
                       "The service map can't be reached, so the profile wasn't uploaded again.")
    # The copy keeps the label, and remembers which upload it came from.
    row = store.save_profile(old["content"], old["sha256"], old.get("filename"), user.actor,
                             label=old.get("label"), copied_from=profile_id)
    warnings = injection_warnings(profile)
    _audit(sb, AuditEventType.TRIAGE_PROFILE_UPLOADED,
           {"profile_id": row["id"], "sha256": old["sha256"], "filename": old.get("filename"), **profile.summary(),
            "uploaded_again_from": profile_id, "warnings": len(warnings)}, user.actor)
    report = _import_into_map(sb, graph, profile, row["id"], user.actor)
    return {**_profile_summary(row), "warnings": warnings, "import": report}


@router.get("/profiles")
def list_profiles(sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> list[dict]:
    """Newest first, archived ones included (marked). Each says which question
    versions were made from it and whether the service map was loaded from it,
    which is what decides whether it can be deleted."""
    store = QuestionSetStore(sb)
    in_map = store.service_map_profile_id()
    current = store.current_profile_id()
    by_profile: dict[str, list[int]] = {}
    for row in store.list_sets():
        if row.get("profile_id"):
            by_profile.setdefault(row["profile_id"], []).append(row["version"])
    return [_profile_summary(r) | {"used_by_versions": sorted(by_profile.get(r["id"], [])),
                                   "in_service_map": r["id"] == in_map, "current": r["id"] == current}
            for r in store.list_profiles()]


def _profile_name(row: dict) -> str:
    summary = _profile_summary(row)["summary"]
    return (summary or {}).get("system") or row.get("filename") or "this profile"


@router.put("/profiles/{profile_id}/label")
def label_profile(profile_id: str, payload: LabelRequest, sb: Client = Depends(get_supabase),
                  user: Principal = Depends(admin)) -> dict:
    """Set or clear the short label that tells uploads of the same system apart."""
    store = QuestionSetStore(sb)
    row, _ = _load_profile(store, profile_id)
    label = _clean_label(payload.label)
    if label == row.get("label"):
        return _profile_summary(row)
    updated = store.set_profile_label(profile_id, label)
    _audit(sb, AuditEventType.TRIAGE_PROFILE_LABELED,
           {"profile_id": profile_id, "from": row.get("label"), "to": label}, user.actor)
    return _profile_summary(updated)


@router.post("/profiles/{profile_id}/archive")
def archive_profile(profile_id: str, sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> dict:
    store = QuestionSetStore(sb)
    row, _ = _load_profile(store, profile_id)
    if row.get("archived_at"):
        raise _problem(status.HTTP_409_CONFLICT, "This profile is already archived")
    if store.service_map_profile_id() == profile_id:
        raise _problem(status.HTTP_409_CONFLICT,
                       "The service map was loaded from this profile, so it stays. Load another profile first.")
    updated = store.set_profile_archived(profile_id, user.actor)
    _audit(sb, AuditEventType.TRIAGE_PROFILE_ARCHIVED, {"profile_id": profile_id, "system": _profile_name(row)},
           user.actor)
    return _profile_summary(updated)


@router.post("/profiles/{profile_id}/restore")
def restore_profile(profile_id: str, sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> dict:
    store = QuestionSetStore(sb)
    row, _ = _load_profile(store, profile_id)
    if not row.get("archived_at"):
        raise _problem(status.HTTP_409_CONFLICT, "This profile isn't archived")
    updated = store.set_profile_archived(profile_id, None)
    _audit(sb, AuditEventType.TRIAGE_PROFILE_RESTORED, {"profile_id": profile_id, "system": _profile_name(row)},
           user.actor)
    return _profile_summary(updated)


@router.delete("/profiles/{profile_id}", status_code=status.HTTP_204_NO_CONTENT, response_model=None)
def delete_profile(profile_id: str, sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> Response:
    """For good, together with the question versions made from it. Refused
    while one of those versions is the one triage uses, or while the service map
    was loaded from it. Deleting never changes the service map."""
    store = QuestionSetStore(sb)
    row, _ = _load_profile(store, profile_id)
    versions = store.versions_using_profile(profile_id)
    live = [r["version"] for r in store.list_sets() if r["status"] == "active" and r["version"] in versions]
    if live:
        raise _problem(status.HTTP_409_CONFLICT,
                       f"Version {live[0]}, made from this profile, is the one triage uses. "
                       "Activate another version first.")
    if store.service_map_profile_id() == profile_id:
        raise _problem(status.HTTP_409_CONFLICT,
                       "The service map was loaded from this profile, so it can't be deleted. "
                       "Load another profile first.")
    store.delete_versions(versions)
    store.delete_profile(profile_id)
    _audit(sb, AuditEventType.TRIAGE_PROFILE_DELETED,
           {"profile_id": profile_id, "system": _profile_name(row), "sha256": row.get("sha256"),
            "filename": row.get("filename"), "deleted_versions": versions}, user.actor)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/profiles/{profile_id}")
def get_profile(profile_id: str, sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> dict:
    row = QuestionSetStore(sb).get_profile(profile_id)
    if row is None:
        raise _problem(status.HTTP_404_NOT_FOUND, "Profile not found")
    try:
        text = profile_yaml(SystemProfile.model_validate(row["content"]))
    except ValidationError:  # saved under older rules
        text = None
    return {**_profile_summary(row), "content": row["content"], "yaml": text}


@router.get("/profiles/{profile_id}/test-alerts")
def profile_test_alerts(profile_id: str, sb: Client = Depends(get_supabase),
                        samples: list[dict] = Depends(get_calibration_samples),
                        user: Principal = Depends(admin)) -> dict:
    """The labelled alerts a calibration tied to this profile would use, and
    the standard alerts left out because they don't match it."""
    _, profile = _load_profile(QuestionSetStore(sb), profile_id)
    alert_set = build_alert_set(profile, samples)
    facts = profile_facts(profile)
    return {**alert_set, "facts": {sid: facts(sid) for sid in alert_set["services"]},
            "summary": _alert_summary(alert_set)}


# ---------------------------------------------------------------------------
# Question sets: reading
# ---------------------------------------------------------------------------


@router.get("/question-sets/active")
def active_question_set(sb: Client = Depends(get_supabase), user: Principal = Depends(viewer)) -> dict:
    """Which question set triage uses now, and the escalation policy: all that
    incident pages need. Everything else about triage setup is for administrators."""
    active = next((r["version"] for r in QuestionSetStore(sb).list_sets() if r["status"] == "active"),
                  BUILTIN_VERSION)
    return {"active_version": active, "policy": asdict(TriagePolicy.from_env())}


@router.get("/question-sets")
def list_question_sets(sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> dict:
    store = QuestionSetStore(sb)
    rows = store.list_sets()
    active = next((r["version"] for r in rows if r["status"] == "active"), BUILTIN_VERSION)
    refs = _profile_refs(store, {r["profile_id"] for r in rows if r.get("profile_id")})
    none = {"profile_name": None, "profile_label": None}
    versions = [{**_version_summary(r, active), **refs.get(r.get("profile_id"), none)} for r in rows]
    versions.append({**_BUILTIN_SUMMARY, "active": active == BUILTIN_VERSION})
    return {"active_version": active, "versions": versions, "policy": asdict(TriagePolicy.from_env()),
            "current_profile_id": store.current_profile_id()}


@router.get("/question-sets/{version}")
def get_question_set(version: int, sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> dict:
    store = QuestionSetStore(sb)
    active = store.active_question_set()
    if version == BUILTIN_VERSION:
        return {**_BUILTIN_SUMMARY, "active": active.builtin, "questions": BUILTIN.spec,
                "changes_from_active": diff_specs(active.spec, BUILTIN.spec), "changes_from_builtin": [],
                "warnings": []}
    row = store.get_set(version)
    if row is None:
        raise _problem(status.HTTP_404_NOT_FOUND, f"Question set version {version} not found")
    return {
        **_version_summary(row, active.version),
        "questions": row["questions"],
        "warnings": row.get("warnings") or [],
        "review_note": row.get("review_note"),
        "changes_from_active": diff_specs(active.spec, row["questions"]),
        "changes_from_builtin": diff_specs(BUILTIN.spec, row["questions"]),
        "calibration_details": row.get("calibration"),
        # Earlier runs, newest first: each with its verdict, reasons and what replaced it (a rerun or an edit).
        "calibration_history": row.get("calibration_history") or [],
        # False when it was made from a profile older than the current one (the service map has moved on).
        "profile_is_current": (row["profile_id"] == store.current_profile_id()) if row.get("profile_id") else None,
        **(_profile_refs(store, {row["profile_id"]})[row["profile_id"]] if row.get("profile_id")
           else {"profile_name": None, "profile_label": None}),
        "origin": wording_origin(row["questions"], _base_spec(store, row), row.get("drafted_by_model"),
                                 row.get("ai_questions")),
    }


# ---------------------------------------------------------------------------
# Question sets: drafting
# ---------------------------------------------------------------------------


@router.post("/question-sets", status_code=status.HTTP_201_CREATED)
def save_manual_draft(
    payload: ManualDraftRequest,
    sb: Client = Depends(get_supabase),
    graph=Depends(get_service_graph),
    user: Principal = Depends(admin),
) -> dict:
    """A hand-written version (no AI). Same shape rules as an AI draft."""
    store = QuestionSetStore(sb)
    profile = _usable_profile(store, payload.profile_id)[1] if payload.profile_id else None
    try:
        spec = validate_spec(payload.questions, known_service_ids=_known_ids(profile, graph) or None)
    except QuestionSetValidationError as exc:
        raise _problem(status.HTTP_422_UNPROCESSABLE_ENTITY, "The questions don't have the required shape", exc.errors)
    base = store.active_question_set()
    row = store.create_draft(spec, user.actor, rationale=payload.rationale, profile_id=payload.profile_id,
                             based_on=base.version)
    _audit(sb, AuditEventType.QUESTION_SET_DRAFTED,
           {"version": row["version"], "based_on_version": base.version, "by": "hand",
            "profile_id": payload.profile_id}, user.actor)
    return _version_summary(row, base.version)


@router.patch("/question-sets/{version}")
def edit_question_set(
    version: int,
    payload: EditRequest,
    sb: Client = Depends(get_supabase),
    graph=Depends(get_service_graph),
    user: Principal = Depends(admin),
) -> dict:
    """Change a draft's wording by hand: an AI draft or a hand-written one,
    before or after calibration. A calibration result or approval is for the
    old wording, so it is cleared and the version must be calibrated again.
    Active, retired and rejected versions are history: edit a copy instead
    (POST /question-sets based on them)."""
    if version == BUILTIN_VERSION:
        raise _problem(status.HTTP_400_BAD_REQUEST, "The built-in version can't be edited; edit a copy instead")
    store = QuestionSetStore(sb)
    row = store.get_set(version)
    if row is None:
        raise _problem(status.HTTP_404_NOT_FOUND, f"Question set version {version} not found")
    if row["status"] not in QuestionSetStore.EDITABLE:
        raise _problem(status.HTTP_409_CONFLICT,
                       f"Version {version} is '{row['status']}', so it can't be changed in place; "
                       "edit a copy instead (it becomes a new draft)")
    if _calibration_running(row.get("calibration")):
        raise _problem(status.HTTP_409_CONFLICT, "Wait for the calibration to finish before editing")
    profile = _load_profile(store, row["profile_id"])[1] if row.get("profile_id") else None
    try:
        spec = validate_spec(payload.questions, known_service_ids=_known_ids(profile, graph) or None)
    except QuestionSetValidationError as exc:
        raise _problem(status.HTTP_422_UNPROCESSABLE_ENTITY, "The questions don't have the required shape", exc.errors)
    rationale = payload.rationale.strip() if payload.rationale and payload.rationale.strip() else None
    if spec == row["questions"] and (rationale is None or rationale == row.get("rationale")):
        raise _problem(status.HTTP_422_UNPROCESSABLE_ENTITY, "Nothing changed")
    # Keep the AI's own wording the first time a person edits an AI draft.
    ai_questions = row["questions"] if row.get("drafted_by_model") and not row.get("ai_questions") else None
    cleared = [what for what, present in (("calibration", bool(row.get("calibration"))),
                                          ("approval", row["status"] == "approved")) if present]
    _archive_run(store, row, "edit")  # its result was for the old wording, but stays on record
    try:
        updated = store.edit(version, spec, user.actor, rationale=rationale, ai_questions=ai_questions)
    except QuestionSetStateError as exc:
        raise _problem(status.HTTP_409_CONFLICT, str(exc))
    _audit(sb, AuditEventType.QUESTION_SET_EDITED,
           {"version": version, "changes": diff_specs(row["questions"], spec), "cleared": cleared}, user.actor)
    active = store.active_question_set()
    return {**_version_summary(updated, active.version), "cleared": cleared}


@router.post("/question-sets/draft", status_code=status.HTTP_201_CREATED)
def draft_from_profile(
    payload: DraftRequest,
    sb: Client = Depends(get_supabase),
    graph=Depends(get_service_graph),
    drafter: Drafter = Depends(get_drafter),
    user: Principal = Depends(admin),
) -> dict:
    store = QuestionSetStore(sb)
    _, profile = _usable_profile(store, payload.profile_id)
    base = store.active_question_set()
    try:
        draft = drafter(profile, base, _known_ids(None, graph), payload.scope)
    except DraftError as exc:
        code = status.HTTP_422_UNPROCESSABLE_ENTITY if exc.errors else status.HTTP_503_SERVICE_UNAVAILABLE
        raise _problem(code, str(exc), exc.errors or None)

    warnings = [f"profile text reads like instructions to an AI (treated as data): {w}"
                for w in injection_warnings(profile)]
    row = store.create_draft(draft.spec, user.actor, rationale=draft.rationale, profile_id=payload.profile_id,
                             based_on=base.version, drafted_by_model=draft.model, warnings=warnings)
    _audit(sb, AuditEventType.QUESTION_SET_DRAFTED, {
        "version": row["version"], "based_on_version": base.version, "by": "ai", "model": draft.model,
        "attempts": draft.attempts, "profile_id": payload.profile_id, "scope": payload.scope,
    }, user.actor)
    return {**_version_summary(row, base.version), "questions": row["questions"],
            "changes_from_active": diff_specs(base.spec, row["questions"]), "warnings": warnings}


# ---------------------------------------------------------------------------
# Question sets: calibration gate, approval, activation
# ---------------------------------------------------------------------------


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _step(status_: str, detail: str | None = None, error: str | None = None) -> dict:
    out = {"status": status_, "at": _now()}
    if detail:
        out["detail"] = detail
    if error:
        out["error"] = error
    return out


def _alert_summary(alert_set: dict) -> str:
    c = alert_set["counts"]
    parts = [f"{n} {label}" for label, n in (("from the profile's samples", c.get("profile", 0)),
                                             ("derived from its services", c.get("derived", 0)),
                                             ("on the severity level boundaries", c.get("rubric", 0)),
                                             ("standard", c.get("standard", 0)),
                                             ("added or relabelled by a person", c.get("override", 0))) if n]
    out = f"{len(alert_set['alerts'])} alerts: " + ", ".join(parts)
    if alert_set["excluded"]:
        out += f"; {len(alert_set['excluded'])} left out because they don't match the profile"
    return out


def _facts_fn(graph):
    if graph is None:
        return None
    def facts(service_id: str) -> dict | None:
        try:
            context = graph.get_service_context(service_id) or []
        except Exception:
            context = []
        return service_facts(graph, service_id, context) or None

    return facts


#: Progress is saved after this many Jev answers.
PROGRESS_EVERY = 5


def run_calibration(sb: Client, version: int, candidate: QuestionSet, baseline: QuestionSet | None,
                    samples: list[dict], classify_fn, facts_fn, actor: str,
                    profile_services: set[str] | None = None) -> None:
    """Runs in the background: the version on every sample, and the earlier
    version it is compared with (if any) too."""
    store = QuestionSetStore(sb)
    started = (store.get_set(version) or {}).get("calibration") or {}
    total = _jev_calls(len(samples), baseline)
    done = {"n": 0}

    def on_result(*_):
        done["n"] += 1
        if done["n"] % PROGRESS_EVERY == 0 and done["n"] < total:
            try:
                store.set_calibration(version, {**started, "progress": {"done": done["n"], "total": total}})
            except Exception:  # progress is only a nicety
                logger.warning("could not save calibration progress", exc_info=True)

    steps = dict(started.get("steps") or {})
    try:
        result = compare_question_sets(samples, candidate, baseline, TriagePolicy.from_env(), classify_fn, facts_fn,
                                       on_result=on_result)
        steps["evaluation"] = _step("completed", f"{total} Jev answers, {len(result['failed_samples'])} missing")
        gate = result["gate"]
        steps["gate"] = _step("completed" if gate["passed"] else "failed",
                              "Passed" if gate["passed"] else f"{len(gate['failures'])} criteria failed")
        calibration = {**started, "status": "completed", "finished_at": _now(), **result,
                       "progress": {"done": total, "total": total}, "steps": steps}
        alerts = (started.get("alert_set") or {}).get("alerts") or []
        facts = (started.get("alert_set") or {}).get("facts") or {}
        calibration["diagnostics"] = explain_gate(calibration, alerts=alerts, facts=facts,
                                                  candidate_spec=candidate.spec, profile_services=profile_services)
    except Exception as exc:
        logger.exception("question set calibration failed", extra={"version": version})
        error = f"{type(exc).__name__}: {str(exc)[:300]}"
        steps["evaluation"] = _step("failed", error=error)
        steps["gate"] = _step("skipped", "The alerts couldn't be evaluated")
        calibration = {**started, "status": "failed", "finished_at": _now(), "error": error, "steps": steps}
    store.set_calibration(version, calibration)
    gate = calibration.get("gate") or {}
    _audit(sb, AuditEventType.QUESTION_SET_CALIBRATED, {
        "version": version, "baseline_version": baseline.version if baseline else None,
        "status": calibration["status"],
        "passed": gate.get("passed"), "failures": gate.get("failures"), "samples": calibration.get("samples"),
    }, actor)


def _jev_calls(samples: int, baseline: QuestionSet | None) -> int:
    return samples * (2 if baseline is not None else 1)


def _calibration_running(cal: dict | None) -> bool:
    if not cal or cal.get("status") != "running":
        return False
    try:
        started = datetime.fromisoformat(cal["started_at"])
    except (KeyError, ValueError):
        return False
    return datetime.now(timezone.utc) - started < CALIBRATION_STALE_AFTER


@router.post("/question-sets/{version}/calibrate", status_code=status.HTTP_202_ACCEPTED)
def calibrate(
    version: int,
    background: BackgroundTasks,
    sb: Client = Depends(get_supabase),
    graph=Depends(get_service_graph),
    classify_fn=Depends(get_classifier),
    samples: list[dict] = Depends(get_calibration_samples),
    user: Principal = Depends(admin),
    payload: CalibrateRequest | None = None,
) -> dict:
    payload = payload or CalibrateRequest()
    if version == BUILTIN_VERSION:
        raise _problem(status.HTTP_400_BAD_REQUEST, "The built-in version is the reference; calibrate a draft instead")
    store = QuestionSetStore(sb)
    row = store.get_set(version)
    if row is None:
        raise _problem(status.HTTP_404_NOT_FOUND, f"Question set version {version} not found")
    if row["status"] not in ("draft", "approved", "retired"):
        raise _problem(status.HTTP_409_CONFLICT, f"Version {version} is '{row['status']}' and can't be calibrated")
    if _calibration_running(row.get("calibration")):
        raise _problem(status.HTTP_409_CONFLICT, "A calibration of this version is already running")

    if row["status"] == "active":
        raise _problem(status.HTTP_409_CONFLICT, "This version is already active")
    # Compared only with an earlier version of the same system profile, as information.
    baseline = store.previous_of_profile(version, row.get("profile_id"))
    _archive_run(store, row, "rerun")  # the run this one replaces stays visible
    started_at = _now()
    record: dict = {"status": "running", "started_at": started_at,
                    "baseline_version": baseline.version if baseline else None,
                    "started_by": user.actor, "steps": {},
                    "alert_overrides": [o.model_dump(exclude_none=True) for o in payload.alert_overrides]}
    profile_id = row.get("profile_id")
    profile_services: set[str] | None = None
    if profile_id:
        # Test on alerts that match the profile, with the facts the profile gives.
        prow = store.get_profile(profile_id)
        try:
            if prow is None:
                raise ValueError("the profile tied to this version no longer exists")
            profile = SystemProfile.model_validate(prow["content"])
        except (ValueError, ValidationError) as exc:
            record["steps"]["profile"] = _step("failed", error=f"Couldn't read the system profile: {exc}"[:300])
            _fail_before_start(store, version, record, "The system profile couldn't be read")
        record["steps"]["profile"] = _step("completed", f"{profile.system.name}: "
                                                        f"{len(profile.services)} services")
        alert_set = build_alert_set(profile, samples, [o.model_dump(exclude_none=True)
                                                       for o in payload.alert_overrides],
                                    include_standard=payload.include_standard)
        if not alert_set["alerts"]:
            record["steps"]["alerts"] = _step("failed", error="No test alert matches this profile")
            _fail_before_start(store, version, record, "No test alert matches this profile",
                               [f"{e['id']}: {'; '.join(e['reasons'])}" for e in alert_set["excluded"]][:20])
        facts_fn = profile_facts(profile)
        alert_set["facts"] = {sid: facts_for_jev(facts_fn(sid)) for sid in alert_set["services"]}  # what Jev sees
        alert_set["source"] = "profile"
        alert_set["profile_id"] = profile_id
        profile_services = {s.id for s in profile.services}
        all_samples = samples_for_calibration(alert_set)
    else:
        record["steps"]["profile"] = _step("skipped", "No system profile is tied to this version")
        all_samples = [{k: s[k] for k in ("id", "service_id", "alert", "expected_category", "expected_severity")}
                       for s in samples]
        facts_fn = _facts_fn(graph)
        alert_set = {"source": "standard", "alerts": [{**s, "source": "standard", "warnings": []}
                                                      for s in all_samples],
                     "excluded": [], "overrides": [], "services": sorted({s["service_id"] for s in all_samples}),
                     "counts": {"standard": len(all_samples)}}
        alert_set["facts"] = {sid: facts_for_jev(facts_fn(sid)) if facts_fn else None
                              for sid in alert_set["services"]}
    record["steps"]["alerts"] = _step("completed", _alert_summary(alert_set))
    calls = _jev_calls(len(all_samples), baseline)
    record["steps"]["evaluation"] = _step("running", f"{calls} Jev calls")
    record.update(samples=len(all_samples), alert_set=alert_set, progress={"done": 0, "total": calls})
    store.set_calibration(version, record)
    candidate = QuestionSet(version, row["questions"])
    background.add_task(run_calibration, sb, version, candidate, baseline, all_samples, classify_fn,
                        facts_fn, user.actor, profile_services)
    return {"version": version, "status": "running", "baseline_version": baseline.version if baseline else None,
            "samples": len(all_samples), "jev_calls": calls,
            "alert_counts": alert_set["counts"], "excluded": len(alert_set["excluded"])}


def _archive_run(store: QuestionSetStore, row: dict, ended_by: str) -> None:
    """Keep the current calibration run in the version's history before it is
    replaced. A missing history column (migration not applied yet) must not
    stop the calibration or the edit, so it is logged instead."""
    try:
        store.archive_calibration(row, ended_by)
    except Exception:
        logger.warning("could not keep the earlier calibration run (apply migration "
                       "20261209020000_calibration_history.sql)", extra={"version": row.get("version")},
                       exc_info=True)


def _fail_before_start(store: QuestionSetStore, version: int, record: dict, message: str,
                       errors: list[str] | None = None):
    """Record why the calibration couldn't start (the process view shows it), then answer 422."""
    store.set_calibration(version, {**record, "status": "failed", "finished_at": _now(), "error": message})
    raise _problem(status.HTTP_422_UNPROCESSABLE_ENTITY, message, errors)


@router.post("/question-sets/{version}/approve")
def approve(version: int, payload: NoteRequest | None = None, sb: Client = Depends(get_supabase),
            user: Principal = Depends(admin)) -> dict:
    store = QuestionSetStore(sb)
    row = store.get_set(version)
    if row is None:
        raise _problem(status.HTTP_404_NOT_FOUND, f"Question set version {version} not found")
    cal = row.get("calibration") or {}
    if cal.get("status") != "completed":
        raise _problem(status.HTTP_409_CONFLICT, "Run the calibration first and wait for it to finish")
    active = store.active_question_set()
    gate = cal.get("gate") or {}
    if not gate.get("passed"):
        raise _problem(status.HTTP_409_CONFLICT, "This version didn't pass the calibration gate",
                       gate.get("failures") or None)
    try:
        updated = store.approve(version, user.actor)
    except QuestionSetStateError as exc:
        raise _problem(status.HTTP_409_CONFLICT, str(exc))
    _audit(sb, AuditEventType.QUESTION_SET_APPROVED,
           {"version": version, "note": payload.note if payload else None}, user.actor)
    return _version_summary(updated, active.version)


@router.post("/question-sets/{version}/reject")
def reject(version: int, payload: NoteRequest | None = None, sb: Client = Depends(get_supabase),
           user: Principal = Depends(admin)) -> dict:
    store = QuestionSetStore(sb)
    note = payload.note if payload else None
    try:
        updated = store.reject(version, user.actor, note)
    except QuestionSetNotFoundError:
        raise _problem(status.HTTP_404_NOT_FOUND, f"Question set version {version} not found")
    except QuestionSetStateError as exc:
        raise _problem(status.HTTP_409_CONFLICT, str(exc))
    _audit(sb, AuditEventType.QUESTION_SET_REJECTED, {"version": version, "note": note}, user.actor)
    return _version_summary(updated, store.active_question_set().version)


@router.post("/question-sets/{version}/activate")
def activate(version: int, sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> dict:
    store = QuestionSetStore(sb)
    previous = store.active_question_set().version
    try:
        store.activate(version, user.actor)
    except QuestionSetNotFoundError:
        raise _problem(status.HTTP_404_NOT_FOUND, f"Question set version {version} not found")
    except QuestionSetStateError as exc:
        raise _problem(status.HTTP_409_CONFLICT, str(exc))
    clear_active_cache()
    _audit(sb, AuditEventType.QUESTION_SET_ACTIVATED,
           {"version": version, "previous_version": previous}, user.actor)
    return {"active_version": version, "previous_version": previous}
