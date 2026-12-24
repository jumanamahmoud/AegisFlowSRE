"""The History page: setup and account changes from the audit trail, in plain
words. Incident events stay on each incident's timeline; this is everything an
administrator changed around them (people, keys, on-call, maintenance, the
service map, triage setup, runbooks and actions)."""

from __future__ import annotations

from models.incident import AuditEventType as E

AREAS: dict[str, tuple[E, ...]] = {
    "people": (E.USER_INVITED, E.USER_INVITE_RESENT, E.USER_JOINED, E.USER_ROLE_CHANGED, E.USER_DISABLED,
               E.USER_ENABLED, E.USER_REMOVED, E.USER_RENAMED, E.USER_REAUTH_FAILED),
    "keys": (E.API_KEY_CREATED, E.API_KEY_REVOKED, E.INTEGRATION_CONFIRMED),
    "oncall": (E.ONCALL_SCHEDULE_CREATED, E.ONCALL_SCHEDULE_UPDATED, E.ONCALL_SCHEDULE_DELETED,
               E.ONCALL_OVERRIDE_ADDED, E.ONCALL_OVERRIDE_REMOVED, E.ESCALATION_POLICY_CREATED,
               E.ESCALATION_POLICY_UPDATED, E.ESCALATION_POLICY_DELETED),
    "maintenance": (E.MAINTENANCE_SCHEDULED, E.MAINTENANCE_CANCELLED),
    "services": (E.SERVICE_CREATED, E.SERVICE_UPDATED, E.SERVICE_RETIRED, E.DEPENDENCY_SET, E.DEPENDENCY_REMOVED),
    "triage": (E.TRIAGE_PROFILE_UPLOADED, E.TRIAGE_PROFILE_IMPORTED, E.TRIAGE_PROFILE_LABELED,
               E.TRIAGE_PROFILE_ARCHIVED, E.TRIAGE_PROFILE_RESTORED, E.TRIAGE_PROFILE_DELETED,
               E.QUESTION_SET_DRAFTED, E.QUESTION_SET_EDITED, E.QUESTION_SET_CALIBRATED, E.QUESTION_SET_APPROVED,
               E.QUESTION_SET_ACTIVATED, E.QUESTION_SET_REJECTED),
    "runbooks": (E.RUNBOOK_CREATED, E.RUNBOOK_UPDATED, E.RUNBOOK_TESTED, E.RUNBOOK_ARCHIVED,
                 E.RUNBOOK_RESTORED),
    "actions": (E.SERVICE_ACTION_CREATED, E.SERVICE_ACTION_UPDATED),
}

AREA_OF = {kind.value: area for area, kinds in AREAS.items() for kind in kinds}

ROLE = {"admin": "Administrator", "responder": "Responder", "viewer": "Viewer"}


def _who(p: dict) -> str:
    return p.get("email") or p.get("display_name") or "someone"


def _role(value) -> str:
    return ROLE.get(value, str(value or "?"))


def _v(p: dict) -> str:
    return f"version {p.get('version', '?')}"


def _runbook(p: dict) -> str:
    return " ".join(x for x in (p.get("ref"), p.get("title")) if x) or "?"


def _action(p: dict) -> str:
    what = {"rollback": "rollback", "restart": "restart"}.get(p.get("kind"), "action")
    rule = "needs a second responder" if p.get("approval") == "second" else "the responder confirms"
    return f"{what} of {p.get('service_id', '?')} ({rule if p.get('enabled', True) else 'switched off'})"


