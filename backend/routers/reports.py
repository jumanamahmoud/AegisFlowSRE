"""
backend/routers/reports.py
===========================
Reports on response times, counts, escalation and triage (module 13: FR-27).
docs/reports.md explains the numbers.

GET  /reports?days=30&time_zone=Europe/Paris      the last days, up to today     viewer
GET  /reports?from=2026-12-01&to=2026-12-15&…     chosen days, both included     viewer
PUT  /incidents/{id}/left-out-of-reports          leave it out, or count it      responder
"""

from __future__ import annotations

from datetime import date
from typing import Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel
from supabase import Client

from core.auth import Principal, Role, require_responder, require_role
from database.incident_store import IncidentNotFoundError, IncidentStore
from database.knowledge_store import not_migrated
from database.supabase_client import get_supabase
from services.reports import MAX_DAYS, MIGRATION, ReportRefused, ReportService

router = APIRouter(tags=["reports"])
viewer = require_role(Role.VIEWER)
responder = require_responder()


def get_reports(sb: Client = Depends(get_supabase)) -> ReportService:
    return ReportService(sb)


@router.get("/reports")
def report(days: Optional[int] = Query(default=None, ge=1, le=MAX_DAYS),
           start: Optional[date] = Query(default=None, alias="from"), end: Optional[date] = Query(default=None, alias="to"),
           time_zone: str = Query(default="UTC", max_length=64),
           service: ReportService = Depends(get_reports), user: Principal = Depends(viewer)) -> dict:
    try:
        zone = ZoneInfo(time_zone)
    except Exception:  # unknown, or not even a name
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown time zone")
    if days is None and start is None and end is None:
        days = 30
    try:
        return service.report(zone, days, start, end)
    except ReportRefused as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc))


class LeftOut(BaseModel):
    left_out: bool


@router.put("/incidents/{incident_id}/left-out-of-reports", response_model=LeftOut)
def leave_out(incident_id: str, payload: LeftOut, sb: Client = Depends(get_supabase),
              user: Principal = Depends(responder)) -> dict:
    """Any responder, whatever its status: also for incidents closed long ago."""
    try:
        return {"left_out": IncidentStore(sb).leave_out_of_reports(incident_id, payload.left_out, actor=user.actor)}
    except IncidentNotFoundError:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Incident not found")
    except Exception as exc:
        if not_migrated(exc):
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE,
                                "Leaving incidents out isn't set up in the database yet: an administrator needs to "
                                f"apply supabase/migrations/{MIGRATION}")
        raise
