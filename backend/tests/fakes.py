"""
backend/tests/fakes.py
=======================
In-memory stand-in for the Supabase client.

Implements only the PostgREST subset AegisFlow uses
(``table().insert/select/update/delete().eq().order().limit().execute()``)
and mirrors the database rules from the Week-1 migration:

* column defaults (uuid ids, timestamps, ``status = 'open'``)
* ``audit_events`` rejects UPDATE and DELETE (append-only)
* ``audit_events.id`` is an increasing integer identity

This lets tests write an incident through the API and read it back through
the API, exercising real store/router code instead of mock call chains.
"""

from __future__ import annotations

import copy
import itertools
import threading
import uuid
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any


class ImmutableTableError(Exception):
    pass


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


_DEFAULTS = {
    "incidents": lambda: {
        "id": str(uuid.uuid4()),
        "metadata": {},
        "status": "open",
        "incident_category": None,
        "severity": None,
        "acknowledged_at": None,
        "resolved_at": None,
        "closed_at": None,
        "assigned_to": None,
        "assigned_to_email": None,
        "assigned_at": None,
        "analysis_status": "none",
        "analysis_error": None,
        "analysis_updated_at": None,
        "source": None,
        "fingerprint": None,
        "probable_cause": None,
        "grouped_services": [],
        "needs_review": False,
        "review_reasons": [],
        "reviewed_at": None,
        "reviewed_by": None,
        "left_out_of_reports": False,
        "created_at": _now(),
        "updated_at": _now(),
    },
    "incident_analyses": lambda: {"id": str(uuid.uuid4()), "created_at": _now(), "category_confidence": None,
                                  "severity_confidence": None, "needs_review": False, "review_reasons": [],
                                  "question_set_version": None},
    "audit_events": lambda: {"actor": "system", "payload": {}, "recorded_at": _now()},
    "api_keys": lambda: {
        "id": str(uuid.uuid4()), "source": None, "created_at": _now(),
        "last_used_at": None, "revoked_at": None, "revoked_by": None,
    },
    "maintenance_windows": lambda: {
        "id": str(uuid.uuid4()), "reason": None, "created_at": _now(),
        "cancelled_at": None, "cancelled_by": None,
    },
    "alerts": lambda: {
        "id": str(uuid.uuid4()), "external_id": None, "description": None, "source_severity": None,
        "labels": {}, "url": None, "starts_at": None, "raw": {}, "disposition": "received",
        "incident_id": None, "maintenance_window_id": None, "api_key_id": None, "grouped_via": None,
        "received_at": _now(), "processed_at": None,
    },
    "oncall_schedules": lambda: {"id": str(uuid.uuid4()), "time_zone": "UTC", "starts_on": _now()[:10],
                                 "handover_time": "09:00:00", "members": [], "created_at": _now(),
                                 "updated_at": _now(), "updated_by": None},
    "oncall_overrides": lambda: {"id": str(uuid.uuid4()), "note": None, "created_at": _now(), "created_by": None},
    "escalation_policies": lambda: {"id": str(uuid.uuid4()), "is_default": False, "enabled": False,
                                    "enabled_at": None, "steps": [], "repeat_last": 2, "service_ids": [],
                                    "created_at": _now(), "updated_at": _now(), "updated_by": None},
    "incident_pages": lambda: {"policy_id": None, "step": 0, "round": 0, "status": "active", "started_at": _now(),
                               "last_paged_at": None, "next_due_at": None, "paged_user_ids": [],
                               "stopped_at": None, "stopped_reason": None},
    "notifications": lambda: {"id": str(uuid.uuid4()), "incident_id": None, "kind": "page", "body": None,
                              "created_at": _now(), "read_at": None},
    "slack_messages": lambda: {"id": str(uuid.uuid4()), "user_id": None, "created_at": _now()},
    "system_profiles": lambda: {"id": str(uuid.uuid4()), "filename": None, "uploaded_at": _now()},
    "deployments": lambda: {"id": str(uuid.uuid4()), "version": None, "commit_sha": None, "description": None,
                            "deployed_by": None, "environment": None, "url": None, "deployed_at": _now(),
                            "source": "api", "external_id": None, "api_key_id": None, "received_at": _now()},
    "incident_evidence": lambda: {"id": str(uuid.uuid4()), "analysis_id": None, "gathered_by": None,
                                  "gathered_at": _now(), "scope": "full", "window_start": None,
                                  "window_end": None, "items": [], "sources": []},
    "runbooks": lambda: {"id": str(uuid.uuid4()), "service_ids": [], "categories": [], "body": "", "url": None,
                         "triggers": [], "trigger_note": "", "prerequisites": "", "rollback": "",
                         "escalation": "", "checks": [], "actions": [], "failures": [], "version": 1, "last_tested_at": None, "last_tested_by": None,
                         "created_at": _now(), "updated_at": _now(), "archived_at": None, "archived_by": None},
    "service_actions": lambda: {"id": str(uuid.uuid4()), "approval": "second", "enabled": True, "created_at": _now(),
                                "updated_at": _now()},
    "action_requests": lambda: {
        "id": str(uuid.uuid4()), "status": "pending", "requested_at": _now(), "slack_messages": [],
        **dict.fromkeys(("from_version", "to_version", "runbook_id", "decided_by", "decided_by_email", "decided_at",
                         "decision_note", "started_at", "deadline_at", "finished_at", "result", "run_id", "run_url",
                         "check_at", "follow_up"))},
    "incident_updates": lambda: {"id": str(uuid.uuid4()), "ai_drafted": False, "published_at": _now(),
                                 "published_by_email": None},
    "postmortems": lambda: {"status": "draft", "version": 1, "suggested_actions": [], "drafted_by_model": None,
                            "created_at": _now(), "updated_at": _now(), "published_at": None, "published_by": None,
                            **dict.fromkeys(("summary", "impact", "timeline", "root_cause", "fix", "went_well",
                                             "improve"), "")},
    "action_items": lambda: {"id": str(uuid.uuid4()), "status": "open", "owner_email": None, "created_at": _now(),
                             "updated_at": _now(), "done_at": None, "overdue_notified_at": None},
    "communication_reminders": lambda: {"sent_at": _now()},
    "runbook_versions": dict,
    "runbook_check_runs": lambda: {"id": str(uuid.uuid4()), "analysis_id": None, "checked_by": None,
                                   "checked_at": _now()},
    "analysis_knowledge": lambda: {"items": [], "created_at": _now()},
    "analysis_feedback": lambda: {"id": str(uuid.uuid4()), "comment": None, "created_at": _now(),
                                  "updated_at": _now()},
    "triage_question_sets": lambda: {
        "id": str(uuid.uuid4()), "status": "draft", "rationale": None, "warnings": [], "profile_id": None,
        "based_on_version": None, "drafted_by_model": None, "calibration": None, "created_at": _now(),
        "approved_by": None, "approved_at": None, "activated_by": None, "activated_at": None,
        "retired_at": None, "rejected_by": None, "rejected_at": None, "review_note": None,
        "edited_by": None, "edited_at": None, "ai_questions": None, "calibration_history": [],
    },
}


