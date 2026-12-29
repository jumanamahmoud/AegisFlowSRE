"""
backend/database/incident_store.py
===================================
All Supabase reads and writes for incidents, analyses and the audit timeline.

Routers and services talk to this module instead of building PostgREST
queries themselves, so the table layout lives in one place (see
``supabase/migrations/*_week1_foundation.sql``).
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from supabase import Client

from models.incident import (
    ACTIVE_STATUSES,
    AuditEventType,
    IncidentStatus,
    validate_transition,
)

INCIDENTS = "incidents"
#: Where an incident came from (``source`` filter): a ticket a person filed
#: (alerts.source "manual"), or everything else (monitoring tools, the API).
TICKET_SOURCE = "manual"
INCIDENT_ORIGINS = ("ticket", "alert")
ANALYSES = "incident_analyses"
AUDIT_EVENTS = "audit_events"
CHANGE_STATUS_FN = "change_incident_status"

# incidents.analysis_status values (see week2 migration)
ANALYSIS_IDLE = ("none", "completed", "failed")
ANALYSIS_PENDING = ("queued", "running")


class IncidentNotFoundError(LookupError):
    pass


class AnalysisAlreadyPendingError(RuntimeError):
    """An analysis for this incident is already queued or running."""


class ConcurrentUpdateError(RuntimeError):
    """The incident's status changed between our read and our write."""


class DuplicateActiveIncidentError(RuntimeError):
    """Another active incident already tracks this alert fingerprint
    (the ``incidents_active_fingerprint_uidx`` unique index fired)."""


class ReviewNotPendingError(RuntimeError):
    """The incident is not waiting for a human review."""


class IncidentClosedError(RuntimeError):
    """The incident is closed, so it can't be reassigned."""

    def __init__(self, incident_id: str) -> None:
        super().__init__("This incident is closed, so it can't be reassigned.")
        self.incident_id = incident_id


def _cause_distance(cause: dict) -> int:
    return int(cause.get("hops_a", 99)) + int(cause.get("hops_b", 99))


def is_unique_violation(exc: Exception) -> bool:
    """True for Postgres error 23505 as surfaced by PostgREST / supabase-py."""
    return getattr(exc, "code", None) == "23505" or "23505" in str(exc)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _is_uuid(value: str) -> bool:
    try:
        uuid.UUID(str(value))
        return True
    except ValueError:
        return False


