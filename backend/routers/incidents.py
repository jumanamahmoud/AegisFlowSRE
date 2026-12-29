"""
backend/routers/incidents.py
=============================
AegisFlow – Incidents router.

Mounts at ``/incidents`` (prefix set in main.py).

Endpoints                                                    minimum role
---------                                                    ------------
GET    /                          — list incidents             viewer
                                    (?needs_review=true is the human review queue, FR-14;
                                     filters: status, service_id, severity, assigned_to,
                                     opened_from, opened_to)
GET    /summary                   — incident counts by status  viewer
POST   /                          — create an incident         responder
POST   /analyze                   — queue an analysis (202)    responder
GET    /{incident_id}             — incident + analysis_status viewer
POST   /{incident_id}/review      — mark triage reviewed       responder
PATCH  /{incident_id}/triage      — correct category/severity  responder
                                    (FR-44; also completes a pending review)
POST   /{incident_id}/ai-analysis — run the AI analysis even   responder
                                    for a low-risk alert (FR-45, 202)
PATCH  /{incident_id}/status      — lifecycle (FR-15)          responder
PUT    /{incident_id}/resolution  — what caused it, what fixed it  its owner (FR-12)
POST   /{incident_id}/hand-over   — give it to another responder  its owner (FR-16)
GET    /{incident_id}/analyses    — saved analyses             viewer
GET    /{incident_id}/timeline    — audit timeline (FR-17)     viewer

Every endpoint requires a signed-in user (FR-32, see core/auth.py); the
audit ``actor`` is always the authenticated user, never request input.

NOTE: ``POST /analyze`` and ``GET /summary`` are defined before the
``/{incident_id}`` routes so FastAPI does not read "analyze" or "summary" as an
``incident_id``.

"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime
from typing import Any, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field, StringConstraints
from supabase import Client
from typing_extensions import Annotated

from core.auth import Principal, Role, require_responder, require_role
from core.logging import request_id_var
from database.incident_store import (
    AnalysisAlreadyPendingError,
    ConcurrentUpdateError,
    DuplicateActiveIncidentError,
    IncidentClosedError,
    IncidentNotFoundError,
    IncidentStore,
    ReviewNotPendingError,
)
from database.supabase_client import get_supabase
from models.incident import IncidentStatus, InvalidTransitionError
from database.knowledge_store import MIGRATION as KNOWLEDGE_MIGRATION, not_migrated
from database.oncall_store import OncallStore
from routers.admin import _emails_by_id, assignable_people
from routers.communication import not_set_up as postmortems_not_set_up
from services.communication import wake as wake_communication
from services.escalation import _missing_tables
from services.escalation import PAGEABLE_SEVERITIES, wake as wake_escalation
from services.incident_actions import (
    NotOwnerError,
    NotPickedUpError,
    NotStartedError,
    PostmortemNeededError,
    ResolutionNeededError,
    change_status,
    hand_over,
    record_resolution,
)
from services.slack import refresh_later as refresh_slack_later
from services.analysis_queue import AnalysisQueue, get_analysis_queue

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Dependencies (overridden in tests)
# ---------------------------------------------------------------------------


def get_store(client: Client = Depends(get_supabase)) -> IncidentStore:
    return IncidentStore(client)


viewer = require_role(Role.VIEWER)
responder = require_responder()  # administrators only look

AnalysisStatus = Literal["none", "queued", "running", "completed", "failed"]


# ---------------------------------------------------------------------------
# Pydantic models
# ---------------------------------------------------------------------------


class IncidentCreateRequest(BaseModel):
    """Payload for creating a new incident record."""

    service_id: str = Field(min_length=1, max_length=200)
    alert: str = Field(min_length=1, max_length=20000)
    metadata: dict = {}


class IncidentAnalyzeRequest(BaseModel):
    """Payload for triggering a full pipeline analysis.

    Omit ``incident_id`` to create a new incident for this alert; pass it to
    re-analyse an existing incident (its stored alert and service are used).
    """

    service_id: str = Field(min_length=1, max_length=200)
    alert: str = Field(min_length=1, max_length=20000)
    incident_id: Optional[str] = None
    metadata: dict = {}


class IntakeCountResponse(BaseModel):
    """How many alerts (from tools) and tickets (from people) fed an incident."""
    alerts: int = 0
    tickets: int = 0


class OriginCountsResponse(BaseModel):
    """How many incidents a ticket opened, and how many alerts or the API did."""
    alert: int
    ticket: int


class IncidentResponse(BaseModel):
    """Shape of an incident record returned from Supabase."""

    id: str
    #: Short running number, shown as INC-<n> (None until the migration is applied).
    number: Optional[int] = None
    service_id: str
    alert: str
    metadata: dict
    created_at: str
    status: IncidentStatus = IncidentStatus.OPEN
    incident_category: Optional[str] = None
    severity: Optional[str] = None
    updated_at: Optional[str] = None
    acknowledged_at: Optional[str] = None
    resolved_at: Optional[str] = None
    closed_at: Optional[str] = None
    analysis_status: AnalysisStatus = "none"
    analysis_error: Optional[str] = None
    analysis_updated_at: Optional[str] = None
    source: Optional[str] = None
    # Phase 4: grouping (FR-13) and human review (FR-14)
    probable_cause: Optional[dict[str, Any]] = None
    grouped_services: list[str] = []
    needs_review: bool = False
    review_reasons: list[str] = []
    reviewed_at: Optional[str] = None
    reviewed_by: Optional[str] = None
    # Phase 5: who is working on it (FR-16)
    assigned_to: Optional[str] = None
    assigned_to_email: Optional[str] = None
    assigned_at: Optional[str] = None
    # Phase 6: a person corrected the triage (FR-44)
    triage_corrected_at: Optional[str] = None
    triage_corrected_by: Optional[str] = None
    # Phase 10: what really caused it and what fixed it (FR-12)
    root_cause: Optional[str] = None
    fix: Optional[str] = None
    resolution_recorded_at: Optional[str] = None
    resolution_recorded_by: Optional[str] = None
    # Phase 13: doesn't count in the reports (FR-27)
    left_out_of_reports: bool = False
    # Only with ?with_intake=true on the list
    intake: Optional[IntakeCountResponse] = None
    #: On the list: who is being paged for it right now (names), if anyone.
    paging: list[str] = []


Category = Literal["infrastructure", "application", "database", "dependency", "security", "unknown"]
SeverityLabel = Literal["Low", "Moderate", "High", "Critical"]


class TriageCorrectionRequest(BaseModel):
    """Set at least one of ``incident_category`` and ``severity``."""

    incident_category: Optional[Category] = None
    severity: Optional[SeverityLabel] = None
    note: Optional[str] = Field(default=None, max_length=2000)


class HandOverRequest(BaseModel):
    """``user_id`` of the active responder who takes the incident over."""

    user_id: str = Field(min_length=1, max_length=64)


class StatusSummaryResponse(BaseModel):
    open: int = 0
    mitigating: int = 0
    resolved: int = 0
    closed: int = 0
    active: int = 0  # open + mitigating: still needs work
    #: Waiting for a person to check the triage (the review queue).
    needs_review: int = 0
    #: Being paged right now, and how many of those are Critical.
    paging: int = 0
    paging_critical: int = 0


class ReviewRequest(BaseModel):
    note: Optional[str] = Field(default=None, max_length=2000)


Explanation = Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=2000)]


class StatusChangeRequest(BaseModel):
    """Closing needs a published postmortem, which already recorded the
    ``root_cause`` and ``fix``; giving them here replaces them."""

    status: IncidentStatus
    note: Optional[str] = Field(default=None, max_length=2000)
    root_cause: Optional[Explanation] = None
    fix: Optional[Explanation] = None


class ResolutionRequest(BaseModel):
    root_cause: Explanation
    fix: Explanation


class AnalyzeAcceptedResponse(BaseModel):
    """Returned at once; poll ``status_url`` until analysis_status is
    'completed' (then read /analyses) or 'failed'."""

    incident_id: str
    analysis_status: AnalysisStatus
    status_url: str
    analyses_url: str


class AnalysisResponse(BaseModel):
    id: str
    incident_id: str
    incident_category: str
    severity_score: int
    severity: str
    escalation_noul: float
    needs_escalation: bool
    analysis_source: str
    llm_reasoning: Optional[str] = None
    model_name: Optional[str] = None
    prompt_tokens: Optional[int] = None
    completion_tokens: Optional[int] = None
    total_tokens: Optional[int] = None
    llm_latency_ms: Optional[int] = None
    category_confidence: Optional[float] = None
    severity_confidence: Optional[float] = None
    question_set_version: Optional[int] = None  # which triage wording was used (0 = built-in)
    needs_review: bool = False
    review_reasons: list[str] = []
    service_context: list = []
    blast_radius: list = []
    started_at: str
    completed_at: str
    created_at: str


class AuditEventResponse(BaseModel):
    id: int
    incident_id: Optional[str]
    event_type: str
    actor: str
    payload: dict[str, Any]
    occurred_at: str
    recorded_at: str


def _incident(record: dict) -> IncidentResponse:
    return IncidentResponse(**{
        **record,
        "metadata": record.get("metadata") or {},
        "grouped_services": record.get("grouped_services") or [],
        "review_reasons": record.get("review_reasons") or [],
        "needs_review": bool(record.get("needs_review")),
    })


def _paging_by_incident(store: IncidentStore) -> dict[str, list[str]]:
    """Incidents being paged right now -> the user ids paged at the current step.
    Empty when on-call isn't set up (its tables are missing)."""
    try:
        pages = OncallStore(store._sb).active_pages()
    except Exception as exc:  # noqa: BLE001 - the dashboard works without on-call
        if _missing_tables(exc):
            return {}
        raise
    return {p["incident_id"]: list(p.get("paged_user_ids") or []) for p in pages}


