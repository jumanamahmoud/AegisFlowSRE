"""
backend/routers/admin.py
=========================
Accounts and roles (FR-32).

GET  /auth/me                      — who am I, my name and my role (any signed-in user)
PUT  /auth/me                      — change my own name (audited), time zone, mobile number and texts
POST /auth/me/slack                — find my Slack account by my email (any signed-in user)
POST /auth/forgot-password         — email a "choose a new password" link (anyone; never says
                                     whether the address has an account; rate-limited)
POST /auth/welcome                 — I've chosen my password: my invitation is accepted (any signed-in user)
GET    /admin/users                  — every account with its role and status (admin)
POST   /admin/users                  — add a person: invite them by email or link (admin, audited, FR-55)
POST   /admin/users/{user_id}/invite — send a fresh invitation (admin, audited, rate-limited by email)
POST   /admin/users/{user_id}/disable, /enable — switch an account off or back on (admin, audited)
DELETE /admin/users/{user_id}        — remove an invitation nobody accepted (admin, audited)
PUT    /admin/users/{user_id}/role   — change someone's role (admin, audited)
GET    /admin/admin-changes          — who gained or lost administrator rights lately (admin)
GET    /admin/history                — setup and account changes, newest first (admin)
POST /admin/api-keys               — create a monitoring-tool key, shown once (admin, audited)
GET  /admin/api-keys               — list keys, never the secret itself (admin)
POST /admin/api-keys/{id}/revoke   — revoke a key immediately (admin, audited)

Accounts are Supabase Auth users. An administrator adds one here (or in the
Supabase console, where it starts as ``viewer``). The invitation is emailed
by Supabase when its email service accepts it; otherwise, or on request, a
one-time link is returned to the administrator to pass on. The link is never
stored or logged. Nobody can switch off, remove or demote themselves, or the
last active administrator.

Administrator rights are guarded more strictly: giving them (by invitation or
role change) or taking them away needs the acting administrator's password
again, and every active administrator is emailed about it (when SMTP is set up,
see services/notify.py) besides the audit trail.
"""

from __future__ import annotations

import logging
import uuid
import math
from datetime import datetime, timedelta, timezone
from typing import Literal, Optional
from urllib.parse import urlparse

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field
from supabase import Client

from core.api_keys import ApiKeyLookup, create_api_key, get_api_key_lookup
from core.auth import Principal, Role, RoleLookup, get_current_user, get_role_lookup, require_role
from engine.oncall import valid_zone
from core.reauth import PasswordCheck, get_password_check
from database.alert_store import utc_iso
from database.incident_store import IncidentStore
from database.oncall_store import OncallStore, leave_oncall
from services.history import AREA_OF as HISTORY_AREA_OF, AREAS as HISTORY_AREAS, summary as history_summary
from database.supabase_client import get_supabase
from models.incident import AuditEventType
from services.incident_actions import release_incidents
from services.notify import mail_configured, send_mail
from services.slack import active as active_slack
from services.sms import normalise_phone, sms_configured

logger = logging.getLogger(__name__)

auth_router = APIRouter(tags=["auth"])
admin_router = APIRouter(tags=["admin"])
people_router = APIRouter(tags=["people"])


class MeResponse(BaseModel):
    user_id: str
    email: Optional[str]
    role: Role
    display_name: Optional[str] = None
    #: IANA time zone (e.g. "Europe/London"), detected by the browser; None until first seen.
    time_zone: Optional[str] = None
    #: Mobile number in international form (+447700900123), for texts about Critical pages.
    phone: Optional[str] = None
    #: Text me when a Critical incident pages me.
    sms_pages: bool = False
    #: AegisFlow has found this person's Slack account (by their email).
    slack_linked: bool = False


class AccountUpdate(BaseModel):
    """Any of these; a field left out stays as it is."""
    display_name: Optional[str] = Field(default=None, min_length=1, max_length=80)
    time_zone: Optional[str] = Field(default=None, min_length=1, max_length=64)
    #: "" removes the number (and turns texts off).
    phone: Optional[str] = Field(default=None, max_length=32)
    sms_pages: Optional[bool] = None


_EMAIL_PATTERN = r"^[^@\s]+@[^@\s]+\.[^@\s]+$"


class ForgotPasswordRequest(BaseModel):
    email: str = Field(min_length=3, max_length=254, pattern=_EMAIL_PATTERN)
    #: The dashboard's set-password page, e.g. http://localhost:3000/welcome.
    redirect_to: str = Field(min_length=1, max_length=500)


AccountStatus = Literal["invited", "active", "switched_off"]


class UserRoleResponse(BaseModel):
    user_id: str
    email: Optional[str] = None
    role: Role
    updated_at: Optional[str] = None
    updated_by: Optional[str] = None
    display_name: Optional[str] = None
    status: AccountStatus = "active"
    invited_at: Optional[str] = None
    invited_by: Optional[str] = None
    #: When the person chose a password from the invitation.
    accepted_at: Optional[str] = None
    #: Invited, and the link was opened, but no password chosen yet.
    link_opened: bool = False
    last_sign_in_at: Optional[str] = None
    disabled_at: Optional[str] = None
    disabled_by: Optional[str] = None
    #: How a page would reach them right now: "slack", "email", "sms".
    channels: list[str] = []


class RoleChangeRequest(BaseModel):
    role: Role
    #: The acting administrator's own password: needed when the change gives
    #: or takes away administrator rights.
    password: Optional[str] = Field(default=None, max_length=200)