def _check_question_sets(rows: list[dict], candidate: dict) -> None:
    """Mirrors the unique version and triage_question_sets_one_active index."""
    for other in rows:
        if other is candidate or other.get("id") == candidate.get("id"):
            continue
        if other.get("version") == candidate.get("version"):
            raise UniqueViolationError('duplicate key value violates unique constraint "triage_question_sets_version_key"')
        if candidate.get("status") == "active" and other.get("status") == "active":
            raise UniqueViolationError('duplicate key value violates unique constraint "triage_question_sets_one_active"')

# Partial unique index incidents_active_fingerprint_uidx (Week 3 migration).
_ACTIVE_STATUSES = ("open", "acknowledged", "mitigating")


class UniqueViolationError(Exception):
    """Mirrors Postgres error 23505 as raised by postgrest-py (APIError.code)."""

    code = "23505"


def _check_active_fingerprint(incidents: list[dict], candidate: dict) -> None:
    fp = candidate.get("fingerprint")
    if not fp or candidate.get("status") not in _ACTIVE_STATUSES:
        return
    for other in incidents:
        if (other is not candidate and other.get("id") != candidate.get("id")
                and other.get("fingerprint") == fp and other.get("status") in _ACTIVE_STATUSES):
            raise UniqueViolationError(
                'duplicate key value violates unique constraint "incidents_active_fingerprint_uidx" (23505)'
            )


