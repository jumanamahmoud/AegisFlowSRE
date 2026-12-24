"""
backend/routers/actions.py
===========================
Actions on services, with approval (module 11: FR-19, FR-24). docs/actions.md
has the setup and the messages a tool receives.

GET  /service-actions                      what is allowed, and what's connected   admin
POST /service-actions                      allow an action on a service            admin
PUT  /service-actions/{id}                 change it, or switch it off             admin
POST /service-actions/{id}/test            does its tool answer? Changes nothing   admin
GET  /incidents/{id}/actions               what fits the incident, and requests    viewer
POST /incidents/{id}/actions/{id}/test     what would happen. Changes nothing      responder
POST /incidents/{id}/action-requests       ask for it (or confirm and run)         responder
POST /action-requests/{id}/approve         approve and run                         responder
POST /action-requests/{id}/reject          say no                                  responder
POST /action-requests/{id}/cancel          take your own request back              responder
POST /action-requests/{id}/result          how it went, from the tool              API key
"""

from __future__ import annotations

from typing import Callable, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field, StringConstraints, model_validator
from supabase import Client
from typing_extensions import Annotated

from core.api_keys import MachinePrincipal, get_machine_principal
from core.auth import Principal, Role, require_responder, require_role
from database.action_store import MIGRATION, ActionNotFoundError, ActionStore, RequestNotFoundError
from database.incident_store import IncidentNotFoundError, IncidentStore, is_unique_violation
from database.knowledge_store import not_migrated
from database.supabase_client import get_supabase
from engine.knowledge import runbook_ref
from models.incident import AuditEventType
from services.action_channels import RunResult, target_problem
from services.actions import ActionRefused, ActionService, services_of

router = APIRouter()
viewer = require_role(Role.VIEWER)
responder = require_responder()
admin = require_role(Role.ADMIN)


def get_action_service(sb: Client = Depends(get_supabase)) -> ActionService:
    return ActionService(sb)


def _run(call: Callable):
    try:
        return call()
    except ActionRefused as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc))
    except ActionNotFoundError:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Action not found")
    except RequestNotFoundError:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Request not found")
    except IncidentNotFoundError:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Incident not found")
    except Exception as exc:
        if not_migrated(exc):
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE,
                                f"Actions aren't set up in the database yet: apply supabase/migrations/{MIGRATION}")
        raise


# ---------------------------------------------------------------------------
# What is allowed (administrators)
# ---------------------------------------------------------------------------

Kind = Literal["rollback", "restart"]
ServiceId = Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")]
Short = Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]


class ActionSettings(BaseModel):
    channel: Literal["webhook", "github"]
    url: Optional[Short] = None
    repo: Optional[Short] = None
    workflow: Optional[Short] = None
    ref: Optional[Short] = None
    approval: Literal["confirm", "second"] = "second"
    enabled: bool = True

    @property
    def target(self) -> dict:
        if self.channel == "webhook":
            return {"url": self.url or ""}
        return {"repo": self.repo or "", "workflow": self.workflow or "", "ref": self.ref or "main"}

    @model_validator(mode="after")
    def _usable(self) -> "ActionSettings":
        problem = target_problem(self.channel, self.target)
        if problem:
            raise ValueError(problem)
        return self

    def fields(self) -> dict:
        return {"channel": self.channel, "target": self.target, "approval": self.approval, "enabled": self.enabled}


class NewAction(ActionSettings):
    service_id: ServiceId
    kind: Kind


class ServiceActionResponse(BaseModel):
    id: str
    service_id: str
    kind: Kind
    channel: Literal["webhook", "github"]
    target: dict
    approval: Literal["confirm", "second"]
    enabled: bool
    updated_at: str
    updated_by: str


class ActionSetup(BaseModel):
    actions: list[ServiceActionResponse]
    #: Why each way of sending can't be used yet; empty when it can.
    webhook_problem: Optional[str] = None
    github_problem: Optional[str] = None


class TestRun(BaseModel):
    __test__ = False

    ok: bool
    #: The service already runs the version it would go to: not a problem, just nothing to do.
    nothing_to_do: bool = False
    message: str
    from_version: Optional[str] = None
    to_version: Optional[str] = None
    tested_at: str