def _account(sb: Client, user_id: str) -> dict:
    rows = sb.table("user_roles").select("*").eq("user_id", user_id).execute().data
    return rows[0] if rows else {}


def _display_name(sb: Client, user_id: str) -> str | None:
    return _account(sb, user_id).get("display_name")


def _me(user: Principal, account: dict) -> MeResponse:
    return MeResponse(user_id=user.user_id, email=user.email, role=user.role,
                      display_name=account.get("display_name"), time_zone=account.get("time_zone"),
                      phone=account.get("phone"), sms_pages=bool(account.get("sms_pages")),
                      slack_linked=bool(account.get("slack_user_id")))


@auth_router.get("/me", response_model=MeResponse)
def who_am_i(sb: Client = Depends(get_supabase), user: Principal = Depends(get_current_user)) -> MeResponse:
    return _me(user, _account(sb, user.user_id))


@auth_router.put("/me", response_model=MeResponse)
def update_me(
    payload: AccountUpdate,
    sb: Client = Depends(get_supabase),
    user: Principal = Depends(get_current_user),
) -> MeResponse:
    """Change your own name (shown on incidents and in the people list), time
    zone (the dashboard sends the one your browser uses; on-call emails show
    times in it), mobile number, and whether Critical pages text you."""
    account = _account(sb, user.user_id)
    previous = account.get("display_name")
    name, zone_name = previous, account.get("time_zone")
    phone, sms_pages = account.get("phone"), bool(account.get("sms_pages"))
    if payload.display_name is not None:
        name = " ".join(payload.display_name.split())
        if not name:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Enter your name")
    if payload.time_zone is not None:
        if not valid_zone(payload.time_zone):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, detail="That isn't a time zone AegisFlow knows")
        zone_name = payload.time_zone
    if payload.phone is not None:
        if not payload.phone.strip():
            phone, sms_pages = None, False
        else:
            phone = normalise_phone(payload.phone)
            if not phone:
                raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                                    detail="Enter the number in international form, starting with + and the "
                                           "country code, e.g. +44 7700 900123")
    if payload.sms_pages is not None:
        if payload.sms_pages and not phone:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Add your mobile number first")
        sms_pages = payload.sms_pages
    wanted = {"display_name": name, "time_zone": zone_name, "phone": phone, "sms_pages": sms_pages}
    changes = {k: v for k, v in wanted.items() if v != (bool(account.get(k)) if k == "sms_pages" else account.get(k))}
    if changes:
        sb.table("user_roles").update(changes).eq("user_id", user.user_id).execute()
    if "display_name" in changes:
        IncidentStore(sb).append_event(None, AuditEventType.USER_RENAMED,
                                       {"user_id": user.user_id, "from": previous, "to": name}, actor=user.actor)
    return _me(user, {**account, **wanted})


class SlackLinkResponse(MeResponse):
    #: AegisFlow sent you a direct message in Slack to show it can reach you.
    messaged: bool = False


@auth_router.post("/me/slack", response_model=SlackLinkResponse)
def find_me_in_slack(sb: Client = Depends(get_supabase),
                     user: Principal = Depends(get_current_user)) -> SlackLinkResponse:
    """Look for a Slack member with your email, so Slack messages and buttons
    know who you are, and send them a short direct message to confirm. 409
    when Slack isn't set up or no member has your email."""
    notifier = active_slack()
    if notifier is None:
        raise HTTPException(status.HTTP_409_CONFLICT, detail="Slack isn't set up on this AegisFlow")
    account = _account(sb, user.user_id)
    found = notifier.slack_id({"user_id": user.user_id, "email": user.email, "slack_user_id": None})
    if not found:
        raise HTTPException(status.HTTP_409_CONFLICT,
                            detail="No Slack member has your email. Use the same email in Slack as here, "
                                   "then try again.")
    messaged = notifier.confirm_link(found)
    return SlackLinkResponse(**_me(user, {**account, "slack_user_id": found}).model_dump(), messaged=messaged)


# "Forgot password" emails to one address: one every 10 minutes, 5 a day.
PASSWORD_EMAIL_COOLDOWN = timedelta(minutes=10)
PASSWORD_EMAILS_PER_DAY = 5
FORGOT_PASSWORD_REPLY = ("If that address has an AegisFlow account, we've emailed it a link to choose a new "
                         "password. It can take a few minutes; check your spam folder too.")


@auth_router.post("/forgot-password", status_code=status.HTTP_202_ACCEPTED)
def forgot_password(payload: ForgotPasswordRequest, sb: Client = Depends(get_supabase)) -> dict:
    """Always the same reply, so it can't be used to find out who has an
    account. Nothing is sent to an unknown or switched-off address, or past
    the limit."""
    email = payload.email.strip().lower()
    redirect_to = _check_redirect(payload.redirect_to)
    auth_user = next((u for u in _auth_users(sb).values() if (getattr(u, "email", None) or "").lower() == email),
                     None)
    if auth_user is None:
        return {"detail": FORGOT_PASSWORD_REPLY}
    rows = sb.table("user_roles").select("disabled_at").eq("user_id", str(auth_user.id)).execute().data
    if not rows or rows[0].get("disabled_at"):
        return {"detail": FORGOT_PASSWORD_REPLY}
    if _limit_problem(_emails_sent(sb, email, (AuditEventType.USER_PASSWORD_RESET_REQUESTED,)),
                      PASSWORD_EMAIL_COOLDOWN, PASSWORD_EMAILS_PER_DAY):
        logger.info("password email limited", extra={"target_user": str(auth_user.id)})
        return {"detail": FORGOT_PASSWORD_REPLY}
    try:
        sb.auth.reset_password_for_email(email, {"redirect_to": redirect_to})
    except Exception as exc:  # noqa: BLE001 - the reply stays the same either way
        logger.warning("password email not sent", extra={"reason": str(exc)[:200]})
        return {"detail": FORGOT_PASSWORD_REPLY}
    IncidentStore(sb).append_event(None, AuditEventType.USER_PASSWORD_RESET_REQUESTED,
                                   {"user_id": str(auth_user.id), "email": email, "delivered_by": "email"},
                                   actor=email)
    return {"detail": FORGOT_PASSWORD_REPLY}