def _check_one_active_action(rows: list[dict], candidate: dict) -> None:
    """Mirrors service_actions' unique (service_id, kind) and action_requests_one_active."""
    for other in rows:
        if other is candidate or other["id"] == candidate["id"] or other["service_id"] != candidate["service_id"]:
            continue
        if "enabled" in candidate and other["kind"] == candidate["kind"]:
            raise UniqueViolationError('duplicate key value violates unique constraint "service_actions" (23505)')
        if "status" in candidate and {other["status"], candidate["status"]} <= {"pending", "running"}:
            raise UniqueViolationError('duplicate key value violates "action_requests_one_active" (23505)')


# One row per value (primary keys and unique columns the code relies on).
_UNIQUE_COLUMNS = {"incident_pages": "incident_id", "postmortems": "incident_id", "oncall_schedules": "name", "escalation_policies": "name"}


# timestamptz columns: Postgres rejects values it can't read as a date/time.
_TIMESTAMP_COLUMNS = {
    "alerts": ("starts_at", "received_at", "processed_at"),
    "maintenance_windows": ("starts_at", "ends_at", "cancelled_at"),
    "oncall_overrides": ("starts_at", "ends_at"),
    "api_keys": ("last_used_at", "revoked_at"),
    "deployments": ("deployed_at", "received_at"),
    "incident_evidence": ("gathered_at", "window_start", "window_end"),
}


class InvalidTimestampError(Exception):
    """Mirrors Postgres errors 22007 / 22008 (bad date/time input)."""

    code = "22008"


def _check_timestamps(table: str, row: dict) -> None:
    for col in _TIMESTAMP_COLUMNS.get(table, ()):
        value = row.get(col)
        if value is None:
            continue
        try:
            if not isinstance(value, str):
                raise ValueError
            datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            raise InvalidTimestampError(f'date/time field value out of range: "{value}"') from None


def _cmp_value(value):
    """Compare timestamps as instants (like timestamptz), anything else as-is."""
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return value
    return value

_IMMUTABLE = {"audit_events"}

# Columns typed uuid in the migration; filtering them with a non-uuid fails.
_UUID_COLUMNS = {
    "service_actions": ("id",),
    "action_requests": ("id", "incident_id"),
    "incidents": ("id",),
    "incident_analyses": ("id", "incident_id"),
    "audit_events": ("incident_id",),
    "user_roles": ("user_id",),
    "api_keys": ("id",),
    "maintenance_windows": ("id",),
    "alerts": ("id", "incident_id"),
    "system_profiles": ("id",),
    "incident_evidence": ("id", "incident_id"),
}


class InvalidUuidError(Exception):
    """Mirrors Postgres error 22P02."""


