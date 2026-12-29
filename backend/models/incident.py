"""
backend/models/incident.py
===========================
Incident lifecycle rules (FR-15) and audit event vocabulary (FR-17).

Kept free of any I/O so the rules can be unit-tested and reused by the API,
background jobs and (later) Slack actions.
"""

from __future__ import annotations

from enum import Enum


class IncidentStatus(str, Enum):
    """Mirrors the ``public.incident_status`` Postgres enum."""

    OPEN = "open"
    #: Legacy (Phase 5): "acknowledged" was merged into "mitigating". Nothing
    #: moves an incident here any more and the Phase 5 migration converted
    #: existing rows; the value stays because Postgres enums can't drop values.
    ACKNOWLEDGED = "acknowledged"
    MITIGATING = "mitigating"
    RESOLVED = "resolved"
    CLOSED = "closed"


#: The order incidents move through (FR-15):
#:   open → mitigating → resolved → closed
#: - open: an incident exists but nobody has picked it up yet.
#: - mitigating: a responder has picked it up and is working on it
#:   (``acknowledged_at`` records when that first happened).
#: - resolved: the fix is in; resolved → open re-opens an incident that
#:   recurred before it was closed.
#: - closed: finished. Terminal: a closed incident can't be reopened.
#: Anything not listed here is rejected, so no step can be skipped.
ALLOWED_TRANSITIONS: dict[IncidentStatus, frozenset[IncidentStatus]] = {
    IncidentStatus.OPEN: frozenset({IncidentStatus.MITIGATING}),
    IncidentStatus.ACKNOWLEDGED: frozenset({IncidentStatus.MITIGATING}),  # legacy rows only
    IncidentStatus.MITIGATING: frozenset({IncidentStatus.RESOLVED}),
    IncidentStatus.RESOLVED: frozenset({IncidentStatus.CLOSED, IncidentStatus.OPEN}),
    IncidentStatus.CLOSED: frozenset(),
}

#: Timestamp column stamped the first time an incident enters each status.
#: Picking an incident up (→ mitigating) is when it counts as acknowledged.
STATUS_TIMESTAMP_COLUMN: dict[IncidentStatus, str] = {
    IncidentStatus.MITIGATING: "acknowledged_at",
    IncidentStatus.ACKNOWLEDGED: "acknowledged_at",
    IncidentStatus.RESOLVED: "resolved_at",
    IncidentStatus.CLOSED: "closed_at",
}


class InvalidTransitionError(ValueError):
    """Raised when a status change is not in ``ALLOWED_TRANSITIONS``."""

    def __init__(self, current: IncidentStatus, target: IncidentStatus) -> None:
        allowed = sorted(s.value for s in ALLOWED_TRANSITIONS[current])
        super().__init__(
            f"Cannot move incident from '{current.value}' to '{target.value}'. "
            f"Allowed: {allowed or 'none (terminal state)'}"
        )
        self.current = current
        self.target = target


def validate_transition(current: IncidentStatus | str, target: IncidentStatus | str) -> None:
    """Raise ``InvalidTransitionError`` unless ``current → target`` is allowed."""
    current = IncidentStatus(current)
    target = IncidentStatus(target)
    if target not in ALLOWED_TRANSITIONS[current]:
        raise InvalidTransitionError(current, target)


