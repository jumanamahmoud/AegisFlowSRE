"""
backend/routers/evidence.py
============================
Deploys and evidence (module 9, FR-10). docs/evidence.md has the setup.

POST /deployments                          a deploy, from a script or CI     API key
POST /deployments/github                   GitHub deployment_status webhook  signature
GET  /deployments                          recent deploys                    viewer
GET  /incidents/{id}/evidence              what was gathered, newest first   viewer
POST /incidents/{id}/evidence              gather again now                  responder
GET  /admin/evidence-sources               which sources are set up          admin
POST /admin/evidence-sources/{source}/test try a source                      admin
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
from datetime import datetime, timedelta, timezone
from typing import Callable, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from pydantic import BaseModel, Field, StringConstraints, field_validator
from supabase import Client
from typing_extensions import Annotated

from core.api_keys import MachinePrincipal, get_machine_principal
from core.auth import Principal, Role, require_responder, require_role
from database.evidence_store import EvidenceStore
from database.incident_store import IncidentNotFoundError, IncidentStore
from database.supabase_client import get_supabase
from models.incident import AuditEventType
from services import evidence as evidence_service

logger = logging.getLogger(__name__)

router = APIRouter()
viewer = require_role(Role.VIEWER)
responder = require_responder()
admin = require_role(Role.ADMIN)

ServiceId = Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^[a-z0-9][a-z0-9._-]{0,99}$")]
Short = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


def get_evidence_store(sb: Client = Depends(get_supabase)) -> EvidenceStore:
    return EvidenceStore(sb)


def get_incident_store(sb: Client = Depends(get_supabase)) -> IncidentStore:
    return IncidentStore(sb)


def get_gatherer() -> Callable[..., dict]:
    return evidence_service.gather_evidence


def get_evidence_config() -> Callable[[], dict]:
    return evidence_service.profile_evidence_config


def get_source_tester() -> Callable[[str], dict]:
    return evidence_service.test_source


def _now() -> datetime:
    return datetime.now(timezone.utc)


MIGRATION = "20261222000000_phase9_evidence.sql"


def _missing_table(exc: Exception) -> bool:
    """The phase 9 tables aren't in the database yet (Postgres 42P01, or
    PostgREST's PGRST205 'not in the schema cache')."""
    text = f"{getattr(exc, 'code', '')} {exc}"
    return any(s in text for s in ("42P01", "PGRST205", "schema cache", "does not exist"))


def _not_migrated() -> HTTPException:
    return HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE,
                         f"Evidence isn't set up in the database yet: apply supabase/migrations/{MIGRATION}")


# ---------------------------------------------------------------------------
# Deploys
# ---------------------------------------------------------------------------

class DeploymentIn(BaseModel):
    service_id: ServiceId
    version: Optional[Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]] = None
    commit: Optional[Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^[0-9a-fA-F]{4,64}$")]] = None
    description: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]] = None
    deployed_by: Optional[Short] = None
    environment: Optional[Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=50)]] = None
    url: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]] = None
    deployed_at: Optional[datetime] = Field(default=None, description="When it went live; default now")
    id: Optional[Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]] = Field(
        default=None, description="Your own id for this deploy: sending it again won't add it twice")

    @field_validator("url")
    @classmethod
    def _http_url(cls, value: Optional[str]) -> Optional[str]:
        if value and not value.startswith(("http://", "https://")):
            raise ValueError("must start with http:// or https://")
        return value or None

    @field_validator("deployed_at")
    @classmethod
    def _not_future(cls, value: Optional[datetime]) -> Optional[datetime]:
        if value is None:
            return None
        value = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        if value > _now() + timedelta(minutes=5):
            raise ValueError("is in the future")
        return value


class DeploymentResponse(BaseModel):
    id: str
    service_id: str
    version: Optional[str] = None
    commit_sha: Optional[str] = None
    description: Optional[str] = None
    deployed_by: Optional[str] = None
    environment: Optional[str] = None
    url: Optional[str] = None
    deployed_at: str
    source: str
    received_at: Optional[str] = None


class RecordedResponse(BaseModel):
    deployment: DeploymentResponse
    duplicate: bool


def _deployment(row: dict) -> DeploymentResponse:
    return DeploymentResponse(**{k: row.get(k) for k in DeploymentResponse.model_fields if k in row})