class _Query:
    def __init__(self, db: "FakeSupabase", table: str) -> None:
        self._db = db
        self._table = table
        self._op: str | None = None
        self._payload: Any = None
        self._filters: list[tuple[str, Any]] = []
        self._order: list[tuple[str, bool]] = []
        self._limit: int | None = None

    # --- verbs ---
    def insert(self, rows):
        self._op, self._payload = "insert", rows
        return self

    def select(self, *_cols):
        self._op = "select"
        return self

    def update(self, changes: dict):
        self._op, self._payload = "update", changes
        return self

    def delete(self):
        self._op = "delete"
        return self

    # --- modifiers ---
    def eq(self, col: str, value):
        if col in _UUID_COLUMNS.get(self._table, ()):
            try:
                uuid.UUID(str(value))
            except ValueError:
                # Same failure real Postgres gives for a malformed uuid literal.
                raise InvalidUuidError(f'invalid input syntax for type uuid: "{value}"') from None
        self._filters.append((col, value))
        return self

    def in_(self, col: str, values):
        self._filters.append((col, ("__in__", tuple(values))))
        return self

    def or_(self, filters: str):
        """Only what the stores use: "col.is.null" and "col.neq.value" terms."""
        terms = []
        for term in filters.split(","):
            col, op, value = term.split(".", 2)
            assert op in ("is", "neq") and (op != "is" or value == "null"), term
            terms.append((col, op, value))
        self._filters.append(("__or__", ("__or__", tuple(terms))))
        return self

    def is_(self, col: str, value):
        assert value in ("null", None), "only IS NULL is supported"
        self._filters.append((col, ("__is_null__",)))
        return self

    def _range(self, op: str, col: str, value):
        self._filters.append((col, ("__cmp__", op, value)))
        return self

    def lt(self, col, value):
        return self._range("lt", col, value)

    def lte(self, col, value):
        return self._range("lte", col, value)

    def gt(self, col, value):
        return self._range("gt", col, value)

    def gte(self, col, value):
        return self._range("gte", col, value)

    def order(self, col: str, desc: bool = False):
        self._order.append((col, desc))
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    # --- execution ---
    def _matches(self, row: dict) -> bool:
        for col, value in self._filters:
            if isinstance(value, tuple) and value and value[0] == "__or__":
                if not any(row.get(c) is None if op == "is" else (row.get(c) is not None and str(row.get(c)) != v)
                           for c, op, v in value[1]):
                    return False
            elif isinstance(value, tuple) and value and value[0] == "__in__":
                if row.get(col) not in value[1]:
                    return False
            elif isinstance(value, tuple) and value and value[0] == "__is_null__":
                if row.get(col) is not None:
                    return False
            elif isinstance(value, tuple) and value and value[0] == "__cmp__":
                _, op, bound = value
                actual = row.get(col)
                if actual is None:
                    return False
                a, b = _cmp_value(actual), _cmp_value(bound)
                if not {"lt": a < b, "lte": a <= b, "gt": a > b, "gte": a >= b}[op]:
                    return False
            elif row.get(col) != value:
                return False
        return True

    def execute(self):
        rows = self._db.tables.setdefault(self._table, [])
        if self._db.fail_tables.get(self._table):
            raise self._db.fail_tables[self._table]

        if self._op == "insert":
            batch = self._payload if isinstance(self._payload, list) else [self._payload]
            out = []
            for item in batch:
                row = _DEFAULTS.get(self._table, dict)()
                if self._table == "audit_events":
                    row["id"] = next(self._db._audit_ids)
                    row.setdefault("occurred_at", _now())
                row.update(copy.deepcopy(item))
                _check_timestamps(self._table, row)
                if self._table in ("service_actions", "action_requests"):
                    _check_one_active_action(rows, row)
                if self._table == "runbooks":
                    row.setdefault("number", max((r["number"] for r in rows), default=0) + 1)
                if self._table == "incidents":
                    _check_active_fingerprint(rows, row)
                    row.setdefault("number", max((r.get("number") or 0 for r in rows), default=0) + 1)
                if self._table == "triage_question_sets":
                    _check_question_sets(rows, row)
                if self._table == "api_keys" and any(r["key_hash"] == row["key_hash"] for r in rows):
                    raise UniqueViolationError("duplicate key value violates unique constraint (23505)")
                unique = _UNIQUE_COLUMNS.get(self._table)
                if unique and any(r.get(unique) == row.get(unique) for r in rows):
                    raise UniqueViolationError(f"duplicate key value violates unique constraint on {unique} (23505)")
                if self._table == "communication_reminders" and any(
                        all(r[k] == row[k] for k in ("incident_id", "kind", "anchor")) for r in rows):
                    raise UniqueViolationError("duplicate key value violates communication_reminders_pkey (23505)")
                rows.append(row)
                out.append(copy.deepcopy(row))
            return SimpleNamespace(data=out)

        if self._op in ("update", "delete") and self._table in _IMMUTABLE:
            raise ImmutableTableError(f"{self._table} is append-only ({self._op.upper()} blocked)")

        matched = [r for r in rows if self._matches(r)]

        if self._op == "update":
            if self._table == "incidents":
                for r in matched:
                    _check_active_fingerprint(rows, {**r, **self._payload})
            if self._table == "triage_question_sets":
                for r in matched:
                    _check_question_sets(rows, {**r, **self._payload})
            _check_timestamps(self._table, self._payload)
            if self._table == "action_requests":
                for r in matched:
                    _check_one_active_action(rows, {**r, **self._payload})
            for r in matched:
                r.update(copy.deepcopy(self._payload))
                if self._table == "incidents":
                    r["updated_at"] = _now()
            return SimpleNamespace(data=copy.deepcopy(matched))

        if self._op == "delete":
            self._db.tables[self._table] = [r for r in rows if not self._matches(r)]
            return SimpleNamespace(data=copy.deepcopy(matched))

        # select
        result = list(matched)
        for col, desc in reversed(self._order):  # stable multi-key sort
            result.sort(key=lambda r: (r.get(col) is None, r.get(col)), reverse=desc)
        if self._limit is not None:
            result = result[: self._limit]
        return SimpleNamespace(data=copy.deepcopy(result))