class AuditEventType(str, Enum):
    """Event types written to ``public.audit_events``."""

    INCIDENT_CREATED = "incident.created"
    STATUS_CHANGED = "incident.status_changed"
    ANALYSIS_QUEUED = "analysis.queued"
    ANALYSIS_STARTED = "analysis.started"
    ALERT_SANITIZED = "alert.sanitized"
    GRAPH_ENRICHED = "graph.enriched"
    TRIAGE_COMPLETED = "triage.completed"
    AI_INVOKED = "ai.invoked"
    AI_SKIPPED = "ai.skipped"
    AI_FALLBACK = "ai.fallback"
    # Phase 9: evidence for the AI analysis (FR-10)
    EVIDENCE_GATHERED = "evidence.gathered"
    EVIDENCE_FAILED = "evidence.failed"
    # Phase 10: runbooks, past incidents and feedback (FR-11, FR-12, FR-28)
    KNOWLEDGE_FOUND = "knowledge.found"
    KNOWLEDGE_FAILED = "knowledge.failed"
    RESOLUTION_RECORDED = "incident.resolution_recorded"  # what caused it and what fixed it
    FEEDBACK_GIVEN = "analysis.feedback_given"
    RUNBOOK_CREATED = "runbook.created"
    RUNBOOK_UPDATED = "runbook.updated"
    RUNBOOK_TESTED = "runbook.tested"
    RUNBOOK_CHECKED = "runbook.checked"  # a person ran the checks on an incident
    RUNBOOK_ARCHIVED = "runbook.archived"
    RUNBOOK_RESTORED = "runbook.restored"
    # Phase 11: actions with approval (FR-19, FR-24)
    ACTION_TESTED = "action.tested"
    ACTION_REQUESTED = "action.requested"
    ACTION_CONFIRMED = "action.confirmed"  # by the responder on the incident, when nobody else has to approve
    ACTION_APPROVED = "action.approved"
    ACTION_REJECTED = "action.rejected"
    ACTION_CANCELLED = "action.cancelled"
    ACTION_EXPIRED = "action.expired"
    ACTION_FINISHED = "action.finished"
    ACTION_CHECKED = "action.checked"  # the runbook's checks, run again afterwards
    # What administrators allow. Not tied to an incident.
    SERVICE_ACTION_CREATED = "service_action.created"
    SERVICE_ACTION_UPDATED = "service_action.updated"
    # Phase 12: status updates, postmortems and action items (FR-25, FR-26)
    UPDATE_PUBLISHED = "update.published"
    POSTMORTEM_DRAFTED = "postmortem.drafted"
    POSTMORTEM_SAVED = "postmortem.saved"
    POSTMORTEM_PUBLISHED = "postmortem.published"
    POSTMORTEM_CORRECTED = "postmortem.corrected"  # changed after it was published
    ACTION_ITEM_ADDED = "action_item.added"
    ACTION_ITEM_UPDATED = "action_item.updated"
    ACTION_ITEM_REMOVED = "action_item.removed"
    INCIDENT_LEFT_OUT = "incident.left_out_of_reports"
    INCIDENT_COUNTED = "incident.counted_in_reports"  # after it was left out
    ANALYSIS_SAVED = "analysis.saved"
    ANALYSIS_FAILED = "analysis.failed"
    USER_ROLE_CHANGED = "user.role_changed"
    # FR-55: people added and managed from the dashboard
    USER_INVITED = "user.invited"
    USER_INVITE_RESENT = "user.invite_resent"
    USER_JOINED = "user.joined"  # chose a password from the invitation
    USER_DISABLED = "user.disabled"
    USER_ENABLED = "user.enabled"
    USER_REMOVED = "user.removed"
    # Accounts: own name, forgotten passwords, password re-checks for admin changes
    USER_RENAMED = "user.renamed"
    USER_PASSWORD_RESET_REQUESTED = "user.password_reset_requested"
    USER_REAUTH_FAILED = "user.reauth_failed"
    # Week 3 — alert intake
    ALERT_RECEIVED = "alert.received"
    ALERT_DEDUPLICATED = "alert.deduplicated"
    ALERT_SUPPRESSED = "alert.suppressed"
    ALERT_RESOLVED_AT_SOURCE = "alert.resolved_at_source"
    MAINTENANCE_SCHEDULED = "maintenance.scheduled"
    MAINTENANCE_CANCELLED = "maintenance.cancelled"
    API_KEY_CREATED = "api_key.created"
    API_KEY_REVOKED = "api_key.revoked"
    INTEGRATION_CONFIRMED = "integration.subscription_confirmed"
    # Phase 4 — smart triage and service map management
    ALERT_GROUPED = "alert.grouped"
    TRIAGE_REVIEW_REQUESTED = "triage.review_requested"
    TRIAGE_REVIEWED = "triage.reviewed"
    TRIAGE_CORRECTED = "triage.corrected"  # Phase 6: a person set the category/severity (FR-44)
    AI_REQUESTED = "ai.requested"  # Phase 6: a person asked for the AI analysis (FR-45)
    # Phase 5: who is working on the incident (FR-16)
    INCIDENT_ASSIGNED = "incident.assigned"
    SERVICE_CREATED = "service.created"
    SERVICE_UPDATED = "service.updated"
    SERVICE_RETIRED = "service.retired"
    DEPENDENCY_SET = "dependency.set"
    DEPENDENCY_REMOVED = "dependency.removed"
    # Tailored triage questions (docs/tailored-triage-design.md)
    # Phase 7: paging (FR-21). On the incident's timeline.
    INCIDENT_PAGED = "incident.paged"
    INCIDENT_PAGE_SKIPPED = "incident.page_skipped"  # nobody to page at a step
    INCIDENT_PAGING_STOPPED = "incident.paging_stopped"  # picked up, closed, or no longer serious
    INCIDENT_PAGING_EXHAUSTED = "incident.paging_exhausted"  # every step tried, nobody picked it up
    # Phase 7: on-call setup (FR-20, FR-21). Not tied to an incident.
    ONCALL_SCHEDULE_CREATED = "oncall.schedule_created"
    ONCALL_SCHEDULE_UPDATED = "oncall.schedule_updated"
    ONCALL_SCHEDULE_DELETED = "oncall.schedule_deleted"
    ONCALL_OVERRIDE_ADDED = "oncall.override_added"
    ONCALL_OVERRIDE_REMOVED = "oncall.override_removed"
    ESCALATION_POLICY_CREATED = "escalation.policy_created"
    ESCALATION_POLICY_UPDATED = "escalation.policy_updated"
    ESCALATION_POLICY_DELETED = "escalation.policy_deleted"
    TRIAGE_PROFILE_UPLOADED = "triage.profile_uploaded"
    TRIAGE_PROFILE_IMPORTED = "triage.profile_imported"
    TRIAGE_PROFILE_LABELED = "triage.profile_labeled"
    TRIAGE_PROFILE_ARCHIVED = "triage.profile_archived"
    TRIAGE_PROFILE_RESTORED = "triage.profile_restored"
    TRIAGE_PROFILE_DELETED = "triage.profile_deleted"
    QUESTION_SET_DRAFTED = "triage.question_set_drafted"
    QUESTION_SET_EDITED = "triage.question_set_edited"
    QUESTION_SET_CALIBRATED = "triage.question_set_calibrated"
    QUESTION_SET_APPROVED = "triage.question_set_approved"
    QUESTION_SET_ACTIVATED = "triage.question_set_activated"
    QUESTION_SET_REJECTED = "triage.question_set_rejected"


#: Statuses in which an incident still "owns" its alert fingerprint: a repeat
#: of the alert is attached to it instead of opening a new incident (FR-3).
#: Mirrors the partial unique index in the Week 3 migration.
ACTIVE_STATUSES: frozenset[IncidentStatus] = frozenset(
    {IncidentStatus.OPEN, IncidentStatus.ACKNOWLEDGED, IncidentStatus.MITIGATING}
)


def incident_ref(incident: dict) -> str:
    """The incident's short name, e.g. "INC-418", or "" before it has a number."""
    number = incident.get("number")
    return f"INC-{number}" if number else ""