@router.get("/service-actions", response_model=ActionSetup)
def list_actions(service: ActionService = Depends(get_action_service), user: Principal = Depends(admin)) -> ActionSetup:
    return ActionSetup(actions=_run(service.store.list_actions), webhook_problem=service.channels.not_ready("webhook"),
                       github_problem=service.channels.not_ready("github"))


def _settings_event(incidents: IncidentStore, event: AuditEventType, row: dict, user: Principal) -> None:
    incidents.append_event(None, event, {k: row[k] for k in ("id", "service_id", "kind", "channel", "target",
                                                             "approval", "enabled")}, actor=user.actor)


@router.post("/service-actions", status_code=status.HTTP_201_CREATED, response_model=ServiceActionResponse)
def create_action(payload: NewAction, service: ActionService = Depends(get_action_service),
                  user: Principal = Depends(admin)) -> dict:
    fields = {"service_id": payload.service_id, "kind": payload.kind, **payload.fields()}
    try:
        row = _run(lambda: service.store.create_action(fields, user.actor))
    except Exception as exc:
        if is_unique_violation(exc):
            raise HTTPException(status.HTTP_409_CONFLICT, f"{payload.service_id} already has this action: change that one")
        raise
    _settings_event(service.incidents, AuditEventType.SERVICE_ACTION_CREATED, row, user)
    return row


@router.put("/service-actions/{action_id}", response_model=ServiceActionResponse)
def update_action(action_id: str, payload: ActionSettings, service: ActionService = Depends(get_action_service),
                  user: Principal = Depends(admin)) -> dict:
    row, changed = _run(lambda: service.store.update_action(action_id, payload.fields(), user.actor))
    if changed:
        _settings_event(service.incidents, AuditEventType.SERVICE_ACTION_UPDATED, row, user)
    return row


@router.post("/service-actions/{action_id}/test", response_model=TestRun)
def test_action(action_id: str, service: ActionService = Depends(get_action_service),
                user: Principal = Depends(admin)) -> dict:
    return _run(lambda: service.test(service.store.get_action(action_id), None))


# ---------------------------------------------------------------------------
# On an incident
# ---------------------------------------------------------------------------

class RecommendedBy(BaseModel):
    id: str
    ref: str
    title: str


class Version(BaseModel):
    version: str
    deployed_at: str
    rolled_back: bool


class OfferedAction(BaseModel):
    id: str
    service_id: str
    kind: Kind
    channel: Literal["webhook", "github"]
    approval: Literal["confirm", "second"]
    #: Runbooks that fit the incident and recommend it.
    recommended_by: list[RecommendedBy] = []
    #: For a rollback: versions it could go to, newest first, without the running one.
    versions: list[Version] = []


class ActionRequestResponse(BaseModel):
    id: str
    incident_id: str
    service_id: str
    kind: Kind
    channel: Literal["webhook", "github"]
    approval: Literal["confirm", "second"]
    from_version: Optional[str] = None
    to_version: Optional[str] = None
    test_run: dict
    reason: str
    status: Literal["pending", "running", "succeeded", "failed", "unknown", "rejected", "cancelled", "expired"]
    requested_by: str
    requested_by_email: Optional[str] = None
    requested_at: str
    expires_at: str
    decided_by_email: Optional[str] = None
    decided_at: Optional[str] = None
    decision_note: Optional[str] = None
    started_at: Optional[str] = None
    finished_at: Optional[str] = None
    result: Optional[str] = None
    run_url: Optional[str] = None
    #: When the runbook's checks run (again), and what they said after the action.
    check_at: Optional[str] = None
    follow_up: Optional[dict] = None


class IncidentActions(BaseModel):
    actions: list[OfferedAction]
    requests: list[ActionRequestResponse]