class FakeSupabase:
    def __init__(self) -> None:
        self.tables: dict[str, list[dict]] = {
            "incidents": [],
            "incident_analyses": [],
            "audit_events": [],
            "user_roles": [],
            "api_keys": [],
            "maintenance_windows": [],
            "alerts": [],
        }
        # Stand-in for auth.users, reachable only via the Auth admin API.
        self.auth_users: list[dict] = []
        self.auth = SimpleNamespace(admin=SimpleNamespace(
            list_users=self._list_users, invite_user_by_email=self._invite_user_by_email,
            generate_link=self._generate_link, update_user_by_id=self._update_user_by_id,
            delete_user=self._delete_user),
            reset_password_for_email=self._reset_password_for_email)
        #: Set to an exception to make the invitation email fail (Supabase's
        #: own mailer refuses most addresses and is rate-limited).
        self.mail_error: Exception | None = None
        self.sent_invites: list[dict] = []
        self.fail_tables: dict[str, Exception] = {}
        self._lock = threading.Lock()
        self._audit_ids = itertools.count(1)

    def _list_users(self, page: int | None = None, per_page: int | None = None):
        page, per_page = page or 1, per_page or 50
        chunk = self.auth_users[(page - 1) * per_page: page * per_page]
        return [SimpleNamespace(**u) for u in chunk]

    # --- Auth admin API stand-ins (FR-55) ---------------------------------
    def _auth_user(self, email: str) -> dict:
        """The existing auth user, or a new one; a new one gets the viewer
        role row, like the on_auth_user_created trigger."""
        for u in self.auth_users:
            if u["email"] == email:
                return u
        u = {"id": str(uuid.uuid4()), "email": email, "invited_at": "2026-12-14T00:00:00+00:00",
             "email_confirmed_at": None, "last_sign_in_at": None, "banned_until": None}
        self.auth_users.append(u)
        self.tables["user_roles"].append({"user_id": u["id"], "role": "viewer", "updated_by": "system:signup",
                                          "updated_at": "2026-12-14T00:00:00+00:00"})
        return u

    def _invite_user_by_email(self, email: str, options: dict | None = None):
        if self.mail_error is not None:
            raise self.mail_error
        if any(u["email"] == email and u["email_confirmed_at"] for u in self.auth_users):
            raise RuntimeError("A user with this email address has already been registered")  # like Supabase
        u = self._auth_user(email)
        self.sent_invites.append({"email": email, **(options or {})})
        return SimpleNamespace(user=SimpleNamespace(**u))

    def _reset_password_for_email(self, email: str, options: dict | None = None) -> None:
        if self.mail_error is not None:
            raise self.mail_error
        self.sent_invites.append({"email": email, "kind": "recovery", **(options or {})})

    def _generate_link(self, params: dict):
        u = self._auth_user(params["email"])
        link = f"https://example.supabase.co/auth/v1/verify?token=t-{uuid.uuid4().hex[:8]}&type={params['type']}"
        return SimpleNamespace(user=SimpleNamespace(**u), properties=SimpleNamespace(action_link=link))

    def _update_user_by_id(self, uid: str, attributes: dict):
        u = next(u for u in self.auth_users if u["id"] == uid)
        if "ban_duration" in attributes:
            u["banned_until"] = None if attributes["ban_duration"] == "none" else "2126-01-01T00:00:00+00:00"
        return SimpleNamespace(user=SimpleNamespace(**u))

    def _delete_user(self, uid: str, should_soft_delete: bool = False) -> None:
        self.auth_users = [u for u in self.auth_users if u["id"] != uid]
        self.tables["user_roles"] = [r for r in self.tables["user_roles"] if r["user_id"] != uid]

    def table(self, name: str) -> _Query:
        return _Query(self, name)

    def rpc(self, fn: str, params: dict) -> "_Rpc":
        return _Rpc(self, fn, params)


