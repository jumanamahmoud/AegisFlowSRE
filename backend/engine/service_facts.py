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
import os

from engine.prompt_safety import sanitize_alert

logger = logging.getLogger(__name__)

FACT_TEXT_LIMIT = 300
FACT_LIST_LIMIT = 20

#: Which facts Jev gets (AEGIS_JEV_FACTS). "identity": the tier and purpose
#: only; "full": also the dependencies and known failure modes; "none": no
#: facts. The full facts are still collected for everything else (the AI
#: analysis, the tier used by the review rule).
JEV_FACT_MODES: tuple[str, ...] = ("identity", "full", "none")
IDENTITY_KEYS: tuple[str, ...] = ("tier", "purpose")
DEFAULT_JEV_FACTS = "full"


def jev_fact_mode(value: str | None = None) -> str:
    """The mode to use: ``value``, else AEGIS_JEV_FACTS, else the default."""
    mode = (value if value is not None else os.environ.get("AEGIS_JEV_FACTS", DEFAULT_JEV_FACTS)).strip().lower()
    return mode if mode in JEV_FACT_MODES else DEFAULT_JEV_FACTS


def facts_for_jev(facts: dict | None, mode: str | None = None) -> dict | None:
    """The part of ``facts`` Jev gets under ``mode`` (see JEV_FACT_MODES)."""
    mode = jev_fact_mode(mode)
    if not facts or mode == "none":
        return None
    if mode == "identity":
        return {k: facts[k] for k in IDENTITY_KEYS if k in facts} or None
    return facts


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
    depends_on = [t for t in (_dependency_text(d) for d in (context or [])[:FACT_LIST_LIMIT]) if t]
    if depends_on:
        facts["depends_on"] = depends_on
    return facts


def _dependency_text(dep) -> str | None:
    """One dependency as Jev sees it: the id alerts use, and what it is, so the
    answer can tell a database or third-party failure from the service's own,
    e.g. ``"payment-db (external database)"``, ``"fraud-service (internal service)"``."""
    if not isinstance(dep, dict):
        return None
    ident = dep.get("id") if isinstance(dep.get("id"), str) and dep["id"].strip() else dep.get("name")
    if not isinstance(ident, str) or not ident.strip():
        return None
    kind = dep.get("kind")
    type_ = dep.get("type") if isinstance(dep.get("type"), str) and dep["type"].strip() else None
    if kind == "service":
        what = "internal service"
    elif kind == "external":
        what = f"external {type_}" if type_ and type_.lower() not in ("external", "externalsystem") \
            else "external system"
    else:
        what = type_
    return _fact_text(f"{ident} ({what})" if what else ident)