@auth_router.post("/welcome", status_code=status.HTTP_204_NO_CONTENT, response_model=None)
def accept_invitation(
    sb: Client = Depends(get_supabase),
    user: Principal = Depends(get_current_user),
) -> Response:
    """Called by /welcome once the person has chosen a password: their
    invitation is now accepted. Repeating it, or calling it without an open
    invitation, changes nothing."""
    rows = sb.table("user_roles").select("invited_at, accepted_at").eq("user_id", user.user_id).execute().data
    if rows and rows[0].get("invited_at") and not rows[0].get("accepted_at"):
        sb.table("user_roles").update({"accepted_at": _now()}).eq("user_id", user.user_id).execute()
        IncidentStore(sb).append_event(None, AuditEventType.USER_JOINED, {"user_id": user.user_id,
                                                                         "email": user.email}, actor=user.actor)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _auth_users(sb: Client) -> dict[str, object]:
    """Every auth user by id. Emails and sign-in times live in auth.users,
    reachable only through the Auth admin API."""
    out: dict[str, object] = {}
    page = 1
    while True:
        users = sb.auth.admin.list_users(page=page, per_page=200)
        for u in users:
            out[str(u.id)] = u
        if len(users) < 200:
            return out
        page += 1


def _emails_by_id(sb: Client) -> dict[str, str | None]:
    return {i: getattr(u, "email", None) for i, u in _auth_users(sb).items()}


def _iso(value) -> str | None:
    if value is None:
        return None
    return value.isoformat() if isinstance(value, datetime) else str(value)


def _confirmed(auth_user) -> bool:
    return bool(getattr(auth_user, "email_confirmed_at", None) or getattr(auth_user, "confirmed_at", None))


def _account_status(row: dict, auth_user) -> str:
    """switched_off beats everything. An invited account stays "invited"
    until its person chooses a password on /welcome (``accepted_at``):
    opening the link confirms the email and signs them in, but leaves them
    with no password, so it doesn't count. Accounts made outside invitations
    (the Supabase console) are active."""
    if row.get("disabled_at"):
        return "switched_off"
    if row.get("invited_at") and not row.get("accepted_at"):
        return "invited"
    return "active"


def reach_channels(*, email: str | None, slack_user_id: str | None, texts: bool) -> list[str]:
    """How a page would reach a person: "slack", "email", "sms", only the ones set up
    both for AegisFlow and for them."""
    out = []
    if active_slack() is not None and (slack_user_id or email):
        out.append("slack")
    if mail_configured() and email:
        out.append("email")
    if sms_configured() and texts:
        out.append("sms")
    return out


def _user_response(row: dict, auth_user) -> UserRoleResponse:
    status_ = _account_status(row, auth_user)
    return UserRoleResponse(
        **{k: row.get(k) for k in ("user_id", "role", "updated_at", "updated_by", "display_name",
                                   "invited_at", "invited_by", "accepted_at", "disabled_at", "disabled_by")},
        email=getattr(auth_user, "email", None),
        status=status_,
        link_opened=status_ == "invited" and _confirmed(auth_user),
        last_sign_in_at=_iso(getattr(auth_user, "last_sign_in_at", None)),
        channels=reach_channels(email=getattr(auth_user, "email", None), slack_user_id=row.get("slack_user_id"),
                                texts=bool(row.get("sms_pages") and row.get("phone"))),
    )


def assignable_people(sb: Client) -> list[dict]:
    """Active responders: the people who work on incidents (FR-16)."""
    rows = (sb.table("user_roles").select("user_id, role, display_name, disabled_at")
            .eq("role", "responder").execute().data)
    emails = _emails_by_id(sb)
    people = [{"user_id": r["user_id"], "email": emails.get(r["user_id"]), "role": r["role"],
               "display_name": r.get("display_name")}
              for r in rows if not r.get("disabled_at")]  # a switched-off person can't take incidents
    return sorted(people, key=lambda p: ((p["display_name"] or p["email"] or "").lower(), p["user_id"]))


class PersonResponse(BaseModel):
    user_id: str
    email: Optional[str] = None
    role: Literal["responder"]
    display_name: Optional[str] = None


@people_router.get("", response_model=list[PersonResponse])
@people_router.get("/", response_model=list[PersonResponse], include_in_schema=False)
def list_people(
    sb: Client = Depends(get_supabase),
    user: Principal = Depends(require_role(Role.VIEWER)),
) -> list[dict]:
    """GET /people — The active responders: who incidents can be handed over to,
    and the names shown for whoever is working on one."""
    return assignable_people(sb)


@admin_router.get("/users", response_model=list[UserRoleResponse])
def list_users(
    sb: Client = Depends(get_supabase),
    admin: Principal = Depends(require_role(Role.ADMIN)),
) -> list[UserRoleResponse]:
    rows = sb.table("user_roles").select("*").execute().data
    users = _auth_users(sb)
    out = [_user_response(r, users.get(r["user_id"])) for r in rows]
    return sorted(out, key=lambda u: ((u.email or "").lower(), u.user_id))


