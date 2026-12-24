"""
backend/routers/knowledge.py
=============================
Runbooks, similar past incidents and feedback on the AI (module 10: FR-11,
FR-12, FR-28). docs/knowledge.md has the details.

GET  /runbooks                                        the library              viewer
GET  /runbooks/{id}                                   one runbook              viewer
POST /runbooks                                        write one                responder, admin
PUT  /runbooks/{id}                                   change one               responder, admin
POST /runbooks/{id}/tested                            it was followed, and works responder, admin
GET  /runbooks/check-options                          what checks can use      responder, admin
GET  /runbooks/{id}/versions                          what it said before      viewer
GET  /runbooks/{id}/ai-view                           what the AI gets of it   viewer
POST /runbooks/{id}/archive | /restore                stop / resume suggesting admin
GET  /incidents/{id}/knowledge                        what matches an incident viewer
POST /incidents/{id}/runbook-checks                   answer the checks again  responder
GET  /incidents/{id}/feedback                         people's verdicts        viewer
PUT  /incidents/{id}/analyses/{analysis_id}/feedback  was the AI right?        responder
GET  /admin/ai-feedback                               the summary              admin
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Callable, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field, StringConstraints, model_validator
from supabase import Client
from typing_extensions import Annotated

from core.auth import Principal, Role, require_responder, require_role
from database.incident_store import IncidentNotFoundError, IncidentStore
from database.knowledge_store import (
    KnowledgeStore, RunbookChangedError, RunbookNotFoundError, missing_migration, not_migrated,
)
from database.supabase_client import get_supabase
from engine.knowledge import runbook_ref
from engine.triage_policy import TriagePolicy
from models.incident import AuditEventType, incident_ref
from services import ai_feedback, knowledge, runbook_checks
from services.evidence import EvidenceSettings, profile_evidence_config

logger = logging.getLogger(__name__)

router = APIRouter()
viewer = require_role(Role.VIEWER)
responder = require_responder()
#: Responders and administrators.
writer = require_role(Role.RESPONDER)
admin = require_role(Role.ADMIN)


def get_knowledge_store(sb: Client = Depends(get_supabase)) -> KnowledgeStore:
    return KnowledgeStore(sb)


def get_incident_store(sb: Client = Depends(get_supabase)) -> IncidentStore:
    return IncidentStore(sb)


def get_check_runner() -> Callable[..., Optional[dict]]:
    return runbook_checks.run_checks


def get_evidence_config() -> Callable[[], dict]:
    return profile_evidence_config


def _run(call: Callable):
    """Run a store call, saying which migration is missing if one is."""
    try:
        return call()
    except RunbookNotFoundError:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Runbook not found")
    except RunbookChangedError:
        raise HTTPException(status.HTTP_409_CONFLICT, "Someone else changed this runbook while you were editing. "
                                                      "Open it in another tab to see their version, then edit again.")
    except IncidentNotFoundError:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Incident not found")
    except Exception as exc:
        if not_migrated(exc):
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE,
                                f"This isn't set up in the database yet: apply supabase/migrations/{missing_migration(exc)}")
        raise


# ---------------------------------------------------------------------------
# Runbooks (FR-11)
# ---------------------------------------------------------------------------

ServiceId = Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")]
Category = Literal["infrastructure", "application", "database", "dependency", "security"]


AlertName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=2, max_length=200)]


def _text(limit: int):
    return Annotated[str, StringConstraints(strip_whitespace=True, max_length=limit)]


class RunbookCheck(BaseModel):
    """A question AegisFlow answers itself (services/runbook_checks.py)."""
    kind: Literal["metric", "logs", "deploy"]
    service_id: Optional[ServiceId] = Field(default=None, description="Only a deploy check may leave it out: "
                                                                      "the incident's own service")
    metric: Optional[Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]] = None
    unit: Optional[Literal["percent", "ratio", "ms", "s", "per_second", "count"]] = None
    op: Optional[Literal["above", "below"]] = None
    value: Optional[float] = Field(default=None, allow_inf_nan=False, description="A ratio is compared as a percentage")
    contains: Optional[Annotated[str, StringConstraints(strip_whitespace=True, min_length=2, max_length=100)]] = None
    hours: Optional[float] = Field(default=None, gt=0, le=72)
    confirms: bool = Field(default=True, description="Yes means this is the problem the runbook solves")
    if_yes: _text(300) = ""
    if_no: _text(300) = ""

    @model_validator(mode="after")
    def _complete(self) -> "RunbookCheck":
        needed = {"metric": ("service_id", "metric", "op", "value"), "logs": ("service_id", "contains"),
                  "deploy": ("hours",)}[self.kind]
        if any(getattr(self, name) is None for name in needed):
            raise ValueError(f"A {self.kind} check needs: {', '.join(needed)}")
        kept = {"metric": ("service_id", "metric", "unit", "op", "value"), "logs": ("service_id", "contains"),
                "deploy": ("service_id", "hours")}[self.kind]
        for name in {"service_id", "metric", "unit", "op", "value", "contains", "hours"} - set(kept):
            setattr(self, name, None)
        return self


class CoveredFailure(BaseModel):
    service_id: ServiceId
    failure: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class RunbookIn(BaseModel):
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=200)]
    service_ids: list[ServiceId] = Field(default_factory=list, max_length=50, description="Empty: any service")
    categories: list[Category] = Field(default_factory=list, max_length=5, description="Empty: any type of problem")
    failures: list[CoveredFailure] = Field(default_factory=list, max_length=20,
                                           description="Known failures of its services that it covers")
    checks: list[RunbookCheck] = Field(default_factory=list, max_length=runbook_checks.MAX_CHECKS)
    actions: list[Literal["rollback", "restart"]] = Field(default_factory=list, max_length=2, description=(
        "What it recommends doing to the service, for a person to ask for on the incident"))
    body: Annotated[str, StringConstraints(strip_whitespace=True, max_length=20000)] = Field(
        default="", description="The steps, in Markdown")
    triggers: list[AlertName] = Field(default_factory=list, max_length=20, description="Exact alert names it is for")
    trigger_note: _text(500) = Field(default="", description="When to use it, in words")
    prerequisites: _text(5000) = Field(default="", description="Access and tools needed first, in Markdown")
    rollback: _text(10000) = Field(default="", description="How to undo the steps, in Markdown")
    escalation: _text(1000) = Field(default="", description="Who to call if it doesn't work, besides who is on call")
    url: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=1000)]] = None

    @model_validator(mode="after")
    def _usable(self) -> "RunbookIn":
        self.service_ids = list(dict.fromkeys(self.service_ids))
        self.categories = list(dict.fromkeys(self.categories))
        self.triggers = list(dict.fromkeys(self.triggers))
        self.actions = sorted(set(self.actions))
        self.url = self.url or None
        if any(f.service_id not in self.service_ids for f in self.failures):
            raise ValueError("A known failure must belong to one of the runbook's services")
        if self.url and not self.url.startswith(("http://", "https://")):
            raise ValueError("The link must start with http:// or https://")
        if not self.triggers and not self.trigger_note:
            raise ValueError("Say what triggers it: an alert name, or when to use it")
        if not self.service_ids and not self.categories and not self.triggers:
            raise ValueError("Choose at least one service, type of problem or alert name, so it can be suggested")
        if not self.body and not self.url:
            raise ValueError("Write the steps or add a link to them")
        if self.body and not self.rollback:
            raise ValueError("Say how to undo the steps, or that there is nothing to undo")
        return self


class RunbookUpdate(RunbookIn):
    version: Optional[int] = Field(default=None, description="The version that was edited: refused if it has changed since")


class RunbookResponse(BaseModel):
    id: str
    number: Optional[int] = None
    ref: str
    title: str
    service_ids: list[str] = []
    categories: list[str] = []
    body: str = ""
    url: Optional[str] = None
    triggers: list[str] = []
    trigger_note: str = ""
    prerequisites: str = ""
    rollback: str = ""
    escalation: str = ""
    failures: list[CoveredFailure] = []
    checks: list[RunbookCheck] = []
    actions: list[str] = []
    #: Goes up by one with every edit.
    version: int = 1
    last_tested_at: Optional[str] = None
    last_tested_by: Optional[str] = None
    created_at: str
    #: Who wrote it: its owner.
    created_by: str
    updated_at: str
    updated_by: str
    archived_at: Optional[str] = None
    archived_by: Optional[str] = None


def _runbook(row: dict) -> RunbookResponse:
    return RunbookResponse(**{**row, "ref": runbook_ref(row)})


def _record(incidents: IncidentStore, event: AuditEventType, row: dict, user: Principal) -> None:
    incidents.append_event(None, event, {"runbook_id": row["id"], "ref": runbook_ref(row), "title": row["title"]},
                           actor=user.actor)


@router.get("/runbooks", response_model=list[RunbookResponse])
def list_runbooks(
    archived: bool = Query(False, description="Also list archived ones"),
    store: KnowledgeStore = Depends(get_knowledge_store),
    user: Principal = Depends(viewer),
) -> list[RunbookResponse]:
    return [_runbook(r) for r in _run(lambda: store.list_runbooks(include_archived=archived))]


class ServiceCheckOptions(BaseModel):
    service_id: str
    metrics: list[dict]
    logs: bool


class CheckOptions(BaseModel):
    metrics_connected: bool
    logs_connected: bool
    services: list[ServiceCheckOptions]


@router.get("/runbooks/check-options", response_model=CheckOptions)
def check_options(
    config: Callable[[], dict] = Depends(get_evidence_config),
    user: Principal = Depends(writer),
) -> CheckOptions:
    """The metrics and logs already set up for each service: all a check can use."""
    settings = EvidenceSettings.from_env()
    services = [
        ServiceCheckOptions(service_id=sid, logs=bool(ev.get("logs")),
                            metrics=[{"name": m["name"], "unit": m.get("unit")} for m in ev.get("metrics") or []])
        for sid, ev in sorted(config().items())
    ]
    return CheckOptions(metrics_connected=settings.mode("metrics") != "off",
                        logs_connected=settings.mode("logs") != "off", services=services)


@router.get("/runbooks/{runbook_id}", response_model=RunbookResponse)
def get_runbook(
    runbook_id: str,
    store: KnowledgeStore = Depends(get_knowledge_store),
    user: Principal = Depends(viewer),
) -> RunbookResponse:
    return _runbook(_run(lambda: store.get_runbook(runbook_id)))


class OldVersion(BaseModel):
    version: int
    content: dict
    saved_at: str
    saved_by: str


@router.get("/runbooks/{runbook_id}/versions", response_model=list[OldVersion])
def runbook_versions(
    runbook_id: str,
    store: KnowledgeStore = Depends(get_knowledge_store),
    user: Principal = Depends(viewer),
) -> list[dict]:
    """What it said before each edit, newest first. The current text isn't included."""
    return _run(lambda: store.old_versions(runbook_id))


