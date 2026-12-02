"""
backend/services/profile_import.py
===================================
Import a system profile's services and dependencies into the service map
(FR-30: import from an existing service catalog).

The import only **adds or updates**; it never removes a service or a link
that the profile doesn't mention, so a partial profile can't wipe the map.
History is kept by the service map itself (links are closed, not deleted).
Running the same import twice changes nothing the second time.
"""

from __future__ import annotations

import logging

from database.neo4j_client import InvalidDependencyError, ServiceNotFoundError
from engine.system_profile import SystemProfile

logger = logging.getLogger(__name__)


def import_profile(graph, profile: SystemProfile) -> dict:
    """Create or update every service in ``profile``, then set its dependencies.

    Returns a report: services created / updated / unchanged, dependency
    results (created / updated / unchanged) and per-item errors. One bad
    entry doesn't stop the rest.
    """
    report = {
        "services_created": [],
        "services_updated": [],
        "services_unchanged": [],
        "dependencies": {"created": 0, "updated": 0, "unchanged": 0},
        "errors": [],
    }

    importable: set[str] = set()
    for svc in profile.services:
        try:
            existing = graph.get_service(svc.id)
            if existing and existing.get("retired_at"):
                report["errors"].append(f"{svc.id}: retired in the service map; skipped")
                continue
            wanted = {
                "name": svc.name,
                "tier": svc.tier,
                "purpose": svc.purpose,
                "known_failure_modes": list(svc.known_failure_modes) or None,
            }
            wanted = {k: v for k, v in wanted.items() if v is not None}
            if existing is None:
                graph.create_service(svc.id, svc.name or svc.id, "service", svc.tier)
                extra = {k: v for k, v in wanted.items() if k in ("purpose", "known_failure_modes")}
                if extra:
                    graph.update_service(svc.id, extra)
                report["services_created"].append(svc.id)
            else:
                changes = {k: v for k, v in wanted.items() if existing.get(k) != v}
                if changes:
                    graph.update_service(svc.id, changes)
                    report["services_updated"].append(svc.id)
                else:
                    report["services_unchanged"].append(svc.id)
            importable.add(svc.id)
        except Exception as exc:  # keep going: report it
            logger.warning("profile import: service failed", extra={"service_id": svc.id}, exc_info=True)
            report["errors"].append(f"{svc.id}: {exc}")

    for svc in profile.services:
        if svc.id not in importable:
            continue
        for dep in svc.depends_on:
            try:
                result = graph.set_dependency(svc.id, dep.target, dep.kind, dep.protocol, dep.type)
                report["dependencies"][result] = report["dependencies"].get(result, 0) + 1
            except ServiceNotFoundError as exc:
                report["errors"].append(f"{svc.id} -> {dep.target}: service not found ({exc}); "
                                        "add it to the profile or use kind: external")
            except InvalidDependencyError as exc:
                report["errors"].append(f"{svc.id} -> {dep.target}: {exc}")
            except Exception as exc:
                logger.warning("profile import: dependency failed", exc_info=True)
                report["errors"].append(f"{svc.id} -> {dep.target}: {exc}")
    return report