@admin_router.put("/users/{user_id}/role", response_model=UserRoleResponse)
def change_user_role(
    user_id: str,
    payload: RoleChangeRequest,
    background: BackgroundTasks,
    sb: Client = Depends(get_supabase),
    roles: RoleLookup = Depends(get_role_lookup),
    check_password: PasswordCheck = Depends(get_password_check),
    admin: Principal = Depends(require_role(Role.ADMIN)),
) -> UserRoleResponse:
    try:
        uuid.UUID(user_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found")
    if user_id == admin.user_id:
        # Prevents an admin from accidentally locking everyone out.
        raise HTTPException(status_code=status.HTTP_409_CONFLICT,
                            detail="You cannot change your own role; ask another administrator")

    current = sb.table("user_roles").select("*").eq("user_id", user_id).execute().data
    if not current:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found")
    previous = current[0]["role"]
    if previous == payload.role.value:
        return _user_response(current[0], _auth_users(sb).get(user_id))
    if previous == Role.ADMIN.value and payload.role != Role.ADMIN:
        _keep_an_admin(sb, user_id, "demote")
    admin_access = Role.ADMIN.value in (previous, payload.role.value)
    if admin_access:
        _require_password(sb, admin, payload.password, check_password,
                          "give administrator rights" if payload.role == Role.ADMIN
                          else "take away administrator rights")

    updated = (
        sb.table("user_roles")
        .update({"role": payload.role.value, "updated_by": admin.actor})
        .eq("user_id", user_id)
        .execute()
        .data[0]
    )
    roles.invalidate(user_id)  # takes effect on the user's next request
    auth_user = _auth_users(sb).get(user_id)
    email = getattr(auth_user, "email", None)
    IncidentStore(sb).append_event(
        None,
        AuditEventType.USER_ROLE_CHANGED,
        {"user_id": user_id, "email": email, "from": previous, "to": payload.role.value,
         **({"admin_access": True} if admin_access else {})},
        actor=admin.actor,
    )
    logger.info("role changed", extra={"target_user": user_id, "from": previous, "to": payload.role.value})
    if previous == Role.RESPONDER.value:
        release_incidents(IncidentStore(sb), user_id, admin.actor)  # only responders work on incidents
        try:
            left = leave_oncall(OncallStore(sb), user_id, admin.actor, _now())  # and only they are on call
        except Exception:
            logger.exception("could not take the person off on-call", extra={"target_user": user_id})
            left = {}
        if any(left.values()):
            IncidentStore(sb).append_event(None, AuditEventType.ONCALL_SCHEDULE_UPDATED,
                                           {"user_id": user_id, "email": email, "left_oncall": left},
                                           actor=admin.actor)
    if admin_access:
        what = ("was made an administrator" if payload.role == Role.ADMIN
                else f"is no longer an administrator (now {payload.role.value})")
        _tell_admins(sb, background, f"{email or user_id} {what}", admin)
    return _user_response(updated, auth_user)


@admin_router.get("/admin-changes")
def admin_changes(
    sb: Client = Depends(get_supabase),
    admin: Principal = Depends(require_role(Role.ADMIN)),
) -> list[dict]:
    """Who gained or lost administrator rights in the last 30 days, newest first."""
    since = (datetime.now(timezone.utc) - timedelta(days=30)).isoformat()
    out = []
    for kind in _ADMIN_ACCESS_EVENTS:
        rows = sb.table("audit_events").select("event_type, payload, actor, occurred_at") \
            .eq("event_type", kind.value).gte("occurred_at", since).execute().data or []
        for r in rows:
            p = r.get("payload") or {}
            if p.get("admin_access"):
                out.append({"occurred_at": r["occurred_at"], "event_type": r["event_type"], "actor": r["actor"],
                            "user_id": p.get("user_id"), "email": p.get("email"),
                            "from": p.get("from"), "to": p.get("to") or p.get("role")})
    return sorted(out, key=lambda e: e["occurred_at"], reverse=True)


@admin_router.get("/history")
def history(
    days: int = 30,
    area: Optional[Literal["people", "keys", "oncall", "maintenance", "services", "triage", "runbooks"]] = None,
    sb: Client = Depends(get_supabase),
    admin: Principal = Depends(require_role(Role.ADMIN)),
) -> list[dict]:
    """Setup and account changes (not incident events) from the last ``days``
    days, newest first, each with a line in plain words. At most 500."""
    days = max(1, min(days, 365))
    since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    kinds = [k.value for k in (HISTORY_AREAS[area] if area else [k for ks in HISTORY_AREAS.values() for k in ks])]
    rows = sb.table("audit_events").select("event_type, payload, actor, occurred_at").in_("event_type", kinds) \
        .gte("occurred_at", since).order("occurred_at", desc=True).limit(500).execute().data or []
    return [{"occurred_at": r["occurred_at"], "event_type": r["event_type"], "area": HISTORY_AREA_OF[r["event_type"]],
             "actor": r.get("actor"), "summary": history_summary(r["event_type"], r.get("payload") or {}),
             "admin_access": bool((r.get("payload") or {}).get("admin_access"))}
            for r in rows]


_ADMIN_ACCESS_EVENTS = (AuditEventType.USER_ROLE_CHANGED, AuditEventType.USER_INVITED,
                        AuditEventType.USER_DISABLED, AuditEventType.USER_ENABLED, AuditEventType.USER_REMOVED)


def _require_password(sb: Client, admin: Principal, password: str | None, check: PasswordCheck,
                      what: str) -> None:
    """The acting administrator must type their password again to ``what``."""
    if not password:
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail=f"Type your password to {what}.")
    if not check(admin.email or "", password):
        IncidentStore(sb).append_event(None, AuditEventType.USER_REAUTH_FAILED, {"for": what}, actor=admin.actor)
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail="That password isn't right.")


