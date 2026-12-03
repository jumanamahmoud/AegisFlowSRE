"""
backend/routers/triage_setup.py
================================
Tailored triage questions (docs/tailored-triage-design.md). Mounted at ``/triage``.

Endpoints                                         who
---------                                         ---
POST /triage/profiles                             admin    upload a system profile (YAML/JSON text);
                                                           optionally import its services (FR-30)
POST /triage/profiles/validate                    admin    check a profile and show what's in it; saves nothing
GET  /triage/profiles                             admin    uploaded profiles, newest first
GET  /triage/profiles/{id}                        admin    one profile, also as YAML to edit and upload again
GET  /triage/question-sets                        viewer   every version and which one is active
GET  /triage/question-sets/{version}              viewer   one version, with what it changes vs the active one
POST /triage/question-sets                        admin    save a hand-written draft
POST /triage/question-sets/draft                  admin    draft a version from a profile with the AI
POST /triage/question-sets/{version}/calibrate    admin    run the calibration gate (in the background)
POST /triage/question-sets/{version}/approve      admin    approve a draft that passed the gate
POST /triage/question-sets/{version}/reject       admin    reject a draft
POST /triage/question-sets/{version}/activate     admin    make it the wording triage uses
                                                           (version 0 = back to the built-in wording)

Nothing goes live without a person: a draft must pass calibration, be
approved and then be activated. Every step is on the audit timeline.
"""

from __future__ import annotations

import json
import logging
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Literal, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, status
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
from engine.question_drafter import Draft, DraftError, draft_question_set
from engine.service_facts import service_facts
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
from services.profile_import import import_profile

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


class ProfileUploadRequest(BaseModel):
    content: str = Field(min_length=1, max_length=MAX_PROFILE_BYTES,
                         description="The profile file's text (YAML or JSON)")
    filename: Optional[str] = Field(default=None, max_length=200)
    notes: Optional[str] = Field(default=None, max_length=MAX_NOTES_BYTES,
                                 description="Optional: a Markdown notes file's text (architecture, runbooks, "
                                             "past incidents), given to the AI with the profile")
    notes_filename: Optional[str] = Field(default=None, max_length=200)
    import_services: bool = Field(default=False, description="Also add/update its services in the service map")


class DraftRequest(BaseModel):
    profile_id: str
    scope: Literal["full", "category"] = Field(
        default="full", description="full: reword all three questions. category: reword only the category "
                                    "question; severity and escalation stay as in the active version")


class ManualDraftRequest(BaseModel):
    questions: dict[str, Any]
    rationale: Optional[str] = Field(default=None, max_length=1000)
    profile_id: Optional[str] = None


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
            ids.update(d["name"] for d in graph.get_service_context(sid) or [] if isinstance(d.get("name"), str))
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
    return {k: row.get(k) for k in ("id", "sha256", "filename", "uploaded_by", "uploaded_at")} | {"summary": summary}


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
        "calibration": _gate(row),
    }