class AiView(BaseModel):
    text: str


@router.get("/runbooks/{runbook_id}/ai-view", response_model=AiView)
def runbook_ai_view(
    runbook_id: str,
    store: KnowledgeStore = Depends(get_knowledge_store),
    user: Principal = Depends(viewer),
) -> AiView:
    return AiView(text=knowledge.ai_view(_run(lambda: store.get_runbook(runbook_id))))


@router.post("/runbooks", status_code=status.HTTP_201_CREATED, response_model=RunbookResponse)
def create_runbook(
    payload: RunbookIn,
    store: KnowledgeStore = Depends(get_knowledge_store),
    incidents: IncidentStore = Depends(get_incident_store),
    user: Principal = Depends(writer),
) -> RunbookResponse:
    row = _run(lambda: store.create_runbook(payload.model_dump(), user.actor))
    _record(incidents, AuditEventType.RUNBOOK_CREATED, row, user)
    return _runbook(row)


@router.put("/runbooks/{runbook_id}", response_model=RunbookResponse)
def update_runbook(
    runbook_id: str,
    payload: RunbookUpdate,
    store: KnowledgeStore = Depends(get_knowledge_store),
    incidents: IncidentStore = Depends(get_incident_store),
    user: Principal = Depends(writer),
) -> RunbookResponse:
    """What it said before is kept as an old version. Saving it unchanged does nothing."""
    row, changed = _run(lambda: store.update_runbook(runbook_id, payload.model_dump(exclude={"version"}), user.actor,
                                                     expected_version=payload.version))
    if changed:
        _record(incidents, AuditEventType.RUNBOOK_UPDATED, row, user)
    return _runbook(row)