def _active_admin_emails(sb: Client) -> list[str]:
    rows = sb.table("user_roles").select("user_id, disabled_at").eq("role", Role.ADMIN.value).execute().data or []
    emails = _emails_by_id(sb)
    return [e for r in rows if not r.get("disabled_at") and (e := emails.get(r["user_id"]))]


def _tell_admins(sb: Client, background: BackgroundTasks | None, headline: str, admin: Principal) -> None:
    """Email every active administrator (sent after the response; never fails the request)."""
    if background is None:
        return
    when = datetime.now(timezone.utc).strftime("%d %b %Y, %H:%M UTC")
    body = (f"{headline}.\n\nChanged by {admin.actor} on {when}.\n\n"
            "If you didn't expect this, open AegisFlow → Admin → People and check the "
            "\"Administrator changes\" list.\n\n— AegisFlow")
    background.add_task(send_mail, _active_admin_emails(sb), f"AegisFlow: {headline}", body)


# ---------------------------------------------------------------------------
# Adding people and switching accounts off (FR-55)
# ---------------------------------------------------------------------------

#: Supabase bans have no "forever"; 100 years is the usual stand-in.
_BAN_FOREVER = "876000h"
_WELCOME_PATH = "/welcome"


class InviteRequest(BaseModel):
    email: str = Field(min_length=3, max_length=254, pattern=_EMAIL_PATTERN)
    role: Role = Role.RESPONDER
    display_name: Optional[str] = Field(default=None, max_length=80)
    #: The dashboard's set-password page, e.g. http://localhost:3000/welcome.
    #: Supabase only follows it when it's in the project's redirect URLs.
    redirect_to: str = Field(min_length=1, max_length=500)
    #: "email": let Supabase email it, and fall back to a link if that fails;
    #: "link": don't email, return the link to pass on.
    delivery: Literal["email", "link"] = "email"
    #: The acting administrator's own password: needed to invite an administrator.
    password: Optional[str] = Field(default=None, max_length=200)


class ResendRequest(BaseModel):
    redirect_to: str = Field(min_length=1, max_length=500)
    delivery: Literal["email", "link"] = "email"


class InviteResponse(BaseModel):
    user: UserRoleResponse
    #: How the invitation went out: "email" (Supabase sent it) or "link".
    delivered_by: Literal["email", "link"]
    #: The one-time link, only when delivered_by is "link". Shown once, never stored.
    link: Optional[str] = None
    #: Why the email wasn't sent, when it was asked for and failed.
    email_error: Optional[str] = None


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _check_redirect(url: str) -> str:
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.path.rstrip("/") != _WELCOME_PATH:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                            detail=f"redirect_to must be the dashboard's {_WELCOME_PATH} page")
    return url


