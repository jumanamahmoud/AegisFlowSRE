"""
backend/routers/communication.py
=================================
Status updates, the status page, postmortems and action items (module 12:
FR-25, FR-26). docs/communication.md explains them.

GET    /status-page                          services, updates and the last 14 days  viewer
GET    /incidents/{id}/communication         its postmortem, updates and items       viewer
POST   /incidents/{id}/updates/draft         an AI draft. Publishes nothing          responder
POST   /incidents/{id}/updates               publish an update                       its responder
POST   /incidents/{id}/postmortem/draft      an AI draft, saved as a draft           responder
PUT    /incidents/{id}/postmortem            save it, or correct a published one     responder
POST   /incidents/{id}/postmortem/publish    approve and publish it                  its responder
GET    /action-items                         all of them, due first                  viewer
POST   /incidents/{id}/action-items          add one                                 responder
PATCH  /action-items/{id}                    owner, due date, status or wording      responder
DELETE /action-items/{id}                    remove one                              responder
"""

from __future__ import annotations

import logging
from datetime import date
from typing import Callable, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field, StringConstraints
from supabase import Client
from typing_extensions import Annotated

from core.auth import Principal, Role, require_responder, require_role
from database.communication_store import MIGRATION, ItemNotFoundError, PostmortemChangedError
from database.incident_store import IncidentNotFoundError
from database.knowledge_store import not_migrated
from database.neo4j_client import Neo4jClient, get_neo4j_client
from database.supabase_client import get_supabase
from services.communication import CommunicationRefused, CommunicationService, missing_sections
from services.incident_actions import NotOwnerError

router = APIRouter(tags=["communication"])
logger = logging.getLogger("aegisflow")
viewer = require_role(Role.VIEWER)
responder = require_responder()


def get_communication(sb: Client = Depends(get_supabase)) -> CommunicationService:
    return CommunicationService(sb)


def not_set_up() -> HTTPException:
    return HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE,
                         "Status updates and postmortems aren't set up in the database yet: an administrator needs to "
                         f"apply supabase/migrations/{MIGRATION}")


def _run(call: Callable):
    try:
        return call()
    except (CommunicationRefused, PostmortemChangedError) as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc))
    except NotOwnerError as exc:
        raise HTTPException(status.HTTP_403_FORBIDDEN,
                            f"{exc.owner or 'Another responder'} is working on this incident: only they can publish")
    except IncidentNotFoundError:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Incident not found")
    except ItemNotFoundError:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Action item not found")
    except Exception as exc:
        if not_migrated(exc):
            raise not_set_up()
        raise


State = Literal["investigating", "fixing", "watching", "resolved"]
ItemStatus = Literal["open", "in_progress", "done"]
Rich = Annotated[str, StringConstraints(strip_whitespace=True, max_length=10000)]
Plain = Annotated[str, StringConstraints(strip_whitespace=True, max_length=2000)]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=300)]


class UpdateResponse(BaseModel):
    id: str
    incident_id: str
    state: State
    body: str
    service_ids: list[str]
    ai_drafted: bool
    published_at: str
    published_by_email: Optional[str] = None


class PostmortemResponse(BaseModel):
    incident_id: str
    status: Literal["draft", "published"]
    version: int
    summary: str
    impact: str
    timeline: str
    root_cause: str
    fix: str
    went_well: str
    improve: str
    suggested_actions: list[str] = []
    drafted_by_model: Optional[str] = None
    updated_at: str
    updated_by: str
    published_at: Optional[str] = None
    published_by: Optional[str] = None
    #: What still has to be written before it can be published.
    missing: list[str] = []


class ItemResponse(BaseModel):
    id: str
    incident_id: str
    title: str
    owner_id: str
    owner_email: Optional[str] = None
    due_on: str
    status: ItemStatus
    created_at: str
    done_at: Optional[str] = None


class ListedItem(ItemResponse):
    incident_ref: str
    service_id: str


class CommunicationResponse(BaseModel):
    postmortem: Optional[PostmortemResponse] = None
    updates: list[UpdateResponse]
    items: list[ItemResponse]
    #: The services an update can be about.
    services: list[str]
    #: How many people an update is emailed to.
    email_readers: int


# --- the status page -------------------------------------------------------------------

@router.get("/status-page")
def status_page(service: CommunicationService = Depends(get_communication),
                graph: Neo4jClient = Depends(get_neo4j_client), user: Principal = Depends(viewer)) -> dict:
    try:
        services = graph.list_services()
    except Exception:  # the updates matter more than the full list
        logger.exception("status page: couldn't read the service map")
        services = None
    return _run(lambda: service.status_page(services))


# --- one incident ----------------------------------------------------------------------

@router.get("/incidents/{incident_id}/communication", response_model=CommunicationResponse)
def incident_communication(incident_id: str, service: CommunicationService = Depends(get_communication),
                           user: Principal = Depends(viewer)) -> dict:
    return _run(lambda: service.for_incident(incident_id))