def summary(event_type: str, p: dict) -> str:
    """One line on what changed."""
    p = p or {}
    match event_type:
        case E.USER_INVITED.value:
            return f"Invited {_who(p)} as {_role(p.get('role'))}"
        case E.USER_INVITE_RESENT.value:
            return f"Sent {_who(p)} a new invitation"
        case E.USER_JOINED.value:
            return f"{_who(p)} accepted the invitation and chose a password"
        case E.USER_ROLE_CHANGED.value:
            return f"Changed {_who(p)} from {_role(p.get('from'))} to {_role(p.get('to'))}"
        case E.USER_DISABLED.value:
            return f"Switched off {_who(p)}"
        case E.USER_ENABLED.value:
            return f"Switched {_who(p)} back on"
        case E.USER_REMOVED.value:
            return f"Removed {_who(p)}"
        case E.USER_RENAMED.value:
            return f"Name changed from {p.get('from') or '(none)'} to {p.get('to') or '(none)'}"
        case E.USER_REAUTH_FAILED.value:
            return f"Wrong password given to {p.get('for') or 'confirm an administrator change'}"
        case E.API_KEY_CREATED.value:
            return f"Created the API key {p.get('name', '?')}"
        case E.API_KEY_REVOKED.value:
            return f"Revoked the API key {p.get('name', '?')}"
        case E.INTEGRATION_CONFIRMED.value:
            return "A monitoring integration confirmed its subscription"
        case E.ONCALL_SCHEDULE_CREATED.value:
            return f"Created the rotation {p.get('name', '?')}"
        case E.ONCALL_SCHEDULE_UPDATED.value:
            if p.get("left_oncall"):
                left = p["left_oncall"]
                parts = []
                if left.get("schedules"):
                    parts.append("taken off " + ", ".join(left["schedules"]))
                if left.get("overrides"):
                    parts.append(f"{left['overrides']} cover shift(s) cancelled")
                if left.get("policies"):
                    parts.append("removed from " + ", ".join(left["policies"]))
                return f"{_who(p)} is no longer a responder: " + "; ".join(parts)
            return f"Changed the rotation {p.get('name', '?')}"
        case E.ONCALL_SCHEDULE_DELETED.value:
            return f"Deleted the rotation {p.get('name', '?')}"
        case E.ONCALL_OVERRIDE_ADDED.value:
            return f"Added shift cover on {p.get('schedule', 'a rotation')}"
        case E.ONCALL_OVERRIDE_REMOVED.value:
            return "Removed a shift cover"
        case E.ESCALATION_POLICY_CREATED.value:
            return f"Created the escalation policy {p.get('name', '?')}"
        case E.ESCALATION_POLICY_UPDATED.value:
            return f"Changed the escalation policy {p.get('name', '?')}"
        case E.ESCALATION_POLICY_DELETED.value:
            return f"Deleted the escalation policy {p.get('name', '?')}"
        case E.MAINTENANCE_SCHEDULED.value:
            return f"Planned maintenance on {p.get('service_id', '?')}"
        case E.MAINTENANCE_CANCELLED.value:
            return f"Ended or cancelled maintenance on {p.get('service_id', '?')}"
        case E.SERVICE_CREATED.value:
            return f"Added the service {p.get('service_id') or p.get('id') or p.get('name') or '?'}"
        case E.SERVICE_UPDATED.value:
            return f"Changed the service {p.get('service_id') or p.get('id') or '?'}"
        case E.SERVICE_RETIRED.value:
            return f"Retired the service {p.get('service_id') or p.get('id') or '?'}"
        case E.DEPENDENCY_SET.value:
            return f"{p.get('service_id', '?')} now depends on {p.get('target_id', '?')}"
        case E.DEPENDENCY_REMOVED.value:
            return f"{p.get('service_id', '?')} no longer depends on {p.get('target_id', '?')}"
        case E.TRIAGE_PROFILE_UPLOADED.value:
            return f"Uploaded the {p.get('system') or 'system'} profile"
        case E.TRIAGE_PROFILE_IMPORTED.value:
            return f"Loaded the {p.get('system') or 'system'} profile into the service map"
        case E.TRIAGE_PROFILE_LABELED.value:
            return f"Labelled the {p.get('system') or 'system'} profile"
        case E.TRIAGE_PROFILE_ARCHIVED.value:
            return f"Archived the {p.get('system') or 'system'} profile"
        case E.TRIAGE_PROFILE_RESTORED.value:
            return f"Restored the {p.get('system') or 'system'} profile"
        case E.TRIAGE_PROFILE_DELETED.value:
            gone = p.get("deleted_versions") or []
            extra = f", with question set{'s' if len(gone) > 1 else ''} {', '.join(map(str, gone))}" if gone else ""
            return f"Deleted the {p.get('system') or 'system'} profile{extra}"
        case E.QUESTION_SET_DRAFTED.value:
            return f"Drafted question {_v(p)}"
        case E.QUESTION_SET_EDITED.value:
            return f"Edited question {_v(p)}"
        case E.QUESTION_SET_CALIBRATED.value:
            verdict = {True: "passed", False: "didn't pass"}.get(p.get("passed"), "couldn't finish")
            return f"Calibrated question {_v(p)}: {verdict}"
        case E.QUESTION_SET_APPROVED.value:
            return f"Approved question {_v(p)}"
        case E.QUESTION_SET_ACTIVATED.value:
            return f"Activated question {_v(p)} (was version {p.get('previous_version', '?')})"
        case E.QUESTION_SET_REJECTED.value:
            return f"Rejected question {_v(p)}"
        case E.RUNBOOK_CREATED.value:
            return f"Wrote the runbook {_runbook(p)}"
        case E.RUNBOOK_UPDATED.value:
            return f"Changed the runbook {_runbook(p)}"
        case E.RUNBOOK_TESTED.value:
            return f"Marked the runbook {_runbook(p)} as tested"
        case E.RUNBOOK_ARCHIVED.value:
            return f"Archived the runbook {_runbook(p)}"
        case E.RUNBOOK_RESTORED.value:
            return f"Restored the runbook {_runbook(p)}"
        case E.SERVICE_ACTION_CREATED.value:
            return f"Allowed the {_action(p)}"
        case E.SERVICE_ACTION_UPDATED.value:
            return f"Changed the {_action(p)}"
    return event_type.replace(".", ": ").replace("_", " ")