def _role_row(sb: Client, user_id: str) -> dict:
    try:
        uuid.UUID(user_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found")
    rows = sb.table("user_roles").select("*").eq("user_id", user_id).execute().data
    if not rows:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found")
    return rows[0]


def _not_self(user_id: str, admin: Principal, what: str) -> None:
    if user_id == admin.user_id:
        raise HTTPException(status.HTTP_409_CONFLICT, detail=f"You cannot {what} your own account; "
                                                             "ask another administrator")


def _keep_an_admin(sb: Client, user_id: str, what: str) -> None:
    """Refuse to leave the system with no active administrator."""
    admins = sb.table("user_roles").select("user_id, disabled_at").eq("role", Role.ADMIN.value).execute().data
    others = [a for a in admins if a["user_id"] != user_id and not a.get("disabled_at")]
    if not others:
        raise HTTPException(status.HTTP_409_CONFLICT,
                            detail=f"You cannot {what} the last active administrator; make someone else an "
                                   "administrator first")


def _send_invite(sb: Client, email: str, display_name: str | None, redirect_to: str,
                 delivery: str, opened: bool = False) -> tuple[str, str, str | None, str | None]:
    """Create (or re-invite) the auth user and deliver the invitation.
    Returns ``(user_id, delivered_by, link, email_error)``.

    ``opened``: the person already opened an earlier link (Supabase confirmed
    their email) but chose no password. Supabase won't invite a confirmed
    address again, so a *link* for them is a "choose your password" (recovery)
    link, which opens the same /welcome page. (An *email* for them goes
    through ``_reinvite_opened`` instead, so they get the real invitation.)"""
    data = {"display_name": display_name} if display_name else {}
    kind = "recovery" if opened else "invite"
    email_error = None
    if delivery == "email":
        try:
            res = sb.auth.admin.invite_user_by_email(email, {"redirect_to": redirect_to, "data": data})
            return str(res.user.id), "email", None, None
        except Exception as exc:  # Supabase's own mailer refuses many addresses and is rate-limited
            email_error = str(exc)[:200] or type(exc).__name__
            logger.warning("invitation email not sent; falling back to a link", extra={"reason": email_error})
    options = {"redirect_to": redirect_to} if opened else {"redirect_to": redirect_to, "data": data}
    res = sb.auth.admin.generate_link({"type": kind, "email": email, "options": options})
    return str(res.user.id), "link", res.properties.action_link, email_error


@admin_router.post("/users", response_model=InviteResponse, status_code=status.HTTP_201_CREATED)
def invite_user(
    payload: InviteRequest,
    background: BackgroundTasks,
    sb: Client = Depends(get_supabase),
    roles: RoleLookup = Depends(get_role_lookup),
    check_password: PasswordCheck = Depends(get_password_check),
    admin: Principal = Depends(require_role(Role.ADMIN)),
) -> InviteResponse:
    email = payload.email.strip().lower()
    name = (payload.display_name or "").strip() or None
    redirect_to = _check_redirect(payload.redirect_to)
    if any((getattr(u, "email", None) or "").lower() == email for u in _auth_users(sb).values()):
        raise HTTPException(status.HTTP_409_CONFLICT,
                            detail="Someone with this email already has an account; find them in the list")
    if payload.delivery == "email":
        _check_invite_email_limit(sb, email)  # e.g. invited, removed and added again
    admin_access = payload.role == Role.ADMIN
    if admin_access:
        _require_password(sb, admin, payload.password, check_password, "invite an administrator")
    user_id, delivered_by, link, email_error = _send_invite(sb, email, name, redirect_to, payload.delivery)
    changes = {"role": payload.role.value, "display_name": name, "invited_at": _now(),
               "invited_by": admin.actor, "updated_by": admin.actor}
    # The sign-up trigger normally made the viewer row already; make sure it exists either way.
    if sb.table("user_roles").select("user_id").eq("user_id", user_id).execute().data:
        row = sb.table("user_roles").update(changes).eq("user_id", user_id).execute().data[0]
    else:
        row = sb.table("user_roles").insert({"user_id": user_id, **changes}).execute().data[0]
    roles.invalidate(user_id)
    IncidentStore(sb).append_event(None, AuditEventType.USER_INVITED,
                                   {"user_id": user_id, "email": email, "role": payload.role.value,
                                    "display_name": name, "delivered_by": delivered_by,
                                    **({"admin_access": True} if admin_access else {})}, actor=admin.actor)
    logger.info("person invited", extra={"target_user": user_id, "delivered_by": delivered_by})
    if admin_access:
        _tell_admins(sb, background, f"{email} was invited as an administrator", admin)
    auth_user = _auth_users(sb).get(user_id)
    return InviteResponse(user=_user_response(row, auth_user), delivered_by=delivered_by, link=link,
                          email_error=email_error)


# Invitation emails to one address: at most one every INVITE_EMAIL_COOLDOWN, and
# INVITE_EMAILS_PER_DAY in any 24 hours (the first invitation counts). Links
# ("Get a link") send nothing, so they aren't limited.
INVITE_EMAIL_COOLDOWN = timedelta(minutes=10)
INVITE_EMAILS_PER_DAY = 5


def _parse_time(value: str) -> datetime:
    parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _emails_sent(sb: Client, email: str, kinds: tuple[AuditEventType, ...]) -> list[datetime]:
    """When emails of these kinds went to ``email`` in the last 24 hours,
    oldest first (from the audit trail, so it survives restarts and
    re-created accounts)."""
    since = datetime.now(timezone.utc) - timedelta(hours=24)
    sent = []
    for kind in kinds:
        rows = sb.table("audit_events").select("payload, occurred_at").eq("event_type", kind.value) \
            .gte("occurred_at", since.isoformat()).execute().data or []
        sent += [_parse_time(r["occurred_at"]) for r in rows
                 if str((r.get("payload") or {}).get("email") or "").lower() == email
                 and (r.get("payload") or {}).get("delivered_by") == "email"]
    return sorted(sent)


def _limit_problem(sent: list[datetime], cooldown: timedelta, per_day: int) -> tuple[str, int] | None:
    """("cooldown", minutes to wait) or ("daily", 0) when another email would
    be one too many; None when it may go."""
    now = datetime.now(timezone.utc)
    if sent and now - sent[-1] < cooldown:
        return "cooldown", math.ceil((cooldown - (now - sent[-1])).total_seconds() / 60)
    if len(sent) >= per_day:
        return "daily", 0
    return None


def _check_invite_email_limit(sb: Client, email: str) -> None:
    sent = _emails_sent(sb, email.lower(), (AuditEventType.USER_INVITED, AuditEventType.USER_INVITE_RESENT))
    problem = _limit_problem(sent, INVITE_EMAIL_COOLDOWN, INVITE_EMAILS_PER_DAY)
    if problem and problem[0] == "cooldown":
        wait = problem[1]
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS,
                            detail=f"An invitation was emailed to this address in the last "
                                   f"{int(INVITE_EMAIL_COOLDOWN.total_seconds() // 60)} minutes. "
                                   f"Try again in {wait} minute{'s' if wait != 1 else ''}, or use Get a link.")
    if problem:
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS,
                            detail=f"This address has had {INVITE_EMAILS_PER_DAY} invitation emails in the last "
                                   f"24 hours. Use Get a link instead, or try again tomorrow.")