class IncidentStore:
    def __init__(self, client: Client) -> None:
        self._sb = client

    @property
    def client(self) -> Client:
        """The database client, for stores of related tables."""
        return self._sb

    # ------------------------------------------------------------------
    # Audit timeline (FR-17) — insert-only, the DB rejects UPDATE/DELETE
    # ------------------------------------------------------------------

    def append_event(
        self,
        incident_id: str | None,
        event_type: AuditEventType | str,
        payload: dict[str, Any] | None = None,
        actor: str = "system",
        occurred_at: str | None = None,
    ) -> dict:
        row = {
            "incident_id": incident_id,
            "event_type": AuditEventType(event_type).value,
            "actor": actor,
            "payload": payload or {},
            "occurred_at": occurred_at or _now_iso(),
        }
        return self._sb.table(AUDIT_EVENTS).insert(row).execute().data[0]

    def append_events(self, incident_id: str, events: list[dict]) -> list[dict]:
        """Bulk-insert pipeline trace events (each: event_type, payload, occurred_at)."""
        if not events:
            return []
        rows = [
            {
                "incident_id": incident_id,
                "event_type": AuditEventType(e["event_type"]).value,
                "actor": e.get("actor", "system"),
                "payload": e.get("payload", {}),
                "occurred_at": e.get("occurred_at") or _now_iso(),
            }
            for e in events
        ]
        return self._sb.table(AUDIT_EVENTS).insert(rows).execute().data

    def get_timeline(self, incident_id: str) -> list[dict]:
        self.get_incident(incident_id)  # 404 for unknown incidents
        return (
            self._sb.table(AUDIT_EVENTS)
            .select("*")
            .eq("incident_id", incident_id)
            .order("occurred_at")
            .order("id")
            .execute()
            .data
        )

    # ------------------------------------------------------------------
    # Incidents
    # ------------------------------------------------------------------

    def create_incident(
        self,
        service_id: str,
        alert: str,
        metadata: dict | None = None,
        actor: str = "system",
        *,
        source: str | None = None,
        fingerprint: str | None = None,
    ) -> dict:
        """Insert an ``open`` incident and its ``incident.created`` event.

        With a ``fingerprint``, raises ``DuplicateActiveIncidentError`` if an
        active incident already has it (enforced by a unique index, so this
        holds even for concurrent requests).
        """
        row = {
            "service_id": service_id,
            "alert": alert,
            "metadata": metadata or {},
            "status": IncidentStatus.OPEN.value,
        }
        if source is not None:
            row["source"] = source
        if fingerprint is not None:
            row["fingerprint"] = fingerprint
        try:
            incident = self._sb.table(INCIDENTS).insert(row).execute().data[0]
        except Exception as exc:
            if fingerprint is not None and is_unique_violation(exc):
                raise DuplicateActiveIncidentError(fingerprint) from exc
            raise
        payload = {"service_id": service_id, "status": IncidentStatus.OPEN.value}
        if source is not None:
            payload["source"] = source
        self.append_event(incident["id"], AuditEventType.INCIDENT_CREATED, payload, actor=actor)
        return incident

    def find_active_by_fingerprint(self, fingerprint: str) -> dict | None:
        """The open or mitigating incident that owns ``fingerprint``."""
        rows = (
            self._sb.table(INCIDENTS)
            .select("*")
            .eq("fingerprint", fingerprint)
            .in_("status", [s.value for s in ACTIVE_STATUSES])
            .order("created_at", desc=True)
            .limit(1)
            .execute()
            .data
        )
        return rows[0] if rows else None

    def recent_active_incidents(self, since_iso: str, limit: int = 50) -> list[dict]:
        """Active incidents opened at or after ``since_iso``, newest first —
        the candidates a new alert may be grouped into (FR-13)."""
        return (
            self._sb.table(INCIDENTS)
            .select("*")
            .in_("status", [s.value for s in ACTIVE_STATUSES])
            .gte("created_at", since_iso)
            .order("created_at", desc=True)
            .limit(limit)
            .execute()
            .data
        )

    def add_grouped_service(self, incident: dict, service_id: str, cause: dict | None) -> dict:
        """Record that ``service_id``'s alert joined ``incident``, and keep the
        closest shared component seen so far as its probable cause."""
        changes: dict[str, Any] = {}
        grouped = list(incident.get("grouped_services") or [])
        if service_id != incident["service_id"] and service_id not in grouped:
            changes["grouped_services"] = grouped + [service_id]
        current = incident.get("probable_cause")
        if cause and (not current or _cause_distance(cause) < _cause_distance(current)):
            changes["probable_cause"] = cause
        if not changes:
            return incident
        rows = self._sb.table(INCIDENTS).update(changes).eq("id", incident["id"]).execute().data
        return rows[0] if rows else {**incident, **changes}

    def list_incidents(
        self,
        *,
        status: str | None = None,
        needs_review: bool | None = None,
        service_id: str | None = None,
        severity: str | None = None,
        assigned_to: str | None = None,
        opened_from: str | None = None,
        opened_to: str | None = None,
        origin: str | None = None,
        limit: int = 50,
    ) -> list[dict]:
        """Newest first. ``origin``: "ticket" (opened by a ticket a person
        filed) or "alert" (by a monitoring alert or the API).
        ``opened_from``/``opened_to`` are ISO timestamps
        (inclusive). ``severity="pending"`` lists incidents not triaged yet;
        ``assigned_to="none"`` lists unassigned ones."""
        q = self._sb.table(INCIDENTS).select("*")
        if status is not None:
            q = q.eq("status", status)
        if needs_review is not None:
            q = q.eq("needs_review", needs_review)
        if service_id is not None:
            q = q.eq("service_id", service_id)
        if severity is not None:
            q = q.is_("severity", "null") if severity == "pending" else q.eq("severity", severity)
        if assigned_to is not None:
            q = q.is_("assigned_to", "null") if assigned_to == "none" else q.eq("assigned_to", assigned_to)
        if opened_from is not None:
            q = q.gte("created_at", opened_from)
        if opened_to is not None:
            q = q.lte("created_at", opened_to)
        if origin == "ticket":
            q = q.eq("source", TICKET_SOURCE)
        elif origin == "alert":
            q = q.or_(f"source.is.null,source.neq.{TICKET_SOURCE}")
        return q.order("created_at", desc=True).limit(limit).execute().data

    def origin_counts(self) -> dict[str, int]:
        """How many incidents a ticket opened, and how many the rest did."""
        rows = self._sb.table(INCIDENTS).select("source").execute().data
        tickets = sum(1 for r in rows if r.get("source") == TICKET_SOURCE)
        return {"alert": len(rows) - tickets, "ticket": tickets}

    def intake_counts(self, incident_ids: list[str]) -> dict[str, dict[str, int]]:
        """For each incident, how many alerts (from tools) and tickets (from
        people) fed it, repeats included."""
        ids = [i for i in dict.fromkeys(incident_ids) if _is_uuid(i)]
        out = {i: {"alerts": 0, "tickets": 0} for i in ids}
        if not ids:
            return out
        rows = self._sb.table("alerts").select("incident_id,source").in_("incident_id", ids).execute().data
        for r in rows:
            counts = out.get(r.get("incident_id"))
            if counts is not None:
                counts["tickets" if r.get("source") == TICKET_SOURCE else "alerts"] += 1
        return out

    def get_many(self, incident_ids: list[str]) -> list[dict]:
        """The incidents with these ids (malformed ids are skipped)."""
        ids = [i for i in dict.fromkeys(incident_ids) if _is_uuid(i)]
        if not ids:
            return []
        return self._sb.table(INCIDENTS).select("*").in_("id", ids).execute().data

    def review_count(self) -> int:
        """How many incidents wait for a person to check their triage (the review queue)."""
        return len(self._sb.table(INCIDENTS).select("id").eq("needs_review", True).execute().data or [])

    def status_counts(self) -> dict[str, int]:
        """How many incidents are in each status (for the dashboard header)."""
        counts = {s.value: 0 for s in IncidentStatus}
        for row in self._sb.table(INCIDENTS).select("status").execute().data:
            counts[row["status"]] = counts.get(row["status"], 0) + 1
        return counts

    def assign(
        self,
        incident_id: str,
        user_id: str | None,
        email: str | None,
        actor: str,
        *,
        only_if_unassigned: bool = False,
    ) -> dict:
        """Record who is working on the incident (FR-16); ``user_id=None``
        unassigns it. A change writes an ``incident.assigned`` event; assigning
        the current assignee again writes nothing. Closed incidents can't be
        reassigned (``IncidentClosedError``). With ``only_if_unassigned`` an
        incident that already has someone is left alone."""
        current = self.get_incident(incident_id)
        if current.get("assigned_to") == user_id:
            return current
        if only_if_unassigned and current.get("assigned_to"):
            return current
        if current["status"] == IncidentStatus.CLOSED.value:
            raise IncidentClosedError(incident_id)

        q = (
            self._sb.table(INCIDENTS)
            .update({
                "assigned_to": user_id,
                "assigned_to_email": email if user_id else None,
                "assigned_at": _now_iso() if user_id else None,
            })
            .eq("id", incident_id)
        )
        # Compare-and-set, so two people assigning at once can't both "win".
        q = q.is_("assigned_to", "null") if current.get("assigned_to") is None else q.eq(
            "assigned_to", current["assigned_to"])
        rows = q.execute().data
        if not rows:
            raise ConcurrentUpdateError(incident_id)
        self.append_event(
            incident_id, AuditEventType.INCIDENT_ASSIGNED,
            {"from": current.get("assigned_to_email"), "to": email if user_id else None},
            actor=actor,
        )
        return rows[0]

    def is_active_responder(self, user_id: str | None) -> bool:
        """Whether this person can work on incidents now: the responder role and
        not switched off. An owner who no longer is leaves the incident free."""
        if not user_id:
            return False
        rows = self._sb.table("user_roles").select("role, disabled_at").eq("user_id", user_id).execute().data
        return bool(rows) and rows[0].get("role") == "responder" and not rows[0].get("disabled_at")

    def complete_review(self, incident_id: str, actor: str, note: str | None = None) -> dict:
        """Clear the needs-review flag (FR-14). Raises ``ReviewNotPendingError``
        if no review is pending (compare-and-set, so two reviewers can't both)."""
        self.get_incident(incident_id)
        rows = (
            self._sb.table(INCIDENTS)
            .update({"needs_review": False, "reviewed_at": _now_iso(), "reviewed_by": actor})
            .eq("id", incident_id)
            .eq("needs_review", True)
            .execute()
            .data
        )
        if not rows:
            raise ReviewNotPendingError(incident_id)
        self.append_event(incident_id, AuditEventType.TRIAGE_REVIEWED, {"note": note}, actor=actor)
        return rows[0]

    def correct_triage(
        self,
        incident_id: str,
        actor: str,
        category: str | None = None,
        severity: str | None = None,
        note: str | None = None,
    ) -> dict:
        """A person sets the category and/or severity (FR-44).

        The change is recorded as a ``triage.corrected`` event with the old and
        new values, and later analyses keep it (see ``save_analysis``). A
        pending review is completed too: correcting the triage is checking it.
        Raises ``IncidentClosedError`` for closed incidents and ``ValueError``
        when nothing would change.
        """
        current = self.get_incident(incident_id)
        if current["status"] == IncidentStatus.CLOSED.value:
            raise IncidentClosedError(incident_id)
        changes: dict = {}
        if category is not None and category != current.get("incident_category"):
            changes["incident_category"] = category
        if severity is not None and severity != current.get("severity"):
            changes["severity"] = severity
        if not changes:
            raise ValueError("The category and severity are already set to these values")

        now = _now_iso()
        update = {**changes, "triage_corrected_at": now, "triage_corrected_by": actor}
        review_done = bool(current.get("needs_review"))
        if review_done:
            update.update(needs_review=False, reviewed_at=now, reviewed_by=actor)
        rows = self._sb.table(INCIDENTS).update(update).eq("id", incident_id).execute().data
        if not rows:
            raise IncidentNotFoundError(incident_id)
        self.append_event(
            incident_id, AuditEventType.TRIAGE_CORRECTED,
            {
                "from": {"category": current.get("incident_category"), "severity": current.get("severity")},
                "to": {"category": rows[0].get("incident_category"), "severity": rows[0].get("severity")},
                "note": note,
                "review_completed": review_done,
            },
            actor=actor,
        )
        return rows[0]

    def leave_out_of_reports(self, incident_id: str, left_out: bool, actor: str) -> bool:
        """Leave it out of the reports, or count it again (FR-27). Saying the
        same thing twice changes nothing."""
        if bool(self.get_incident(incident_id).get("left_out_of_reports")) == left_out:
            return left_out
        rows = (self._sb.table(INCIDENTS).update({"left_out_of_reports": left_out}).eq("id", incident_id)
                .eq("left_out_of_reports", not left_out).execute().data)
        if rows:  # else someone else just did the same
            self.append_event(incident_id, AuditEventType.INCIDENT_LEFT_OUT if left_out
                              else AuditEventType.INCIDENT_COUNTED, actor=actor)
        return left_out

    def record_resolution(self, incident_id: str, root_cause: str, fix: str, actor: str) -> dict:
        """Write down what caused the incident and what fixed it (FR-12), on
        the timeline with what it said before. Unchanged text writes nothing."""
        current = self.get_incident(incident_id)
        before = {k: current.get(k) for k in ("root_cause", "fix")}
        after = {"root_cause": root_cause, "fix": fix}
        if before == after:
            return current
        rows = (self._sb.table(INCIDENTS)
                .update({**after, "resolution_recorded_at": _now_iso(), "resolution_recorded_by": actor})
                .eq("id", incident_id).execute().data)
        if not rows:
            raise IncidentNotFoundError(incident_id)
        payload: dict = dict(after)
        if any(before.values()):
            payload["before"] = before
        self.append_event(incident_id, AuditEventType.RESOLUTION_RECORDED, payload, actor=actor)
        return rows[0]

    def get_incident(self, incident_id: str) -> dict:
        # incidents.id is a Postgres uuid: a malformed value would make the
        # query itself fail (22P02 -> HTTP 500). It can't match any row, so
        # treat it as not found.
        if not _is_uuid(incident_id):
            raise IncidentNotFoundError(incident_id)
        rows =self._sb.table(INCIDENTS).select("*").eq("id", incident_id).execute().data
        if not rows:
            raise IncidentNotFoundError(incident_id)
        return rows[0]

    def change_status(
        self,
        incident_id: str,
        target: IncidentStatus | str,
        actor: str,
        note: str | None = None,
    ) -> dict:
        """Move an incident to ``target`` (FR-15) and record it on the timeline.

        Raises ``InvalidTransitionError`` for illegal jumps and
        ``ConcurrentUpdateError`` if another request changed the status first.
        """
        target = IncidentStatus(target)
        incident = self.get_incident(incident_id)
        current = IncidentStatus(incident["status"])
        validate_transition(current, target)

        # One DB transaction: compare-and-set update (only if the status is
        # still `current`) + the `incident.status_changed` audit event.
        # Either both are written or neither is. First-time timestamps
        # (STATUS_TIMESTAMP_COLUMN) are stamped inside the function.
        # See supabase/migrations/*_atomic_status_change.sql.
        try:
            updated = (
                self._sb.rpc(
                    CHANGE_STATUS_FN,
                    {
                        "p_incident_id": incident_id,
                        "p_from": current.value,
                        "p_to": target.value,
                        "p_actor": actor,
                        "p_note": note,
                    },
                )
                .execute()
                .data
            )
        except Exception as exc:
            if is_unique_violation(exc):
                # Re-opening, while a newer incident already tracks the same alert.
                raise DuplicateActiveIncidentError(
                    f"Cannot re-open incident {incident_id}: another active incident "
                    "already tracks the same alert"
                ) from exc
            if "PGRST202" in str(exc) or "Could not find the function" in str(exc):
                raise RuntimeError(
                    f"Database function {CHANGE_STATUS_FN} is missing. Apply "
                    "supabase/migrations/20261122000000_atomic_status_change.sql."
                ) from exc
            raise
        if not updated:
            raise ConcurrentUpdateError(
                f"Incident {incident_id} changed status while this request was in flight"
            )
        return updated[0]

    # ------------------------------------------------------------------
    # Analyses
    # ------------------------------------------------------------------

    def save_analysis(self, incident_id: str, record: dict) -> dict:
        """Persist one analysis and copy its classification onto the incident.

        An uncertain triage (FR-14) also flags the incident for human review;
        a later confident analysis never clears a pending review by itself.
        Once a person has corrected the triage (FR-44) their category and
        severity stand: a new analysis is saved but neither overwrites them
        nor asks for another review.
        """
        saved = (
            self._sb.table(ANALYSES)
            .insert({"incident_id": incident_id, **record})
            .execute()
            .data[0]
        )
        # select("*") so this still works on a database without the Phase 6 columns.
        corrected = bool(self.get_incident(incident_id).get("triage_corrected_at"))
        changes: dict = {}
        if not corrected:
            changes = {"incident_category": record["incident_category"], "severity": record["severity"]}
        if record.get("needs_review") and not corrected:
            changes.update(needs_review=True, review_reasons=record.get("review_reasons") or [],
                           reviewed_at=None, reviewed_by=None)
        if changes:
            self._sb.table(INCIDENTS).update(changes).eq("id", incident_id).execute()
        return saved

    def list_analyses(self, incident_id: str) -> list[dict]:
        self.get_incident(incident_id)
        return (
            self._sb.table(ANALYSES)
            .select("*")
            .eq("incident_id", incident_id)
            .order("created_at", desc=True)
            .execute()
            .data
        )

    # ------------------------------------------------------------------
    # Background analysis status
    # ------------------------------------------------------------------

    def enqueue_analysis(
        self, incident_id: str, actor: str, request_id: str | None = None, *, force_ai: bool = False
    ) -> dict:
        """Mark an incident ``queued`` (compare-and-set) and record who asked.

        Raises ``AnalysisAlreadyPendingError`` if a run is already queued or
        running, so double-clicks can't start two analyses of one incident.
        ``force_ai`` (FR-45): the run uses the AI even for a low-risk alert;
        it is stored on the row so it survives a restart.
        """
        current = self.get_incident(incident_id)  # 404 for unknown ids
        changes: dict = {"analysis_status": "queued", "analysis_error": None, "analysis_updated_at": _now_iso()}
        # Only touch the Phase 6 column when it matters, so databases without it keep working.
        if force_ai or current.get("analysis_force_ai"):
            changes["analysis_force_ai"] = force_ai
        updated = (
            self._sb.table(INCIDENTS)
            .update(changes)
            .eq("id", incident_id)
            .in_("analysis_status", list(ANALYSIS_IDLE))
            .execute()
            .data
        )
        if not updated:
            raise AnalysisAlreadyPendingError(f"Analysis already pending for incident {incident_id}")
        payload: dict = {"request_id": request_id}
        if force_ai:
            payload["force_ai"] = True
        self.append_event(incident_id, AuditEventType.ANALYSIS_QUEUED, payload, actor=actor)
        return updated[0]

    def mark_analysis_running(self, incident_id: str) -> bool:
        """queued -> running. False if the job was already taken or cancelled."""
        return bool(
            self._sb.table(INCIDENTS)
            .update({"analysis_status": "running", "analysis_updated_at": _now_iso()})
            .eq("id", incident_id)
            .eq("analysis_status", "queued")
            .execute()
            .data
        )

    def finish_analysis(self, incident_id: str, outcome: str, error: str | None = None) -> None:
        assert outcome in ("completed", "failed")
        self._sb.table(INCIDENTS).update(
            {"analysis_status": outcome, "analysis_error": error, "analysis_updated_at": _now_iso()}
        ).eq("id", incident_id).execute()

    def pending_analyses(self) -> list[str]:
        """Incidents left queued/running (e.g. by a restart), oldest first."""
        rows = (
            self._sb.table(INCIDENTS)
            .select("id")
            .in_("analysis_status", list(ANALYSIS_PENDING))
            .order("analysis_updated_at")
            .execute()
            .data
        )
        return [r["id"] for r in rows]

    def requeue_interrupted(self, incident_id: str) -> None:
        """running -> queued for a job whose worker died with the old process."""
        self._sb.table(INCIDENTS).update(
            {"analysis_status": "queued", "analysis_updated_at": _now_iso()}
        ).eq("id", incident_id).eq("analysis_status", "running").execute()