def _paged_names(store: IncidentStore, paging: dict[str, list[str]]) -> dict[str, list[str]]:
    """The names of the people being paged for each incident."""
    ids = {u for users in paging.values() for u in users}
    if not ids:
        return {}
    rows = store._sb.table("user_roles").select("user_id,display_name").in_("user_id", list(ids)).execute().data or []
    names = {r["user_id"]: r.get("display_name") for r in rows}
    if not all(names.get(u) for u in ids):
        try:
            emails = _emails_by_id(store._sb)
        except Exception:  # noqa: BLE001 - names are a nicety; never fail the list for them
            emails = {}
        names = {u: names.get(u) or emails.get(u) or "someone" for u in ids}
    return {i: [names[u] for u in users if u in names] for i, users in paging.items()}


def _is_uuid(value: str) -> bool:
    try:
        uuid.UUID(value)
        return True
    except ValueError:
        return False


def _knowledge_not_set_up() -> HTTPException:
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                         detail="The cause and fix can't be saved yet: an administrator needs to apply "
                                f"supabase/migrations/{KNOWLEDGE_MIGRATION}")


def _not_found() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident not found")


# ---------------------------------------------------------------------------
# Router
# ---------------------------------------------------------------------------

router = APIRouter(tags=["incidents"])


@router.post(
    "/analyze", status_code=status.HTTP_202_ACCEPTED, response_model=AnalyzeAcceptedResponse
)
def analyze_incident(
    payload: IncidentAnalyzeRequest,
    store: IncidentStore = Depends(get_store),
    queue: AnalysisQueue = Depends(get_analysis_queue),
    user: Principal = Depends(responder),
) -> AnalyzeAcceptedResponse:
    """POST /incidents/analyze — Store the alert, queue the analysis, return 202.

    The incident is written *before* any processing, so an alert is never lost
    even if the analysis later fails or the server restarts (it is resumed).
    Omit ``incident_id`` to create a new incident; pass it to re-analyse one.
    409 if an analysis of that incident is already queued or running.
    """
    try:
        if payload.incident_id is None:
            incident_id = store.create_incident(
                payload.service_id, payload.alert, payload.metadata, actor=user.actor
            )["id"]
        else:
            incident_id = payload.incident_id
        store.enqueue_analysis(incident_id, actor=user.actor, request_id=request_id_var.get())
    except IncidentNotFoundError:
        raise _not_found()
    except AnalysisAlreadyPendingError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))

    queue.submit(incident_id)
    return AnalyzeAcceptedResponse(
        incident_id=incident_id,
        analysis_status="queued",
        status_url=f"/incidents/{incident_id}",
        analyses_url=f"/incidents/{incident_id}/analyses",
    )