def _reinvite_opened(sb: Client, roles: RoleLookup, row: dict, auth_user, redirect_to: str,
                     admin: Principal) -> tuple[dict, str, str | None, str | None]:
    """Email the original invitation again to someone who opened an earlier
    link but chose no password. Supabase won't invite an address it has
    confirmed, so the half-used account (no password, nothing of its own) is
    replaced by a fresh invitation with the same role and name; incidents
    assigned to the old account move to the new one."""
    old_id = row["user_id"]
    assigned = [r["id"] for r in sb.table("incidents").select("id").eq("assigned_to", old_id).execute().data or []]
    sb.auth.admin.delete_user(old_id)  # its role row goes with it (on delete cascade)
    sb.table("user_roles").delete().eq("user_id", old_id).execute()  # no-op on Postgres; keeps fakes honest
    roles.invalidate(old_id)
    new_id, delivered_by, link, email_error = _send_invite(sb, auth_user.email, row.get("display_name"),
                                                           redirect_to, "email")
    changes = {"role": row["role"], "display_name": row.get("display_name"), "invited_at": _now(),
               "invited_by": admin.actor, "updated_by": admin.actor}
    if sb.table("user_roles").select("user_id").eq("user_id", new_id).execute().data:
        new_row = sb.table("user_roles").update(changes).eq("user_id", new_id).execute().data[0]
    else:
        new_row = sb.table("user_roles").insert({"user_id": new_id, **changes}).execute().data[0]
    for incident_id in assigned:
        sb.table("incidents").update({"assigned_to": new_id}).eq("id", incident_id).execute()
    roles.invalidate(new_id)
    return new_row, delivered_by, link, email_error


@admin_router.post("/users/{user_id}/invite", response_model=InviteResponse)
def resend_invite(
    user_id: str,
    payload: ResendRequest,
    sb: Client = Depends(get_supabase),
    roles: RoleLookup = Depends(get_role_lookup),
    admin: Principal = Depends(require_role(Role.ADMIN)),
) -> InviteResponse:
    row = _role_row(sb, user_id)
    auth_user = _auth_users(sb).get(user_id)
    if auth_user is None or _account_status(row, auth_user) != "invited":
        raise HTTPException(status.HTTP_409_CONFLICT,
                            detail="Only an invitation that hasn't been accepted can be sent again")
    redirect_to = _check_redirect(payload.redirect_to)
    opened = _confirmed(auth_user)
    if payload.delivery == "email":
        _check_invite_email_limit(sb, auth_user.email)
    if payload.delivery == "email" and opened:
        row, delivered_by, link, email_error = _reinvite_opened(sb, roles, row, auth_user, redirect_to, admin)
    else:
        _, delivered_by, link, email_error = _send_invite(sb, auth_user.email, row.get("display_name"),
                                                          redirect_to, payload.delivery, opened=opened)
        row = sb.table("user_roles").update({"invited_at": _now(), "invited_by": admin.actor}) \
            .eq("user_id", user_id).execute().data[0]
    new_id = row["user_id"]
    IncidentStore(sb).append_event(None, AuditEventType.USER_INVITE_RESENT,
                                   {"user_id": new_id, "email": auth_user.email, "delivered_by": delivered_by,
                                    **({"replaced_user_id": user_id} if new_id != user_id else {})},
                                   actor=admin.actor)
    return InviteResponse(user=_user_response(row, _auth_users(sb).get(new_id)), delivered_by=delivered_by,
                          link=link, email_error=email_error)


@admin_router.post("/users/{user_id}/disable", response_model=UserRoleResponse)
def disable_user(
    user_id: str,
    background: BackgroundTasks,
    sb: Client = Depends(get_supabase),
    roles: RoleLookup = Depends(get_role_lookup),
    admin: Principal = Depends(require_role(Role.ADMIN)),
) -> UserRoleResponse:
    row = _role_row(sb, user_id)
    _not_self(user_id, admin, "switch off")
    if row.get("disabled_at"):
        raise HTTPException(status.HTTP_409_CONFLICT, detail="This account is already switched off")
    if row["role"] == Role.ADMIN.value:
        _keep_an_admin(sb, user_id, "switch off")
    sb.auth.admin.update_user_by_id(user_id, {"ban_duration": _BAN_FOREVER})  # no new sign-ins or refreshes
    row = sb.table("user_roles").update({"disabled_at": _now(), "disabled_by": admin.actor}) \
        .eq("user_id", user_id).execute().data[0]
    roles.invalidate(user_id)  # its current session is refused from the next request
    release_incidents(IncidentStore(sb), user_id, admin.actor)  # others can pick them up
    auth_user = _auth_users(sb).get(user_id)
    is_admin = row["role"] == Role.ADMIN.value
    IncidentStore(sb).append_event(None, AuditEventType.USER_DISABLED,
                                   {"user_id": user_id, "email": getattr(auth_user, "email", None),
                                    **({"admin_access": True, "role": row["role"]} if is_admin else {})},
                                   actor=admin.actor)
    if is_admin:
        _tell_admins(sb, background, f"Administrator {getattr(auth_user, 'email', user_id)} was switched off", admin)
    return _user_response(row, auth_user)


@admin_router.post("/users/{user_id}/enable", response_model=UserRoleResponse)
def enable_user(
    user_id: str,
    background: BackgroundTasks,
    sb: Client = Depends(get_supabase),
    roles: RoleLookup = Depends(get_role_lookup),
    admin: Principal = Depends(require_role(Role.ADMIN)),
) -> UserRoleResponse:
    row = _role_row(sb, user_id)
    if not row.get("disabled_at"):
        raise HTTPException(status.HTTP_409_CONFLICT, detail="This account isn't switched off")
    sb.auth.admin.update_user_by_id(user_id, {"ban_duration": "none"})
    row = sb.table("user_roles").update({"disabled_at": None, "disabled_by": None, "updated_by": admin.actor}) \
        .eq("user_id", user_id).execute().data[0]
    roles.invalidate(user_id)
    auth_user = _auth_users(sb).get(user_id)
    is_admin = row["role"] == Role.ADMIN.value
    IncidentStore(sb).append_event(None, AuditEventType.USER_ENABLED,
                                   {"user_id": user_id, "email": getattr(auth_user, "email", None),
                                    **({"admin_access": True, "role": row["role"]} if is_admin else {})},
                                   actor=admin.actor)
    if is_admin:
        _tell_admins(sb, background, f"Administrator {getattr(auth_user, 'email', user_id)} was switched back on",
                     admin)
    return _user_response(row, auth_user)