class _Rpc:
    """Mirrors public.change_incident_status (atomic_status_change migration):
    compare-and-set update + audit insert in one transaction."""

    def __init__(self, db: FakeSupabase, fn: str, params: dict) -> None:
        self._db, self._fn, self._p = db, fn, params

    def execute(self):
        if self._fn != "change_incident_status":
            raise RuntimeError(f"PGRST202: Could not find the function public.{self._fn}")
        p = self._p
        uuid.UUID(str(p["p_incident_id"]))  # uuid-typed parameter
        with self._db._lock:  # the transaction
            rows = [r for r in self._db.tables["incidents"]
                    if r["id"] == p["p_incident_id"] and r["status"] == p["p_from"]]
            if not rows:
                return SimpleNamespace(data=[])
            # Audit insert failing must roll back the status change: check first.
            if self._db.fail_tables.get("audit_events"):
                raise self._db.fail_tables["audit_events"]
            row = rows[0]
            _check_active_fingerprint(self._db.tables["incidents"], {**row, "status": p["p_to"]})
            row["status"] = p["p_to"]
            col = {"acknowledged": "acknowledged_at", "mitigating": "acknowledged_at", "resolved": "resolved_at",
                   "closed": "closed_at"}.get(p["p_to"])
            if col and not row.get(col):
                row[col] = _now()
            row["updated_at"] = _now()
            payload = {"from": p["p_from"], "to": p["p_to"]}
            if p.get("p_note") is not None:
                payload["note"] = p["p_note"]
            self._db.tables["audit_events"].append({
                "id": next(self._db._audit_ids), "incident_id": p["p_incident_id"],
                "event_type": "incident.status_changed", "actor": p["p_actor"],
                "payload": payload, "occurred_at": _now(), "recorded_at": _now(),
            })
            return SimpleNamespace(data=[copy.deepcopy(row)])


def publish_postmortem(db: FakeSupabase, incident_id: str) -> None:
    """Closing an incident needs one (FR-26); for tests about something else."""
    from database.communication_store import CommunicationStore

    CommunicationStore(db).save_postmortem(incident_id, {"status": "published"}, "test", 0)