@router.get("/incidents/{incident_id}/actions", response_model=IncidentActions)
def incident_actions(incident_id: str, service: ActionService = Depends(get_action_service),
                     user: Principal = Depends(viewer)) -> IncidentActions:
    incident = _run(lambda: service.incidents.get_incident(incident_id))
    allowed = _run(lambda: service.store.list_actions(services_of(incident), enabled_only=True))
    recommended = service.recommended(incident) if allowed else {}
    offered = [OfferedAction(
        **{k: a[k] for k in ("id", "service_id", "kind", "channel", "approval")},
        recommended_by=[{"id": rb["id"], "ref": runbook_ref(rb), "title": rb["title"]}
                        for rb in recommended.get((a["service_id"], a["kind"]), [])],
        versions=service.versions(a["service_id"])[1:] if a["kind"] == "rollback" else []) for a in allowed]
    offered.sort(key=lambda a: not a.recommended_by)
    return IncidentActions(actions=offered, requests=_run(lambda: service.store.for_incident(incident_id)))


class TestIn(BaseModel):
    __test__ = False

    to_version: Optional[Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]] = None


@router.post("/incidents/{incident_id}/actions/{action_id}/test", response_model=TestRun)
def test_on_incident(incident_id: str, action_id: str, payload: TestIn,
                     service: ActionService = Depends(get_action_service), user: Principal = Depends(responder)) -> dict:
    return _run(lambda: service.test_on_incident(incident_id, action_id, actor=user.actor, to_version=payload.to_version))


class RequestIn(BaseModel):
    action_id: str
    reason: Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=500)]
    #: What the test run said, so nothing else can be asked for by accident.
    from_version: Optional[Annotated[str, StringConstraints(max_length=100)]] = None
    to_version: Optional[Annotated[str, StringConstraints(max_length=100)]] = None


@router.post("/incidents/{incident_id}/action-requests", status_code=status.HTTP_201_CREATED,
             response_model=ActionRequestResponse)
def request_action(incident_id: str, payload: RequestIn, service: ActionService = Depends(get_action_service),
                   user: Principal = Depends(responder)) -> dict:
    return _run(lambda: service.request(incident_id, payload.action_id, user_id=user.user_id, email=user.email,
                                        actor=user.actor, reason=payload.reason, from_version=payload.from_version,
                                        to_version=payload.to_version))


class DecisionIn(BaseModel):
    note: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]] = Field(default=None)


@router.post("/action-requests/{request_id}/approve", response_model=ActionRequestResponse)
def approve(request_id: str, service: ActionService = Depends(get_action_service),
            user: Principal = Depends(responder)) -> dict:
    return _run(lambda: service.approve(request_id, user_id=user.user_id, email=user.email, actor=user.actor))


@router.post("/action-requests/{request_id}/reject", response_model=ActionRequestResponse)
def reject(request_id: str, payload: DecisionIn, service: ActionService = Depends(get_action_service),
           user: Principal = Depends(responder)) -> dict:
    return _run(lambda: service.reject(request_id, user_id=user.user_id, email=user.email, actor=user.actor,
                                       note=payload.note or None))


@router.post("/action-requests/{request_id}/cancel", response_model=ActionRequestResponse)
def cancel(request_id: str, service: ActionService = Depends(get_action_service),
           user: Principal = Depends(responder)) -> dict:
    return _run(lambda: service.cancel(request_id, user_id=user.user_id, actor=user.actor))


class ResultIn(BaseModel):
    status: Literal["succeeded", "failed"]
    message: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)]] = None


@router.post("/action-requests/{request_id}/result")
def report_result(request_id: str, payload: ResultIn, service: ActionService = Depends(get_action_service),
                  machine: MachinePrincipal = Depends(get_machine_principal)) -> dict:
    """How it went, from a tool that answered "accepted" earlier."""
    if machine.source:
        raise HTTPException(status.HTTP_403_FORBIDDEN,
                            f"This key only accepts {machine.source} alerts. Use a key made for any source.")
    from engine.prompt_safety import sanitize_document

    said = " ".join(sanitize_document(payload.message, 300).split()) if payload.message else ""
    result = RunResult(payload.status, said or ("The tool says it is done" if payload.status == "succeeded"
                                                else "The tool says it failed"))
    request = _run(lambda: service.store.get_request(request_id))
    done = _run(lambda: service.finish(request_id, result, actor=machine.actor))
    if done is None and request["status"] != payload.status:
        raise HTTPException(status.HTTP_409_CONFLICT, f"This request is {request['status']}, not waiting for a result")
    return {"result": "stored" if done else "already known"}
