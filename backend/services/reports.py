"""
backend/services/reports.py
============================
The reports (module 13: FR-27): how quickly incidents are picked up and fixed,
how many there are, how often paging escalates, and how the triage is doing
(part of FR-49). docs/reports.md explains every number.

Rules
-----
* A report covers the incidents **opened** in its period, compared with those
  opened in the same number of days before.
* Times come from the timeline, not from the incident's own columns: those were
  not always filled in, and moves made by a migration aren't a person's work.
* Times are medians, with the slowest beside them, so one forgotten incident
  doesn't decide the number. Incidents not picked up or fixed yet have no time;
  they are counted separately.
* Incidents a responder left out are listed, but never counted.
* No figures about individual people.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
from datetime import date, datetime, time, timedelta, timezone
from statistics import median
from zoneinfo import ZoneInfo

from supabase import Client

from database.incident_store import AUDIT_EVENTS, INCIDENTS
from models.incident import AuditEventType as E
from models.incident import IncidentStatus, incident_ref

MIGRATION = "20261229100000_phase13_reports.sql"
MAX_DAYS = 366
MAX_INCIDENTS = 5000
#: Up to this many days the charts show days, above it weeks.
DAILY_UP_TO = 14
SERIOUS = ("High", "Critical")
SEVERITIES = ("Critical", "High", "Moderate", "Low")
NOT_RATED = "Not rated"
_PAGE = 1000
_IDS = 100
_EVENTS = [e.value for e in (E.STATUS_CHANGED, E.INCIDENT_PAGED, E.TRIAGE_COMPLETED, E.AI_INVOKED,
                             E.TRIAGE_CORRECTED)]
_PICKED_UP = (IncidentStatus.MITIGATING.value, IncidentStatus.ACKNOWLEDGED.value)


class ReportRefused(Exception):
    """The period can't be reported on; the message says why."""