_BUILTIN_SUMMARY = {
    "version": BUILTIN_VERSION, "status": "built-in", "rationale": "The generic wording shipped with AegisFlow.",
    "profile_id": None, "based_on_version": None, "drafted_by_model": None, "created_by": "system",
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
def validate_profile(payload: ProfileUploadRequest, user: Principal = Depends(admin)) -> dict:
    """A dry run: the same checks as an upload, with nothing saved or imported."""
    profile, sha256, _ = _parse_upload(payload)
    return {"sha256": sha256, "summary": profile.summary(), "warnings": injection_warnings(profile),
            "content": profile.model_dump(mode="json", exclude_none=True)}


@router.post("/profiles", status_code=status.HTTP_201_CREATED)
def upload_profile(
    payload: ProfileUploadRequest,
    sb: Client = Depends(get_supabase),
    graph=Depends(get_service_graph),
    user: Principal = Depends(admin),
) -> dict:
    profile, sha256, notes_sha256 = _parse_upload(payload)
    store = QuestionSetStore(sb)
    row = store.save_profile(profile.model_dump(mode="json", exclude_none=True), sha256, payload.filename, user.actor)
    warnings = injection_warnings(profile)
    _audit(sb, AuditEventType.TRIAGE_PROFILE_UPLOADED,
           {"profile_id": row["id"], "sha256": sha256, "filename": payload.filename, **profile.summary(),
            "notes_sha256": notes_sha256, "notes_filename": payload.notes_filename if profile.notes else None,
            "warnings": len(warnings)}, user.actor)

    report = None
    if payload.import_services:
        if graph is None:
            raise _problem(status.HTTP_503_SERVICE_UNAVAILABLE,
                           "The profile was saved, but the service map can't be reached, so nothing was imported.")
        report = import_profile(graph, profile)
        _audit(sb, AuditEventType.TRIAGE_PROFILE_IMPORTED, {
            "profile_id": row["id"],
            "services_created": len(report["services_created"]),
            "services_restored": len(report["services_restored"]),
            "services_updated": len(report["services_updated"]),
            "services_retired": report["services_retired"],
            "dependencies": report["dependencies"],
            "errors": len(report["errors"]),
        }, user.actor)

    return {**_profile_summary(row), "warnings": warnings, "import": report}


@router.get("/profiles")
def list_profiles(sb: Client = Depends(get_supabase), user: Principal = Depends(admin)) -> list[dict]:
    return [_profile_summary(r) for r in QuestionSetStore(sb).list_profiles()]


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


# ---------------------------------------------------------------------------
# Question sets: reading
# ---------------------------------------------------------------------------


@router.get("/question-sets")
def list_question_sets(sb: Client = Depends(get_supabase), user: Principal = Depends(viewer)) -> dict:
    store = QuestionSetStore(sb)
    rows = store.list_sets()
    active = next((r["version"] for r in rows if r["status"] == "active"), BUILTIN_VERSION)
    versions = [_version_summary(r, active) for r in rows]
    versions.append({**_BUILTIN_SUMMARY, "active": active == BUILTIN_VERSION})
    return {"active_version": active, "versions": versions, "policy": asdict(TriagePolicy.from_env())}


@router.get("/question-sets/{version}")
def get_question_set(version: int, sb: Client = Depends(get_supabase), user: Principal = Depends(viewer)) -> dict:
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
    profile = _load_profile(store, payload.profile_id)[1] if payload.profile_id else None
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


@router.post("/question-sets/draft", status_code=status.HTTP_201_CREATED)
def draft_from_profile(
    payload: DraftRequest,
    sb: Client = Depends(get_supabase),
    graph=Depends(get_service_graph),
    drafter: Drafter = Depends(get_drafter),
    user: Principal = Depends(admin),
) -> dict:
    store = QuestionSetStore(sb)
    _, profile = _load_profile(store, payload.profile_id)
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


def _profile_samples(store: QuestionSetStore, profile_id: str | None) -> list[dict]:
    if not profile_id:
        return []
    row = store.get_profile(profile_id)
    if row is None:
        return []
    profile = SystemProfile.model_validate(row["content"])
    return [{"id": f"profile-{i:02}", **s.model_dump()} for i, s in enumerate(profile.sample_alerts, 1)]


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


def run_calibration(sb: Client, version: int, candidate: QuestionSet, baseline: QuestionSet,
                    samples: list[dict], classify_fn, facts_fn, actor: str) -> None:
    """Runs in the background: both versions on every sample (2 Jev calls each)."""
    store = QuestionSetStore(sb)
    started = (store.get_set(version) or {}).get("calibration") or {}
    try:
        result = compare_question_sets(samples, candidate, baseline, TriagePolicy.from_env(), classify_fn, facts_fn)
        calibration = {**started, "status": "completed", "finished_at": datetime.now(timezone.utc).isoformat(),
                       **result}
    except Exception as exc:
        logger.exception("question set calibration failed", extra={"version": version})
        calibration = {**started, "status": "failed", "finished_at": datetime.now(timezone.utc).isoformat(),
                       "error": f"{type(exc).__name__}: {str(exc)[:300]}"}
    store.set_calibration(version, calibration)
    gate = calibration.get("gate") or {}
    _audit(sb, AuditEventType.QUESTION_SET_CALIBRATED, {
        "version": version, "baseline_version": baseline.version, "status": calibration["status"],
        "passed": gate.get("passed"), "failures": gate.get("failures"), "samples": calibration.get("samples"),
    }, actor)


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
) -> dict:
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

    baseline = store.active_question_set()
    if baseline.version == version:
        raise _problem(status.HTTP_409_CONFLICT, "This version is already active")
    all_samples = list(samples) + _profile_samples(store, row.get("profile_id"))
    store.set_calibration(version, {
        "status": "running", "started_at": datetime.now(timezone.utc).isoformat(),
        "baseline_version": baseline.version, "samples": len(all_samples), "started_by": user.actor,
    })
    candidate = QuestionSet(version, row["questions"])
    background.add_task(run_calibration, sb, version, candidate, baseline, all_samples, classify_fn,
                        _facts_fn(graph), user.actor)
    return {"version": version, "status": "running", "baseline_version": baseline.version,
            "samples": len(all_samples), "jev_calls": 2 * len(all_samples)}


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
    if cal.get("baseline_version") != active.version:
        raise _problem(status.HTTP_409_CONFLICT,
                       f"It was calibrated against version {cal.get('baseline_version')}, but version "
                       f"{active.version} is active now. Run the calibration again.")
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
