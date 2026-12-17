"""
backend/engine/oncall.py
========================
Who is on call, and when (FR-20). Pure functions: no database, no clock.

A schedule is a weekly rotation: an ordered list of people, the first
handover (``starts_on`` at ``handover_time``) and the schedule's time zone.
Each handover moves to the next person, every 7 days at the same local
time, so a handover at 09:00 stays at 09:00 across daylight-saving changes.
One-off cover (an override) beats the rotation while it lasts; when two
overlap, the one added last wins.

Schedule: {"id", "time_zone", "starts_on": "YYYY-MM-DD", "handover_time": "HH:MM[:SS]", "members": [user ids]}
Override: {"id", "user_id", "starts_at", "ends_at", "created_at"} (ISO 8601, with an offset)
"""

from __future__ import annotations

import math
from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

WEEK = timedelta(days=7)


def zone(name: str | None) -> ZoneInfo:
    """The named IANA time zone, or UTC when it's missing or unknown."""
    try:
        return ZoneInfo(name or "UTC")
    except (ZoneInfoNotFoundError, ValueError):
        return ZoneInfo("UTC")


def valid_zone(name: str) -> bool:
    try:
        ZoneInfo(name)
        return True
    except (ZoneInfoNotFoundError, ValueError):
        return False


def parse_time(value: str | datetime) -> datetime:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _anchor(schedule: dict) -> datetime:
    """The first handover as a local wall-clock time (no zone)."""
    day = schedule["starts_on"]
    day = day if isinstance(day, date) else date.fromisoformat(str(day)[:10])
    hhmm = str(schedule.get("handover_time") or "09:00")
    return datetime.combine(day, time.fromisoformat(hhmm[:8] if len(hhmm) > 5 else hhmm))


def _week_index(schedule: dict, at: datetime) -> int | None:
    """Which handover period ``at`` falls in (0 = the first), None before the first."""
    local = parse_time(at).astimezone(zone(schedule.get("time_zone"))).replace(tzinfo=None)
    since = local - _anchor(schedule)
    if since < timedelta(0):
        return None
    return math.floor(since / WEEK)


def handover(schedule: dict, index: int) -> datetime:
    """When handover period ``index`` starts, as an aware UTC time."""
    local = (_anchor(schedule) + index * WEEK).replace(tzinfo=zone(schedule.get("time_zone")))
    return local.astimezone(timezone.utc)


def rotation_member(schedule: dict, at: datetime) -> str | None:
    """Who the rotation puts on call at ``at`` (ignoring cover)."""
    members = schedule.get("members") or []
    index = _week_index(schedule, at)
    if index is None or not members:
        return None
    return members[index % len(members)]


def _covering(overrides: list[dict], at: datetime) -> dict | None:
    at = parse_time(at)
    live = [o for o in overrides if parse_time(o["starts_at"]) <= at < parse_time(o["ends_at"])]
    return max(live, key=lambda o: (str(o.get("created_at") or ""), str(o["id"]))) if live else None


def who_is_on_call(schedule: dict, overrides: list[dict], at: datetime) -> dict:
    """``{"user_id", "override_id", "until"}`` for ``at``. ``until`` is when that
    changes (None when nothing changes within the next 8 weeks)."""
    at = parse_time(at)
    current = shifts(schedule, overrides, at, at + 8 * WEEK)
    first = current[0] if current else {"user_id": None, "override_id": None, "ends_at": None}
    ends = first["ends_at"]
    return {"user_id": first["user_id"], "override_id": first["override_id"],
            "until": None if ends is None or parse_time(ends) >= at + 8 * WEEK else ends}


def shifts(schedule: dict, overrides: list[dict], start: datetime, end: datetime) -> list[dict]:
    """Who is on call from ``start`` to ``end``, as consecutive shifts:
    ``[{"user_id" (None = nobody), "override_id", "starts_at", "ends_at"}]``."""
    start, end = parse_time(start), parse_time(end)
    if end <= start:
        return []
    cuts = {start, end}
    first = _week_index(schedule, start)
    index = 0 if first is None else first + 1
    while True:
        moment = handover(schedule, index)
        if moment >= end:
            break
        if moment > start:
            cuts.add(moment)
        index += 1
    for o in overrides:
        for moment in (parse_time(o["starts_at"]), parse_time(o["ends_at"])):
            if start < moment < end:
                cuts.add(moment)
    points = sorted(cuts)
    out: list[dict] = []
    for a, b in zip(points, points[1:]):
        cover = _covering(overrides, a)
        user = cover["user_id"] if cover else rotation_member(schedule, a)
        override_id = cover["id"] if cover else None
        if out and out[-1]["user_id"] == user and out[-1]["override_id"] == override_id:
            out[-1]["ends_at"] = b.isoformat()
            continue
        out.append({"user_id": user, "override_id": override_id,
                    "starts_at": a.isoformat(), "ends_at": b.isoformat()})
    return out
