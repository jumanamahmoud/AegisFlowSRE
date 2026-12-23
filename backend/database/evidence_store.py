"""
backend/database/evidence_store.py
===================================
Deployments and the evidence gathered for incidents (module 9, FR-10).
Tables from supabase/migrations/20261222000000_phase9_evidence.sql.
"""

from __future__ import annotations

from supabase import Client

DEPLOYMENTS = "deployments"
INCIDENT_EVIDENCE = "incident_evidence"

#: Most deploys looked at for one incident.
MAX_DEPLOYS = 20


def _is_unique_violation(exc: Exception) -> bool:
    return getattr(exc, "code", None) == "23505" or "23505" in str(exc)


class EvidenceStore:
    def __init__(self, sb: Client) -> None:
        self._sb = sb

    # --- deployments ------------------------------------------------------------
    def _by_external_id(self, source: str, external_id: str) -> dict | None:
        rows = (self._sb.table(DEPLOYMENTS).select("*").eq("source", source)
                .eq("external_id", external_id).limit(1).execute().data)
        return rows[0] if rows else None

    def record_deployment(self, row: dict) -> tuple[dict, bool]:
        """Store a deploy. Returns ``(row, created)``: a deploy whose sender
        id (``external_id``) was already stored is returned, not stored again."""
        external_id, source = row.get("external_id"), row.get("source", "api")
        if external_id:
            existing = self._by_external_id(source, external_id)
            if existing:
                return existing, False
        try:
            return self._sb.table(DEPLOYMENTS).insert(row).execute().data[0], True
        except Exception as exc:
            # Two copies sent at the same moment: the unique index keeps one.
            if external_id and _is_unique_violation(exc):
                existing = self._by_external_id(source, external_id)
                if existing:
                    return existing, False
            raise

    def recent_deployments(self, service_ids: list[str], since: str, until: str) -> list[dict]:
        """Deploys to any of ``service_ids`` between ``since`` and ``until``, newest first."""
        if not service_ids:
            return []
        return (self._sb.table(DEPLOYMENTS).select("*").in_("service_id", service_ids)
                .gte("deployed_at", since).lte("deployed_at", until)
                .order("deployed_at", desc=True).limit(MAX_DEPLOYS).execute().data)

    def list_deployments(self, service_id: str | None = None, limit: int = 50) -> list[dict]:
        query = self._sb.table(DEPLOYMENTS).select("*")
        if service_id:
            query = query.eq("service_id", service_id)
        return query.order("deployed_at", desc=True).limit(limit).execute().data

    def count_deployments_since(self, since: str) -> int:
        return len(self._sb.table(DEPLOYMENTS).select("id").gte("received_at", since).execute().data)

    # --- evidence ---------------------------------------------------------------
    def save_evidence(self, incident_id: str, evidence: dict, analysis_id: str | None = None,
                      gathered_by: str | None = None) -> dict:
        row = {
            "incident_id": incident_id,
            "analysis_id": analysis_id,
            "gathered_by": gathered_by,
            "gathered_at": evidence["gathered_at"],
            "scope": evidence.get("scope", "full"),
            "window_start": evidence.get("window_start"),
            "window_end": evidence.get("window_end"),
            "items": evidence.get("items") or [],
            "sources": evidence.get("sources") or [],
        }
        return self._sb.table(INCIDENT_EVIDENCE).insert(row).execute().data[0]

    def evidence_for_incident(self, incident_id: str, limit: int = 10) -> list[dict]:
        """Every gathering for the incident, newest first."""
        return (self._sb.table(INCIDENT_EVIDENCE).select("*").eq("incident_id", incident_id)
                .order("gathered_at", desc=True).limit(limit).execute().data)