@router.post("/deployments", status_code=status.HTTP_201_CREATED, response_model=RecordedResponse)
def record_deployment(
    payload: DeploymentIn,
    response: Response,
    machine: MachinePrincipal = Depends(get_machine_principal),
    store: EvidenceStore = Depends(get_evidence_store),
) -> RecordedResponse:
    """A deploy from a script or CI. 201 when stored, 200 when a deploy with
    the same ``id`` was already stored."""
    if machine.source:
        raise HTTPException(status.HTTP_403_FORBIDDEN,
                            f"This key only accepts {machine.source} alerts. Use a key made for any source.")
    row = {
        "service_id": payload.service_id, "version": payload.version, "commit_sha": payload.commit,
        "description": payload.description, "deployed_by": payload.deployed_by or machine.name,
        "environment": payload.environment, "url": payload.url,
        "deployed_at": (payload.deployed_at or _now()).isoformat(), "source": "api",
        "external_id": payload.id, "api_key_id": machine.key_id,
    }
    try:
        saved, created = store.record_deployment(row)
    except Exception as exc:
        if _missing_table(exc):
            raise _not_migrated()
        raise
    if not created:
        response.status_code = status.HTTP_200_OK
    logger.info("deployment recorded", extra={"service_id": payload.service_id, "duplicate": not created})
    return RecordedResponse(deployment=_deployment(saved), duplicate=not created)


def _valid_signature(secret: str, body: bytes, header: str | None) -> bool:
    if not header or not header.startswith("sha256="):
        return False
    expected = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, header.removeprefix("sha256="))


@router.post("/deployments/github", status_code=status.HTTP_202_ACCEPTED)
async def github_deployment(
    request: Request,
    store: EvidenceStore = Depends(get_evidence_store),
    config_lookup: Callable[[], dict] = Depends(get_evidence_config),
) -> dict:
    """GitHub ``deployment_status`` webhook. A successful deploy is stored
    for each service whose profile names the repository (or the service in
    the deploy's ``payload.service``). Signed with GITHUB_WEBHOOK_SECRET."""
    secret = os.environ.get("GITHUB_WEBHOOK_SECRET", "").strip()
    if not secret:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE,
                            "The GitHub webhook isn't set up: add GITHUB_WEBHOOK_SECRET to backend/.env")
    body = await request.body()
    if len(body) > 1_000_000:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "Payload too large")
    if not _valid_signature(secret, body, request.headers.get("x-hub-signature-256")):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Signature doesn't match GITHUB_WEBHOOK_SECRET")
    event = request.headers.get("x-github-event", "")
    if event == "ping":
        return {"result": "pong"}
    if event != "deployment_status":
        return {"result": "ignored", "reason": f"Only deployment_status events are used, not {event or 'none'}"}
    try:
        data = json.loads(body)
        dep, dep_status, repo = data["deployment"], data["deployment_status"], data["repository"]["full_name"]
    except (ValueError, KeyError, TypeError):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Not a deployment_status payload")
    if dep_status.get("state") != "success":
        return {"result": "ignored", "reason": f"Deploy state is {dep_status.get('state')}, not success"}

    named = (dep.get("payload") or {}).get("service") if isinstance(dep.get("payload"), dict) else None
    try:
        services = [named] if isinstance(named, str) and named else evidence_service.repo_services(config_lookup(), repo)
    except Exception:
        logger.exception("github deploy: could not read the profile")
        services = []
    if not services:
        return {"result": "ignored", "reason": f"No service in the system profile has repo: {repo}"}

    creator = (dep_status.get("creator") or dep.get("creator") or {}).get("login")
    stored = []
    for service_id in services:
        row = {
            "service_id": service_id, "version": dep.get("ref"), "commit_sha": dep.get("sha"),
            "description": dep.get("description"), "deployed_by": creator, "environment": dep.get("environment"),
            "url": dep_status.get("environment_url") or dep_status.get("target_url") or None,
            "deployed_at": dep_status.get("created_at") or _now().isoformat(), "source": "github",
            "external_id": f"{repo}#{dep.get('id')}:{service_id}",
        }
        try:
            _, created = store.record_deployment(row)
        except Exception as exc:
            if _missing_table(exc):
                raise _not_migrated()
            raise
        stored.append({"service_id": service_id, "duplicate": not created})
    return {"result": "stored", "deployments": stored}


@router.get("/deployments", response_model=list[DeploymentResponse])
def list_deployments(
    service_id: Optional[str] = None,
    limit: int = Query(50, ge=1, le=200),
    store: EvidenceStore = Depends(get_evidence_store),
    user: Principal = Depends(viewer),
) -> list[DeploymentResponse]:
    return [_deployment(r) for r in store.list_deployments(service_id, limit)]


# ---------------------------------------------------------------------------
# An incident's evidence
# ---------------------------------------------------------------------------

