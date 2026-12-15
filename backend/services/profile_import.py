"""
backend/services/profile_import.py
===================================
Import a system profile's services and dependencies into the service map
(FR-30: import from an existing service catalog).

The import **replaces** the service map: afterwards the active services, their
facts and their links are the ones in the profile. Whatever the profile doesn't
mention is retired or closed, never deleted, so the map as it was during a past
incident can still be read back. Running the same import twice changes nothing
the second time.
"""

from __future__ import annotations

import logging

from database.neo4j_client import InvalidDependencyError, ServiceNotFoundError
from engine.system_profile import SystemProfile

logger = logging.getLogger(__name__)


def _wanted_facts(svc) -> dict:
    """The facts the map should hold for a profile service. A fact the
    profile leaves out is cleared: None removes it from the node."""
    return {
        "name": svc.name or svc.id,
        "tier": svc.tier,
        "purpose": svc.purpose,
        "known_failure_modes": list(svc.known_failure_modes),
    }


def preview_import(graph, profile: SystemProfile) -> dict:
    """What ``import_profile`` would change, without changing anything:
    service ids to be added, restored (retired, coming back), updated
    (facts differ), left unchanged and retired, and how many dependency
    links would be added or closed."""
    preview = {"added": [], "restored": [], "updated": [], "unchanged": [], "retired": [],
               "links_added": 0, "links_removed": 0}
    listed = {svc.id for svc in profile.services}
    for svc in profile.services:
        existing = graph.get_service(svc.id)
        if existing is None:
            preview["added"].append(svc.id)
            preview["links_added"] += len(svc.depends_on)
            continue
        wanted = _wanted_facts(svc)
        if existing.get("retired_at"):
            preview["restored"].append(svc.id)
        elif any(existing.get(k) != v for k, v in wanted.items()):
            preview["updated"].append(svc.id)
        else:
            preview["unchanged"].append(svc.id)
        have = {(link["kind"], link["id"]) for link in graph.get_dependencies(svc.id)}
        want = {(d.kind, d.target) for d in svc.depends_on}
        preview["links_added"] += len(want - have)
        preview["links_removed"] += len(have - want)
    preview["retired"] = sorted(s["id"] for s in graph.list_services() if s["id"] not in listed)
    return preview


def import_profile(graph, profile: SystemProfile) -> dict:
    """Make the service map match ``profile``: create, restore or update its
    services, set their dependencies, then close every other link and retire
    every other service.

    Returns a report: services created / restored / updated / unchanged /
    retired, dependency results (created / updated / unchanged / removed) and
    per-item errors. One bad entry doesn't stop the rest. An entry that failed
    is never removed for it, and if no service could be imported, nothing is
    removed at all.
    """
    report = {
        "services_created": [],
        "services_restored": [],
        "services_updated": [],
        "services_unchanged": [],
        "services_retired": [],
        "dependencies": {"created": 0, "updated": 0, "unchanged": 0, "removed": 0},
        "errors": [],
    }

    listed = {svc.id for svc in profile.services}
    importable: set[str] = set()
    for svc in profile.services:
        try:
            existing = graph.get_service(svc.id)
            wanted = _wanted_facts(svc)
            outcome = "unchanged"
            if existing is None:
                existing = graph.create_service(svc.id, wanted["name"], "service", svc.tier)
                outcome = "created"
            elif existing.get("retired_at"):
                graph.restore_service(svc.id)
                outcome = "restored"
            changes = {k: v for k, v in wanted.items() if existing.get(k) != v}
            if changes:
                graph.update_service(svc.id, changes)
                outcome = "updated" if outcome == "unchanged" else outcome
            report[f"services_{outcome}"].append(svc.id)
            importable.add(svc.id)
        except Exception as exc:  # keep going: report it
            logger.warning("profile import: service failed", extra={"service_id": svc.id}, exc_info=True)
            report["errors"].append(f"{svc.id}: {exc}")

    for svc in profile.services:
        if svc.id not in importable:
            continue
        for dep in svc.depends_on:
            try:
                if dep.kind == "service" and dep.target not in listed:  # about to be retired, or never existed
                    raise ServiceNotFoundError(dep.target)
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

    if importable:
        _remove_the_rest(graph, profile, importable, report)
    return report


def _remove_the_rest(graph, profile: SystemProfile, importable: set[str], report: dict) -> None:
    """Close the links and retire the services that the profile doesn't have."""
    for svc in profile.services:
        if svc.id not in importable:
            continue
        wanted = {(d.kind, d.target) for d in svc.depends_on}
        try:
            for link in graph.get_dependencies(svc.id):
                if (link["kind"], link["id"]) not in wanted:
                    report["dependencies"]["removed"] += graph.remove_dependency(svc.id, link["id"], link["kind"])
        except Exception as exc:
            logger.warning("profile import: closing links failed", extra={"service_id": svc.id}, exc_info=True)
            report["errors"].append(f"{svc.id}: couldn't remove its old dependencies ({exc})")

    listed = {svc.id for svc in profile.services}
    try:
        others = [s["id"] for s in graph.list_services() if s["id"] not in listed]
    except Exception as exc:
        logger.warning("profile import: listing services failed", exc_info=True)
        report["errors"].append(f"couldn't look for services to remove ({exc})")
        return
    for sid in others:
        try:
            report["dependencies"]["removed"] += graph.retire_service(sid)
            report["services_retired"].append(sid)
        except Exception as exc:
            logger.warning("profile import: retiring failed", extra={"service_id": sid}, exc_info=True)
            report["errors"].append(f"{sid}: couldn't remove it ({exc})")