@router.get("/", response_model=list[IncidentResponse])
def list_incidents(
    status_filter: Optional[IncidentStatus] = Query(default=None, alias="status"),
    needs_review: Optional[bool] = None,
    service_id: Optional[str] = Query(default=None, max_length=200),
    severity: Optional[str] = Query(default=None, max_length=20,
                                    description='e.g. "High"; "pending" = not triaged yet'),
    assigned_to: Optional[str] = Query(default=None, max_length=64,
                                       description='a user id, or "none" for unassigned'),
    opened_from: Optional[datetime] = Query(default=None, description="ISO time with timezone"),
    opened_to: Optional[datetime] = Query(default=None, description="ISO time with timezone"),
    origin: Optional[Literal["ticket", "alert"]] = Query(
        default=None, description="ticket: opened by a ticket a person filed; alert: by a monitoring alert or the API"),
    with_intake: bool = Query(default=False, description="also count the alerts and tickets that fed each incident"),
    limit: int = Query(default=50, ge=1, le=200),
    store: IncidentStore = Depends(get_store),
    user: Principal = Depends(viewer),
) -> list[IncidentResponse]:
    """GET /incidents/ — Newest first. ``?needs_review=true`` lists incidents
    whose triage was uncertain and is waiting for a person (FR-14)."""
    for name, value in (("opened_from", opened_from), ("opened_to", opened_to)):
        if value is not None and value.tzinfo is None:
            raise HTTPException(status_code=422, detail=f"{name} must include a timezone")
    if assigned_to not in (None, "none") and not _is_uuid(assigned_to):
        return []
    rows = store.list_incidents(
        status=status_filter.value if status_filter else None,
        needs_review=needs_review, service_id=service_id, severity=severity,
        assigned_to=assigned_to,
        opened_from=opened_from.isoformat() if opened_from else None,
        opened_to=opened_to.isoformat() if opened_to else None,
        origin=origin,
        limit=limit,
    )
    out = [_incident(r) for r in rows]
    paging = _paging_by_incident(store)
    if paging:
        names = _paged_names(store, {i.id: paging[i.id] for i in out if i.id in paging})
        for inc in out:
            if inc.id in names:
                inc.paging = names[inc.id]
    if with_intake:
        counts = store.intake_counts([r["id"] for r in rows])
        for inc in out:
            inc.intake = IntakeCountResponse(**counts.get(inc.id, {}))
    return out