@router.post("/runbooks/{runbook_id}/tested", response_model=RunbookResponse)
def mark_runbook_tested(
    runbook_id: str,
    store: KnowledgeStore = Depends(get_knowledge_store),
    incidents: IncidentStore = Depends(get_incident_store),
    user: Principal = Depends(writer),
) -> RunbookResponse:
    """Someone followed the steps and they worked."""
    row = _run(lambda: store.mark_tested(runbook_id, user.actor))
    _record(incidents, AuditEventType.RUNBOOK_TESTED, row, user)
    return _runbook(row)


@router.post("/runbooks/{runbook_id}/{action}", response_model=RunbookResponse)
def archive_runbook(
    runbook_id: str,
    action: Literal["archive", "restore"],
    store: KnowledgeStore = Depends(get_knowledge_store),
    incidents: IncidentStore = Depends(get_incident_store),
    user: Principal = Depends(admin),
) -> RunbookResponse:
    """An archived runbook isn't suggested any more, but stays readable:
    earlier analyses may cite it."""
    row, changed = _run(lambda: store.set_archived(runbook_id, action == "archive", user.actor))
    if changed:
        _record(incidents, AuditEventType.RUNBOOK_ARCHIVED if action == "archive"
                else AuditEventType.RUNBOOK_RESTORED, row, user)
    return _runbook(row)