class UpdateDraftIn(BaseModel):
    state: State
    service_ids: list[str] = Field(min_length=1, max_length=50)


class UpdateDraft(BaseModel):
    text: str
    #: False: the AI wasn't available, so this is a standard sentence.
    ai: bool


@router.post("/incidents/{incident_id}/updates/draft", response_model=UpdateDraft)
def draft_update(incident_id: str, payload: UpdateDraftIn, service: CommunicationService = Depends(get_communication),
                 user: Principal = Depends(responder)) -> dict:
    return _run(lambda: service.draft_update(incident_id, payload.state, payload.service_ids, user_id=user.user_id))


class UpdateIn(UpdateDraftIn):
    body: Annotated[str, StringConstraints(strip_whitespace=True, min_length=10, max_length=1000)]
    ai_drafted: bool = False


@router.post("/incidents/{incident_id}/updates", status_code=status.HTTP_201_CREATED, response_model=UpdateResponse)
def publish_update(incident_id: str, payload: UpdateIn, service: CommunicationService = Depends(get_communication),
                   user: Principal = Depends(responder)) -> dict:
    return _run(lambda: service.publish_update(
        incident_id, state=payload.state, body=payload.body, service_ids=payload.service_ids,
        ai_drafted=payload.ai_drafted, user_id=user.user_id, email=user.email, actor=user.actor))


class VersionIn(BaseModel):
    #: The version being replaced or published; 0 when there is none yet.
    version: int = Field(ge=0)


class PostmortemIn(VersionIn):
    summary: Rich = ""
    impact: Rich = ""
    timeline: Rich = ""
    root_cause: Plain = ""
    fix: Plain = ""
    went_well: Rich = ""
    improve: Rich = ""


def _postmortem(row: dict) -> dict:
    return {**row, "missing": missing_sections(row)}


@router.post("/incidents/{incident_id}/postmortem/draft", response_model=PostmortemResponse)
def draft_postmortem(incident_id: str, payload: VersionIn, service: CommunicationService = Depends(get_communication),
                     user: Principal = Depends(responder)) -> dict:
    return _postmortem(_run(lambda: service.draft_postmortem(incident_id, payload.version, actor=user.actor)))


@router.put("/incidents/{incident_id}/postmortem", response_model=PostmortemResponse)
def save_postmortem(incident_id: str, payload: PostmortemIn, service: CommunicationService = Depends(get_communication),
                    user: Principal = Depends(responder)) -> dict:
    return _postmortem(_run(lambda: service.save_postmortem(
        incident_id, payload.model_dump(exclude={"version"}), payload.version, user_id=user.user_id, actor=user.actor)))


@router.post("/incidents/{incident_id}/postmortem/publish", response_model=PostmortemResponse)
def publish_postmortem(incident_id: str, payload: VersionIn, service: CommunicationService = Depends(get_communication),
                       user: Principal = Depends(responder)) -> dict:
    return _postmortem(_run(lambda: service.publish_postmortem(
        incident_id, payload.version, user_id=user.user_id, actor=user.actor)))


# --- action items ----------------------------------------------------------------------

class ItemIn(BaseModel):
    title: Title
    owner_id: str
    due_on: date


class ItemChange(BaseModel):
    """Any of these; one left out stays as it is."""

    title: Optional[Title] = None
    owner_id: Optional[str] = None
    due_on: Optional[date] = None
    status: Optional[ItemStatus] = None


@router.get("/action-items", response_model=list[ListedItem])
def list_items(service: CommunicationService = Depends(get_communication), user: Principal = Depends(viewer)) -> list[dict]:
    return _run(service.all_items)


@router.post("/incidents/{incident_id}/action-items", status_code=status.HTTP_201_CREATED, response_model=ItemResponse)
def add_item(incident_id: str, payload: ItemIn, service: CommunicationService = Depends(get_communication),
             user: Principal = Depends(responder)) -> dict:
    return _run(lambda: service.add_item(incident_id, title=payload.title, owner_id=payload.owner_id,
                                         due_on=payload.due_on.isoformat(), user_id=user.user_id, actor=user.actor))


@router.patch("/action-items/{item_id}", response_model=ItemResponse)
def change_item(item_id: str, payload: ItemChange, service: CommunicationService = Depends(get_communication),
                user: Principal = Depends(responder)) -> dict:
    return _run(lambda: service.update_item(item_id, payload.model_dump(mode="json"), user_id=user.user_id,
                                            actor=user.actor))


@router.delete("/action-items/{item_id}", status_code=status.HTTP_204_NO_CONTENT, response_model=None)
def remove_item(item_id: str, service: CommunicationService = Depends(get_communication),
                user: Principal = Depends(responder)) -> None:
    _run(lambda: service.remove_item(item_id, actor=user.actor))