@router.get("/origins", response_model=OriginCountsResponse)
def incident_origins(
    store: IncidentStore = Depends(get_store),
    user: Principal = Depends(viewer),
) -> OriginCountsResponse:
    """GET /incidents/origins — How many incidents tickets opened, and how many
    alerts from tools (or the API) did."""
    return OriginCountsResponse(**store.origin_counts())


@router.get("/summary", response_model=StatusSummaryResponse)
def incident_summary(
    store: IncidentStore = Depends(get_store),
    user: Principal = Depends(viewer),
) -> StatusSummaryResponse:
    """GET /incidents/summary — How many incidents are in each status."""
    counts = store.status_counts()
    mitigating = counts.get("mitigating", 0) + counts.get("acknowledged", 0)  # legacy rows
    paging = _paging_by_incident(store)
    critical = 0
    if paging:
        critical = sum(1 for i in store.get_many(list(paging)) if i.get("severity") == "Critical")
    return StatusSummaryResponse(
        open=counts.get("open", 0), mitigating=mitigating,
        resolved=counts.get("resolved", 0), closed=counts.get("closed", 0),
        active=counts.get("open", 0) + mitigating,
        needs_review=store.review_count(), paging=len(paging), paging_critical=critical,
    )


@router.post("/", status_code=status.HTTP_201_CREATED, response_model=IncidentResponse)
def create_incident(
    payload: IncidentCreateRequest,
    store: IncidentStore = Depends(get_store),
    user: Principal = Depends(responder),
) -> IncidentResponse:
    """POST /incidents/ — Create an incident in status ``open``."""
    created = store.create_incident(payload.service_id, payload.alert, payload.metadata, actor=user.actor)
    return _incident(created)


