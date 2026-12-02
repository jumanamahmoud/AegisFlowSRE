"""
backend/engine/service_facts.py
================================
What the service map knows about a service, for Jev's ``system`` state
(docs/tailored-triage-design.md, step A): tier, purpose, direct dependencies
and known failure modes. Generic questions get better answers when Jev knows
that the alerting service is critical and what it depends on.

Service-map text is entered by admins (or imported from a profile) but still
goes through the same redaction as alert text before it reaches an AI.
"""

from __future__ import annotations

import logging

from engine.prompt_safety import sanitize_alert

logger = logging.getLogger(__name__)

FACT_TEXT_LIMIT = 300
FACT_LIST_LIMIT = 20


def _fact_text(value) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    return sanitize_alert(value.strip()[:FACT_TEXT_LIMIT]).text


def service_facts(graph, service_id: str, context: list) -> dict:
    """Facts about ``service_id``; ``context`` is its direct dependencies
    (Neo4jClient.get_service_context). Never raises: facts only add context,
    so a failed lookup just means fewer facts."""
    facts: dict = {}
    try:
        service = graph.get_service(service_id)
    except Exception:
        logger.warning("could not read service facts", extra={"service_id": service_id}, exc_info=True)
        service = None
    if isinstance(service, dict):
        for key in ("tier", "purpose"):
            if text := _fact_text(service.get(key)):
                facts[key] = text
        modes = service.get("known_failure_modes")
        if isinstance(modes, list):
            clean = [t for t in (_fact_text(m) for m in modes[:FACT_LIST_LIMIT]) if t]
            if clean:
                facts["known_failure_modes"] = clean
    depends_on = [
        str(d["name"]) for d in (context or [])[:FACT_LIST_LIMIT]
        if isinstance(d, dict) and isinstance(d.get("name"), str)
    ]
    if depends_on:
        facts["depends_on"] = depends_on
    return facts