# ---------------------------------------------------------------------------
# What matches an incident (FR-11, FR-12)
# ---------------------------------------------------------------------------

class CheckResult(BaseModel):
    label: str
    answer: Literal["yes", "no", "unknown"]
    #: What was seen, or why it couldn't be read.
    detail: str
    #: Yes means this is the problem the runbook solves.
    confirms: bool
    #: What the runbook says to do with this answer.
    then: Optional[str] = None


class CheckedRunbook(BaseModel):
    verdict: Optional[Literal["confirmed", "against"]] = None
    results: list[CheckResult]
    checked_at: str
    #: Empty: AegisFlow, before the AI analysis.
    checked_by: Optional[str] = None
    #: The runbook was edited after this.
    outdated: bool = False


class RunbookMatch(BaseModel):
    runbook: RunbookResponse
    reasons: list[str]
    #: The tag the latest AI analysis cites it by (R1…), if it was given it.
    tag: Optional[str] = None
    #: What its checks last said on this incident.
    checks: Optional[CheckedRunbook] = None


class PastIncident(BaseModel):
    id: str
    number: Optional[int] = None
    service_id: str
    alert: str
    incident_category: Optional[str] = None
    severity: Optional[str] = None
    status: str
    created_at: str
    #: From opening to its first time in Review.
    minutes_to_fix: Optional[int] = None
    worked_on_by: Optional[str] = None
    root_cause: Optional[str] = None
    fix: Optional[str] = None
    strength: Literal["strong", "partial"]
    reasons: list[str]
    tag: Optional[str] = None


class KnowledgeResponse(BaseModel):
    runbooks: list[RunbookMatch]
    past: list[PastIncident]


def _past(match: dict) -> PastIncident:
    row = match["incident"]
    fields = {k: row.get(k) for k in ("id", "number", "service_id", "incident_category", "severity", "status",
                                      "created_at", "root_cause", "fix")}
    return PastIncident(**fields, alert=(row.get("alert") or "")[:500],
                        minutes_to_fix=knowledge.minutes_to_fix(row), worked_on_by=row.get("assigned_to_email"),
                        strength=match["strength"], reasons=match["reasons"], tag=match["tag"])


@router.get("/incidents/{incident_id}/knowledge", response_model=KnowledgeResponse)
def incident_knowledge(
    incident_id: str,
    store: KnowledgeStore = Depends(get_knowledge_store),
    incidents: IncidentStore = Depends(get_incident_store),
    user: Principal = Depends(viewer),
) -> KnowledgeResponse:
    """Runbooks that fit the incident and past incidents like it, best first,
    each with why it matched."""
    incident = _run(lambda: incidents.get_incident(incident_id))
    analyses = _run(lambda: incidents.list_analyses(incident_id))
    try:
        used = store.used_by(analyses[0]["id"]) if analyses else []
    except Exception as exc:
        if not not_migrated(exc):
            raise
        used = []
    found = _run(lambda: knowledge.for_incident(store, incident, used))
    return KnowledgeResponse(
        runbooks=[RunbookMatch(runbook=_runbook(m["runbook"]), reasons=m["reasons"], tag=m["tag"], checks=m["checks"])
                  for m in found["runbooks"]],
        past=[_past(m) for m in found["past"]],
    )


class ChecksRun(BaseModel):
    yes: int = 0
    no: int = 0
    unknown: int = 0


@router.post("/incidents/{incident_id}/runbook-checks", response_model=ChecksRun)
def check_runbooks(
    incident_id: str,
    store: KnowledgeStore = Depends(get_knowledge_store),
    incidents: IncidentStore = Depends(get_incident_store),
    check: Callable[..., Optional[dict]] = Depends(get_check_runner),
    user: Principal = Depends(responder),
) -> ChecksRun:
    """Answer the checks of the runbooks that fit, from live data now. The AI
    analysis isn't run again."""
    incident = _run(lambda: incidents.get_incident(incident_id))
    run = _run(lambda: knowledge.run_checks(store, incident, check))
    if run is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "No runbook that fits this incident has checks")
    _run(lambda: store.save_checks(incident_id, run, checked_by=user.actor))
    said = runbook_checks.counts(run)
    incidents.append_event(incident_id, AuditEventType.RUNBOOK_CHECKED, said, actor=user.actor)
    return ChecksRun(**said)


# ---------------------------------------------------------------------------
# Feedback on the AI analysis (FR-28)
# ---------------------------------------------------------------------------