@router.get("/{incident_id}", status_code=status.HTTP_200_OK, response_model=IncidentResponse)
def get_incident(
    incident_id: str,
    store: IncidentStore = Depends(get_store),
    user: Principal = Depends(viewer),
) -> IncidentResponse:
    """GET /incidents/{incident_id} — Retrieve a single incident, or 404."""
    try:
        return _incident(store.get_incident(incident_id))
    except IncidentNotFoundError:
        raise _not_found()


@router.post("/{incident_id}/review", response_model=IncidentResponse)
def complete_review(
    incident_id: str,
    payload: ReviewRequest,
    store: IncidentStore = Depends(get_store),
    user: Principal = Depends(responder),
) -> IncidentResponse:
    """POST /incidents/{incident_id}/review — A person has checked an uncertain
    triage (FR-14). Clears the flag and records who reviewed it and when.
    409 if no review is pending. To change the category or severity instead,
    use ``PATCH /{incident_id}/triage`` (FR-44)."""
    try:
        return _incident(store.complete_review(incident_id, user.actor, payload.note))
    except IncidentNotFoundError:
        raise _not_found()
    except ReviewNotPendingError:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="This incident is not waiting for review")


@router.patch("/{incident_id}/triage", response_model=IncidentResponse)
def correct_triage(
    incident_id: str,
    payload: TriageCorrectionRequest,
    store: IncidentStore = Depends(get_store),
    user: Principal = Depends(responder),
) -> IncidentResponse:
    """PATCH /incidents/{incident_id}/triage — A person sets the category
    and/or severity (FR-44). Recorded as ``triage.corrected`` with the old and
    new values; later analyses keep it. A pending review is completed too.
    422 if nothing changes; 409 if the incident is closed."""
    if payload.incident_category is None and payload.severity is None:
        raise HTTPException(status_code=422, detail="Choose a category or a severity to change")
    note = payload.note.strip() if payload.note and payload.note.strip() else None
    try:
        corrected = store.correct_triage(
            incident_id, user.actor, category=payload.incident_category, severity=payload.severity, note=note,
        )
        # Rated High or Critical by a person: page on-call now, not at the next pass (FR-21).
        if payload.severity in PAGEABLE_SEVERITIES:
            wake_escalation()
        return _incident(corrected)
    except IncidentNotFoundError:
        raise _not_found()
    except IncidentClosedError:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A closed incident can't be changed")
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))


@router.post(
    "/{incident_id}/ai-analysis", status_code=status.HTTP_202_ACCEPTED, response_model=AnalyzeAcceptedResponse
)
def request_ai_analysis(
    incident_id: str,
    store: IncidentStore = Depends(get_store),
    queue: AnalysisQueue = Depends(get_analysis_queue),
    user: Principal = Depends(responder),
) -> AnalyzeAcceptedResponse:
    """POST /incidents/{incident_id}/ai-analysis — Run the analysis again with
    the AI, even if the quick triage rates the alert low risk (FR-45). The
    triage is re-run too, but a person's correction stands. 409 if an analysis
    is already queued or running, or the incident is closed."""
    try:
        if store.get_incident(incident_id)["status"] == IncidentStatus.CLOSED.value:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A closed incident can't be analysed again")
        store.enqueue_analysis(incident_id, actor=user.actor, request_id=request_id_var.get(), force_ai=True)
    except IncidentNotFoundError:
        raise _not_found()
    except AnalysisAlreadyPendingError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    queue.submit(incident_id)
    return AnalyzeAcceptedResponse(
        incident_id=incident_id,
        analysis_status="queued",
        status_url=f"/incidents/{incident_id}",
        analyses_url=f"/incidents/{incident_id}/analyses",
    )