def _at(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _midnight(day: date, zone: ZoneInfo) -> datetime:
    return datetime.combine(day, time(), zone).astimezone(timezone.utc)


# --- one incident -------------------------------------------------------------------

def facts(incident: dict, events: Iterable[dict]) -> dict:
    """What a report needs to know about one incident."""
    opened = _at(incident["created_at"])
    picked = fixed = None
    paged = escalated = triaged = ai_ran = corrected = rated_low = False
    for e in sorted(events, key=lambda e: (_at(e["occurred_at"]), e["id"])):
        kind, payload = e["event_type"], e.get("payload") or {}
        if kind == E.STATUS_CHANGED.value:
            if e.get("actor") == "system:migration":
                continue
            if payload.get("to") in _PICKED_UP:
                picked = picked or _at(e["occurred_at"])
            elif payload.get("to") == IncidentStatus.RESOLVED.value:
                fixed = fixed or _at(e["occurred_at"])
        elif kind == E.INCIDENT_PAGED.value:
            paged = True
            # A later step, or a repeat of the last one: nobody picked it up in time.
            escalated = escalated or int(payload.get("step") or 1) > 1 or int(payload.get("round") or 0) > 0
        elif kind == E.TRIAGE_COMPLETED.value:
            triaged = True
        elif kind == E.AI_INVOKED.value:
            ai_ran = True
        elif kind == E.TRIAGE_CORRECTED.value:
            corrected = True
            before, now = ((payload.get(k) or {}).get("severity") for k in ("from", "to"))
            rated_low = rated_low or (now in SERIOUS and before not in SERIOUS)

    def seconds(moment: datetime | None) -> int | None:
        # Two clocks (the database's and the backend's) can disagree by a second.
        return None if moment is None else max(0, round((moment - opened).total_seconds()))

    return {
        "id": incident["id"], "ref": incident_ref(incident), "alert": (incident.get("alert") or "")[:300],
        "service_id": incident["service_id"], "severity": incident.get("severity") or NOT_RATED,
        "category": incident.get("incident_category"), "status": incident["status"],
        "opened_at": incident["created_at"],
        "picked_up_at": picked.isoformat() if picked else None, "pick_up_seconds": seconds(picked),
        "fixed_at": fixed.isoformat() if fixed else None, "fix_seconds": seconds(fixed),
        "paged": paged, "escalated": escalated, "left_out": bool(incident.get("left_out_of_reports")),
        "triaged": triaged, "ai_ran": ai_ran, "corrected": corrected, "rated_low": rated_low,
    }


# --- many ----------------------------------------------------------------------------

def _times(rows: list[dict], field: str) -> dict:
    timed = [r for r in rows if r[field] is not None]
    if not timed:
        return {"count": 0, "median_seconds": None, "slowest_seconds": None, "slowest_id": None, "slowest_ref": None}
    slowest = max(timed, key=lambda r: r[field])
    return {"count": len(timed), "median_seconds": round(median(r[field] for r in timed)),
            "slowest_seconds": slowest[field], "slowest_id": slowest["id"], "slowest_ref": slowest["ref"]}


def summary(rows: list[dict]) -> dict:
    def count(test) -> int:
        return sum(1 for r in rows if test(r))
    return {
        "opened": len(rows),
        "pick_up": _times(rows, "pick_up_seconds"),
        "fix": _times(rows, "fix_seconds"),
        "not_picked_up": count(lambda r: r["pick_up_seconds"] is None and r["fix_seconds"] is None),
        "not_fixed": count(lambda r: r["pick_up_seconds"] is not None and r["fix_seconds"] is None),
        "paged": count(lambda r: r["paged"]),
        "escalated": count(lambda r: r["escalated"]),
        "triaged": count(lambda r: r["triaged"]),
        "ai_ran": count(lambda r: r["triaged"] and r["ai_ran"]),
        "corrected": count(lambda r: r["corrected"]),
        "rated_low": count(lambda r: r["rated_low"]),
        "rated_low_without_ai": count(lambda r: r["rated_low"] and not r["ai_ran"]),
    }


def _groups(rows: list[dict], field: str) -> list[dict]:
    found: dict[str, list[dict]] = defaultdict(list)
    for r in rows:
        found[r[field]].append(r)
    return [{"name": name, **summary(rs)} for name, rs in found.items()]


def _buckets(rows: list[dict], start: date, end: date, zone: ZoneInfo) -> list[dict]:
    """The period in days, or in weeks from Monday; the first and last week can be shorter."""
    daily = (end - start).days + 1 <= DAILY_UP_TO
    out, day = [], start
    while day <= end:
        last = day if daily else min(end, day + timedelta(days=6 - day.weekday()))
        out.append((day, last))
        day = last + timedelta(days=1)
    held: dict[date, list[dict]] = defaultdict(list)
    for r in rows:
        opened = _at(r["opened_at"]).astimezone(zone).date()
        held[next(a for a, b in out if a <= opened <= b)].append(r)
    return [{"from": a.isoformat(), "to": b.isoformat(), "opened": len(held[a]),
             "pick_up": _times(held[a], "pick_up_seconds"), "fix": _times(held[a], "fix_seconds")} for a, b in out]


class ReportService:
    def __init__(self, sb: Client, now=lambda: datetime.now(timezone.utc)) -> None:
        self._sb, self._now = sb, now

    def report(self, zone: ZoneInfo, days: int | None = None, start: date | None = None,
               end: date | None = None) -> dict:
        """The last ``days`` days up to today, or ``start`` to ``end`` (both included)."""
        today = self._now().astimezone(zone).date()
        if days is not None:
            start, end = today - timedelta(days=days - 1), today
        if start is None or end is None:
            raise ReportRefused("Choose both a first and a last day")
        end = min(end, today)  # days still to come would only shorten the comparison
        if start > end:
            raise ReportRefused("The first day has to be before the last day, and not in the future")
        length = (end - start).days + 1
        if length > MAX_DAYS:
            raise ReportRefused("A report can cover at most a year")
        before = start - timedelta(days=length)

        middle = _midnight(start, zone)
        rows = self._facts(_midnight(before, zone), _midnight(end + timedelta(days=1), zone))
        now_all = [r for r in rows if _at(r["opened_at"]) >= middle]
        counted = [r for r in now_all if not r["left_out"]]
        past = [r for r in rows if _at(r["opened_at"]) < middle and not r["left_out"]]
        order = {s: i for i, s in enumerate((*SEVERITIES, NOT_RATED))}
        return {
            "from": start.isoformat(), "to": end.isoformat(), "days": length, "time_zone": zone.key,
            "left_out": len(now_all) - len(counted),
            "totals": summary(counted), "before": summary(past),
            "by": "day" if length <= DAILY_UP_TO else "week",
            "buckets": _buckets(counted, start, end, zone),
            "services": sorted(_groups(counted, "service_id"), key=lambda g: (-g["opened"], g["name"])),
            "severities": sorted(_groups(counted, "severity"), key=lambda g: order.get(g["name"], 99)),
            "incidents": sorted(now_all, key=lambda r: _at(r["opened_at"]), reverse=True),
        }

    def _facts(self, since: datetime, until: datetime) -> list[dict]:
        incidents = self._incidents(since, until)
        events: dict[str, list[dict]] = defaultdict(list)
        ids = list(incidents)
        for i in range(0, len(ids), _IDS):
            for e in self._events(ids[i:i + _IDS]):
                events[e["incident_id"]].append(e)
        return [facts(incident, events[incident_id]) for incident_id, incident in incidents.items()]

    def _incidents(self, since: datetime, until: datetime) -> dict[str, dict]:
        """By id. The database gives at most 1,000 rows at a time."""
        found: dict[str, dict] = {}
        after = since.isoformat()
        while True:
            rows = (self._sb.table(INCIDENTS).select("*").gte("created_at", after)
                    .lt("created_at", until.isoformat()).order("created_at").limit(_PAGE).execute().data)
            fresh = [r for r in rows if r["id"] not in found]
            found.update((r["id"], r) for r in fresh)
            if len(found) > MAX_INCIDENTS:
                raise ReportRefused(f"There are more than {MAX_INCIDENTS:,} incidents in this period and the one "
                                    "before it. Choose fewer days")
            if len(rows) < _PAGE or not fresh:
                return found
            after = rows[-1]["created_at"]

    def _events(self, ids: list[str]) -> list[dict]:
        out: list[dict] = []
        last = 0
        while True:
            rows = (self._sb.table(AUDIT_EVENTS).select("id,incident_id,event_type,actor,payload,occurred_at")
                    .in_("incident_id", ids).in_("event_type", _EVENTS).gt("id", last)
                    .order("id").limit(_PAGE).execute().data)
            out += rows
            if len(rows) < _PAGE:
                return out
            last = rows[-1]["id"]