@admin_router.delete("/users/{user_id}", status_code=status.HTTP_204_NO_CONTENT, response_model=None)
def remove_invitation(
    user_id: str,
    sb: Client = Depends(get_supabase),
    roles: RoleLookup = Depends(get_role_lookup),
    admin: Principal = Depends(require_role(Role.ADMIN)),
) -> Response:
    """Only an invitation nobody accepted: anyone who has used AegisFlow is
    switched off instead, so their name stays on incidents and the timeline."""
    row = _role_row(sb, user_id)
    _not_self(user_id, admin, "remove")
    auth_user = _auth_users(sb).get(user_id)
    if _account_status(row, auth_user) != "invited":
        raise HTTPException(status.HTTP_409_CONFLICT,
                            detail="Only an invitation that hasn't been accepted can be removed; "
                                   "switch this account off instead")
    sb.auth.admin.delete_user(user_id)  # its role row goes with it (on delete cascade)
    sb.table("user_roles").delete().eq("user_id", user_id).execute()  # no-op on Postgres; keeps fakes honest
    roles.invalidate(user_id)
    IncidentStore(sb).append_event(None, AuditEventType.USER_REMOVED,
                                   {"user_id": user_id, "email": getattr(auth_user, "email", None),
                                    **({"admin_access": True, "role": row["role"]}
                                       if row["role"] == Role.ADMIN.value else {})},
                                   actor=admin.actor)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ---------------------------------------------------------------------------
# Machine access keys for monitoring tools (Week 3)
# ---------------------------------------------------------------------------

AlertSource = Literal["alertmanager", "grafana", "datadog", "cloudwatch"]


class ApiKeyCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    source: Optional[AlertSource] = None  # None = may post to any webhook


class ApiKeyResponse(BaseModel):
    id: str
    name: str
    key_prefix: str
    source: Optional[str] = None
    created_by: str
    created_at: str
    last_used_at: Optional[str] = None
    revoked_at: Optional[str] = None
    revoked_by: Optional[str] = None


class ApiKeyCreatedResponse(ApiKeyResponse):
    key: str  # shown exactly once


def _key_response(row: dict) -> ApiKeyResponse:
    return ApiKeyResponse(**{k: row.get(k) for k in ApiKeyResponse.model_fields})


@admin_router.post("/api-keys", status_code=status.HTTP_201_CREATED, response_model=ApiKeyCreatedResponse)
def create_key(
    payload: ApiKeyCreateRequest,
    sb: Client = Depends(get_supabase),
    admin: Principal = Depends(require_role(Role.ADMIN)),
) -> ApiKeyCreatedResponse:
    """Create a key for a monitoring tool. The ``key`` field is returned only
    in this response; store it in the tool's webhook settings straight away."""
    row, plaintext = create_api_key(sb, payload.name.strip(), payload.source, admin.actor)
    IncidentStore(sb).append_event(
        None,
        AuditEventType.API_KEY_CREATED,
        {"key_id": row["id"], "name": row["name"], "source": row.get("source")},
        actor=admin.actor,
    )
    logger.info("api key created", extra={"key_id": row["id"], "source": row.get("source")})
    return ApiKeyCreatedResponse(**_key_response(row).model_dump(), key=plaintext)


@admin_router.get("/api-keys", response_model=list[ApiKeyResponse])
def list_keys(
    sb: Client = Depends(get_supabase),
    admin: Principal = Depends(require_role(Role.ADMIN)),
) -> list[ApiKeyResponse]:
    rows = sb.table("api_keys").select("*").order("created_at", desc=True).execute().data
    return [_key_response(r) for r in rows]


@admin_router.post("/api-keys/{key_id}/revoke", response_model=ApiKeyResponse)
def revoke_key(
    key_id: str,
    sb: Client = Depends(get_supabase),
    lookup: ApiKeyLookup = Depends(get_api_key_lookup),
    admin: Principal = Depends(require_role(Role.ADMIN)),
) -> ApiKeyResponse:
    """Revoke a key. Takes effect immediately; it cannot be un-revoked."""
    try:
        uuid.UUID(key_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="API key not found")
    rows = sb.table("api_keys").select("*").eq("id", key_id).execute().data
    if not rows:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="API key not found")
    if rows[0].get("revoked_at"):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="API key is already revoked")
    updated = (
        sb.table("api_keys")
        .update({"revoked_at": utc_iso(), "revoked_by": admin.actor})
        .eq("id", key_id)
        .is_("revoked_at", "null")
        .execute()
        .data
    )
    if not updated:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="API key is already revoked")
    lookup.invalidate()
    IncidentStore(sb).append_event(
        None, AuditEventType.API_KEY_REVOKED, {"key_id": key_id, "name": rows[0]["name"]}, actor=admin.actor
    )
    logger.info("api key revoked", extra={"key_id": key_id})
    return _key_response(updated[0])