Verdict = Literal["right", "partly", "wrong"]


class FeedbackIn(BaseModel):
    verdict: Verdict
    comment: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=1000)]] = None


class FeedbackResponse(BaseModel):
    analysis_id: str
    incident_id: str
    user_id: str
    user_email: Optional[str] = None
    verdict: Verdict
    comment: Optional[str] = None
    updated_at: str


@router.get("/incidents/{incident_id}/feedback", response_model=list[FeedbackResponse])
def incident_feedback(
    incident_id: str,
    store: KnowledgeStore = Depends(get_knowledge_store),
    incidents: IncidentStore = Depends(get_incident_store),
    user: Principal = Depends(viewer),
) -> list[dict]:
    _run(lambda: incidents.get_incident(incident_id))
    return _run(lambda: store.feedback_for_incident(incident_id))


@router.put("/incidents/{incident_id}/analyses/{analysis_id}/feedback", response_model=FeedbackResponse)
def give_feedback(
    incident_id: str,
    analysis_id: str,
    payload: FeedbackIn,
    store: KnowledgeStore = Depends(get_knowledge_store),
    incidents: IncidentStore = Depends(get_incident_store),
    user: Principal = Depends(responder),
) -> dict:
    """Whether the AI's cause was right. One verdict per responder and
    analysis: a new one replaces the old. Also on closed incidents, which is
    when the answer is known."""
    analyses = _run(lambda: incidents.list_analyses(incident_id))
    analysis = next((a for a in analyses if a["id"] == analysis_id), None)
    if analysis is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Analysis not found")
    if analysis.get("analysis_source") != "llm":
        raise HTTPException(status.HTTP_409_CONFLICT, "The AI didn't write this analysis, so there is nothing to rate")
    row = _run(lambda: store.set_feedback(incident_id=incident_id, analysis_id=analysis_id, user_id=user.user_id,
                                          user_email=user.email, verdict=payload.verdict,
                                          comment=payload.comment or None))
    incidents.append_event(incident_id, AuditEventType.FEEDBACK_GIVEN,
                           {"analysis_id": analysis_id, "verdict": payload.verdict, "comment": payload.comment or None},
                           actor=user.actor)
    return row


@router.get("/admin/ai-feedback")
def feedback_summary(
    days: int = Query(90, ge=1, le=365),
    sb: Client = Depends(get_supabase),
    store: KnowledgeStore = Depends(get_knowledge_store),
    incidents: IncidentStore = Depends(get_incident_store),
    user: Principal = Depends(admin),
) -> dict:
    """How often the AI's cause was right, and triage limits people's
    corrections suggest changing. Nothing is changed here."""
    since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    rows = _run(lambda: store.feedback_since(since))
    analyses = sb.table("incident_analyses").select(
        "id,incident_id,analysis_source,escalation_noul,category_confidence,severity_confidence,review_reasons,"
        "created_at").gte("created_at", since).order("created_at").limit(1000).execute().data
    first: dict[str, dict] = {}
    for a in analyses:
        first.setdefault(a["incident_id"], a)
    events = sb.table("audit_events").select("incident_id,event_type,payload").in_(
        "event_type", ["triage.corrected", "triage.reviewed", "analysis.queued"]
    ).gte("occurred_at", since).order("occurred_at", desc=True).limit(1000).execute().data
    rated = {i["id"]: i for i in incidents.get_many([r["incident_id"] for r in rows])}
    policy = TriagePolicy.from_env()
    facts = ai_feedback.triage_facts(list(first.values()), events)
    return {
        "days": days,
        "ai_analyses": sum(1 for a in analyses if a["analysis_source"] == "llm"),
        "rated": len({r["analysis_id"] for r in rows}),
        "verdicts": ai_feedback.verdict_counts(rows),
        "by_service": ai_feedback.by_service(rows, rated),
        "recent": [{**{k: r.get(k) for k in ("incident_id", "user_email", "verdict", "comment", "updated_at")},
                    "ref": incident_ref(rated.get(r["incident_id"]) or {}),
                    "service_id": (rated.get(r["incident_id"]) or {}).get("service_id")} for r in rows[:20]],
        "triage": {
            "incidents": len(first),
            "skipped": facts["skipped"],
            "missed": len(facts["missed"]),
            "category_changed": len(facts["category"]["sure_wrong"]) + facts["category"]["unsure_changed"],
            "severity_changed": len(facts["severity"]["sure_wrong"]) + facts["severity"]["unsure_changed"],
        },
        "suggestions": ai_feedback.suggestions(facts, policy),
    }