@router.patch("/{incident_id}/status", response_model=IncidentResponse)
def change_incident_status(
    incident_id: str,
    payload: StatusChangeRequest,
    store: IncidentStore = Depends(get_store),
    user: Principal = Depends(responder),
) -> IncidentResponse:
    """PATCH /incidents/{incident_id}/status — Lifecycle transition (FR-15).

    409 when the move is not allowed or the status changed concurrently.
    422 when closing without a published postmortem (FR-26), or without the
    real cause and the fix (FR-12), which publishing it records.
    The first responder to change an unclaimed incident picks it up; after
    that only they can change it (403 for anyone else) until they hand it over
    (FR-16).
    """
    try:
        updated = change_status(store, incident_id, payload.status, user_id=user.user_id, email=user.email,
                                actor=user.actor, note=payload.note, root_cause=payload.root_cause, fix=payload.fix)
    except IncidentNotFoundError:
        raise _not_found()
    except (ResolutionNeededError, PostmortemNeededError) as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc))
    except NotOwnerError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc))
    except (InvalidTransitionError, ConcurrentUpdateError, DuplicateActiveIncidentError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except Exception as exc:
        if not_migrated(exc):
            raise postmortems_not_set_up() if "postmortems" in str(exc) else _knowledge_not_set_up()
        raise
    wake_communication()  # reminders to tell people
    if payload.status == IncidentStatus.MITIGATING:
        wake_escalation()  # picked up: stop paging now, not at the next pass
    refresh_slack_later(incident_id)  # the Slack messages show the new status
    return _incident(updated)


@router.put("/{incident_id}/resolution", response_model=IncidentResponse)
def set_resolution(
    incident_id: str,
    payload: ResolutionRequest,
    store: IncidentStore = Depends(get_store),
    user: Principal = Depends(responder),
) -> IncidentResponse:
    """PUT /incidents/{incident_id}/resolution — Write or correct what caused
    the incident and what fixed it (FR-12), without changing its status. Also
    works on a closed incident. 403 for anyone but its owner; 409 if it is Open."""
    try:
        return _incident(record_resolution(store, incident_id, root_cause=payload.root_cause, fix=payload.fix,
                                           user_id=user.user_id, actor=user.actor))
    except IncidentNotFoundError:
        raise _not_found()
    except NotOwnerError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc))
    except NotStartedError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except Exception as exc:
        if not_migrated(exc):
            raise _knowledge_not_set_up()
        raise


@router.post("/{incident_id}/hand-over", response_model=IncidentResponse)
def hand_over_incident(
    incident_id: str,
    payload: HandOverRequest,
    store: IncidentStore = Depends(get_store),
    sb: Client = Depends(get_supabase),
    user: Principal = Depends(responder),
) -> IncidentResponse:
    """POST /incidents/{incident_id}/hand-over — The responder working on the
    incident gives it to another active responder (FR-16). 403 for anyone but
    its owner; 409 if nobody has picked it up or it is closed."""
    person = next((p for p in assignable_people(sb) if p["user_id"] == payload.user_id), None)
    if person is None:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                            detail="Incidents can only be handed over to an active responder.")
    try:
        updated = hand_over(store, incident_id, to_user_id=payload.user_id, to_email=person["email"],
                            user_id=user.user_id, actor=user.actor)
    except IncidentNotFoundError:
        raise _not_found()
    except NotOwnerError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc))
    except (NotPickedUpError, IncidentClosedError, ConcurrentUpdateError) as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    refresh_slack_later(incident_id)  # the Slack messages show who has it
    return _incident(updated)


@router.get("/{incident_id}/analyses", response_model=list[AnalysisResponse])
def list_incident_analyses(
    incident_id: str,
    store: IncidentStore = Depends(get_store),
    user: Principal = Depends(viewer),
) -> list[dict]:
    """GET /incidents/{incident_id}/analyses — Saved analyses, newest first."""
    try:
        return store.list_analyses(incident_id)
    except IncidentNotFoundError:
        raise _not_found()


@router.get("/{incident_id}/timeline", response_model=list[AuditEventResponse])
def get_incident_timeline(
    incident_id: str,
    store: IncidentStore = Depends(get_store),
    user: Principal = Depends(viewer),
) -> list[dict]:
    """GET /incidents/{incident_id}/timeline — Audit events, oldest first (FR-17)."""
    try:
        return store.get_timeline(incident_id)
    except IncidentNotFoundError:
        raise _not_found()
