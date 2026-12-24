"""
backend/services/incident_service.py
=====================================
Glue between the LangGraph pipeline and Supabase.

``analyze_and_record`` is the Week-1 "save every analysis" flow:

    incident (open) ─► analysis.started ─► [pipeline: graph.enriched,
    triage.completed, ai.invoked | ai.fallback | ai.skipped] ─► analysis row
    saved ─► analysis.saved

Every step lands on the incident's immutable audit timeline. If the pipeline
raises, an ``analysis.failed`` event is written before the error propagates,
so failed runs are visible too.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any, Callable

from services.escalation import PAGEABLE_SEVERITIES, wake as wake_escalation
from database.incident_store import IncidentStore
from models.incident import AuditEventType

logger = logging.getLogger(__name__)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _default_pipeline(alert: str, service_id: str, force_ai: bool = False,
                      evidence_options: dict | None = None) -> dict:
    from engine.langgraph_pipeline import execute_pipeline  # deferred: import has side effects

    return execute_pipeline(alert, service_id, force_ai=force_ai, evidence_options=evidence_options)


#: The real pipeline gathers evidence (FR-10); simple test pipelines don't take the option.
_default_pipeline.gathers_evidence = True  # type: ignore[attr-defined]


def save_evidence(store: IncidentStore, incident_id: str, evidence: dict | None,
                  analysis_id: str | None = None, gathered_by: str | None = None) -> dict | None:
    """Keep what was gathered. A failure is logged, never raised: losing the
    evidence must not lose the analysis."""
    if not evidence:
        return None
    from database.evidence_store import EvidenceStore

    try:
        return EvidenceStore(store.client).save_evidence(incident_id, evidence, analysis_id=analysis_id,
                                                         gathered_by=gathered_by)
    except Exception:
        logger.exception("could not save evidence", extra={"incident_id": incident_id})
        return None


def save_knowledge(store: IncidentStore, incident_id: str, knowledge: dict | None, analysis_id: str) -> None:
    """Keep which runbooks and past incidents the AI was given, so its
    citations can be followed. Like evidence, a failure never loses the analysis."""
    if not (knowledge or {}).get("items"):
        return
    from database.knowledge_store import KnowledgeStore
    from services.knowledge import to_save

    try:
        KnowledgeStore(store.client).save_used(incident_id, analysis_id, to_save(knowledge))
    except Exception:
        logger.exception("could not save the runbooks and past incidents used", extra={"incident_id": incident_id})
    if knowledge.get("run"):
        try:
            KnowledgeStore(store.client).save_checks(incident_id, knowledge["run"], analysis_id=analysis_id)
        except Exception:
            logger.exception("could not save the answers to the runbooks' checks", extra={"incident_id": incident_id})


def build_analysis_record(state: dict, started_at: str, completed_at: str) -> dict:
    """Map final pipeline state to an ``incident_analyses`` row."""
    jev = state["jev_results"]
    final = state["final_response"]
    meta = state.get("llm_meta") or {}
    return {
        "incident_category": jev["incident_category"],
        "severity_score": jev["severity_score"],
        "severity": final["severity"],
        "escalation_noul": jev["escalation_noul"],
        "needs_escalation": final["needs_escalation"],
        "analysis_source": meta.get("analysis_source", "skipped"),
        "llm_reasoning": final.get("llm_reasoning"),
        "model_name": meta.get("model_name"),
        "prompt_tokens": meta.get("prompt_tokens"),
        "completion_tokens": meta.get("completion_tokens"),
        "total_tokens": meta.get("total_tokens"),
        "llm_latency_ms": meta.get("llm_latency_ms"),
        "question_set_version": jev.get("question_set_version"),
        "category_confidence": jev.get("category_confidence"),
        "severity_confidence": jev.get("severity_confidence"),
        "needs_review": bool(jev.get("needs_review")),
        "review_reasons": list(jev.get("review_reasons") or []),
        "service_context": state.get("service_context") or [],
        "blast_radius": final.get("blast_radius") or [],
        "started_at": started_at,
        "completed_at": completed_at,
    }


def analyze_and_record(
    store: IncidentStore,
    alert: str,
    service_id: str,
    incident_id: str | None = None,
    metadata: dict | None = None,
    pipeline: Callable[..., dict] = _default_pipeline,
    force_ai: bool = False,
) -> dict[str, Any]:
    """Run the pipeline for an incident and persist the result + timeline.

    Creates the incident (status ``open``) when ``incident_id`` is not given.
    The AI analysis runs regardless of the triage rule when ``force_ai`` is
    set or the queued run was asked for by a person (FR-45).
    Returns ``{"incident": ..., "analysis": ..., "final_response": ...}``.
    """
    if incident_id is None:
        incident = store.create_incident(service_id, alert, metadata)
    else:
        incident = store.get_incident(incident_id)
        # Analyse what is stored, not whatever the caller re-sent.
        alert, service_id = incident["alert"], incident["service_id"]
        force_ai = force_ai or bool(incident.get("analysis_force_ai"))
    incident_id = incident["id"]

    started_at = _now_iso()
    store.append_event(
        incident_id, AuditEventType.ANALYSIS_STARTED, {"service_id": service_id}, occurred_at=started_at
    )

    try:
        # Only pass options the pipeline takes, so simple two-argument pipelines still work.
        options: dict[str, Any] = {"force_ai": True} if force_ai else {}
        if getattr(pipeline, "gathers_evidence", False):
            options["evidence_options"] = {"opened_at": incident.get("created_at"), "incident_id": incident_id}
        state = pipeline(alert, service_id, **options)
    except Exception as exc:
        store.append_event(
            incident_id,
            AuditEventType.ANALYSIS_FAILED,
            {"error_type": type(exc).__name__, "error": str(exc)[:500]},
        )
        raise

    completed_at = _now_iso()
    store.append_events(incident_id, state.get("trace") or [])

    analysis = store.save_analysis(
        incident_id, build_analysis_record(state, started_at, completed_at)
    )
    save_evidence(store, incident_id, state.get("evidence"), analysis_id=analysis["id"])
    save_knowledge(store, incident_id, state.get("knowledge"), analysis["id"])
    store.append_event(
        incident_id,
        AuditEventType.ANALYSIS_SAVED,
        {
            "analysis_id": analysis["id"],
            "analysis_source": analysis["analysis_source"],
            "model_name": analysis.get("model_name"),
            "total_tokens": analysis.get("total_tokens"),
        },
    )

    # A High or Critical rating may need someone paged: don't wait for the next pass.
    if analysis.get("severity") in PAGEABLE_SEVERITIES:
        wake_escalation()

    return {
        "incident": store.get_incident(incident_id),
        "analysis": analysis,
        "final_response": state["final_response"],
    }