class EvidenceResponse(BaseModel):
    id: str
    incident_id: str
    analysis_id: Optional[str] = None
    gathered_at: str
    gathered_by: Optional[str] = None
    scope: Literal["full", "deploys"] = "full"
    window_start: Optional[str] = None
    window_end: Optional[str] = None
    items: list[dict] = Field(default_factory=list)
    sources: list[dict] = Field(default_factory=list)


def _evidence(row: dict) -> EvidenceResponse:
    return EvidenceResponse(**{k: row.get(k) for k in EvidenceResponse.model_fields if row.get(k) is not None})


def _incident_or_404(incidents: IncidentStore, incident_id: str) -> dict:
    try:
        return incidents.get_incident(incident_id)
    except IncidentNotFoundError:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Incident not found")


@router.get("/incidents/{incident_id}/evidence", response_model=list[EvidenceResponse])
def incident_evidence(
    incident_id: str,
    incidents: IncidentStore = Depends(get_incident_store),
    store: EvidenceStore = Depends(get_evidence_store),
    user: Principal = Depends(viewer),
) -> list[EvidenceResponse]:
    _incident_or_404(incidents, incident_id)
    try:
        rows = store.evidence_for_incident(incident_id)
    except Exception as exc:
        if _missing_table(exc):
            raise _not_migrated()
        raise
    return [_evidence(r) for r in rows]


@router.post("/incidents/{incident_id}/evidence", status_code=status.HTTP_201_CREATED, response_model=EvidenceResponse)
def gather_again(
    incident_id: str,
    incidents: IncidentStore = Depends(get_incident_store),
    store: EvidenceStore = Depends(get_evidence_store),
    gather: Callable[..., dict] = Depends(get_gatherer),
    user: Principal = Depends(responder),
) -> EvidenceResponse:
    """Gather deploys, metrics and logs now. The AI analysis isn't run again:
    it keeps citing the evidence it was given."""
    incident = _incident_or_404(incidents, incident_id)
    dependencies = [c.get("id") for c in _latest_context(incidents, incident_id) if c.get("id")]
    found = gather(incident["service_id"], opened_at=incident.get("created_at"),
                   dependencies=dependencies, scope="full")
    try:
        row = store.save_evidence(incident_id, found, gathered_by=user.actor)
    except Exception as exc:
        if _missing_table(exc):
            raise _not_migrated()
        raise
    incidents.append_event(incident_id, AuditEventType.EVIDENCE_GATHERED,
                           evidence_service.summary(found), actor=user.actor)
    return _evidence(row)


def _latest_context(incidents: IncidentStore, incident_id: str) -> list[dict]:
    """The dependencies the latest analysis saw, to look for their deploys too."""
    try:
        analyses = incidents.list_analyses(incident_id)
    except Exception:
        return []
    for analysis in sorted(analyses or [], key=lambda a: a.get("created_at") or "", reverse=True):
        if analysis.get("service_context"):
            return analysis["service_context"]
    return []


# ---------------------------------------------------------------------------
# Settings › Evidence sources
# ---------------------------------------------------------------------------

@router.get("/admin/evidence-sources")
def evidence_sources(
    store: EvidenceStore = Depends(get_evidence_store),
    config_lookup: Callable[[], dict] = Depends(get_evidence_config),
    user: Principal = Depends(admin),
) -> dict:
    """What is set up, for the Settings page. No addresses or tokens are returned."""
    settings = evidence_service.EvidenceSettings.from_env()
    try:
        config = config_lookup()
    except Exception:
        logger.exception("evidence sources: could not read the profile")
        config = {}
    week_ago = (_now() - timedelta(days=7)).isoformat()
    try:
        deploys_7d = store.count_deployments_since(week_ago)
    except Exception:
        logger.exception("evidence sources: could not count deploys")
        deploys_7d = None
    services = [
        {"service_id": sid, "repo": ev.get("repo"), "metrics": [m.get("name") for m in ev.get("metrics") or []],
         "logs": bool(ev.get("logs"))}
        for sid, ev in sorted(config.items())
    ]
    return {
        "timeout_s": settings.timeout_s,
        "deploy_hours": settings.deploy_hours,
        "deploys": {"received_7d": deploys_7d,
                    "github_webhook": bool(os.environ.get("GITHUB_WEBHOOK_SECRET", "").strip())},
        "metrics": {"mode": settings.mode("metrics"), "token": bool(settings.prometheus_token)},
        "logs": {"mode": settings.mode("logs"), "token": bool(settings.loki_token)},
        "services": services,
    }


@router.post("/admin/evidence-sources/{source}/test")
def test_evidence_source(
    source: Literal["metrics", "logs"],
    tester: Callable[[str], dict] = Depends(get_source_tester),
    user: Principal = Depends(admin),
) -> dict:
    return tester(source)
